// Логика Telegram-бота: доступ по приглашению, выбор компании и подгрупп, /now, админ-команды.
// Не зависит от Vercel — в api/telegram.js только приём webhook'а, поэтому логику легко проверить тестами.
import crypto from 'node:crypto';
import * as realDb from './db.js';
import { PROVIDERS, GROUPS, ADDRESS_PROVIDERS, REMOVED_PROVIDERS, isValidGroup } from './providers.js';
import { buildScheduleText, escapeHtml, addressLabel, emergencyNote } from './message.js';
import { normalizeCity } from './sources/dtek-address.js';
import { kyivDate, daysKey, addDays, dayLabel } from './schedule.js';
import { REMIND_OPTIONS, remindersLabel } from './reminders.js';
import { THEMES, themeOf, nowImageKey, overviewKey } from './render.js';

const ORDER = Object.keys(PROVIDERS);
// Компания одна — экран выбора компании не нужен, сразу её подгруппы
const SINGLE = ORDER.length === 1 ? ORDER[0] : null;
// Подписки в порядке компаний из providers.js (ДТЕК первым), внутри — по номеру подгруппы
// Подписки на компании, которые бот больше не отслеживает (REMOVED_PROVIDERS), не показываются и не учитываются
const sortSubs = (subs) => subs.filter((s) => PROVIDERS[s.provider]).sort((a, b) => ORDER.indexOf(a.provider) - ORDER.indexOf(b.provider) || a.grp.localeCompare(b.grp));

export function parseAdmins(raw = process.env.ADMIN_CHAT_IDS || '') {
  return new Set(String(raw).split(/[\s,]+/).filter(Boolean).map(String));
}

