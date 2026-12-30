// Проверка графиков (запускается GitHub Actions по расписанию или вручную: node checker/index.js).
// 1) забирает графики ДТЕК Одеса (через браузер) на сегодня и завтра; сайт не пускает — берёт их из резервного источника;
// 2) сравнивает с тем, что лежит в Neon;
// 3) подписчикам изменившихся подгрупп отправляет картинку + текст;
// 4) по адресам пользователей (/address) сообщает каждому об аварийных/экстренных отключениях по его дому.
//    Адрес из секретов DTEK_STREET/DTEK_HOUSE один раз переносится в базу как адрес первого админа.
// 5) напоминает за 15–60 минут до отключения тем, кто включил /remind; 6) разовые объявления о новых функциях.
//    Картинка рисуется в теме пользователя (/theme): тёмная по умолчанию или светлая.
import { readFileSync } from 'node:fs';
import * as realDb from '../lib/db.js';
import { PROVIDERS, GROUPS, REMOVED_PROVIDERS } from '../lib/providers.js';
import { diffDays, fingerprint, kyivDate, addDays, daysKey } from '../lib/schedule.js';
import { buildCaption, buildOutageText, escapeHtml, addressLabel, emergencyNote, emergencyText, emergencyOverText } from '../lib/message.js';
import { createTelegram } from '../lib/telegram.js';
import { BOT_COMMANDS } from '../lib/commands.js';
import { parseAdmins } from '../lib/bot.js';
import { parseOutage, addressKey } from '../lib/sources/dtek-address.js';
import { sendReminders } from '../lib/reminders.js';
import { THEMES, themeOf, nowImageKey, overviewKey } from '../lib/render.js';

const env = process.env;

// Лог Actions публичный: от Telegram id (любое число от 6 цифр) остаются последние три цифры
export const maskIds = (text) => String(text).replace(/\d{6,}/g, (n) => `…${n.slice(-3)}`);

// Тексты «не найдено» содержат улицу и дом — в лог идёт только причина
const addressProblem = (error) => (/^Адрес не найден/.test(error) ? 'адрес не найден' : /^Улица «/.test(error) ? 'дом не найден' : error.split('\n')[0]);

function maskedLog(log) {
  const wrap = (method) => (...args) => log[method](...args.map(maskIds));
  return { log: wrap('log'), error: wrap('error') };
}

// Поле resend_to ручного запуска (check.yml): id читается из файла события, чтобы не попасть в публичный лог
export function resendTarget(file = env.GITHUB_EVENT_PATH) {
  try {
    return Number(JSON.parse(readFileSync(file, 'utf8')).inputs?.resend_to) || null;
  } catch {
    return null;
  }
}

export function readConfig() {
  return {
    admins: [...parseAdmins(env.ADMIN_CHAT_IDS)],
    address:
      env.DTEK_STREET && env.DTEK_HOUSE ? { city: env.DTEK_CITY || 'м. Одеса', street: env.DTEK_STREET, house: env.DTEK_HOUSE } : null,
    failAlertAfter: Number(env.FAIL_ALERT_AFTER || 6),
    // Подписчикам — после N неудачных проверок подряд (4 × 15 минут ≈ час), чтобы не тревожить из-за короткого сбоя
    userAlertAfter: Number(env.USER_ALERT_AFTER || 4),
    // Нет вестей об экстренных отключениях N проверок подряд (8 × 15 минут = 2 часа) — снять предупреждение
    emergencyKeep: Number(env.EMERGENCY_KEEP || 8),
    // Напоминания, которые наступят в ближайшие N минут, checker ждёт и отправляет точно ко времени (0 — не ждать)
    remindAheadMin: Number(env.REMIND_AHEAD_MIN || 0),
    chromePath: env.CHROME_PATH || undefined,
    resendTo: resendTarget(),
  };
}

