// Проверка графиков (запускается GitHub Actions по расписанию или вручную: node checker/index.js).
// 1) забирает графики ДТЕК Одеса и ДТЕК Дніпро (через браузер) и ЦЕК (обычный запрос) на сегодня и завтра;
// 2) сравнивает с тем, что лежит в Neon;
// 3) подписчикам изменившихся подгрупп отправляет картинку + текст;
// 4) по адресам пользователей (/address) сообщает каждому об аварийных/экстренных отключениях по его дому.
//    Адрес из секретов DTEK_STREET/DTEK_HOUSE один раз переносится в базу как адрес первого админа.
// 5) напоминает за 15–60 минут до отключения тем, кто включил /remind; 6) разовые объявления о новых функциях.
//    Картинка рисуется в теме пользователя (/theme): тёмная по умолчанию или светлая.
import * as realDb from '../lib/db.js';
import { PROVIDERS, GROUPS } from '../lib/providers.js';
import { diffDays, fingerprint, kyivDate, addDays, daysKey } from '../lib/schedule.js';
import { buildCaption, buildOutageText, escapeHtml, addressLabel } from '../lib/message.js';
import { createTelegram } from '../lib/telegram.js';
import { parseAdmins } from '../lib/bot.js';
import { parseOutage, addressKey } from '../lib/sources/dtek-address.js';
import { sendReminders } from '../lib/reminders.js';
import { THEMES, themeOf } from '../lib/render.js';

const env = process.env;

export function readConfig() {
  return {
    admins: [...parseAdmins(env.ADMIN_CHAT_IDS)],
    address:
      env.DTEK_STREET && env.DTEK_HOUSE ? { city: env.DTEK_CITY || 'м. Одеса', street: env.DTEK_STREET, house: env.DTEK_HOUSE } : null,
    failAlertAfter: Number(env.FAIL_ALERT_AFTER || 6),
    // Напоминания, которые наступят в ближайшие N минут, checker ждёт и отправляет точно ко времени (0 — не ждать)
    remindAheadMin: Number(env.REMIND_AHEAD_MIN || 0),
    chromePath: env.CHROME_PATH || undefined,
  };
}

// Зависимости передаются снаружи, чтобы checker можно было прогнать в тесте без сети и базы.
export async function runCheck({ db = realDb, tg, sources, render, config = readConfig(), now = new Date(), log = console, sleep, clock }) {
  await db.migrate();
  const today = kyivDate(now);
  const tomorrow = addDays(today, 1);
  const notifyAdmins = async (text) => {
    for (const a of config.admins) await tg.sendMessage(a, text).catch((e) => log.error('admin:', e.message));
  };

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

  // ---------- 1. Источники ----------
  const results = {};
  for (const providerId of Object.keys(PROVIDERS)) {
    const failKey = `fail:${providerId}`;
    const fail = await db.getMeta(failKey, { count: 0, alerted: false });
    try {
      results[providerId] = await sources[providerId]({ today, tomorrow, addresses: lookups[providerId] || [] });
      if (fail.alerted) await notifyAdmins(`✅ ${PROVIDERS[providerId].short}: данные снова получаются.`);
      if (fail.count) await db.setMeta(failKey, { count: 0, alerted: false });
    } catch (err) {
      fail.count += 1;
      log.error(`${providerId}: ошибка (${fail.count} подряд): ${err.message}`);
      if (fail.count >= config.failAlertAfter && !fail.alerted) {
        await notifyAdmins(`⚠️ ${PROVIDERS[providerId].short}: уже ${fail.count} проверок подряд не удаётся получить график.\n<code>${escapeHtml(err.message).slice(0, 300)}</code>`);
        fail.alerted = true;
      }
      await db.setMeta(failKey, fail);
    }
  }

  // ---------- 2. ЦЕК: страница не такая, как ожидалось ----------
  for (const u of results.cek?.unknown || []) {
    const key = `cek-unknown:${u.date}`;
    if (!(await db.getMeta(key))) {
      await notifyAdmins(`⚠️ ЦЕК: не смог разобрать график на ${u.date} — похоже, страница изменилась. Подписчикам ЦЕК на этот день ничего не отправлено.\n\n<code>${escapeHtml(u.snippet).slice(0, 500)}</code>`);
      await db.setMeta(key, true);
    }
  }

  // ---------- 3. Адреса пользователей: аварийные отключения по дому ----------
  for (const row of addressRows) {
    const found = results[row.provider]?.homes?.[addressKey(row)];
    if (found) await checkAddress({ db, tg, row, found, log }); // источник недоступен — молчим до следующей проверки
  }

  // ---------- 4. Графики и рассылка ----------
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
        const caption = buildCaption(payload);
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
      if (subs.length) await cachePhoto({ db, tg, render, config, log, providerId, provider, grp, days });
      await db.storeDays(providerId, grp, days);
    }
    log.log(`${provider.short}: на сайте обновлено ${result.update || '—'}, дни ${Object.values(result.byGroup)[0]?.map((d) => d.date).join(', ') || '—'}; изменились подгруппы (подписчиков): ${changedGroups.join(' ') || 'нет'}`);
  }
  await db.pruneDays(addDays(today, -2));

  // ---------- 5. Разовые объявления о новых функциях ----------
  await announce({ db, tg, log });

  // ---------- 6. Напоминания перед отключением (/remind) ----------
  // Последний шаг: напоминания на ближайшие remindAheadMin минут checker дожидается и шлёт точно ко времени.
  log.log(`Графики обработаны: источники ${Object.keys(results).join(', ') || 'нет'}, отправлено сообщений: ${sent}.`);
  const { reminders } = await sendReminders({ db, tg, now, log, aheadMin: config.remindAheadMin || 0, sleep, clock }).catch((err) => {
    log.error(`напоминания: ${err.message}`);
    return { reminders: 0 };
  });

  log.log(`Готово: источники ${Object.keys(results).join(', ') || 'нет'}, отправлено сообщений: ${sent}, напоминаний: ${reminders}.`);
  return { sent, reminders, results };
}

