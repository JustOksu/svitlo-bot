// Полный цикл checker'а: источники → сравнение с базой → рассылка подписчикам → адрес админа.
import assert from 'node:assert/strict';
import { memoryDb, fakeTelegram } from './helpers.js';
import { runCheck, maskIds } from '../checker/index.js';
import { intervalsToSlots } from '../lib/schedule.js';

const db = await memoryDb();
let now = new Date('2026-12-06T14:52:00+02:00');
const TODAY = '2026-12-06';
const TOMORROW = '2026-12-07';
const quiet = { log() {}, error() {} };
const config = { admins: ['111'], address: { city: 'м. Одеса', street: 'вул. Петра Тестового', house: '12/4' }, failAlertAfter: 2, userAlertAfter: 3 };

for (const [id, st] of [[111, 'active'], [222, 'active'], [333, 'active'], [444, 'pending']]) {
  await db.upsertUser({ chatId: id, name: `u${id}`, username: null, status: st });
}
await db.toggleSubscription(111, 'dtek', '6.2');
await db.toggleSubscription(222, 'dtek', '6.2');
await db.toggleSubscription(333, 'dtek', '6.2');
await db.toggleSubscription(444, 'dtek', '6.2'); // pending — не получает
await db.toggleSubscription(222, 'cek', '1.1'); // ЦЕК бот больше не отслеживает — 222 получит одно сообщение об этом
await db.setTheme(333, 'light'); // 333 выбрал светлую картинку (/theme), остальные — тёмная по умолчанию

// Данные как на настоящем сайте ДТЕК 06.12 (6.2: 10:00–13:00), остальные подгруппы без отключений
const allGroups = (slotsFor) => Object.fromEntries(['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2'].map((g) => [g, slotsFor(g)]));
let dtekDays = allGroups((g) => [{ date: TODAY, slots: intervalsToSlots(g === '6.2' ? [{ from: '10:00', to: '13:00' }] : []) }]);
let home = { street: 'вул. Тестового Петра', house: '12/4', info: { sub_type: '', start_date: '', end_date: '', sub_type_reason: ['GPV6.2'] } };
let cekCalled = 0;
let dtekFails = false;
// Сайт ДТЕК «знает» дом админа (через home) и дома из dtekHomes; остальные адреса — «не найден»
const NOT_FOUND = { error: 'Адрес не найден на сайте ДТЕК. Пробовал: вул. Неіснуюча' };
let dtekHomes = {};
const lookedUp = { dtek: [] };
let dnemCalled = 0;
const sources = {
  dtek: async ({ addresses }) => {
    lookedUp.dtek = addresses;
    if (dtekFails) throw new Error('антибот');
    const homes = Object.fromEntries(addresses.map((a) => [a.key, dtekHomes[a.street] || (/Тестового/.test(a.street) ? { home } : NOT_FOUND)]));
    return { byGroup: dtekDays, update: '06.12.2026 15:03', homes };
  },
  // ДТЕК Дніпро бот больше не отслеживает — этот источник вызываться не должен
  dtek_dnem: async () => {
    dnemCalled += 1;
    return { byGroup: {}, homes: {} };
  },
  // ЦЕК тоже больше не отслеживается
  cek: async () => {
    cekCalled += 1;
    return { byGroup: {}, unknown: [] };
  },
};
let backups = {}; // резервный источник графиков (сценарий 5а)
const rendered = []; // что рисовалось: send|cache:подгруппа:тема
const render = async (p) => {
  rendered.push(`${p.changed.length ? 'send' : 'cache'}:${p.group}:${p.theme}`);
  return Buffer.from('png');
};
// «Все графики»: что рисовалось — компания:дата:тема:подсвеченные подгруппы
const overviews = [];
const renderOverview = async (p) => {
  overviews.push(`${p.provider.id}:${p.date}:${p.theme}:${p.mine.join(',')}`);
  return Buffer.from('all');
};
const run = (tg) => runCheck({ db, tg, sources, backups, render, renderOverview, config, now, log: quiet });
// Уведомления подписчикам (без тихой загрузки картинки для /now админу)
const notifications = (t) => t.sent.filter((m) => m.type === 'photo' && !m.extra?.disable_notification);
const ANNOUNCE = /Новое в боте: напоминание перед отключением/;