// Зависимости передаются снаружи, чтобы checker можно было прогнать в тесте без сети и базы.
export async function runCheck({ db = realDb, tg, sources, backups = {}, render, renderOverview, config = readConfig(), now = new Date(), log: rawLog = console, sleep, clock }) {
  const log = maskedLog(rawLog);
  await db.migrate();
  const today = kyivDate(now);
  const tomorrow = addDays(today, 1);
  const notifyAdmins = async (text) => {
    for (const a of config.admins) await tg.sendMessage(a, text).catch((e) => log.error('admin:', e.message));
  };

  // Меню команд бота: обновляется, когда список в lib/commands.js изменился (без ручного /api/setup)
  const commandsVersion = BOT_COMMANDS.map((c) => `${c.command}:${c.description}`).join('|');
  if (typeof tg.call === 'function' && (await db.getMeta('commands')) !== commandsVersion) {
    try {
      await tg.call('setMyCommands', { commands: BOT_COMMANDS });
      await db.setMeta('commands', commandsVersion);
      log.log('Меню команд бота обновлено');
    } catch (err) {
      log.error('setMyCommands:', err.message);
    }
  }

  // ---------- 0. Адреса пользователей: какие дома искать на сайтах ----------
  await seedEnvAddress({ db, config });
  const addressRows = await db.activeAddresses();
  const lookups = {};
  for (const row of addressRows) {
    if (!PROVIDERS[row.provider]?.defaultCity) continue;
    const key = addressKey(row);
    const list = (lookups[row.provider] ||= []);
    if (!list.some((a) => a.key === key)) list.push({ key, city: row.city, street: row.street, house: row.house });
  }

  // Компании, которые бот больше не отслеживает: их подписки и адреса лежат в базе без дела — только для лога
  // Подписчикам убранной компании — одно сообщение, после чего их подписка на неё удаляется
  // (не дошло из-за сбоя сети — подписка остаётся, повтор при следующей проверке)
  for (const [id, removed] of Object.entries(REMOVED_PROVIDERS)) {
    const groupsOf = new Map(); // chatId → [подгруппы]
    for (const r of await db.activeSubscriptionGroups()) {
      if (r.provider !== id) continue;
      for (const chatId of r.chat_ids.map(Number)) groupsOf.set(chatId, [...(groupsOf.get(chatId) || []), r.grp].sort());
    }
    let told = 0;
    for (const [chatId, grps] of groupsOf) {
      try {
        await tg.sendMessage(chatId, removedProviderText(removed, grps), { reply_markup: { inline_keyboard: [[{ text: Object.keys(PROVIDERS).length === 1 ? 'Выбрать подгруппу' : 'Выбрать компанию', callback_data: 'menu' }]] } });
        told += 1;
      } catch (err) {
        log.error(`removed-provider ${chatId}: ${err.message}`);
        if (!err.userGone) continue;
        await db.setUserStatus(chatId, 'gone');
      }
      await db.deleteProviderSubscriptions(chatId, id);
    }
    if (groupsOf.size) log.log(`${removed.short} больше не отслеживается: сообщено подписчикам ${told} из ${groupsOf.size}`);
  }

  // ---------- 1. Источники ----------
  const results = {};
  const missed = {}; // предупреждения, не дошедшие в прошлую проверку
  for (const id of Object.keys(PROVIDERS)) missed[id] = await db.getMeta(`retry:${id}`, {});
  const emergency = {}; // что известно об экстренных отключениях: active | partial | none | unknown
  for (const providerId of Object.keys(PROVIDERS)) {
    const failKey = `fail:${providerId}`;
    const fail = await db.getMeta(failKey, { count: 0, alerted: false });
    const tryBackup = async () => {
      if (!backups[providerId]) return false;
      try {
        const backup = await backups[providerId]({ now });
        // Свежее того, что бот уже взял с сайта, там ничего нет — иначе прислали бы старый график как «изменение»
        const fresh = backup.at > new Date(fail.since);
        if (fresh) results[providerId] = backup;
        emergency[providerId] = backup.emergency;
        log.log(`${providerId}: резервный источник — ${fresh ? 'график взят' : 'новее ничего нет'}`);
        return true;
      } catch (err) {
        log.error(`${providerId}: ${err.message}`);
        return false;
      }
    };
    try {
      results[providerId] = await sources[providerId]({ today, tomorrow, addresses: lookups[providerId] || [] });
      emergency[providerId] = 'unknown'; // на самом сайте такой пометки нет
      if (fail.alerted) await notifyAdmins(`✅ ${PROVIDERS[providerId].short}: данные снова получаются.`);
      if (fail.usersWarned || fail.backupTold) await notifySubscribers({ db, tg, log, providerId, text: siteBackText(PROVIDERS[providerId], !fail.usersWarned) });
      if (fail.count) await db.setMeta(failKey, { count: 0, alerted: false });
    } catch (err) {
      fail.count += 1;
      fail.since ??= now.toISOString();
      log.error(`${providerId}: ошибка (${fail.count} подряд): ${err.message}`);
      const warnAfter = config.userAlertAfter || Infinity;
      const onBackup = await tryBackup();
      if (onBackup) {
        fail.dark = 0;
        delete fail.darkSince;
        // Сайт закрыт надолго, но графики есть: подписчикам — один раз, откуда они теперь и что не работает
        if (fail.count >= warnAfter && (!fail.backupTold || fail.usersWarned)) {
          await notifySubscribers({ db, tg, log, providerId, text: backupText(PROVIDERS[providerId]) });
          fail.backupTold = true;
          fail.usersWarned = false;
        }
      } else {
        // Графиков нет ниоткуда: считаем отдельно, чтобы разовый сбой резервного источника никого не тревожил
        fail.dark = (fail.dark ?? fail.count - 1) + 1;
        fail.darkSince ??= fail.dark > 1 ? fail.since : now.toISOString();
        if (fail.dark >= warnAfter && !fail.usersWarned) {
          await notifySubscribers({ db, tg, log, providerId, text: siteDownText(PROVIDERS[providerId], fail.darkSince) });
          fail.usersWarned = true;
        }
      }
      if (fail.count >= config.failAlertAfter && !fail.alerted) {
        await notifyAdmins(`⚠️ ${PROVIDERS[providerId].short}: уже ${fail.count} проверок подряд не удаётся получить график с сайта.${onBackup ? ' Графики беру из резервного источника.' : ''}\n<code>${escapeHtml(err.message).slice(0, 300)}</code>`);
        fail.alerted = true;
      }
      await db.setMeta(failKey, fail);
    }
  }

  for (const [providerId, kind] of Object.entries(emergency)) await checkEmergency({ db, tg, log, providerId, kind, config, now });
  for (const [providerId, topics] of Object.entries(missed)) await resendMissed({ db, tg, log, providerId, topics, config });

  // ---------- 2. Адреса пользователей: аварийные отключения по дому ----------
  for (const row of addressRows) {
    const found = results[row.provider]?.homes?.[addressKey(row)];
    if (found) await checkAddress({ db, tg, row, found, log }); // источник недоступен — молчим до следующей проверки
  }

  // ---------- 3. Графики и рассылка ----------
  const subscribers = new Map(
    (await db.activeSubscriptionGroups()).map((r) => [
      `${r.provider}:${r.grp}`,
      r.chat_ids.map((id, i) => ({ chatId: Number(id), theme: themeOf(r.themes?.[i]) })),
    ]),
  );
  let sent = 0;
  for (const [providerId, result] of Object.entries(results)) {
    const provider = PROVIDERS[providerId];
    if (result.update) await db.setMeta(`update:${providerId}`, result.update);
    const warning = emergencyNote(await db.getMeta(`emergency:${providerId}`));
    const changedGroups = []; // для лога: что изменилось на сайте, даже если у подгруппы нет подписчиков
    for (const grp of GROUPS) {
      const days = (result.byGroup[grp] || [])
        .filter((d) => d.date >= today)
        .map((d) => ({ ...d, fingerprint: fingerprint(d.slots) }));
      if (!days.length) continue;
      const saved = Object.fromEntries((await db.getStoredDays(providerId, grp, today)).map((r) => [r.day, r.fingerprint]));
      const changed = diffDays(days, saved, provider);
      const subs = subscribers.get(`${providerId}:${grp}`) || [];
      if (changed.length) changedGroups.push(`${grp}(${subs.length})`);

      if (changed.length && subs.length) {
        const payload = { provider, group: grp, days, changed, update: result.update };
        const caption = buildCaption(payload) + warning;
        const photos = {}; // картинка в каждой нужной теме рисуется один раз
        for (const { chatId, theme } of subs) {
          try {
            photos[theme] ??= await render({ ...payload, theme });
            const msg = await tg.sendPhoto(chatId, photos[theme], caption);
            if (typeof photos[theme] !== 'string' && msg?.photo?.length) photos[theme] = msg.photo[msg.photo.length - 1].file_id; // дальше без повторной загрузки
            sent++;
          } catch (err) {
            log.error(`send ${chatId}: ${err.message}`);
            if (err.userGone) await db.setUserStatus(chatId, 'gone');
          }
        }
        log.log(`${provider.short} ${grp}: изменились ${changed.map((d) => d.date).join(', ')} → ${subs.length} подписчикам`);
      }
      if (subs.length) await cachePhoto({ db, render, log, providerId, provider, grp, days });
      await db.storeDays(providerId, grp, days);
    }
    log.log(`${provider.short}: на сайте обновлено ${result.update || '—'}, дни ${Object.values(result.byGroup)[0]?.map((d) => d.date).join(', ') || '—'}; изменились подгруппы (подписчиков): ${changedGroups.join(' ') || 'нет'}`);
  }
  await db.pruneDays(addDays(today, -2));
  await cacheOverviews({ db, renderOverview, log, results, today });
  await db.pruneImages(3);

  // ---------- 4. Разовые объявления о новых функциях ----------
  await announce({ db, tg, log });

  // ---------- 5. Напоминания перед отключением (/remind) ----------
  // Последний шаг: напоминания на ближайшие remindAheadMin минут checker дожидается и шлёт точно ко времени.
  log.log(`Графики обработаны: источники ${Object.keys(results).join(', ') || 'нет'}, отправлено сообщений: ${sent}.`);
  const { reminders } = await sendReminders({ db, tg, now, log, aheadMin: config.remindAheadMin || 0, sleep, clock }).catch((err) => {
    log.error(`напоминания: ${err.message}`);
    return { reminders: 0 };
  });

  log.log(`Готово: источники ${Object.keys(results).join(', ') || 'нет'}, отправлено сообщений: ${sent}, напоминаний: ${reminders}.`);
  return { sent, reminders, results };
}

