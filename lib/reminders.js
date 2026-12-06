// Напоминания перед отключением по графику: за 15, 30, 45 или 60 минут (по выбору пользователя, /remind).
// Работает только с сохранённым в базе графиком — браузер не нужен. Вызывается из checker'а и из /api/remind.
import * as realDb from './db.js';
import { PROVIDERS } from './providers.js';
import { OFF, kyivDate, addDays, kyivTime, slotTime } from './schedule.js';
import { escapeHtml } from './message.js';

export const REMIND_OPTIONS = [15, 30, 45, 60];

// Отключения (🔴) по сохранённым дням, начиная с fromDay: [{ key, start: Date, from, to }].
// Дни склеиваются в одну ленту, поэтому отключение «23:00–02:00» — одно, а не два.
export function outageStarts(stored, fromDay, nDays = 3) {
  const byDay = Object.fromEntries(stored.map((r) => [r.day, r.fingerprint]));
  const line = [];
  for (let k = 0; k < nDays; k++) {
    const day = addDays(fromDay, k);
    const fp = byDay[day];
    for (let s = 0; s < 48; s++) line.push({ day, s, v: fp ? Number(fp[s]) : null });
  }
  const out = [];
  // С 1-го слота: у самого первого нет предыдущего, а это всё равно вчерашний день
  for (let i = 1; i < line.length; i++) {
    if (line[i].v !== OFF || line[i - 1].v === OFF) continue;
    let j = i;
    while (j < line.length && line[j].v === OFF) j++;
    const { day, s } = line[i];
    const from = slotTime(s);
    out.push({ key: `${day}T${from}`, start: kyivTime(day, s * 30), from, to: slotTime(j % 48) });
    i = j - 1;
  }
  return out;
}

export function reminderText({ provider, group, outage, minutes }) {
  return (
    `⏰ <b>Через ${minutes} мин отключение света</b>\n` +
    `${escapeHtml(provider.short)}, подгруппа <b>${escapeHtml(group)}</b>: 🔴 ${outage.from}–${outage.to}\n\n` +
    '<i>Настроить напоминания: /remind</i>'
  );
}

export const remindersLabel = (list) =>
  list.length ? `за ${[...list].sort((a, b) => a - b).join(', ')} мин` : 'выключены';

export async function sendReminders({ db = realDb, tg, now = new Date(), log = console }) {
  const rows = await db.reminderTargets();
  let sent = 0;
  if (rows.length) {
    const fromDay = addDays(kyivDate(now), -1);
    const outages = new Map(); // "dtek:6.2" → отключения подгруппы
    for (const row of rows) {
      const provider = PROVIDERS[row.provider];
      const leads = (Array.isArray(row.reminders) ? row.reminders : []).map(Number).filter((n) => REMIND_OPTIONS.includes(n));
      if (!provider || !leads.length) continue;
      const groupKey = `${row.provider}:${row.grp}`;
      if (!outages.has(groupKey)) outages.set(groupKey, outageStarts(await db.getStoredDays(row.provider, row.grp, fromDay), fromDay));
      const chatId = Number(row.chat_id);
      for (const outage of outages.get(groupKey)) {
        const left = (outage.start - now) / 60000;
        if (left <= 0) continue; // уже началось
        // Все выбранные интервалы, в которые уже попали. Проверка могла запоздать —
        // тогда «за 60» и «за 15» сработают вместе, но сообщение будет одно.
        const due = leads.filter((l) => left <= l);
        let fresh = false;
        for (const l of due) if (await db.claimReminder(chatId, `${groupKey}:${outage.key}:${l}`)) fresh = true;
        if (!fresh) continue;
        try {
          await tg.sendMessage(chatId, reminderText({ provider, group: row.grp, outage, minutes: Math.max(1, Math.round(left)) }));
          sent++;
        } catch (err) {
          log.error(`remind ${chatId}: ${err.message}`);
          if (err.userGone) await db.setUserStatus(chatId, 'gone');
        }
      }
    }
  }
  await db.pruneReminderLog();
  return { reminders: sent };
}
