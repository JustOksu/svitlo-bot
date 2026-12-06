// Полный цикл checker'а: источники → сравнение с базой → рассылка подписчикам → адрес админа.
import assert from 'node:assert/strict';
import { memoryDb, fakeTelegram } from './helpers.js';
import { runCheck } from '../checker/index.js';
import { intervalsToSlots } from '../lib/schedule.js';

const db = await memoryDb();
const now = new Date('2026-12-06T14:52:00+02:00');
const TODAY = '2026-12-06';
const TOMORROW = '2026-12-07';
const quiet = { log() {}, error() {} };
const config = { admins: ['111'], address: { city: 'м. Одеса', street: 'вул. Петра Тестового', house: '12/4' }, failAlertAfter: 2 };

for (const [id, st] of [[111, 'active'], [222, 'active'], [333, 'active'], [444, 'pending']]) {
  await db.upsertUser({ chatId: id, name: `u${id}`, username: null, status: st });
}
await db.toggleSubscription(111, 'dtek', '6.2');
await db.toggleSubscription(222, 'dtek', '6.2');
await db.toggleSubscription(333, 'dtek', '6.2');
await db.toggleSubscription(444, 'dtek', '6.2'); // pending — не получает
await db.toggleSubscription(222, 'cek', '1.1');

// Данные как на настоящем сайте ДТЕК 06.12 (6.2: 10:00–13:00), остальные подгруппы без отключений
const allGroups = (slotsFor) => Object.fromEntries(['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2'].map((g) => [g, slotsFor(g)]));
let dtekDays = allGroups((g) => [{ date: TODAY, slots: intervalsToSlots(g === '6.2' ? [{ from: '10:00', to: '13:00' }] : []) }]);
let home = { street: 'вул. Тестового Петра', house: '12/4', info: { sub_type: '', start_date: '', end_date: '', sub_type_reason: ['GPV6.2'] } };
let cekDays = allGroups(() => [{ date: TODAY, slots: intervalsToSlots([]) }, { date: TOMORROW, slots: intervalsToSlots([]) }]);
let cekUnknown = [];
// ДТЕК Дніпро: пока без подписчиков — рассылки по нему нет
let dnemDays = allGroups(() => [{ date: TODAY, slots: intervalsToSlots([]) }]);
let dtekFails = false;
const sources = {
  dtek: async () => {
    if (dtekFails) throw new Error('антибот');
    return { byGroup: dtekDays, update: '06.12.2026 15:03', home, homeError: null };
  },
  dtek_dnem: async () => ({ byGroup: dnemDays, update: '06.12.2026 15:10' }),
  cek: async () => ({ byGroup: cekDays, unknown: cekUnknown }),
};
const render = async () => Buffer.from('png');
const run = (tg) => runCheck({ db, tg, sources, render, config, now, log: quiet });

// 1) Первый прогон: база пустая → подписчики ДТЕК 6.2 получают график; ЦЕК без отключений молчит; админу — «адрес найден»
let tg = fakeTelegram();
await run(tg);
let photos = tg.sent.filter((m) => m.type === 'photo');
assert.deepEqual(photos.map((p) => p.chatId).sort(), [111, 222, 333]);
assert.equal(photos[0].photo, '<upload 3 bytes>');
assert.ok(photos.slice(1).every((p) => p.photo === 'FILE_ID_123'), 'картинка загружается один раз, дальше по file_id');
assert.match(photos[0].caption, /ДТЕК Одеса, подгруппа <b>6.2<\/b>[\s\S]*🆕[\s\S]*10:00–13:00/);
assert.ok(tg.byChat(111).some((m) => /Адрес найден[\s\S]*Тестового Петра, 12\/4[\s\S]*6.2/.test(m.text)));

// 2) Ничего не поменялось → тишина
tg = fakeTelegram();
await run(tg);
assert.equal(tg.sent.length, 0, 'без изменений — ни одного сообщения');