// Картинка графика для /now: бот на Vercel без браузера рисовать не может, поэтому checker рисует её заранее
// и кладёт в базу (таблица images), а бот при первом показе загружает её в Telegram и запоминает file_id.
// Чистая картинка (без пометок «новый/изменён» и времени обновления), в обеих темах (/theme).
// Перерисовывается, только когда график подгруппы изменился или сменились сутки.
async function cachePhoto({ db, render, log, providerId, provider, grp, days }) {
  const version = daysKey(days);
  for (const theme of THEMES) {
    const key = nowImageKey(providerId, grp, theme);
    if ((await db.getImageInfo(key))?.version === version) continue;
    try {
      await db.saveImage(key, version, await render({ provider, group: grp, days, changed: [], update: null, theme }));
    } catch (err) {
      log.error(`картинка ${providerId} ${grp} ${theme}: ${err.message}`);
    }
  }
}

// «Все графики»: сводка всех подгрупп компании за день (сегодня и завтра, если график уже есть).
// Рисуется без подсветки (для всех) и с подсветкой подгрупп каждого пользователя; перерисовывается,
// только когда изменился график хотя бы одной подгруппы за этот день.
async function cacheOverviews({ db, renderOverview, log, results, today }) {
  if (!renderOverview) return;
  const combos = await db.overviewCombos();
  for (const [providerId, result] of Object.entries(results)) {
    const provider = PROVIDERS[providerId];
    const dates = [...new Set(Object.values(result.byGroup).flat().map((d) => d.date))].filter((d) => d >= today).sort();
    // Без подсветки — для компаний с подписчиками и для ДТЕК Одеса (её показываем тем, у кого подписок нет)
    const own = combos.filter((c) => c.provider === providerId);
    const variants = new Set(own.length || providerId === 'dtek' ? THEMES.map((t) => `${t}|`) : []);
    for (const c of own) variants.add(`${themeOf(c.theme)}|${c.mine}`);
    for (const date of dates) {
      const byGroup = {};
      for (const grp of GROUPS) {
        const day = (result.byGroup[grp] || []).find((d) => d.date === date);
        if (day) byGroup[grp] = day.slots;
      }
      if (!Object.keys(byGroup).length) continue;
      const version = Object.entries(byGroup).map(([g, s]) => `${g}:${fingerprint(s)}`).join('|');
      for (const v of variants) {
        const [theme, mine] = v.split('|');
        const key = overviewKey(providerId, date, theme, mine);
        if ((await db.getImageInfo(key))?.version === version) continue;
        try {
          // Время обновления сайта — в подписи у бота (оно меняется чаще, чем сам график)
          const png = await renderOverview({ provider, date, byGroup, update: null, mine: mine ? mine.split(',') : [], theme });
          await db.saveImage(key, version, png);
        } catch (err) {
          log.error(`сводка ${providerId} ${date} ${theme}: ${err.message}`);
        }
      }
    }
  }
}

