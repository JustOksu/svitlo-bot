// Диалог с ботом: закрытый доступ, одобрение админом, приглашения, выбор подгрупп, /now.
import assert from 'node:assert/strict';
import { memoryDb, fakeTelegram, msg, click } from './helpers.js';
import { createBot } from '../lib/bot.js';

const db = await memoryDb();
const tg = fakeTelegram();
const ADMIN = { id: 111, first_name: 'Юрий', username: 'yurii' };
const NEIGHBOR = { id: 222, first_name: 'Сосед' };
const FRIEND = { id: 333, first_name: 'Друг', username: 'friend' };
const bot = createBot({ tg, db, admins: new Set(['111']) });
const last = (id) => tg.byChat(id).at(-1);

// Админ сразу активен
await bot.handleUpdate(msg(ADMIN, '/start'));
assert.match(tg.byChat(111)[0].text, /\/invite/, 'админ видит админ-команды');
// Первый запуск без подписок: сразу сетка подгрупп ДТЕК Одеса, а не выбор компании
const firstMenu = last(111);
assert.match(firstMenu.text, /ДТЕК Одеські електромережі/, 'первый /start сразу открывает ДТЕК');
assert.equal(firstMenu.extra.reply_markup.inline_keyboard.flat().filter((b) => /^g:dtek:/.test(b.callback_data)).length, 12, 'сразу 12 подгрупп ДТЕК');
assert.ok(!firstMenu.extra.reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'menu'), 'компания одна — кнопки «← Компании» нет');
// Компания одна (ДТЕК Одеса; ДТЕК Дніпро и ЦЕК бот больше не отслеживает) — /groups сразу открывает её подгруппы
await bot.handleUpdate(msg(ADMIN, '/groups'));
assert.match(last(111).text, /ДТЕК Одеські електромережі/);
assert.ok(!last(111).extra.reply_markup.inline_keyboard.flat().some((b) => /^p:/.test(b.callback_data)), 'списка компаний нет');

// Незнакомец → запрос админу с кнопками
await bot.handleUpdate(msg(NEIGHBOR, '/start'));
assert.match(last(222).text, /Бот закрытый/);
const request = last(111);
assert.match(request.text, /Запрос доступа.*Сосед/s);
assert.equal(request.extra.reply_markup.inline_keyboard[0][0].callback_data, 'adm:ok:222');

// Повторный /start не спамит админа
const before = tg.byChat(111).length;
await bot.handleUpdate(msg(NEIGHBOR, 'привет'));
assert.equal(tg.byChat(111).length, before, 'повторный запрос админу не уходит');

// Пока не одобрен — кнопки не работают
await bot.handleUpdate(click(NEIGHBOR, 'g:dtek:6.2'));
assert.equal(tg.sent.at(-1).text, 'Нет доступа');

// Админ одобряет
await bot.handleUpdate(click(ADMIN, 'adm:ok:222'));
assert.equal((await db.getUser(222)).status, 'active');
assert.match(tg.byChat(222).find((m) => /Привет/.test(m.text)).text, /\/groups/);

// Подписка: компания → подгруппа
await db.storeDays('dtek', '6.2', [{ date: new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(new Date()), fingerprint: '0'.repeat(20) + '111111' + '0'.repeat(22) }]);
await db.setMeta('update:dtek', '06.12.2026 15:03');
await bot.handleUpdate(click(NEIGHBOR, 'p:dtek'));
const grid = tg.sent.filter((m) => m.type === 'edit' && m.chatId === 222).at(-1);
assert.equal(grid.extra.reply_markup.inline_keyboard.flat().filter((b) => /^\d\.\d$|✅/.test(b.text)).length, 12, '12 подгрупп');
await bot.handleUpdate(click(NEIGHBOR, 'g:dtek:6.2'));
const grid2 = tg.sent.filter((m) => m.type === 'edit' && m.chatId === 222).at(-1);
assert.ok(grid2.extra.reply_markup.inline_keyboard.flat().some((b) => b.text === '✅ 6.2'), 'галочка на 6.2');
assert.match(last(222).text, /ДТЕК Одеса · подгруппа 6.2[\s\S]*🔴 10:00–13:00/, 'сразу показан текущий график');