// 3) ДТЕК опубликовал завтра + у ЦЕК 1.1 появились отключения; один пользователь заблокировал бота
dtekDays = allGroups((g) => [
  { date: TODAY, slots: intervalsToSlots(g === '6.2' ? [{ from: '10:00', to: '13:00' }] : []) },
  { date: TOMORROW, slots: intervalsToSlots(g === '6.2' ? [{ from: '16:00', to: '19:30' }] : []) },
]);
cekDays = allGroups((g) => [{ date: TODAY, slots: intervalsToSlots([]) }, { date: TOMORROW, slots: intervalsToSlots(g === '1.1' ? [{ from: '08:00', to: '11:00' }] : []) }]);
tg = fakeTelegram({ goneChats: [333] });
await run(tg);
photos = tg.sent.filter((m) => m.type === 'photo');
assert.deepEqual(photos.map((p) => `${p.chatId}:${/ЦЕК/.test(p.caption) ? 'cek' : 'dtek'}`).sort(), ['111:dtek', '222:cek', '222:dtek']);
assert.match(photos.find((p) => /ДТЕК/.test(p.caption)).caption, /пн, 07.12<\/b> 🆕[\s\S]*16:00–19:30/);
assert.equal((await db.getUser(333)).status, 'gone', 'заблокировавший бота помечен и больше не получает');

// 4) Аварийное отключение по адресу → админу; потом сдвиг прогноза; потом снятие
home = { ...home, info: { sub_type: 'Екстренні відключення (Аварійне без застосування графіку погодинних відключень)', start_date: '14:05 06.12.2026', end_date: '17:00 06.12.2026', sub_type_reason: ['GPV6.2'] } };
tg = fakeTelegram();
await run(tg);
assert.equal(tg.sent.length, 1);
assert.match(tg.sent[0].text, /🚨[\s\S]*Екстренні[\s\S]*17:00/);
home = { ...home, info: { ...home.info, end_date: '19:30 06.12.2026' } };
tg = fakeTelegram();
await run(tg);
assert.match(tg.sent[0].text, /⏱ <b>ДТЕК обновил прогноз[\s\S]*19:30/);
home = { ...home, info: { sub_type: '', start_date: '', end_date: '', sub_type_reason: ['GPV6.2'] } };
tg = fakeTelegram();
await run(tg);
assert.match(tg.sent[0].text, /💡/);

// 5) ДТЕК недоступен: предупреждение админу один раз после 2 неудач, ЦЕК при этом работает; потом восстановление
dtekFails = true;
tg = fakeTelegram();
await run(tg);
await run(tg);
await run(tg);
assert.equal(tg.sent.filter((m) => /ДТЕК Одеса: уже 2 проверок/.test(m.text || '')).length, 1);
dtekFails = false;
tg = fakeTelegram();
await run(tg);
assert.match(tg.sent[0].text, /ДТЕК Одеса: данные снова получаются/);

// 6) ЦЕК вернул непонятную страницу → админу один раз, подписчики не трогаются
cekUnknown = [{ date: TOMORROW, snippet: 'Технічні роботи' }];
cekDays = allGroups((g) => [{ date: TODAY, slots: intervalsToSlots([]) }]);
tg = fakeTelegram();
await run(tg);
await run(tg);
assert.equal(tg.sent.filter((m) => /ЦЕК: не смог разобрать/.test(m.text || '')).length, 1);
assert.equal(tg.sent.filter((m) => m.type === 'photo').length, 0);

// 7) ДТЕК Дніпро: подписчик 4.2 получает свой график, Одеса и ЦЕК не задеты
await db.toggleSubscription(111, 'dtek_dnem', '4.2');
dnemDays = allGroups((g) => [{ date: TODAY, slots: intervalsToSlots(g === '4.2' ? [{ from: '18:00', to: '21:00' }] : []) }]);
tg = fakeTelegram();
const res = await run(tg);
photos = tg.sent.filter((m) => m.type === 'photo');
assert.equal(photos.length, 1);
assert.equal(photos[0].chatId, 111);
assert.match(photos[0].caption, /ДТЕК Дніпро, подгруппа <b>4.2<\/b>[\s\S]*18:00–21:00/);
assert.deepEqual(Object.keys(res.results), ['dtek', 'dtek_dnem', 'cek']);
console.log('checker: ok');