export function removedProviderText(removed, grps) {
  const which = grps.length > 1 ? `по твоим подгруппам ${grps.join(', ')}` : `по твоей подгруппе ${grps[0]}`;
  return (
    `ℹ️ <b>${escapeHtml(removed.short)} больше не отслеживается</b>\n\n` +
    `Бот перестал проверять графики ${escapeHtml(removed.title)}, поэтому обновления ${which} больше не придут.\n\n` +
    nowAvailableText()
  );
}

function nowAvailableText() {
  const list = Object.values(PROVIDERS);
  if (list.length === 1) return `Сейчас бот следит только за графиками ${escapeHtml(list[0].title)}. Если тебе подходит эта компания, выбери подгруппу в /groups.`;
  return `Если нужен другой регион, выбери компанию в /groups: сейчас доступны ${list.map((p) => escapeHtml(p.short)).join(', ')}.`;
}

// ---------- сайт компании не отвечает: предупреждение подписчикам ----------
const kyivClock = (iso) => new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));

export function siteDownText(provider, since) {
  return (
    `⚠️ <b>Сайт ${escapeHtml(provider.short)} недоступен</b>\n\n` +
    `С ${kyivClock(since)} сайт не отвечает, поэтому обновления графика временно не поступают. ` +
    'Последний известный график — в /now.\n\n' +
    'Как только сайт снова станет доступен, я проверю график и сообщу об изменениях.'
  );
}
export function backupText(provider) {
  return (
    `ℹ️ <b>Графики временно идут из резервного источника</b>\n\n` +
    `Сайт ${escapeHtml(provider.short)} сейчас закрыт для бота. Графики и их изменения будут приходить как обычно, но возможна задержка.\n\n` +
    'Аварийные отключения по адресу (/address) временно не отслеживаются: эти данные есть только на сайте ДТЕК. Когда доступ вернётся, бот сообщит.'
  );
}
// afterBackup — графики всё это время шли из резервного источника
export function siteBackText(provider, afterBackup = false) {
  if (afterBackup) return `✅ <b>Сайт ${escapeHtml(provider.short)} снова доступен</b>\n\nГрафики снова поступают напрямую с сайта, аварийные отключения по адресу снова отслеживаются.`;
  return `✅ <b>Сайт ${escapeHtml(provider.short)} снова доступен</b>\n\nПроверка графиков возобновлена. Если график изменился, пришлю его отдельным сообщением.`;
}