// 1) Первый прогон: база пустая → подписчики ДТЕК 6.2 получают график; подписчику ЦЕК — что компания больше не отслеживается; админу — «адрес найден»
let tg = fakeTelegram();
// Сбой сети при отправке объявления о сбое пользователю 333 — повторим при следующей проверке
const FIX_NEWS = /Небольшое обновление бота/;
const realSend = tg.sendMessage;
tg.sendMessage = async (chatId, text, extra) => {
  if (Number(chatId) === 333 && FIX_NEWS.test(text)) throw new Error('fetch failed');
  return realSend(chatId, text, extra);
};
await run(tg);
// Меню команд бота ставится проверкой (с /all), повторно — только если список изменится
assert.deepEqual(tg.calls.map((c) => c.method), ['setMyCommands']);
assert.ok(tg.calls[0].params.commands.some((c) => c.command === 'all'));
let photos = notifications(tg);
assert.deepEqual(photos.map((p) => p.chatId).sort(), [111, 222, 333]);
assert.equal(photos[0].photo, '<upload 3 bytes>');
assert.deepEqual(photos.map((p) => `${p.chatId}:${p.photo}`), ['111:<upload 3 bytes>', '222:FILE_ID_123', '333:<upload 3 bytes>'],
  'картинка каждой темы загружается один раз, дальше по file_id; у 333 — своя, светлая');
assert.deepEqual(rendered.filter((r) => r.startsWith('send:')), ['send:6.2:dark', 'send:6.2:light']);
// Подписчику ЦЕК — одно сообщение (компания теперь одна — кнопка ведёт к подгруппам ДТЕК), подписка на ЦЕК удалена
const cekNotice = tg.byChat(222).filter((m) => /ЦЕК больше не отслеживается/.test(m.text || ''));
assert.equal(cekNotice.length, 1);
assert.match(cekNotice[0].text, /графики ЦЕК \(Дніпро та область\), поэтому обновления по твоей подгруппе 1\.1 больше не придут[\s\S]*только за графиками ДТЕК Одеські електромережі[\s\S]*\/groups/);
assert.deepEqual(cekNotice[0].extra.reply_markup.inline_keyboard[0][0], { text: 'Выбрать подгруппу', callback_data: 'menu' });
assert.deepEqual((await db.getSubscriptions(222)).map((s) => `${s.provider}:${s.grp}`), ['dtek:6.2']);
assert.equal(cekCalled, 0, 'сайт ЦЕК не опрашивается');
assert.match(photos[0].caption, /ДТЕК Одеса, подгруппа <b>6.2<\/b>[\s\S]*🆕[\s\S]*10:00–13:00/);
assert.ok(tg.byChat(111).some((m) => /Адрес найден[\s\S]*Тестового Петра, 12\/4[\s\S]*6.2/.test(m.text)));
assert.equal((await db.getAddress(111)).street, 'вул. Петра Тестового', 'адрес из DTEK_* перенесён в базу как адрес админа');
assert.equal((await db.getAddress(111)).state.found.queue, '6.2');
// Чистая картинка для /now: тихо админу и сразу удалена; file_id сохранён для подгрупп с подписчиками
// Картинки для /now лежат в базе (бот сам загрузит их в Telegram) — админу никаких служебных сообщений
assert.ok(!tg.sent.some((m) => m.extra?.disable_notification || m.type === 'delete'), 'служебных сообщений админу нет');
assert.deepEqual(rendered.filter((r) => r.startsWith('cache:')).sort(), ['cache:6.2:dark', 'cache:6.2:light'],
  'ДТЕК 6.2 (у неё есть подписчики), в двух темах');