export function createBot({ tg, db = realDb, admins = parseAdmins(), botUsername = process.env.BOT_USERNAME }) {
  const isAdmin = (id) => admins.has(String(id));

  async function username() {
    if (!botUsername) botUsername = (await tg.getMe()).username;
    return botUsername;
  }

  // ---------- экраны ----------

  async function providerMenu(chatId) {
    if (SINGLE) return groupMenu(chatId, SINGLE);
    const subs = sortSubs(await db.getSubscriptions(chatId));
    const text = subs.length
      ? `<b>Твои подписки:</b> ${subs.map((s) => `${escapeHtml(PROVIDERS[s.provider]?.short || s.provider)} ${s.grp}`).join(', ')}\n\nВыбери компанию, чтобы изменить подгруппы:`
      : 'Выбери компанию, которая обслуживает твой адрес:';
    const keyboard = Object.values(PROVIDERS).map((p) => [{ text: p.title, callback_data: `p:${p.id}` }]);
    if (subs.length) keyboard.push([{ text: 'Готово', callback_data: 'done' }]);
    return { text, reply_markup: { inline_keyboard: keyboard } };
  }

  async function groupMenu(chatId, providerId) {
    const provider = PROVIDERS[providerId];
    const mine = new Set((await db.getSubscriptions(chatId)).filter((s) => s.provider === providerId).map((s) => s.grp));
    const rows = [];
    for (let i = 0; i < GROUPS.length; i += 4) {
      rows.push(GROUPS.slice(i, i + 4).map((g) => ({ text: mine.has(g) ? `✅ ${g}` : g, callback_data: `g:${providerId}:${g}` })));
    }
    rows.push(SINGLE ? [{ text: 'Готово', callback_data: 'done' }] : [{ text: '← Компании', callback_data: 'menu' }, { text: 'Готово', callback_data: 'done' }]);
    return {
      text: `<b>${escapeHtml(provider.title)}</b>\nНажми на подгруппу, чтобы подписаться или отписаться. Можно выбрать несколько.\n\n<i>${escapeHtml(provider.hint || '')}</i>`,
      reply_markup: { inline_keyboard: rows },
    };
  }

  // Картинку графика рисует checker и кладёт в базу; при первом показе бот загружает её в Telegram
  // и запоминает file_id, дальше шлёт по нему. version — для какого графика картинка (null — любая).
  async function sendImage(chatId, { key, version = null }, caption, extra = {}) {
    const info = await db.getImageInfo(key);
    if (!info || (version && info.version !== version)) return false;
    if (info.fileId) {
      try {
        await tg.sendPhoto(chatId, info.fileId, caption, extra);
        return true;
      } catch (err) {
        console.error('photo:', err.message); // file_id не сработал — загрузим заново
      }
    }
    const png = await db.getImagePng(key);
    if (!png) return false;
    try {
      const msg = await tg.sendPhoto(chatId, png, caption, extra);
      const fileId = msg?.photo?.at(-1)?.file_id;
      if (fileId) await db.setImageFileId(key, info.version, fileId);
      return true;
    } catch (err) {
      console.error('photo upload:', err.message);
      return false;
    }
  }

  // Текст графика и картинка в теме пользователя (если checker уже нарисовал её именно для этого графика)
  async function scheduleView(providerId, grp, theme) {
    const today = kyivDate();
    const stored = await db.getStoredDays(providerId, grp, today);
    const days = stored.map((r) => ({ date: r.day, slots: r.fingerprint.split('').map(Number) }));
    const update = await db.getMeta(`update:${providerId}`);
    const fail = await db.getMeta(`fail:${providerId}`);
    const text =
      buildScheduleText({ provider: PROVIDERS[providerId], group: grp, days, update }) +
      emergencyNote(await db.getMeta(`emergency:${providerId}`)) +
      (fail?.usersWarned ? `\n⚠️ <i>Сайт ${escapeHtml(PROVIDERS[providerId].short)} сейчас недоступен — график может быть неактуальным</i>` : '');
    const version = daysKey(stored.map((r) => ({ date: r.day, fingerprint: r.fingerprint })));
    return { text, image: days.length ? { key: nowImageKey(providerId, grp, theme), version } : null };
  }

  const ALL_BUTTON = { reply_markup: { inline_keyboard: [[{ text: '📊 Все графики', callback_data: 'all' }]] } };

  // Несколько подгрупп: у каждой с картинкой — фото с подписью; подгруппы без картинки — одним текстом.
  // Под последним сообщением — кнопка «Все графики».
  async function sendSchedules(chatId, subs) {
    const theme = (await db.getUser(chatId))?.theme;
    const items = [];
    let texts = [];
    for (const s of subs) {
      const view = await scheduleView(s.provider, s.grp, theme);
      const info = view.image && (await db.getImageInfo(view.image.key));
      if (!info || info.version !== view.image.version) {
        texts.push(view.text);
        continue;
      }
      if (texts.length) items.push({ text: texts.join('\n\n') });
      texts = [];
      items.push(view);
    }
    if (texts.length) items.push({ text: texts.join('\n\n') });
    for (let i = 0; i < items.length; i++) {
      const extra = i === items.length - 1 ? ALL_BUTTON : {};
      if (items[i].image && (await sendImage(chatId, items[i].image, items[i].text, extra))) continue;
      await tg.sendMessage(chatId, items[i].text, extra); // картинки нет — хотя бы текст
    }
  }

  // «Все графики»: все подгруппы компаний пользователя (без подписок — ДТЕК Одеса) на сегодня и завтра,
  // подгруппы пользователя подсвечены
  async function sendOverview(chatId) {
    const theme = (await db.getUser(chatId))?.theme;
    const subs = sortSubs(await db.getSubscriptions(chatId));
    const providers = [...new Set(subs.map((s) => s.provider))];
    if (!providers.length) providers.push('dtek');
    const today = kyivDate();
    let sent = 0;
    for (const providerId of providers) {
      const mine = subs.filter((s) => s.provider === providerId).map((s) => s.grp).sort();
      const update = await db.getMeta(`update:${providerId}`);
      const warning = emergencyNote(await db.getMeta(`emergency:${providerId}`));
      for (const date of [today, addDays(today, 1)]) {
        const caption =
          `📊 <b>Все подгруппы</b> — ${escapeHtml(PROVIDERS[providerId].short)}, ${dayLabel(date)}` +
          (mine.length ? `\nТвоя подгруппа подсвечена: ${mine.join(', ')}` : '') +
          (update ? `\n<i>Обновлено: ${escapeHtml(update)}</i>` : '') +
          (date === today ? warning : '');
        const keys = [overviewKey(providerId, date, theme, mine.join(',')), overviewKey(providerId, date, theme)];
        for (const key of mine.length ? keys : keys.slice(1)) {
          if (await sendImage(chatId, { key }, caption)) {
            sent++;
            break;
          }
        }
      }
    }
    if (!sent) await tg.sendMessage(chatId, 'Сводка всех подгрупп ещё готовится — загляни через 15 минут.');
  }

  const HELP =
    'Я присылаю уведомление, когда меняется график отключений твоей подгруппы или появляется график на завтра.\n\n' +
    '/groups — выбрать подгруппы\n/now — текущий график\n/all — все подгруппы одной картинкой\n' +
    '/remind — напоминать за 15–60 минут до отключения\n' +
    '/theme — тёмная или светлая картинка графика\n' +
    '/address — мои адреса (до двух): напишу об аварийных отключениях по дому (ДТЕК)\n/stop — отписаться от всего';

  const ADMIN_HELP =
    '\n\n<b>Админ:</b>\n/invite [N] — ссылка-приглашение на N человек (по умолчанию 1)\n/users — список пользователей; там же кнопки «выгнать» и «вернуть»\n' +
    '/allow ID — открыть доступ\n/block ID — выгнать (закрыть доступ)';

  // ---------- напоминания перед отключением ----------

  const userReminders = (user) => (Array.isArray(user?.reminders) ? user.reminders.map(Number) : []);

  async function remindScreen(chatId, list) {
    const hasSubs = (await db.getSubscriptions(chatId)).length > 0;
    const row = REMIND_OPTIONS.map((m) => ({ text: `${list.includes(m) ? '✅ ' : ''}${m} мин`, callback_data: `r:${m}` }));
    const bottom = [{ text: 'Готово', callback_data: 'r:done' }];
    if (list.length) bottom.unshift({ text: '🔕 Выключить', callback_data: 'r:off' });
    return {
      text:
        '⏰ <b>Напоминание перед отключением</b>\n' +
        'Напишу заранее, что скоро по графику отключат свет в твоей подгруппе — успеешь зарядить телефон и доделать дела. ' +
        'Нажми на время, чтобы включить или выключить. Можно выбрать несколько.\n\n' +
        `Сейчас: <b>${remindersLabel(list)}</b>` +
        (hasSubs ? '' : '\n\n⚠️ Сначала выбери подгруппу: /groups'),
      reply_markup: { inline_keyboard: [row, bottom] },
    };
  }

  // ---------- тема картинки графика ----------

  const THEME_LABEL = { dark: '🌙 Тёмная', light: '☀️ Светлая' };

  function themeScreen(theme) {
    const current = themeOf(theme);
    return {
      text:
        '🎨 <b>Тема картинки графика</b>\n' +
        'Цвета полосы в обеих темах одинаковые: зелёный — свет есть, красный — отключение.\n\n' +
        `Сейчас: <b>${THEME_LABEL[current]}</b>. Посмотреть: /now`,
      reply_markup: {
        inline_keyboard: [THEMES.map((t) => ({ text: `${t === current ? '✅ ' : ''}${THEME_LABEL[t]}`, callback_data: `t:${t}` }))],
      },
    };
  }

  // ---------- адрес (аварийные отключения по дому) ----------

  const ASK_STREET = 'Улица — например «вул. Дерибасівська» или «просп. Шевченка».\nОтмена: /cancel';
  const ASK_HOUSE = 'Номер дома — например «12/4» или «12а».\nОтмена: /cancel';
  const askCity = () => `Населённый пункт — как на сайте ДТЕК. Нажми кнопку или напиши, например «с. Фонтанка».`;
  const providerButtons = (slot = 1) => ADDRESS_PROVIDERS.map((p) => [{ text: p.title, callback_data: `a:p:${p.id}:${slot}` }]);
  const SLOT_ICON = { 1: '1️⃣', 2: '2️⃣' };
  // Номер адреса из callback ('a:del:2'); старые кнопки без номера относятся к первому адресу
  const slotOf = (raw) => (Number(raw) >= 1 && Number(raw) <= realDb.MAX_ADDRESSES ? Number(raw) : 1);

  // siteClosed — сайт ДТЕК не пускает бота (подписчики предупреждены): данных по домам сейчас нет
  function addressStatus(st, siteClosed) {
    if (siteClosed && !st.error) return `${st.found ? `✅ Дом найден на сайте ДТЕК${st.found.queue ? `, подгруппа <b>${escapeHtml(st.found.queue)}</b>` : ''}.` : '⏳ Адрес ещё не проверен.'}\n⚠️ Сайт ДТЕК сейчас недоступен — аварийные отключения временно не отслеживаются.`;
    return st.found
      ? `✅ Дом найден на сайте ДТЕК${st.found.queue ? `, подгруппа <b>${escapeHtml(st.found.queue)}</b>` : ''}. Слежу за аварийными отключениями.`
      : st.error
        ? `⚠️ На сайте ДТЕК адрес не нашёлся: ${escapeHtml(st.error)}\nПопробуй написать иначе — «✏️ Изменить».`
        : '⏳ Проверю адрес на сайте ДТЕК при ближайшей проверке (обычно до 15 минут).';
  }

  async function addressScreen(chatId) {
    const list = await db.getAddresses(chatId);
    if (!list.length) {
      return {
        text:
          '📍 <b>Мой адрес</b>\nУкажи адрес — и я напишу, если ДТЕК объявит аварийное или экстренное отключение по твоему дому, ' +
          `когда обещают вернуть свет и когда отключение снимут. Можно указать до ${realDb.MAX_ADDRESSES} адресов (например, дом и работа).\n\nВыбери компанию:`,
        reply_markup: { inline_keyboard: providerButtons(1) },
      };
    }
    const many = list.length > 1;
    const closed = {};
    for (const id of ORDER) {
      const fail = await db.getMeta(`fail:${id}`);
      closed[id] = Boolean(fail?.usersWarned || fail?.backupTold);
    }
    const blocks = list.map((a) => {
      const st = a.state || {};
      const icon = many ? `${SLOT_ICON[a.slot] || '•'} ` : '';
      const name = PROVIDERS[a.provider]?.short || REMOVED_PROVIDERS[a.provider]?.short || a.provider;
      const status = PROVIDERS[a.provider] ? addressStatus(st, closed[a.provider]) : '⛔ Эту компанию бот больше не отслеживает — измени или удали адрес.';
      return `${icon}${escapeHtml(name)}: ${escapeHtml(addressLabel(a, st.found))}\n${status}`;
    });
    const keyboard = list.map((a) => {
      const n = many ? ` ${a.slot}` : '';
      return [{ text: `✏️ Изменить${n}`, callback_data: `a:new:${a.slot}` }, { text: `🗑 Удалить${n}`, callback_data: `a:del:${a.slot}` }];
    });
    const free = [1, 2].find((s) => !list.some((a) => Number(a.slot) === s));
    if (free && list.length < realDb.MAX_ADDRESSES) keyboard.push([{ text: '➕ Добавить второй адрес', callback_data: `a:new:${free}` }]);
    return {
      text: `📍 <b>${many ? 'Мои адреса' : 'Мой адрес'}</b>\n${blocks.join('\n\n')}`,
      reply_markup: { inline_keyboard: keyboard },
    };
  }

  // Ответы текстом на шагах «город → улица → дом»
  async function addressInput(chatId, draft, text) {
    const provider = PROVIDERS[draft.provider];
    if (!provider?.defaultCity) {
      await db.setDraft(chatId, null);
      return tg.sendMessage(chatId, 'Начни заново: /address');
    }
    const value = text.trim().replace(/\s+/g, ' ');
    const limit = { city: 60, street: 100, house: 20 }[draft.step];
    const again = { city: askCity(provider), street: ASK_STREET, house: ASK_HOUSE }[draft.step];
    if (!limit) {
      await db.setDraft(chatId, null);
      return tg.sendMessage(chatId, 'Начни заново: /address');
    }
    if (!value || value.length > limit) return tg.sendMessage(chatId, `Не понял 🙈 ${again}`);

    if (draft.step === 'city') {
      const city = normalizeCity(value);
      await db.setDraft(chatId, { ...draft, city, step: 'street' });
      return tg.sendMessage(chatId, `<b>${escapeHtml(city)}</b>\n\n${ASK_STREET}`);
    }
    if (draft.step === 'street') {
      await db.setDraft(chatId, { ...draft, street: value, step: 'house' });
      return tg.sendMessage(chatId, ASK_HOUSE);
    }
    await db.saveAddress({ chatId, slot: slotOf(draft.slot), provider: provider.id, city: draft.city, street: draft.street, house: value });
    await db.setDraft(chatId, null);
    const canAdd = (await db.getAddresses(chatId)).length < realDb.MAX_ADDRESSES;
    return tg.sendMessage(
      chatId,
      `✅ Адрес сохранён: ${escapeHtml(provider.short)}, ${escapeHtml(`${draft.city}, ${draft.street}, ${value}`)}\n\n` +
        `Проверю его на сайте ДТЕК при ближайшей проверке (обычно до 15 минут) и напишу, нашёл ли. ${canAdd ? 'Изменить, удалить или добавить второй адрес' : 'Изменить или удалить'}: /address`,
    );
  }

  // ---------- доступ ----------

  async function requestAccess(from, alreadyPending) {
    await tg.sendMessage(from.id, '🔒 Бот закрытый. Я отправил запрос администратору — напишу, когда доступ откроют.\nЕсли у тебя есть ссылка-приглашение, просто открой её.');
    if (alreadyPending) return;
    const who = `${escapeHtml(fullName(from))}${from.username ? ` (@${escapeHtml(from.username)})` : ''}, id ${from.id}`;
    for (const admin of admins) {
      await tg
        .sendMessage(admin, `🙋 Запрос доступа к боту:\n${who}`, {
          reply_markup: { inline_keyboard: [[{ text: '✅ Разрешить', callback_data: `adm:ok:${from.id}` }, { text: '⛔ Отклонить', callback_data: `adm:no:${from.id}` }]] },
        })
        .catch((e) => console.error('admin notify:', e.message));
    }
  }

  async function welcome(chatId) {
    await tg.sendMessage(chatId, `👋 Привет! ${HELP}${isAdmin(chatId) ? ADMIN_HELP : ''}`);
    // Первый запуск (подписок ещё нет): сразу подгруппы ДТЕК — у большинства пользователей он.
    // Другая компания — кнопкой «← Компании». Если подписки уже есть, показываем их и список компаний.
    const hasSubs = (await db.getSubscriptions(chatId)).length > 0;
    const menu = hasSubs ? await providerMenu(chatId) : await groupMenu(chatId, 'dtek');
    await tg.sendMessage(chatId, menu.text, { reply_markup: menu.reply_markup });
  }

  // ---------- обработка ----------

  async function onMessage(msg) {
    const from = msg.from;
    if (!from || msg.chat.type !== 'private') return; // бот работает только в личке
    const chatId = from.id;
    const text = (msg.text || '').trim();
    const [rawCmd, ...args] = text.split(/\s+/);
    const cmd = rawCmd.replace(/@\w+$/, '').toLowerCase();

    let user = await db.getUser(chatId);
    const profile = { chatId, name: fullName(from), username: from.username || null };

    if (isAdmin(chatId) && user?.status !== 'active') {
      user = await db.upsertUser({ ...profile, status: 'active' });
    }

    if (!user || user.status !== 'active') {
      if (user?.status === 'blocked') return tg.sendMessage(chatId, 'Доступ к боту закрыт.');
      const payload = cmd === '/start' ? args[0] : null;
      if (payload && (await db.useInvite(payload))) {
        await db.upsertUser({ ...profile, status: 'active', invitedBy: payload });
        for (const admin of admins) {
          await tg.sendMessage(admin, `➕ По приглашению зашёл ${escapeHtml(fullName(from))}${from.username ? ` (@${escapeHtml(from.username)})` : ''}`).catch(() => {});
        }
        return welcome(chatId);
      }
      const wasPending = user?.status === 'pending';
      await db.upsertUser({ ...profile, status: 'pending' });
      return requestAccess(from, wasPending);
    }

    await db.upsertUser({ ...profile, status: null }); // обновить имя/username

    if (user.draft?.step) {
      if (text && !text.startsWith('/')) return addressInput(chatId, user.draft, text);
      await db.setDraft(chatId, null); // любая команда отменяет ввод адреса
    }

    switch (cmd) {
      case '/start':
        return welcome(chatId);
      case '/groups':
      case '/menu': {
        const m = await providerMenu(chatId);
        return tg.sendMessage(chatId, m.text, { reply_markup: m.reply_markup });
      }
      case '/now': {
        const subs = sortSubs(await db.getSubscriptions(chatId));
        if (!subs.length) return tg.sendMessage(chatId, 'У тебя пока нет подписок. Выбери подгруппу: /groups');
        return sendSchedules(chatId, subs);
      }
      case '/all':
        return sendOverview(chatId);
      case '/stop':
        await db.clearSubscriptions(chatId);
        await db.deleteAddress(chatId);
        await db.setReminders(chatId, []);
        return tg.sendMessage(chatId, 'Готово, подписок, напоминаний и адреса больше нет. Вернуться: /groups');
      case '/remind':
      case '/reminders': {
        const screen = await remindScreen(chatId, userReminders(user));
        return tg.sendMessage(chatId, screen.text, { reply_markup: screen.reply_markup });
      }
      case '/theme': {
        const screen = themeScreen(user.theme);
        return tg.sendMessage(chatId, screen.text, { reply_markup: screen.reply_markup });
      }
      case '/address': {
        const screen = await addressScreen(chatId);
        return tg.sendMessage(chatId, screen.text, { reply_markup: screen.reply_markup });
      }
      case '/cancel':
        return tg.sendMessage(chatId, 'Ок, отменено. Команды: /help');
      case '/help':
        return tg.sendMessage(chatId, HELP + (isAdmin(chatId) ? ADMIN_HELP : ''));
    }

    if (isAdmin(chatId)) {
      if (cmd === '/invite') {
        const uses = Math.min(Math.max(parseInt(args[0], 10) || 1, 1), 100);
        const code = crypto.randomBytes(6).toString('base64url');
        await db.createInvite(code, uses, chatId);
        return tg.sendMessage(chatId, `Ссылка-приглашение (на ${uses} ${plural(uses, 'человека', 'человек', 'человек')}):\nhttps://t.me/${await username()}?start=${code}`);
      }
      if (cmd === '/users') {
        const screen = await usersScreen();
        return tg.sendMessage(chatId, screen.text, { reply_markup: screen.reply_markup });
      }
      if ((cmd === '/allow' || cmd === '/block') && /^\d+$/.test(args[0] || '')) {
        return setAccess(chatId, Number(args[0]), cmd === '/allow');
      }
    }

    return tg.sendMessage(chatId, HELP + (isAdmin(chatId) ? ADMIN_HELP : ''));
  }

  // Список пользователей для админа: под ним кнопки «выгнать» (с подтверждением) и «вернуть»
  const userLabel = (u) => `${u.name || (u.username ? '@' + u.username : u.chat_id)}`.slice(0, 24);
  async function usersScreen() {
    const rows = await db.listUsers();
    const icon = { active: '🟢', pending: '🟡', blocked: '⛔', gone: '⚫' };
    const lines = rows.map((u) => `${icon[u.status] || '•'} ${escapeHtml(u.name || '')}${u.username ? ' @' + escapeHtml(u.username) : ''} · <code>${u.chat_id}</code>${u.subs ? ' · ' + escapeHtml(u.subs) : ''}${u.has_address ? ' · 📍' : ''}`);
    const buttons = rows
      .filter((u) => !isAdmin(Number(u.chat_id)))
      .map((u) =>
        u.status === 'blocked'
          ? { text: `↩️ Вернуть: ${userLabel(u)}`, callback_data: `adm:back:${u.chat_id}` }
          : { text: `🚪 Выгнать: ${userLabel(u)}`, callback_data: `adm:ask:${u.chat_id}` },
      );
    return {
      text: lines.length ? `<b>Пользователи (${rows.length}):</b>\n${lines.join('\n')}` : 'Пользователей пока нет.',
      reply_markup: buttons.length ? { inline_keyboard: buttons.map((b) => [b]) } : undefined,
    };
  }

  // Выгнать: доступ закрыт, подписки, адреса и напоминания удалены. Вернуться можно, только если админ снова откроет доступ.
  async function setAccess(adminId, userId, allow) {
    if (!allow && isAdmin(userId)) return tg.sendMessage(adminId, 'Админа выгнать нельзя.');
    const target = await db.getUser(userId);
    if (!target) await db.upsertUser({ chatId: userId, name: null, username: null, status: allow ? 'active' : 'blocked' });
    else await db.setUserStatus(userId, allow ? 'active' : 'blocked');
    if (!allow) {
      await db.clearSubscriptions(userId);
      await db.deleteAddress(userId);
      await db.setReminders(userId, []);
    }
    if (allow) await welcome(userId).catch((e) => console.error('welcome:', e.message));
    else await tg.sendMessage(userId, 'Доступ к боту закрыт.').catch(() => {});
    return tg.sendMessage(adminId, allow ? `✅ Доступ открыт: ${userId}` : `⛔ Доступ закрыт: ${userId}`);
  }

  async function onCallback(cq) {
    const chatId = cq.from.id;
    const data = cq.data || '';
    const msg = cq.message;

    if (data.startsWith('adm:')) {
      if (!isAdmin(chatId)) return tg.answerCallbackQuery(cq.id);
      const [, action, id] = data.split(':');
      const editUsers = (screen) => tg.editMessageText(chatId, msg.message_id, screen.text, { reply_markup: screen.reply_markup }).catch(() => {});
      if (action === 'ask') {
        const u = await db.getUser(Number(id));
        await tg.answerCallbackQuery(cq.id);
        if (!u) return editUsers(await usersScreen());
        return editUsers({
          text: `🚪 Выгнать <b>${escapeHtml(userLabel(u))}</b> из бота?\n\nПодписки, адреса и напоминания удалятся. Вернуться можно будет, только если ты снова откроешь доступ.`,
          reply_markup: { inline_keyboard: [[{ text: '🚪 Да, выгнать', callback_data: `adm:kick:${id}` }, { text: 'Отмена', callback_data: 'adm:list:0' }]] },
        });
      }
      if (action === 'list') {
        await tg.answerCallbackQuery(cq.id);
        return editUsers(await usersScreen());
      }
      if (action === 'kick' || action === 'back') {
        await tg.answerCallbackQuery(cq.id, action === 'kick' ? 'Выгнан' : 'Доступ открыт');
        await setAccess(chatId, Number(id), action === 'back');
        return editUsers(await usersScreen());
      }
      await tg.answerCallbackQuery(cq.id, action === 'ok' ? 'Доступ открыт' : 'Отклонено');
      await tg.editMessageText(chatId, msg.message_id, `${msg.text}\n\n${action === 'ok' ? '✅ Разрешено' : '⛔ Отклонено'}`).catch(() => {});
      return setAccess(chatId, Number(id), action === 'ok');
    }

    const user = await db.getUser(chatId);
    if (!user || user.status !== 'active') return tg.answerCallbackQuery(cq.id, 'Нет доступа');

    const edit = (screen) => tg.editMessageText(chatId, msg.message_id, screen.text, { reply_markup: screen.reply_markup }).catch(() => {});

    if (data === 'all') {
      await tg.answerCallbackQuery(cq.id);
      return sendOverview(chatId);
    }
    if (data === 'menu') {
      await tg.answerCallbackQuery(cq.id);
      return edit(await providerMenu(chatId));
    }
    if (data === 'done') {
      await tg.answerCallbackQuery(cq.id);
      const subs = sortSubs(await db.getSubscriptions(chatId));
      const text = subs.length
        ? `✅ Готово. Слежу за: ${subs.map((s) => `${escapeHtml(PROVIDERS[s.provider]?.short || s.provider)} ${s.grp}`).join(', ')}.\nНапишу, когда график изменится. Текущий график: /now`
        : 'Подписок нет. Выбрать подгруппу: /groups';
      let tip = '';
      if (subs.length && !userReminders(user).length) tip += '\n\n⏰ Напомнить за 15–60 минут до отключения? /remind';
      if (subs.some((s) => PROVIDERS[s.provider]?.defaultCity) && !(await db.getAddresses(chatId)).length) {
        tip += '\n\n📍 Хочешь знать об аварийных отключениях по своему дому? /address';
      }
      return tg.editMessageText(chatId, msg.message_id, text + tip).catch(() => {});
    }
    if (data.startsWith('r:')) {
      const action = data.slice(2);
      let list = userReminders(user);
      if (action === 'done') {
        await tg.answerCallbackQuery(cq.id);
        return edit({
          text: list.length
            ? `⏰ Напоминания включены: <b>${remindersLabel(list)}</b> до отключения по графику твоих подгрупп.\nИзменить: /remind`
            : '🔕 Напоминания выключены. Включить: /remind',
        });
      }
      if (action === 'off') list = [];
      else if (REMIND_OPTIONS.includes(Number(action))) {
        const m = Number(action);
        list = list.includes(m) ? list.filter((x) => x !== m) : [...list, m].sort((a, b) => a - b);
      } else if (action !== 'menu') return tg.answerCallbackQuery(cq.id);
      if (action !== 'menu') await db.setReminders(chatId, list);
      await tg.answerCallbackQuery(cq.id, action === 'menu' ? undefined : `Напоминания: ${remindersLabel(list)}`);
      return edit(await remindScreen(chatId, list));
    }
    if (data.startsWith('t:')) {
      const theme = data.slice(2);
      if (!THEMES.includes(theme)) return tg.answerCallbackQuery(cq.id);
      await db.setTheme(chatId, theme);
      await tg.answerCallbackQuery(cq.id, theme === 'dark' ? 'Тема: тёмная' : 'Тема: светлая');
      return edit(themeScreen(theme));
    }
    if (data.startsWith('a:')) {
      await tg.answerCallbackQuery(cq.id);
      const [, action, arg1, arg2] = data.split(':');
      if (action === 'new') {
        const slot = slotOf(arg1);
        return edit({ text: `📍 ${slot === 2 ? 'Второй адрес. ' : ''}Выбери компанию:`, reply_markup: { inline_keyboard: providerButtons(slot) } });
      }
      if (action === 'del') {
        await db.deleteAddress(chatId, slotOf(arg1));
        await db.setDraft(chatId, null);
        const left = (await db.getAddresses(chatId)).length;
        return edit({ text: left ? 'Адрес удалён. Остальные адреса: /address' : 'Адрес удалён. Указать снова: /address' });
      }
      if (data === 'a:cancel') {
        await db.setDraft(chatId, null);
        return edit({ text: 'Ввод адреса отменён. Начать снова: /address' });
      }
      if (action === 'p') {
        const provider = PROVIDERS[arg1];
        if (!provider?.defaultCity) return;
        await db.setDraft(chatId, { step: 'city', provider: provider.id, slot: slotOf(arg2) });
        return edit({
          text: `<b>${escapeHtml(provider.title)}</b>\n${askCity(provider)}`,
          reply_markup: { inline_keyboard: [[{ text: provider.defaultCity, callback_data: 'a:city' }], [{ text: 'Отмена', callback_data: 'a:cancel' }]] },
        });
      }
      if (data === 'a:city') {
        const draft = user.draft;
        if (draft?.step !== 'city' || !PROVIDERS[draft.provider]?.defaultCity) return edit({ text: 'Начни заново: /address' });
        const city = PROVIDERS[draft.provider].defaultCity;
        await db.setDraft(chatId, { ...draft, city, step: 'street' });
        return edit({ text: `<b>${escapeHtml(city)}</b>\n\n${ASK_STREET}` });
      }
      return;
    }
    if (data.startsWith('p:')) {
      const providerId = data.slice(2);
      if (!PROVIDERS[providerId]) return tg.answerCallbackQuery(cq.id);
      await tg.answerCallbackQuery(cq.id);
      return edit(await groupMenu(chatId, providerId));
    }
    if (data.startsWith('g:')) {
      const [, providerId, grp] = data.split(':');
      if (!PROVIDERS[providerId] || !isValidGroup(grp)) return tg.answerCallbackQuery(cq.id);
      const added = await db.toggleSubscription(chatId, providerId, grp);
      await tg.answerCallbackQuery(cq.id, added ? `Подписка на ${grp} включена` : `Отписка от ${grp}`);
      await edit(await groupMenu(chatId, providerId));
      if (added) await sendSchedules(chatId, [{ provider: providerId, grp }]);
      return;
    }
    return tg.answerCallbackQuery(cq.id);
  }

  return {
    async handleUpdate(update) {
      if (update.message) return onMessage(update.message);
      if (update.callback_query) return onCallback(update.callback_query);
    },
  };
}

function fullName(from) {
  return [from.first_name, from.last_name].filter(Boolean).join(' ') || from.username || String(from.id);
}

function plural(n, one, few, many) {
  const m10 = n % 10;
  const m100 = n % 100;
  if (m10 === 1 && m100 !== 11) return one;
  if (m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14)) return few;
  return many;
}