// Экстренные отключения по области: одно сообщение, когда начались, и одно, когда закончились.
// «unknown» не отмена: канал ДТЕК мог просто не прочитаться, поэтому предупреждение держится ещё emergencyKeep проверок.
async function checkEmergency({ db, tg, log, providerId, kind, config, now }) {
  const key = `emergency:${providerId}`;
  const state = await db.getMeta(key);
  const notify = (text) => notifySubscribers({ db, tg, log, providerId, text, topic: 'emergency' });
  if (kind === 'active' || kind === 'partial') {
    if (state?.kind === kind && !state.unknown) return;
    if (!state?.kind) await notify(emergencyText(PROVIDERS[providerId], kind));
    await db.setMeta(key, { kind, since: state?.since || now.toISOString(), unknown: 0 });
  } else if (state?.kind) {
    const unknown = kind === 'none' ? 0 : (state.unknown || 0) + 1;
    if (kind !== 'none' && unknown < (config.emergencyKeep ?? 8)) return db.setMeta(key, { ...state, unknown });
    await notify(emergencyOverText(kind === 'none'));
    await db.setMeta(key, {});
  }
}

const TOPICS = { site: 'о состоянии сайта', emergency: 'об экстренных отключениях' };
const RESEND_MS = 3 * 3600_000; // дольше не повторяем: предупреждение уже неактуально