assert.equal((await db.getImagePng('now:dtek:6.2:dark')).toString(), 'png');
assert.ok(await db.getImageInfo('now:dtek:6.2:light'));
assert.equal(await db.getImageInfo('now:dtek:1.1:dark'), null, 'без подписчиков картинку не готовим');
// Сводки «Все графики»: без подсветки и с подсветкой подгрупп пользователей, в их темах
assert.deepEqual([...overviews].sort(), [
  `dtek:${TODAY}:dark:`, `dtek:${TODAY}:dark:6.2`, `dtek:${TODAY}:light:`, `dtek:${TODAY}:light:6.2`,
]);
assert.ok(await db.getImageInfo(`all:dtek:${TODAY}:light:6.2`));
// Объявление о напоминаниях — один раз всем активным, с кнопкой настройки
const announced = tg.sent.filter((m) => ANNOUNCE.test(m.text || ''));
assert.deepEqual(announced.map((m) => m.chatId).sort(), [111, 222, 333], 'pending-пользователь объявление не получает');
assert.equal(announced[0].extra.reply_markup.inline_keyboard[0][0].callback_data, 'r:menu');
// Объявление о тёмной теме — тоже один раз всем активным, с кнопками выбора темы
const themeNews = tg.sent.filter((m) => /Новое в боте: тёмная тема графиков/.test(m.text || ''));
assert.deepEqual(themeNews.map((m) => m.chatId).sort(), [111, 222, 333]);
assert.deepEqual(themeNews[0].extra.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['t:dark', 't:light']);

assert.deepEqual(tg.sent.filter((m) => FIX_NEWS.test(m.text || '')).map((m) => m.chatId).sort(), [111, 222], '333 не дошло из-за сети');

// 2) Ничего не поменялось → тишина, кроме повтора объявления тому, кому оно не дошло
tg = fakeTelegram();
await run(tg);
assert.deepEqual(tg.sent.map((m) => `${m.chatId}:${FIX_NEWS.test(m.text || '')}`), ['333:true'], 'повтор только для 333');
assert.equal(tg.calls.length, 0, 'меню команд повторно не ставится');
tg = fakeTelegram();
await run(tg);
assert.equal(tg.sent.length, 0, 'без изменений — ни одного сообщения');
assert.equal(overviews.length, 4, 'без изменений сводки не перерисовываются');

// 3) ДТЕК опубликовал завтра; один пользователь заблокировал бота
dtekDays = allGroups((g) => [
  { date: TODAY, slots: intervalsToSlots(g === '6.2' ? [{ from: '10:00', to: '13:00' }] : []) },
  { date: TOMORROW, slots: intervalsToSlots(g === '6.2' ? [{ from: '16:00', to: '19:30' }] : []) },
]);
tg = fakeTelegram({ goneChats: [333] });
await run(tg);
photos = notifications(tg);
assert.deepEqual(photos.map((p) => p.chatId).sort(), [111, 222]);
assert.match(photos.find((p) => /ДТЕК/.test(p.caption)).caption, /пн, 07.12<\/b> 🆕[\s\S]*16:00–19:30/);
assert.equal((await db.getUser(333)).status, 'gone', 'заблокировавший бота помечен и больше не получает');
assert.match((await db.getImageInfo('now:dtek:6.2:dark')).version, new RegExp(`${TOMORROW}:`), 'график изменился — картинка для /now перерисована');
// Сводки: только за изменившийся день (завтра); 333 ушёл — его светлой с подсветкой больше нет
assert.deepEqual(overviews.slice(4).sort(), [
  `dtek:${TOMORROW}:dark:`, `dtek:${TOMORROW}:dark:6.2`, `dtek:${TOMORROW}:light:`,
]);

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

// 5) ДТЕК недоступен: предупреждение админу один раз после 2 неудач; потом восстановление
dtekFails = true;
tg = fakeTelegram();
await run(tg);
await run(tg);
await run(tg);
assert.equal(tg.sent.filter((m) => /ДТЕК Одеса: уже 2 проверок/.test(m.text || '')).length, 1);
// После 3 неудач подряд — подписчикам ДТЕК Одеса (активным) один раз: «сайт недоступен»
const sleepy = tg.sent.filter((m) => /Сайт ДТЕК Одеса недоступен/.test(m.text || ''));
assert.deepEqual(sleepy.map((m) => m.chatId).sort(), [111, 222]);
assert.match(sleepy[0].text, /С \d\d:\d\d сайт не отвечает[\s\S]*\/now/);
dtekFails = false;
tg = fakeTelegram();
await run(tg);
assert.match(tg.sent[0].text, /ДТЕК Одеса: данные снова получаются/);
assert.deepEqual(tg.sent.filter((m) => /Сайт ДТЕК Одеса снова доступен/.test(m.text || '')).map((m) => m.chatId).sort(), [111, 222]);
tg = fakeTelegram();
await run(tg);
assert.ok(!tg.sent.some((m) => /снова доступен|недоступен/.test(m.text || '')), 'повторно не пишем');