// Вторая подгруппа; старая подписка на ЦЕК (компанию убрали) в /now не показывается
await db.toggleSubscription(222, 'cek', '1.1');
await bot.handleUpdate(click(NEIGHBOR, 'menu'));
const back = tg.sent.filter((m) => m.type === 'edit' && m.chatId === 222).at(-1);
assert.ok(back.extra.reply_markup.inline_keyboard.flat().some((b) => b.text === '✅ 6.2'), '«menu» со старой кнопки — сразу подгруппы ДТЕК');
await bot.handleUpdate(click(NEIGHBOR, 'g:dtek:3.1'));
assert.match(last(222).text, /ДТЕК Одеса · подгруппа 3.1[\s\S]*Графика пока нет/);
await bot.handleUpdate(msg(NEIGHBOR, '/now'));
assert.match(last(222).text, /ДТЕК Одеса · подгруппа 3.1[\s\S]*ДТЕК Одеса · подгруппа 6.2/);
assert.doesNotMatch(last(222).text, /ЦЕК/);
await bot.handleUpdate(click(NEIGHBOR, 'done'));
assert.match(tg.sent.at(-1).text, /Слежу за: ДТЕК Одеса 3.1, ДТЕК Одеса 6.2\./);

// Старая подписка на ДТЕК Дніпро (компанию убрали) остаётся в базе, но нигде не показывается; старые кнопки ничего не делают
await db.toggleSubscription(222, 'dtek_dnem', '4.2');
let edits = tg.sent.filter((m) => m.type === 'edit').length;
await bot.handleUpdate(click(NEIGHBOR, 'p:dtek_dnem'));
await bot.handleUpdate(click(NEIGHBOR, 'g:dtek_dnem:1.1'));
await bot.handleUpdate(click(NEIGHBOR, 'p:cek'));
await bot.handleUpdate(click(NEIGHBOR, 'g:cek:3.1'));
assert.equal(tg.sent.filter((m) => m.type === 'edit').length, edits, 'меню ДТЕК Дніпро и ЦЕК не открываются');
assert.deepEqual((await db.getSubscriptions(222)).filter((s) => s.provider === 'cek').map((s) => s.grp), ['1.1'], 'кнопка ЦЕК не добавила подписку');
assert.deepEqual((await db.getSubscriptions(222)).filter((s) => s.provider === 'dtek_dnem').map((s) => s.grp), ['4.2'], 'подписка не тронута');
// Повторный /start с подписками — подгруппы ДТЕК с отмеченными своими
await bot.handleUpdate(msg(NEIGHBOR, '/start'));
assert.deepEqual(last(222).extra.reply_markup.inline_keyboard.flat().filter((b) => /✅/.test(b.text)).map((b) => b.text), ['✅ 3.1', '✅ 6.2']);