async function subscriberIds(db, providerId) {
  return new Set((await db.activeSubscriptionGroups()).filter((r) => r.provider === providerId).flatMap((r) => r.chat_ids.map(Number)));
}

// Возвращает тех, кому не дошло из-за сбоя сети.
async function sendToAll({ db, tg, log, ids, text }) {
  const failed = [];
  for (const chatId of ids) {
    try {
      await tg.sendMessage(chatId, text);
    } catch (err) {
      log.error(`предупреждение ${chatId}: ${err.message}`);
      if (err.userGone) await db.setUserStatus(chatId, 'gone');
      else failed.push(chatId);
    }
  }
  return failed;
}

// Новое предупреждение заменяет недосланное по той же теме: после «отменены» незачем досылать «начались»
async function saveMissed(db, providerId, topic, entry) {
  const { [topic]: old, ...rest } = await db.getMeta(`retry:${providerId}`, {});
  if (old || entry) await db.setMeta(`retry:${providerId}`, entry ? { ...rest, [topic]: entry } : rest);
}

async function notifySubscribers({ db, tg, log, providerId, text, topic = 'site' }) {
  const ids = await subscriberIds(db, providerId);
  const failed = await sendToAll({ db, tg, log, ids, text });
  await saveMissed(db, providerId, topic, failed.length ? { text, ids: failed, at: new Date().toISOString() } : null);
  log.log(`${PROVIDERS[providerId].short}: подписчикам ${TOPICS[topic]} — ${ids.size - failed.length} из ${ids.size}`);
}

// Досылает то, что не дошло в прошлую проверку, и действующее предупреждение — тому, кого указали при ручном запуске.
async function resendMissed({ db, tg, log, providerId, topics, config }) {
  const queue = Object.entries(topics);
  const state = config.resendTo && (await db.getMeta(`emergency:${providerId}`));
  if (state?.kind) queue.push(['emergency', { text: emergencyText(PROVIDERS[providerId], state.kind), ids: [config.resendTo], manual: true }]);
  if (!queue.length) return;
  const subscribers = await subscriberIds(db, providerId);
  for (const [topic, entry] of queue) {
    if (!entry.manual) {
      // В этой проверке по теме уже ушло новое сообщение
      if ((await db.getMeta(`retry:${providerId}`, {}))[topic]?.at !== entry.at) continue;
      if (Date.now() - new Date(entry.at) > RESEND_MS) {
        await saveMissed(db, providerId, topic, null);
        continue;
      }
    }
    const ids = entry.ids.filter((id) => subscribers.has(Number(id)));
    const failed = await sendToAll({ db, tg, log, ids, text: entry.text });
    if (!entry.manual) await saveMissed(db, providerId, topic, failed.length ? { ...entry, ids: failed } : null);
    log.log(`${PROVIDERS[providerId].short}: дослано ${TOPICS[topic]} — ${ids.length - failed.length} из ${ids.length}`);
  }
}