// 5а) Сайт закрыт для бота, но есть резервный источник
const texts = (t, re) => t.sent.filter((m) => re.test(m.text || '')).map((m) => m.chatId).sort();
const BACKUP = /временно идут из резервного источника/;
const siteDays = dtekDays;
const backupDays = { ...dtekDays, '6.2': dtekDays['6.2'].map((d) => (d.date === TODAY ? { ...d, slots: intervalsToSlots([{ from: '10:00', to: '14:00' }]) } : d)) };
let backupAt = new Date(now.getTime() - 3600_000);
let backupFails = false;
backups = {
  dtek: async () => {
    if (backupFails) throw new Error('резервный источник ответил 500');
    return { at: backupAt, byGroup: backupDays, update: '06.12.2026 16:00 (резервный источник)' };
  },
};
dtekFails = true;
tg = fakeTelegram();
await run(tg);
assert.equal(tg.sent.length, 0, 'в резервном источнике данные старше сбоя — старый график не рассылаем');
backupAt = new Date(now.getTime() + 60_000);
await run(tg);
assert.deepEqual(notifications(tg).map((p) => p.chatId).sort(), [111, 222], 'новый график пришёл из резервного источника');
assert.match(notifications(tg)[0].caption, /10:00–14:00[\s\S]*резервный источник/);
assert.equal(tg.sent.filter((m) => /уже 2 проверок[\s\S]*Графики беру из резервного источника/.test(m.text || '')).length, 1);
assert.deepEqual(texts(tg, BACKUP), [], 'из-за короткого сбоя подписчиков не тревожим');
await run(tg);
await run(tg);
assert.deepEqual(texts(tg, BACKUP), [111, 222], 'о резервном источнике — один раз');
assert.deepEqual(texts(tg, /недоступен/), []);
// Резервный источник моргнул — тишина; пропал надолго — «сайт недоступен»; вернулся — снова сообщение о нём
backupFails = true;
tg = fakeTelegram();
await run(tg);
await run(tg);
assert.equal(tg.sent.length, 0);
await run(tg);
await run(tg);
assert.deepEqual(texts(tg, /Сайт ДТЕК Одеса недоступен/), [111, 222]);
backupFails = false;
tg = fakeTelegram();
await run(tg);
await run(tg);
assert.deepEqual(texts(tg, BACKUP), [111, 222]);
// 5б) Экстренные отключения: одно сообщение в начале, «канал не прочитался» — не отмена, одно сообщение в конце
const flaky = (failFor) => {
  const t = fakeTelegram();
  const send = t.sendMessage;
  t.sendMessage = async (id, ...rest) => {
    if (failFor.has(Number(id))) throw new Error('fetch failed');
    return send(id, ...rest);
  };
  return t;
};
let kind = 'partial';
const plain = backups.dtek;
let shift = '14:00';
backups = { dtek: async () => ({ ...(await plain()), emergency: kind, byGroup: { ...backupDays, '6.2': [{ date: TODAY, slots: intervalsToSlots([{ from: '10:00', to: shift }]) }] } }) };
const START = /Возможны отключения вне графика|Экстренные отключения в Одесской области/;
const END = /Экстренные отключения отменены|Новых сообщений об экстренных/;
tg = fakeTelegram();
await run(tg);
assert.deepEqual(texts(tg, /Возможны отключения вне графика<\/b>[\s\S]*части Одесской области/), [111, 222]);
kind = 'active';
await run(tg);
kind = 'unknown';
await run(tg);
kind = 'active';
await run(tg);
await run(tg);
assert.equal(texts(tg, START).length, 2, 'усиление и скачки — без новых сообщений');
assert.equal((await db.getMeta('emergency:dtek')).kind, 'active');
// График изменился во время экстренных отключений — в подписи предупреждение
shift = '15:00';
tg = fakeTelegram();
await run(tg);
assert.match(notifications(tg)[0].caption, /10:00–15:00[\s\S]*график сейчас не действует/);
kind = 'none';
tg = fakeTelegram();
await run(tg);
await run(tg);
assert.deepEqual(texts(tg, /Экстренные отключения отменены/), [111, 222]);
// Без объявления об отмене: предупреждение держится emergencyKeep (8) проверок
kind = 'active';
tg = fakeTelegram();
await run(tg);
assert.deepEqual(texts(tg, /Экстренные отключения в Одесской области/), [111, 222]);
kind = 'unknown';
for (let i = 0; i < 7; i++) await run(tg);
assert.deepEqual(texts(tg, END), []);
await run(tg);
await run(tg);
assert.deepEqual(texts(tg, /Новых сообщений об экстренных/), [111, 222]);
// Не дошло из-за сети → повтор при следующей проверке, только этому человеку и один раз
kind = 'active';
const failFor = new Set([222]);
tg = flaky(failFor);
await run(tg);
assert.deepEqual(texts(tg, START), [111]);
await run(tg); // сеть у 222 всё ещё лежит
failFor.clear();
await run(tg);
await run(tg);
assert.deepEqual(texts(tg, START), [111, 222]);
// Дослать вручную: только подписчику и только пока предупреждение действует
tg = fakeTelegram();
const runWith = (t, over) => runCheck({ db, tg: t, sources, backups, render, renderOverview, config: { ...config, ...over }, now, log: quiet });
await runWith(tg, { resendTo: 222 });
await runWith(tg, { resendTo: 987654 });
assert.deepEqual(texts(tg, START), [222]);
// «Отменены» заменяет недосланное «начались»
kind = 'none';
tg = fakeTelegram();
await run(tg);
kind = 'active';
failFor.add(222);
await run(flaky(failFor));
kind = 'none';
tg = fakeTelegram();
await run(tg);
await runWith(tg, { resendTo: 222 });
assert.deepEqual(texts(tg, START), [], 'устаревшее не досылаем');
assert.deepEqual(texts(tg, /отменены/), [111, 222]);
assert.deepEqual(await db.getMeta('retry:dtek', {}), {});
backups = { dtek: plain };
shift = '14:00';
await run(fakeTelegram());