// /now с картинкой: checker положил в базу картинку текущего графика ДТЕК 6.2 → фото с подписью, остальные — текстом.
// Первый раз бот загружает картинку сам и запоминает file_id, дальше шлёт по нему (без служебных сообщений админу).
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Kyiv' }).format(new Date());
const ver62 = `${today}:${'0'.repeat(20) + '111111' + '0'.repeat(22)}`;
await db.saveImage('now:dtek:6.2:dark', ver62, Buffer.from('dark-png'));
await db.saveImage('now:dtek:6.2:light', ver62, Buffer.from('light-png'));
let mark = tg.sent.length;
await bot.handleUpdate(msg(NEIGHBOR, '/now'));
let nowMsgs = tg.sent.slice(mark);
assert.deepEqual(nowMsgs.map((m) => m.type), ['message', 'photo']);
assert.equal(nowMsgs[1].photo, '<upload 8 bytes>', 'первый показ — загрузка картинки из базы');
assert.match(nowMsgs[1].caption, /ДТЕК Одеса · подгруппа 6\.2[\s\S]*10:00–13:00/);
assert.match(nowMsgs[0].text, /ДТЕК Одеса · подгруппа 3\.1/);
assert.ok(!nowMsgs.some((m) => /Дніпро|ЦЕК/.test(m.text || m.caption || '')), 'ДТЕК Дніпро и ЦЕК в /now не показываются');
assert.equal(nowMsgs[1].extra.reply_markup.inline_keyboard[0][0].callback_data, 'all', 'под последним сообщением — «Все графики»');
assert.equal(nowMsgs[0].extra.reply_markup, undefined, 'кнопка только одна');
assert.equal((await db.getImageInfo('now:dtek:6.2:dark')).fileId, 'FILE_ID_123', 'file_id запомнен');
assert.ok(!tg.byChat(111).some((m) => m.type === 'photo' || m.type === 'delete'), 'админу ничего не приходит');
mark = tg.sent.length;
await bot.handleUpdate(msg(NEIGHBOR, '/now'));
assert.equal(tg.sent.slice(mark)[1].photo, 'FILE_ID_123', 'второй раз — по file_id');
// /theme: по умолчанию тёмная; переключение на светлую → /now шлёт светлую картинку
await bot.handleUpdate(msg(NEIGHBOR, '/theme'));
assert.match(last(222).text, /Тема картинки графика[\s\S]*Сейчас: <b>🌙 Тёмная/);
assert.deepEqual(last(222).extra.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['t:dark', 't:light']);
await bot.handleUpdate(click(NEIGHBOR, 't:light'));
assert.equal(tg.sent.filter((m) => m.type === 'answer').at(-1).text, 'Тема: светлая');
assert.match(last(222).text, /Сейчас: <b>☀️ Светлая/);
assert.equal(last(222).extra.reply_markup.inline_keyboard[0][1].text, '✅ ☀️ Светлая');
assert.equal((await db.getUser(222)).theme, 'light');
mark = tg.sent.length;
await bot.handleUpdate(msg(NEIGHBOR, '/now'));
assert.equal(tg.sent.slice(mark)[1].photo, '<upload 9 bytes>', 'светлая картинка');
await bot.handleUpdate(click(NEIGHBOR, 't:sepia')); // чужое значение не сохраняется
assert.equal((await db.getUser(222)).theme, 'light');
await bot.handleUpdate(click(NEIGHBOR, 't:dark'));
assert.equal((await db.getUser(222)).theme, 'dark');
// Картинка от другого графика (устарела) — только текст
await db.saveImage('now:dtek:6.2:dark', `${today}:${'1'.repeat(48)}`, Buffer.from('old'));
mark = tg.sent.length;
await bot.handleUpdate(msg(NEIGHBOR, '/now'));
nowMsgs = tg.sent.slice(mark);
assert.deepEqual(nowMsgs.map((m) => m.type), ['message'], 'устаревшую картинку не показываем');
assert.match(nowMsgs[0].text, /ДТЕК Одеса · подгруппа 3\.1[\s\S]*ДТЕК Одеса · подгруппа 6\.2/);