// Каждое объявление уходит всем активным пользователям один раз (отметка в meta ставится до рассылки,
// поэтому при сбое посреди рассылки повторов не будет).
const ANNOUNCEMENTS = [
  {
    id: 'reminders',
    text:
      '🆕 <b>Новое в боте: напоминание перед отключением</b>\n\n' +
      'Могу написать за <b>15, 30, 45 или 60 минут</b> до отключения света по графику твоих подгрупп — ' +
      'чтобы успеть зарядить телефон, доделать дела и выключить технику.\n\n' +
      'Это по желанию: включить, выбрать время (можно несколько) или выключить — кнопкой ниже или командой /remind.',
    reply_markup: { inline_keyboard: [[{ text: '⏰ Настроить напоминания', callback_data: 'r:menu' }]] },
  },
  {
    id: 'dark-theme',
    text:
      '🆕 <b>Новое в боте: тёмная тема графиков</b>\n\n' +
      'Картинки с графиком теперь в тёмных тонах — легче смотреть вечером и ночью. ' +
      'Цвета не изменились: 🟩 зелёный — свет есть, 🟥 красный — отключение.\n\n' +
      'Больше нравилась светлая? Переключить можно в любой момент — кнопкой ниже или командой /theme.',
    reply_markup: {
      inline_keyboard: [[
        { text: '🌙 Оставить тёмную', callback_data: 't:dark' },
        { text: '☀️ Светлая', callback_data: 't:light' },
      ]],
    },
  },
  {
    id: 'apt-failure-2026-12-10',
    text:
      '🛠 <b>Небольшое обновление бота</b>\n\n' +
      'Сегодня около 13:00 одна проверка графиков не прошла из-за сбоя на сервере, где работает бот. ' +
      'В 13:15 всё уже снова работало, ни одно изменение графиков не потерялось.\n\n' +
      'Бот доработан, чтобы такие сбои больше не мешали проверкам. Извините за неудобства! 🙏',
  },
  {
    id: 'all-schedules-and-site-status',
    text:
      '🆕 <b>Обновление бота</b>\n\n' +
      '📊 <b>Все графики</b>: все подгруппы одной картинкой, на сегодня и на завтра. Твоя подгруппа подсвечена. ' +
      'Открыть можно кнопкой под /now или командой /all.\n\n' +
      '⚠️ <b>Если сайт ДТЕК или ЦЕК недоступен</b>, бот сообщит об этом, а когда сайт снова заработает, напишет ещё раз. ' +
      'Пока сайт недоступен, в /now будет пометка, что график может быть неактуальным.',
    reply_markup: { inline_keyboard: [[{ text: '📊 Все графики', callback_data: 'all' }]] },
  },
];

async function announce({ db, tg, log }) {
  for (const a of ANNOUNCEMENTS) {
    const key = `announce:${a.id}`;
    const meta = await db.getMeta(key);
    if (meta && !meta.retry?.length) continue;
    // Кому не дошло из-за сбоя сети — повторяем один раз при следующей проверке
    const ids = meta ? meta.retry.map(Number) : await db.activeUserIds();
    const record = meta || { at: new Date().toISOString(), users: ids.length };
    await db.setMeta(key, { ...record, retry: [] });
    let ok = 0;
    const failed = [];
    for (const chatId of ids) {
      try {
        await tg.sendMessage(chatId, a.text, { reply_markup: a.reply_markup });
        ok++;
      } catch (err) {
        log.error(`announce ${chatId}: ${err.message}`);
        if (err.userGone) await db.setUserStatus(chatId, 'gone');
        else if (!meta) failed.push(chatId);
      }
    }
    if (failed.length) await db.setMeta(key, { ...record, retry: failed });
    log.log(`Объявление «${a.id}»${meta ? ' (повтор)' : ''}: отправлено ${ok} из ${ids.length}.`);
  }
}

