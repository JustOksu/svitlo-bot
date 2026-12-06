// Логика Telegram-бота: доступ по приглашению, выбор компании и подгрупп, /now, админ-команды.
// Не зависит от Vercel — в api/telegram.js только приём webhook'а, поэтому логику легко проверить тестами.
import crypto from 'node:crypto';
import * as realDb from './db.js';
import { PROVIDERS, GROUPS, isValidGroup } from './providers.js';
import { buildScheduleText, escapeHtml } from './message.js';
import { kyivDate } from './schedule.js';

const ORDER = Object.keys(PROVIDERS);
// Подписки в порядке компаний из providers.js (ДТЕК первым), внутри — по номеру подгруппы
const sortSubs = (subs) => [...subs].sort((a, b) => ORDER.indexOf(a.provider) - ORDER.indexOf(b.provider) || a.grp.localeCompare(b.grp));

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
    rows.push([{ text: '← Компании', callback_data: 'menu' }, { text: 'Готово', callback_data: 'done' }]);
    return {
      text: `<b>${escapeHtml(provider.title)}</b>\nНажми на подгруппу, чтобы подписаться или отписаться. Можно выбрать несколько.\n\n<i>${escapeHtml(provider.hint || '')}</i>`,
      reply_markup: { inline_keyboard: rows },
    };
  }

  async function scheduleText(providerId, grp) {
    const today = kyivDate();
    const stored = await db.getStoredDays(providerId, grp, today);
    const days = stored.map((r) => ({ date: r.day, slots: r.fingerprint.split('').map(Number) }));
    const update = await db.getMeta(`update:${providerId}`);
    return buildScheduleText({ provider: PROVIDERS[providerId], group: grp, days, update });
  }

  const HELP =
    'Я присылаю уведомление, когда меняется график отключений твоей подгруппы или появляется график на завтра.\n\n' +
    '/groups — выбрать компанию и подгруппы\n/now — текущий график\n/stop — отписаться от всего';

  const ADMIN_HELP =
    '\n\n<b>Админ:</b>\n/invite [N] — ссылка-приглашение на N человек (по умолчанию 1)\n/users — список пользователей\n' +
    '/allow ID — открыть доступ\n/block ID — закрыть доступ';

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
        const parts = [];
        for (const s of subs) parts.push(await scheduleText(s.provider, s.grp));
        return tg.sendMessage(chatId, parts.join('\n\n'));
      }
      case '/stop':
        await db.clearSubscriptions(chatId);
        return tg.sendMessage(chatId, 'Готово, подписок больше нет. Вернуться: /groups');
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
        const rows = await db.listUsers();
        const icon = { active: '🟢', pending: '🟡', blocked: '⛔', gone: '⚫' };
        const lines = rows.map((u) => `${icon[u.status] || '•'} ${escapeHtml(u.name || '')}${u.username ? ' @' + escapeHtml(u.username) : ''} · <code>${u.chat_id}</code>${u.subs ? ' · ' + escapeHtml(u.subs) : ''}`);
        return tg.sendMessage(chatId, lines.length ? `<b>Пользователи (${rows.length}):</b>\n${lines.join('\n')}` : 'Пользователей пока нет.');
      }
      if ((cmd === '/allow' || cmd === '/block') && /^\d+$/.test(args[0] || '')) {
        return setAccess(chatId, Number(args[0]), cmd === '/allow');
      }
    }

    return tg.sendMessage(chatId, HELP + (isAdmin(chatId) ? ADMIN_HELP : ''));
  }

  async function setAccess(adminId, userId, allow) {
    const target = await db.getUser(userId);
    if (!target) await db.upsertUser({ chatId: userId, name: null, username: null, status: allow ? 'active' : 'blocked' });
    else await db.setUserStatus(userId, allow ? 'active' : 'blocked');
    if (!allow) await db.clearSubscriptions(userId);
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
      await tg.answerCallbackQuery(cq.id, action === 'ok' ? 'Доступ открыт' : 'Отклонено');
      await tg.editMessageText(chatId, msg.message_id, `${msg.text}\n\n${action === 'ok' ? '✅ Разрешено' : '⛔ Отклонено'}`).catch(() => {});
      return setAccess(chatId, Number(id), action === 'ok');
    }

    const user = await db.getUser(chatId);
    if (!user || user.status !== 'active') return tg.answerCallbackQuery(cq.id, 'Нет доступа');

    const edit = (screen) => tg.editMessageText(chatId, msg.message_id, screen.text, { reply_markup: screen.reply_markup }).catch(() => {});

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
      return tg.editMessageText(chatId, msg.message_id, text).catch(() => {});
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
      if (added) await tg.sendMessage(chatId, await scheduleText(providerId, grp));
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