// «Все графики»: сводок ещё нет → честно говорим, что готовится
await bot.handleUpdate(click(NEIGHBOR, 'all'));
assert.match(last(222).text, /ещё готовится/);
// checker нарисовал сводку ДТЕК Одеса без подсветки; сводка с подсветкой 3.1 и 6.2 ещё не готова → показываем общую
await db.saveImage(`all:dtek:${today}:dark:`, 'v1', Buffer.from('all-dtek-plain'));
mark = tg.sent.length;
await bot.handleUpdate(msg(NEIGHBOR, '/all'));
assert.deepEqual(tg.sent.slice(mark).map((m) => `${m.type}:${m.photo}`), ['photo:<upload 14 bytes>']);
await db.saveImage(`all:dtek:${today}:dark:3.1,6.2`, 'v1', Buffer.from('all-dtek'));
mark = tg.sent.length;
await bot.handleUpdate(msg(NEIGHBOR, '/all'));
const overview = tg.sent.slice(mark);
assert.deepEqual(overview.map((m) => `${m.type}:${m.photo}`), ['photo:<upload 8 bytes>'], 'своя сводка с подсветкой; ЦЕК нет');
assert.match(overview[0].caption, /Все подгруппы<\/b> — ДТЕК Одеса[\s\S]*подсвечена: 3\.1, 6\.2[\s\S]*Обновлено: 06\.12\.2026 15:03/);
// Сайт ДТЕК не отвечает (checker уже предупредил подписчиков) → в /now пометка, что график может быть устаревшим
await db.setMeta('fail:dtek', { count: 5, alerted: false, usersWarned: true, since: new Date().toISOString() });
mark = tg.sent.length;
await bot.handleUpdate(msg(NEIGHBOR, '/now'));
assert.match(tg.sent.slice(mark)[0].text, /ДТЕК Одеса · подгруппа 3\.1[\s\S]*Сайт ДТЕК Одеса сейчас недоступен/);
// /address: графики идут из резервного источника, но данных по домам нет — не обещаем, что следим
await db.saveAddress({ chatId: 222, provider: 'dtek', city: 'м. Одеса', street: 'вул. Тестова', house: '1' });
await db.setAddressState(222, { found: { street: 'вул. Тестова', house: '1', queue: '6.2' } }, 1);
await db.setMeta('fail:dtek', { count: 9, alerted: true, usersWarned: false, backupTold: true });
await bot.handleUpdate(msg(NEIGHBOR, '/address'));
assert.match(last(222).text, /Дом найден[\s\S]*6\.2[\s\S]*временно не отслеживаются/);
assert.doesNotMatch(last(222).text, /Слежу/);
await bot.handleUpdate(msg(NEIGHBOR, '/now'));
assert.doesNotMatch(last(222).text || last(222).caption, /недоступен/, 'график свежий — пометки нет');
await db.setMeta('emergency:dtek', { kind: 'active' });
await bot.handleUpdate(msg(NEIGHBOR, '/now'));
assert.match(last(222).text || last(222).caption, /Экстренные отключения: график сейчас не действует/);
await bot.handleUpdate(msg(NEIGHBOR, '/all'));
assert.match(last(222).text || last(222).caption, /график сейчас не действует/);
await db.setMeta('emergency:dtek', {});
await bot.handleUpdate(msg(NEIGHBOR, '/now'));
assert.doesNotMatch(last(222).text || last(222).caption, /Экстренные/);
await db.setMeta('fail:dtek', { count: 0, alerted: false });
await bot.handleUpdate(msg(NEIGHBOR, '/address'));
assert.match(last(222).text, /Слежу за аварийными/);
await db.deleteAddress(222, 1);

// Приглашение
await bot.handleUpdate(msg(ADMIN, '/invite 2'));
const link = last(111).text.match(/https:\/\/t\.me\/svitlo_test_bot\?start=(\S+)/);
assert.ok(link, 'ссылка-приглашение');
await bot.handleUpdate(msg(FRIEND, `/start ${link[1]}`));
assert.equal((await db.getUser(333)).status, 'active', 'вход по приглашению');
assert.match(last(111).text, /По приглашению зашёл Друг/);

// Список пользователей и блокировка
await bot.handleUpdate(msg(ADMIN, '/users'));
assert.match(last(111).text, /Пользователи \(3\)[\s\S]*Сосед[\s\S]*dtek:6.2/);
// Кнопки под списком: выгнать каждого, кроме админа; сначала подтверждение, «Отмена» возвращает список
const usersMsg = last(111);
assert.deepEqual(usersMsg.extra.reply_markup.inline_keyboard.map((r) => r[0].callback_data), ['adm:ask:222', 'adm:ask:333']);
await db.saveAddress({ chatId: 222, provider: 'dtek', city: 'м. Одеса', street: 'вул. Тестова', house: '9' });
await db.setReminders(222, [30]);
await bot.handleUpdate(click(ADMIN, 'adm:ask:222'));
let adminEdit = tg.sent.filter((m) => m.type === 'edit' && m.chatId === 111).at(-1);
assert.match(adminEdit.text, /Выгнать <b>Сосед<\/b> из бота\?/);
assert.equal((await db.getUser(222)).status, 'active', 'без подтверждения не выгоняем');
await bot.handleUpdate(click(ADMIN, 'adm:list:0'));
assert.match(tg.sent.filter((m) => m.type === 'edit' && m.chatId === 111).at(-1).text, /Пользователи \(3\)/);
await bot.handleUpdate(click(ADMIN, 'adm:kick:222'));
assert.equal((await db.getUser(222)).status, 'blocked');
assert.equal((await db.getSubscriptions(222)).length, 0, 'у выгнанного подписки сняты');
assert.equal(await db.getAddress(222), null, 'адрес удалён');
assert.deepEqual((await db.getUser(222)).reminders, [], 'напоминания выключены');
assert.match(last(222).text, /Доступ к боту закрыт/);
adminEdit = tg.sent.filter((m) => m.type === 'edit' && m.chatId === 111).at(-1);
assert.match(adminEdit.text, /⛔ Сосед/);
assert.equal(adminEdit.extra.reply_markup.inline_keyboard[0][0].callback_data, 'adm:back:222', 'выгнанного можно вернуть');
// Чужой (не админ) кнопками выгнать не может
await bot.handleUpdate(click(FRIEND, 'adm:kick:111'));
assert.equal((await db.getUser(111)).status, 'active');
// /block ID — то же самое командой
await bot.handleUpdate(click(ADMIN, 'adm:back:222'));
assert.equal((await db.getUser(222)).status, 'active');
await bot.handleUpdate(msg(ADMIN, '/block 222'));
assert.equal((await db.getUser(222)).status, 'blocked');
assert.equal((await db.getSubscriptions(222)).length, 0, 'у заблокированного подписки сняты');
await bot.handleUpdate(msg(ADMIN, '/block 111'));
assert.match(last(111).text, /Админа выгнать нельзя/);
await bot.handleUpdate(msg(NEIGHBOR, '/start'));
assert.equal(last(222).text, 'Доступ к боту закрыт.');