// Картинка графика для /now: бот на Vercel без браузера рисовать не может, поэтому шлёт готовую по file_id.
// Чистая картинка (без пометок «новый/изменён» и времени обновления) один раз загружается в Telegram —
// тихим сообщением первому админу, которое сразу удаляется (file_id после удаления остаётся рабочим).
// Перерисовывается, только когда график подгруппы изменился или сменились сутки.
// Готовятся обе темы (/theme), чтобы после переключения темы /now сразу показывал картинку.
async function cachePhoto({ db, tg, render, config, log, providerId, provider, grp, days }) {
  const key = daysKey(days);
  const admin = config.admins[0];
  if (!admin) return;
  for (const theme of THEMES) {
    const metaKey = `photo:${providerId}:${grp}:${theme}`;
    if ((await db.getMeta(metaKey))?.key === key) continue;
    try {
      const png = await render({ provider, group: grp, days, changed: [], update: null, theme });
      const msg = await tg.sendPhoto(admin, png, undefined, { disable_notification: true });
      if (msg?.message_id) await tg.deleteMessage(admin, msg.message_id).catch(() => {});
      const fileId = msg?.photo?.at(-1)?.file_id;
      if (fileId) await db.setMeta(metaKey, { key, fileId });
    } catch (err) {
      log.error(`картинка ${providerId} ${grp} ${theme}: ${err.message}`);
    }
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
    log.error(`address ${chatId}: ${found.error}`);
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
  const { fetchCek } = await import('../lib/sources/cek.js');
  const { renderSchedulePng } = await import('../lib/render.js');
  const config = readConfig();
  let browser;
  const getBrowser = async () => (browser ||= await launchBrowser(config.chromePath));
  try {
    await runCheck({
      config,
      tg: createTelegram(env.TELEGRAM_BOT_TOKEN),
      sources: {
        dtek: async ({ addresses }) => fetchDtek(await getBrowser(), { url: PROVIDERS.dtek.url, addresses }),
        dtek_dnem: async ({ addresses }) => fetchDtek(await getBrowser(), { url: PROVIDERS.dtek_dnem.url, addresses }),
        cek: async ({ today, tomorrow }) => fetchCek([today, tomorrow]),
      },
      render: async (payload) => renderSchedulePng(await getBrowser(), payload),
    });
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    if (browser) await browser.close();
  }
}