// Сайт открылся
dtekFails = false;
tg = fakeTelegram();
await run(tg);
await run(tg);
assert.deepEqual(texts(tg, /снова доступен[\s\S]*напрямую с сайта/), [111, 222]);
assert.equal(dtekDays, siteDays);
// Как в базе 30.12.2026: подписчики уже предупреждены старой версией, резервный источник подключили только сейчас
await db.setMeta('fail:dtek', { count: 110, alerted: true, usersWarned: true, since: new Date(now.getTime() - 26 * 3600_000).toISOString() });
dtekFails = true;
tg = fakeTelegram();
await run(tg);
await run(tg);
assert.deepEqual(texts(tg, BACKUP), [111, 222]);
assert.equal((await db.getMeta('fail:dtek')).usersWarned, false, 'пометка в /now снята');
dtekFails = false;
backups = {};
await run(fakeTelegram());

// 6) ДТЕК Дніпро бот больше не отслеживает: старая подписка остаётся в базе, но сайт не опрашивается и рассылки нет.
// Тот же админ подписывается на ДТЕК Одеса 4.2 (18:00–21:00) — получает свой график.
await db.toggleSubscription(111, 'dtek_dnem', '4.2');
await db.toggleSubscription(111, 'dtek', '4.2');
dtekDays = { ...dtekDays, '4.2': [{ date: TODAY, slots: intervalsToSlots([{ from: '18:00', to: '21:00' }]) }] };
tg = fakeTelegram();
const res = await run(tg);
photos = notifications(tg);
assert.equal(photos.length, 1);
assert.equal(photos[0].chatId, 111);
assert.match(photos[0].caption, /ДТЕК Одеса, подгруппа <b>4.2<\/b>[\s\S]*18:00–21:00/);
assert.deepEqual(Object.keys(res.results), ['dtek']);
assert.equal(cekCalled, 0, 'сайт ЦЕК не опрашивается');
assert.equal(dnemCalled, 0, 'сайт ДТЕК Дніпро не опрашивается');
// Подписчику ДТЕК Дніпро — одно сообщение, подписка на неё удалена, подписки на другие компании на месте
const told = tg.byChat(111).filter((m) => /ДТЕК Дніпро больше не отслеживается/.test(m.text || ''));
assert.equal(told.length, 1);
assert.match(told[0].text, /ДТЕК Дніпровські електромережі, поэтому обновления по твоей подгруппе 4\.2 больше не придут[\s\S]*\/groups/);
assert.equal(told[0].extra.reply_markup.inline_keyboard[0][0].callback_data, 'menu');
assert.ok(!(await db.getSubscriptions(111)).some((s) => s.provider === 'dtek_dnem'));
assert.ok((await db.getSubscriptions(111)).some((s) => s.provider === 'dtek' && s.grp === '4.2'));
tg = fakeTelegram();
await run(tg);
assert.ok(!tg.sent.some((m) => /больше не отслеживается/.test(m.text || '')), 'повторно не пишем');