// /stop
await bot.handleUpdate(click(FRIEND, 'g:dtek:1.1'));
await bot.handleUpdate(msg(FRIEND, '/stop'));
assert.equal((await db.getSubscriptions(333)).length, 0);

// /address: компания → город кнопкой → улица → дом
await bot.handleUpdate(msg(FRIEND, '/address'));
assert.match(last(333).text, /Мой адрес[\s\S]*Выбери компанию/);
assert.deepEqual(last(333).extra.reply_markup.inline_keyboard.map((r) => r[0].callback_data), ['a:p:dtek:1']);
await bot.handleUpdate(click(FRIEND, 'a:p:dtek'));
assert.equal(last(333).extra.reply_markup.inline_keyboard[0][0].text, 'м. Одеса');
await bot.handleUpdate(click(FRIEND, 'a:city'));
assert.match(last(333).text, /м\. Одеса[\s\S]*Улица/);
await bot.handleUpdate(msg(FRIEND, 'вул. Петра  Тестового'));
assert.match(last(333).text, /Номер дома/);
await bot.handleUpdate(msg(FRIEND, '12/4'));
assert.match(last(333).text, /Адрес сохранён: ДТЕК Одеса, м\. Одеса, вул\. Петра Тестового, 12\/4/);
const saved = await db.getAddress(333);
assert.deepEqual([saved.provider, saved.city, saved.street, saved.house], ['dtek', 'м. Одеса', 'вул. Петра Тестового', '12/4']);
assert.equal((await db.getUser(333)).draft, null, 'черновик очищен');
await bot.handleUpdate(msg(FRIEND, '/address'));
assert.match(last(333).text, /ДТЕК Одеса: м\. Одеса, вул\. Петра Тестового, 12\/4[\s\S]*⏳/);
// Статус после проверки checker'ом
await db.setAddressState(333, { found: { street: 'вул. Тестового Петра', house: '12/4', queue: '6.2' } });
await bot.handleUpdate(msg(FRIEND, '/address'));
assert.match(last(333).text, /вул\. Тестового Петра, 12\/4[\s\S]*✅ Дом найден[\s\S]*6\.2/);
await bot.handleUpdate(msg(ADMIN, '/users'));
assert.match(last(111).text, /Друг @friend[^\n]*📍/, 'админ видит, у кого указан адрес');

