// Проверка графиков (запускается GitHub Actions по расписанию или вручную: node checker/index.js).
// 1) забирает графики ДТЕК Одеса и ДТЕК Дніпро (через браузер) и ЦЕК (обычный запрос) на сегодня и завтра;
// 2) сравнивает с тем, что лежит в Neon;
// 3) подписчикам изменившихся подгрупп отправляет картинку + текст;
// 4) если задан адрес админа — сообщает ему об аварийных/экстренных отключениях по этому дому.
import * as realDb from '../lib/db.js';
import { PROVIDERS, GROUPS } from '../lib/providers.js';
import { diffDays, fingerprint, kyivDate, addDays } from '../lib/schedule.js';
import { buildCaption, buildOutageText, escapeHtml, addressLabel } from '../lib/message.js';
import { createTelegram } from '../lib/telegram.js';
import { parseAdmins } from '../lib/bot.js';
import { parseOutage } from '../lib/sources/dtek-address.js';

const env = process.env;

export function readConfig() {
  return {
    admins: [...parseAdmins(env.ADMIN_CHAT_IDS)],
    address:
      env.DTEK_STREET && env.DTEK_HOUSE ? { city: env.DTEK_CITY || 'м. Одеса', street: env.DTEK_STREET, house: env.DTEK_HOUSE } : null,
    failAlertAfter: Number(env.FAIL_ALERT_AFTER || 6),
    chromePath: env.CHROME_PATH || undefined,
  };
}

// Зависимости передаются снаружи, чтобы checker можно было прогнать в тесте без сети и базы.
export async function runCheck({ db = realDb, tg, sources, render, config = readConfig(), now = new Date(), log = console }) {
  await db.migrate();
  const today = kyivDate(now);
  const tomorrow = addDays(today, 1);
  const notifyAdmins = async (text) => {
    for (const a of config.admins) await tg.sendMessage(a, text).catch((e) => log.error('admin:', e.message));
  };

  // ---------- 1. Источники ----------
  const results = {};
  for (const providerId of Object.keys(PROVIDERS)) {
    const failKey = `fail:${providerId}`;
    const fail = await db.getMeta(failKey, { count: 0, alerted: false });
    try {
      results[providerId] = await sources[providerId]({ today, tomorrow, address: config.address });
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

  // ---------- 3. Адрес админа (ДТЕК) ----------
  if (config.address && results.dtek) {
    await checkAddress({ db, config, dtek: results.dtek, notifyAdmins, log });
  }

  // ---------- 4. Графики и рассылка ----------
  const subscribers = new Map(
    (await db.activeSubscriptionGroups()).map((r) => [`${r.provider}:${r.grp}`, r.chat_ids.map(Number)]),
  );
  let sent = 0;
  for (const [providerId, result] of Object.entries(results)) {
    const provider = PROVIDERS[providerId];
    if (result.update) await db.setMeta(`update:${providerId}`, result.update);
    for (const grp of GROUPS) {
      const days = (result.byGroup[grp] || [])
        .filter((d) => d.date >= today)
        .map((d) => ({ ...d, fingerprint: fingerprint(d.slots) }));
      if (!days.length) continue;
      const saved = Object.fromEntries((await db.getStoredDays(providerId, grp, today)).map((r) => [r.day, r.fingerprint]));
      const changed = diffDays(days, saved, provider);
      const chatIds = subscribers.get(`${providerId}:${grp}`) || [];

      if (changed.length && chatIds.length) {
        const payload = { provider, group: grp, days, changed, update: result.update };
        const caption = buildCaption(payload);
        let photo = await render(payload);
        for (const chatId of chatIds) {
          try {
            const msg = await tg.sendPhoto(chatId, photo, caption);
            if (typeof photo !== 'string' && msg?.photo?.length) photo = msg.photo[msg.photo.length - 1].file_id; // дальше без повторной загрузки
            sent++;
          } catch (err) {
            log.error(`send ${chatId}: ${err.message}`);
            if (err.userGone) await db.setUserStatus(chatId, 'gone');
          }
        }
        log.log(`${provider.short} ${grp}: изменились ${changed.map((d) => d.date).join(', ')} → ${chatIds.length} подписчикам`);
      }
      await db.storeDays(providerId, grp, days);
    }
  }
  await db.pruneDays(addDays(today, -2));
  log.log(`Готово: источники ${Object.keys(results).join(', ') || 'нет'}, отправлено сообщений: ${sent}.`);
  return { sent, results };
}

async function checkAddress({ db, config, dtek, notifyAdmins, log }) {
  const key = `address:${config.address.city}|${config.address.street}|${config.address.house}`;
  const state = await db.getMeta(key, { announced: false, errorSent: false, outage: null });
  if (dtek.home) {
    const outage = parseOutage(dtek.home.info);
    if (!state.announced) {
      await notifyAdmins(
        `📍 <b>Адрес найден на сайте ДТЕК</b>\n${escapeHtml(addressLabel(config.address, dtek.home))}\n` +
          `Подгруппа: <b>${escapeHtml((outage.queues[0] || '—').replace(/^GPV/, ''))}</b>\nБуду писать об аварийных и экстренных отключениях по этому дому.`,
      );
      state.announced = true;
    }
    const prev = state.outage;
    const relevant = outage.active && !outage.bySchedule;
    const wasRelevant = prev?.active && !prev.bySchedule;
    if ((relevant && prev?.fingerprint !== outage.fingerprint) || (!outage.active && wasRelevant)) {
      await notifyAdmins(buildOutageText({ address: config.address, home: dtek.home, outage, previous: prev }));
    }
    state.outage = outage;
    state.errorSent = false;
  } else if (dtek.homeError) {
    log.error(dtek.homeError);
    if (!state.errorSent) {
      await notifyAdmins(`⚠️ Не нашёл адрес на сайте ДТЕК.\n${escapeHtml(dtek.homeError)}`);
      state.errorSent = true;
    }
  }
  await db.setMeta(key, state);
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
        dtek: async ({ address }) => fetchDtek(await getBrowser(), { url: PROVIDERS.dtek.url, address }),
        dtek_dnem: async () => fetchDtek(await getBrowser(), { url: PROVIDERS.dtek_dnem.url }),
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