// 7) Адреса пользователей
await db.upsertUser({ chatId: 555, name: 'u555', username: null, status: 'active' });
// 222 ошибся в адресе → одно сообщение «не нашёл», при повторе тишина; админу ничего
await db.saveAddress({ chatId: 222, provider: 'dtek', city: 'м. Одеса', street: 'вул. Неіснуюча', house: '1' });
tg = fakeTelegram();
await run(tg);
await run(tg);
assert.equal(tg.byChat(222).filter((m) => /Не нашёл адрес/.test(m.text)).length, 1);
assert.match((await db.getAddress(222)).state.error, /не найден/);
assert.equal(tg.byChat(111).length, 0);

// 222 исправил адрес, сосед 555 указал тот же дом → на сайте ищется один раз, «адрес найден» — обоим
const calm = { street: 'вул. Січеславська', house: '5', info: { sub_type: '', start_date: '', end_date: '', sub_type_reason: ['GPV2.1'] } };
dtekHomes = { 'вул. Січеславська': { home: calm } };
await db.saveAddress({ chatId: 222, provider: 'dtek', city: 'м. Одеса', street: 'вул. Січеславська', house: '5' });
await db.saveAddress({ chatId: 555, provider: 'dtek', city: 'м. Одеса', street: 'вул.  Січеславська', house: '5' });
tg = fakeTelegram();
await run(tg);
assert.equal(lookedUp.dtek.length, 2, 'одинаковые адреса ищутся один раз (плюс адрес админа)');
for (const id of [222, 555]) assert.match(tg.byChat(id).find((m) => /Адрес найден/.test(m.text)).text, /м\. Одеса, вул\. Січеславська, 5[\s\S]*2\.1/);
assert.equal((await db.getAddress(222)).state.error, null, 'ошибка прошлого адреса сброшена');

// Авария по этому дому → 🚨 только этим двоим; снятие → 💡
dtekHomes = { 'вул. Січеславська': { home: { ...calm, info: { sub_type: 'Аварійне відключення', start_date: '15:20 06.12.2026', end_date: '18:00 06.12.2026', sub_type_reason: ['GPV2.1'] } } } };
tg = fakeTelegram();
await run(tg);
assert.deepEqual([...new Set(tg.sent.map((m) => m.chatId))].sort(), [222, 555]);
assert.match(tg.byChat(222)[0].text, /🚨[\s\S]*Аварійне[\s\S]*18:00/);
// Сбой сайта при поиске уже найденного дома не пугает «адрес не найден»
dtekHomes = {};
tg = fakeTelegram();
await run(tg);
assert.equal(tg.sent.length, 0, 'временная ошибка поиска уже найденного дома — молчим');
dtekHomes = { 'вул. Січеславська': { home: calm } };
tg = fakeTelegram();
await run(tg);
assert.match(tg.byChat(555)[0].text, /💡/);