// Второй адрес: кнопка «Добавить второй адрес» → другой город и компания; первый адрес не трогается
let addrScreen = last(333);
assert.equal(addrScreen.extra.reply_markup.inline_keyboard.at(-1)[0].callback_data, 'a:new:2');
await bot.handleUpdate(click(FRIEND, 'a:new:2'));
assert.match(tg.sent.filter((m) => m.type === 'edit').at(-1).text, /Второй адрес/);
await bot.handleUpdate(click(FRIEND, 'a:p:dtek:2'));
await bot.handleUpdate(click(FRIEND, 'a:city'));
await bot.handleUpdate(msg(FRIEND, 'вул. Тестова'));
await bot.handleUpdate(msg(FRIEND, '7'));
assert.match(last(333).text, /Адрес сохранён: ДТЕК Одеса, м\. Одеса, вул\. Тестова, 7[\s\S]*Изменить или удалить/);
assert.deepEqual((await db.getAddresses(333)).map((a) => `${a.slot}:${a.provider}:${a.house}`), ['1:dtek:12/4', '2:dtek:7']);
await bot.handleUpdate(msg(FRIEND, '/address'));
addrScreen = last(333);
assert.match(addrScreen.text, /Мои адреса[\s\S]*1️⃣ ДТЕК Одеса: м\. Одеса, вул\. Тестового Петра, 12\/4[\s\S]*✅[\s\S]*2️⃣ ДТЕК Одеса: м\. Одеса, вул\. Тестова, 7[\s\S]*⏳/);
assert.deepEqual(addrScreen.extra.reply_markup.inline_keyboard.map((r) => r.map((b) => b.callback_data)), [['a:new:1', 'a:del:1'], ['a:new:2', 'a:del:2']], 'третий адрес добавить нельзя');
// Удалить первый — второй остаётся, и можно снова добавить
await bot.handleUpdate(click(FRIEND, 'a:del:1'));
assert.match(tg.sent.filter((m) => m.type === 'edit').at(-1).text, /Остальные адреса/);
assert.deepEqual((await db.getAddresses(333)).map((a) => a.slot), [2]);
await bot.handleUpdate(msg(FRIEND, '/address'));
assert.equal(last(333).extra.reply_markup.inline_keyboard.at(-1)[0].callback_data, 'a:new:1', 'свободный номер — 1');
await db.deleteAddress(333, 2);
await db.saveAddress({ chatId: 333, provider: 'dtek', city: 'м. Одеса', street: 'вул. Петра Тестового', house: '12/4', state: { found: { street: 'вул. Тестового Петра', house: '12/4', queue: '6.2' } } });

// Изменить: город текстом («Чорноморськ» → «м. Чорноморськ»); команда посреди ввода отменяет его, адрес не трогается
await bot.handleUpdate(click(FRIEND, 'a:new'));
await bot.handleUpdate(click(FRIEND, 'a:p:dtek'));
await bot.handleUpdate(msg(FRIEND, 'Чорноморськ'));
assert.match(last(333).text, /<b>м\. Чорноморськ<\/b>[\s\S]*Улица/);
await bot.handleUpdate(msg(FRIEND, '/now'));
assert.equal((await db.getUser(333)).draft, null, 'команда отменяет ввод адреса');
assert.equal((await db.getAddress(333)).provider, 'dtek', 'старый адрес на месте');
await bot.handleUpdate(click(FRIEND, 'a:p:dtek'));
await bot.handleUpdate(msg(FRIEND, 'с. Новоолександрівка'));
await bot.handleUpdate(msg(FRIEND, 'вул. Шкільна'));
await bot.handleUpdate(msg(FRIEND, 'x'.repeat(30)));
assert.match(last(333).text, /Не понял[\s\S]*Номер дома/, 'слишком длинный номер дома');
await bot.handleUpdate(msg(FRIEND, '12а'));
const changed = await db.getAddress(333);
assert.deepEqual([changed.provider, changed.city, changed.street, changed.house], ['dtek', 'с. Новоолександрівка', 'вул. Шкільна', '12а']);
assert.equal((await db.getAddress(333)).state.found, undefined, 'новый адрес проверяется заново');
// Удалить
await bot.handleUpdate(click(FRIEND, 'a:del'));
assert.equal(await db.getAddress(333), null);
assert.match(last(333).text, /Адрес удалён/);
// Адрес по компании, которую бот больше не отслеживает (ДТЕК Дніпро): виден с пометкой, его можно изменить или удалить
await db.saveAddress({ chatId: 333, provider: 'dtek_dnem', city: 'м. Дніпро', street: 'вул. Тестова', house: '7' });
await bot.handleUpdate(msg(FRIEND, '/address'));
assert.match(last(333).text, /ДТЕК Дніпро: м\. Дніпро, вул\. Тестова, 7\n⛔ Эту компанию бот больше не отслеживает/);
assert.deepEqual(last(333).extra.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['a:new:1', 'a:del:1']);
await db.deleteAddress(333, 1);
// /stop убирает и адрес
await db.saveAddress({ chatId: 333, provider: 'dtek', city: 'м. Одеса', street: 'вул. Тестова', house: '1' });
await bot.handleUpdate(msg(FRIEND, '/stop'));
assert.equal(await db.getAddress(333), null);

