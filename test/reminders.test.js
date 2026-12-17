// Напоминания перед отключением: поиск начала отключений и отправка «за N минут» без повторов.
import assert from 'node:assert/strict';
import { memoryDb, fakeTelegram } from './helpers.js';
import { outageStarts, sendReminders } from '../lib/reminders.js';
import { intervalsToSlots, fingerprint, MAYBE } from '../lib/schedule.js';

const fp = (list) => fingerprint(intervalsToSlots(list));
const at = (hhmm, day = '2026-12-06') => new Date(`${day}T${hhmm}:00+02:00`); // декабрь — Киев UTC+2

// ---- outageStarts ----
const nextDay = fp([{ from: '00:00', to: '02:00' }]);
const list = outageStarts(
  [
    { day: '2026-12-05', fingerprint: fp([{ from: '22:00', to: '00:00' }]) },
    { day: '2026-12-06', fingerprint: fp([{ from: '00:00', to: '01:00' }, { from: '14:00', to: '17:00' }, { from: '23:00', to: '00:00' }]) },
    { day: '2026-12-07', fingerprint: nextDay.slice(0, 20) + MAYBE + nextDay.slice(21) }, // 10:00 «возможно»
  ],
  '2026-12-05',
);
assert.deepEqual(
  list.map((o) => `${o.key} ${o.from}–${o.to}`),
  ['2026-12-05T22:00 22:00–01:00', '2026-12-06T14:00 14:00–17:00', '2026-12-06T23:00 23:00–02:00'],
  'ночные отключения склеиваются через полночь, «возможно» не считается',
);
assert.equal(list[1].start.toISOString(), '2026-12-06T12:00:00.000Z');

// ---- sendReminders ----
const db = await memoryDb();
const users = { 1: [15, 60], 2: [30], 3: [], 4: [15], 5: [], 6: [60] };
for (const [id, rem] of Object.entries(users)) {
  await db.upsertUser({ chatId: Number(id), name: `u${id}`, username: null, status: id === '4' ? 'pending' : 'active' });
  await db.setReminders(Number(id), rem);
  await db.toggleSubscription(Number(id), 'dtek', '6.2');
}
await db.toggleSubscription(2, 'dtek', '1.1');
await db.storeDays('dtek', '6.2', [{ date: '2026-12-06', fingerprint: fp([{ from: '14:00', to: '17:00' }]) }]);
await db.storeDays('dtek', '1.1', [{ date: '2026-12-06', fingerprint: fp([{ from: '14:30', to: '16:00' }]) }]);

const run = async (now, goneChats = []) => {
  const tg = fakeTelegram({ goneChats });
  await sendReminders({ db, tg, now, log: { log() {}, error() {} } });
  return tg;
};

let tg = await run(at('12:50')); // 70 минут до отключения — рано
assert.equal(tg.sent.length, 0);

tg = await run(at('13:05')); // 55 минут: «за 60» у 1 и 6
assert.deepEqual(tg.sent.map((m) => m.chatId).sort(), [1, 6]);
assert.match(tg.byChat(1)[0].text, /Через 55 мин отключение[\s\S]*ДТЕК Одеса, подгруппа <b>6\.2<\/b>: 🔴 14:00–17:00[\s\S]*\/remind/);

tg = await run(at('13:06'));
assert.equal(tg.sent.length, 0, 'повторно не напоминает');

tg = await run(at('13:35')); // 25 минут: «за 30» у 2 — по ДТЕК 6.2; ДТЕК 1.1 в 14:30 ещё через 55 минут
assert.deepEqual(tg.sent.map((m) => m.chatId), [2]);
assert.match(tg.sent[0].text, /Через 25 мин[\s\S]*ДТЕК Одеса/);

await db.setReminders(5, [15, 60]); // 5 включил напоминания поздно
tg = await run(at('13:50')); // 10 минут: «за 15» у 1; у 5 и «за 60», и «за 15» — одним сообщением
assert.deepEqual(tg.sent.map((m) => m.chatId).sort(), [1, 5]);
assert.equal(tg.byChat(5).length, 1, 'опоздавшая проверка — одно сообщение, а не два');
assert.match(tg.byChat(5)[0].text, /Через 10 мин/);
assert.equal(tg.byChat(4).length, 0, 'pending-пользователь не получает');
assert.equal(tg.byChat(3).length, 0, 'без напоминаний — ничего');

tg = await run(at('14:05'), [2]); // ДТЕК 6.2 уже началось; ДТЕК 1.1 в 14:30 через 25 минут → 2, но он заблокировал бота
assert.equal(tg.sent.length, 0);
assert.equal((await db.getUser(2)).status, 'gone');

// График изменился: отключение перенесли на 18:00 → новое напоминание
await db.storeDays('dtek', '6.2', [{ date: '2026-12-06', fingerprint: fp([{ from: '18:00', to: '20:00' }]) }]);
tg = await run(at('17:50'));
assert.deepEqual(tg.sent.map((m) => m.chatId).sort(), [1, 5, 6]);
// Точно ко времени (aheadMin): напоминания, которые наступят до следующей проверки, отмечаются сразу,
// а отправляются после ожидания — с часами-заглушкой, без настоящего ожидания.
await db.storeDays('dtek', '6.2', [{ date: '2026-12-06', fingerprint: fp([{ from: '20:00', to: '21:00' }]) }]);
await db.setReminders(1, [15]);
await db.setReminders(5, [60]);
await db.setReminders(6, [30]);
const runAhead = async (hhmm) => {
  let fake = at(hhmm);
  const waits = [];
  const t = fakeTelegram();
  const r = await sendReminders({
    db, tg: t, now: at(hhmm), log: { log() {}, error() {} }, aheadMin: 14,
    clock: () => fake,
    sleep: async (ms) => { waits.push(Math.round(ms / 60000)); fake = new Date(fake.getTime() + ms); },
  });
  return { t, waits, r };
};
// 19:20: у 5 «за 60» уже наступило → сразу; у 6 «за 30» = 19:30 → ждём 10 минут; у 1 «за 15» = 19:45 — за окном
let ahead = await runAhead('19:20');
assert.deepEqual(ahead.t.sent.map((m) => m.chatId), [5, 6], 'сначала наступившее, потом запланированное');
assert.deepEqual(ahead.waits, [10]);
assert.match(ahead.t.byChat(6)[0].text, /Через 30 мин отключение[\s\S]*20:00–21:00/, 'точное число минут');
assert.equal(ahead.r.planned, 1);
// 19:35: «за 15» у 1 = 19:45 → ждём 10 минут; 6 и 5 повторно не получают
ahead = await runAhead('19:35');
assert.deepEqual(ahead.t.sent.map((m) => m.chatId), [1]);
assert.deepEqual(ahead.waits, [10]);
assert.match(ahead.t.sent[0].text, /Через 15 мин/);
// 19:50: всё уже отправлено
ahead = await runAhead('19:50');
assert.equal(ahead.t.sent.length, 0);
assert.deepEqual(ahead.waits, []);
console.log('reminders: ok');