// 8) Напоминание перед отключением: 111 подписан на ДТЕК Одеса 4.2 (18:00–21:00) и выбрал «за 60 минут»;
// по старой подписке на ДТЕК Дніпро напоминаний нет
await db.setReminders(111, [60]);
now = new Date('2026-12-06T16:50:00+02:00');
tg = fakeTelegram();
const r9 = await run(tg);
assert.equal(r9.reminders, 0, 'за 70 минут — рано');
now = new Date('2026-12-06T17:10:00+02:00');
tg = fakeTelegram();
const r10 = await run(tg);
assert.equal(r10.reminders, 1);
assert.match(tg.byChat(111)[0].text, /Через 50 мин отключение[\s\S]*ДТЕК Одеса, подгруппа <b>4\.2<\/b>: 🔴 18:00–21:00/);
assert.equal(tg.sent.filter((m) => ANNOUNCE.test(m.text || '')).length, 0, 'объявление повторно не уходит');

// 10) Второй адрес: у 555 уже есть один дом, добавляет второй — проверяются оба
await db.saveAddress({ chatId: 555, slot: 2, provider: 'dtek', city: 'м. Одеса', street: 'вул. Петра Тестового', house: '12/4' });
tg = fakeTelegram();
await run(tg);
assert.equal(tg.byChat(555).length, 1, 'про первый адрес ничего нового');
assert.match(tg.byChat(555)[0].text, /Адрес найден[\s\S]*м\. Одеса, вул\. Тестового Петра, 12\/4[\s\S]*6\.2/);
assert.equal((await db.getAddress(555, 2)).state.found.queue, '6.2');
assert.equal((await db.getAddress(555, 1)).state.found.queue, '2.1', 'состояние первого адреса не перезаписано');
home = { ...home, info: { sub_type: 'Аварійне відключення', start_date: '17:20 06.12.2026', end_date: '20:00 06.12.2026', sub_type_reason: ['GPV6.2'] } };
tg = fakeTelegram();
await run(tg);
assert.match(tg.byChat(555).find((m) => /🚨/.test(m.text)).text, /Тестового Петра[\s\S]*20:00/, 'авария по второму адресу');

// Админ удалил адрес из DTEK_* через бота — повторно из переменных он не создаётся
await db.deleteAddress(111);
tg = fakeTelegram();
await run(tg);
assert.equal(await db.getAddress(111), null);

// Лог публичный: полных id нет ни в одной строке, даже внутри текста ошибки
const lines = [];
const spy = { log: (...a) => lines.push(a.join(' ')), error: (...a) => lines.push(a.join(' ')) };
await db.upsertUser({ chatId: 123456789, name: 'Лог', username: null, status: 'active' });
await db.toggleSubscription(123456789, 'dtek', '6.2');
await db.setMeta('emergency:dtek', {});
kind = 'active';
backups = { dtek: async () => ({ ...(await plain()), at: new Date(), emergency: kind }) };
dtekFails = true;
tg = flaky(new Set([111, 222, 123456789]));
const failing = tg.sendMessage;
tg.sendMessage = (id, ...rest) => failing(id, ...rest).catch((e) => { throw new Error(`${e.message} chat ${id}`); });
await runCheck({ db, tg, sources, backups, render, renderOverview, config, now, log: spy });
assert.ok(lines.some((l) => l.includes('предупреждение …789: fetch failed chat …789')), lines.join('\n'));
assert.doesNotMatch(lines.join('\n'), /\d{6,}/);
// Адрес не попадает в лог, когда ДТЕК его не нашёл
dtekFails = false;
await db.saveAddress({ chatId: 123456789, provider: 'dtek', city: 'м. Одеса', street: 'вул. Секретна', house: '77' });
const lost = { dtek: async (opts) => ({ ...(await sources.dtek(opts)), homes: Object.fromEntries((opts.addresses || []).map((a) => [a.key, { error: `Адрес не найден на сайте ДТЕК. Пробовал: ${a.city}, ${a.street}, ${a.house}` }])) }) };
lines.length = 0;
await runCheck({ db, tg: fakeTelegram(), sources: lost, backups, render, renderOverview, config, now, log: spy });
assert.ok(lines.includes('address …789: адрес не найден'), lines.join('\n'));
assert.doesNotMatch(lines.join('\n'), /Секретна|77/);
assert.equal(maskIds('announce -1001234567890: x; 30.12.2026 22:31, 116 подряд'), 'announce -…890: x; 30.12.2026 22:31, 116 подряд');
console.log('checker: ok');