// /remind: по желанию, несколько вариантов, включить/выключить
await bot.handleUpdate(msg(FRIEND, '/remind'));
let remind = last(333);
assert.match(remind.text, /Напоминание перед отключением[\s\S]*Сейчас: <b>выключены<\/b>[\s\S]*Сначала выбери подгруппу/);
assert.deepEqual(remind.extra.reply_markup.inline_keyboard[0].map((b) => b.callback_data), ['r:15', 'r:30', 'r:45', 'r:60']);
assert.deepEqual(remind.extra.reply_markup.inline_keyboard[1].map((b) => b.callback_data), ['r:done'], 'нечего выключать');
await bot.handleUpdate(click(FRIEND, 'r:60'));
await bot.handleUpdate(click(FRIEND, 'r:15'));
assert.deepEqual((await db.getUser(333)).reminders, [15, 60]);
remind = tg.sent.filter((m) => m.type === 'edit' && m.chatId === 333).at(-1);
assert.deepEqual(remind.extra.reply_markup.inline_keyboard[0].map((b) => b.text), ['✅ 15 мин', '30 мин', '45 мин', '✅ 60 мин']);
assert.match(remind.text, /Сейчас: <b>за 15, 60 мин<\/b>/);
assert.equal(remind.extra.reply_markup.inline_keyboard[1][0].callback_data, 'r:off');
await bot.handleUpdate(click(FRIEND, 'r:15')); // повторное нажатие выключает
assert.deepEqual((await db.getUser(333)).reminders, [60]);
await bot.handleUpdate(click(FRIEND, 'r:done'));
assert.match(tg.sent.filter((m) => m.type === 'edit').at(-1).text, /Напоминания включены: <b>за 60 мин<\/b>/);
await bot.handleUpdate(click(FRIEND, 'r:off'));
assert.deepEqual((await db.getUser(333)).reminders, []);
await bot.handleUpdate(click(FRIEND, 'r:999'));
assert.deepEqual((await db.getUser(333)).reminders, [], 'чужое значение не сохраняется');
// Кнопка из объявления открывает экран настроек
await bot.handleUpdate(click(FRIEND, 'r:menu'));
assert.match(tg.sent.filter((m) => m.type === 'edit').at(-1).text, /Напоминание перед отключением/);
// После выбора подгруппы «Готово» подсказывает /remind; /stop выключает напоминания
await bot.handleUpdate(click(FRIEND, 'g:dtek:6.2'));
await bot.handleUpdate(click(FRIEND, 'done'));
assert.match(tg.sent.filter((m) => m.type === 'edit').at(-1).text, /Напомнить за 15–60 минут[\s\S]*\/remind/);
await bot.handleUpdate(click(FRIEND, 'r:30'));
await bot.handleUpdate(click(FRIEND, 'done'));
assert.doesNotMatch(tg.sent.filter((m) => m.type === 'edit').at(-1).text, /\/remind/, 'напоминания уже включены — без подсказки');
await bot.handleUpdate(msg(FRIEND, '/stop'));
assert.deepEqual((await db.getUser(333)).reminders, []);
assert.match(last(333).text, /напоминаний/);

// Группы и чужие чаты игнорируются; кривые callback не ломают
await bot.handleUpdate({ message: { from: FRIEND, chat: { id: -100, type: 'group' }, text: '/start' } });
await bot.handleUpdate(click(FRIEND, 'g:dtek:9.9'));
await bot.handleUpdate(click(FRIEND, 'adm:ok:333'));
assert.equal((await db.getUser(333)).status, 'active');
console.log('bot: ok');