// Старый адрес из переменных DTEK_* становится адресом первого админа в базе — один раз.
// Дальше админ меняет его через /address, как все.
async function seedEnvAddress({ db, config }) {
  if (!config.address || (await db.getMeta('env-address-seeded'))) return;
  const admin = config.admins[0];
  if (!admin || !(await db.getUser(admin))) return; // админ ещё не писал боту — попробуем при следующей проверке
  if (!(await db.getAddresses(admin)).length) {
    const { city, street, house } = config.address;
    const legacy = await db.getMeta(`address:${city}|${street}|${house}`, {});
    await db.saveAddress({ chatId: admin, provider: 'dtek', city, street, house, state: legacy || {} });
  }
  await db.setMeta('env-address-seeded', true);
}

async function checkAddress({ db, tg, row, found, log }) {
  const state = { announced: false, errorSent: false, outage: null, ...(row.state || {}) };
  const chatId = Number(row.chat_id);
  const send = async (text) => {
    try {
      await tg.sendMessage(chatId, text);
    } catch (err) {
      log.error(`address ${chatId}: ${err.message}`);
      if (err.userGone) await db.setUserStatus(chatId, 'gone');
    }
  };

  if (found.home) {
    const home = found.home;
    const outage = parseOutage(home.info);
    const queue = (outage.queues[0] || '').replace(/^GPV/, '');
    if (!state.announced) {
      await send(
        `📍 <b>Адрес найден на сайте ДТЕК</b>
${escapeHtml(addressLabel(row, home))}
` +
          `Подгруппа: <b>${escapeHtml(queue || '—')}</b>${queue ? ' (график подгруппы — /groups)' : ''}
` +
          'Буду писать об аварийных и экстренных отключениях по этому дому.',
      );
      state.announced = true;
    }
    const prev = state.outage;
    const relevant = outage.active && !outage.bySchedule;
    const wasRelevant = prev?.active && !prev.bySchedule;
    if ((relevant && prev?.fingerprint !== outage.fingerprint) || (!outage.active && wasRelevant)) {
      await send(buildOutageText({ address: row, home, outage, previous: prev }));
    }
    state.outage = outage;
    state.found = { street: home.street, house: home.house, queue: queue || null };
    state.error = null;
    state.errorSent = false;
  } else if (found.error) {
    log.error(`address ${chatId}: ${addressProblem(found.error)}`);
    // Дом уже находили — это сбой сайта, а не ошибка в адресе: не тревожим человека
    if (!state.found) {
      state.error = found.error;
      if (!state.errorSent) {
        await send(`⚠️ <b>Не нашёл адрес на сайте ДТЕК</b>
${escapeHtml(found.error)}

Проверь написание и укажи адрес заново: /address`);
        state.errorSent = true;
      }
    }
  }
  await db.setAddressState(chatId, state, row.slot || 1);
}

// ---------- запуск из командной строки ----------
if (import.meta.url === `file://${process.argv[1]}`) {
  const { launchBrowser, fetchDtek } = await import('../lib/sources/dtek.js');
  const { fetchDtekBackup } = await import('../lib/sources/dtek-backup.js');
  const { renderSchedulePng, renderOverviewPng } = await import('../lib/render.js');
  const config = readConfig();
  let browser;
  const getBrowser = async () => (browser ||= await launchBrowser(config.chromePath));
  try {
    await runCheck({
      config,
      tg: createTelegram(env.TELEGRAM_BOT_TOKEN),
      sources: {
        dtek: async ({ addresses }) => fetchDtek(await getBrowser(), { url: PROVIDERS.dtek.url, addresses }),
      },
      backups: { dtek: fetchDtekBackup },
      render: async (payload) => renderSchedulePng(await getBrowser(), payload),
      renderOverview: async (payload) => renderOverviewPng(await getBrowser(), payload),
    });
  } catch (err) {
    // Только стек: в остальных полях ошибки базы бывают данные пользователей
    console.error(maskIds([err?.stack || err, err?.cause?.stack].filter(Boolean).join('\nПричина: ')));
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
  }
}
