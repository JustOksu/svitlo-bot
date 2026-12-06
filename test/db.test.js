// Проверка SQL на настоящем Postgres (PGlite).
import assert from 'node:assert/strict';
import { memoryDb } from './helpers.js';

const db = await memoryDb();
await db.migrate(); // повторно — без ошибок

const u = await db.upsertUser({ chatId: 1, name: 'Юрий', username: 'yurii', status: null });
assert.equal(u.status, 'pending', 'новый пользователь без статуса — pending');
await db.upsertUser({ chatId: 1, name: 'Юрий', username: 'yurii', status: 'active' });
assert.equal((await db.upsertUser({ chatId: 1, name: 'Юрий Н', username: 'yurii', status: null })).status, 'active', 'обновление имени не трогает статус');

await db.createInvite('abc', 2, 1);
assert.equal(await db.useInvite('abc'), true);
assert.equal(await db.useInvite('abc'), true);
assert.equal(await db.useInvite('abc'), false, 'приглашение закончилось');

assert.equal(await db.toggleSubscription(1, 'dtek', '6.2'), true);
assert.equal(await db.toggleSubscription(1, 'cek', '1.1'), true);
assert.equal(await db.toggleSubscription(1, 'cek', '1.1'), false);
assert.deepEqual((await db.getSubscriptions(1)).map((s) => `${s.provider}:${s.grp}`), ['dtek:6.2']);

await db.upsertUser({ chatId: 2, name: 'Сосед', username: null, status: 'active' });
await db.toggleSubscription(2, 'dtek', '6.2');
await db.upsertUser({ chatId: 3, name: 'Ждёт', username: null, status: 'pending' });
await db.toggleSubscription(3, 'dtek', '6.2');
const groups = await db.activeSubscriptionGroups();
assert.equal(groups.length, 1);
assert.deepEqual(groups[0].chat_ids.map(Number).sort(), [1, 2], 'pending-пользователи рассылку не получают');

await db.storeDays('dtek', '6.2', [{ date: '2026-12-06', fingerprint: '000' }, { date: '2026-12-07', fingerprint: '111' }]);
await db.storeDays('dtek', '6.2', [{ date: '2026-12-07', fingerprint: '101' }]);
assert.deepEqual((await db.getStoredDays('dtek', '6.2', '2026-12-07')).map((r) => [r.day, r.fingerprint]), [['2026-12-07', '101']]);
await db.pruneDays('2026-12-07');
assert.equal((await db.getStoredDays('dtek', '6.2', '2000-01-01')).length, 1);

// Адреса: сохранение, смена со сбросом состояния, только активные пользователи
await db.saveAddress({ chatId: 1, provider: 'dtek', city: 'м. Одеса', street: 'вул. Тестова', house: '1' });
await db.setAddressState(1, { announced: true, found: { queue: '6.2' } });
assert.equal((await db.getAddress(1)).state.found.queue, '6.2');
await db.saveAddress({ chatId: 1, provider: 'dtek_dnem', city: 'м. Дніпро', street: 'вул. Тестова', house: '2' });
assert.deepEqual((await db.getAddress(1)).state, {}, 'новый адрес — состояние с нуля');
await db.saveAddress({ chatId: 3, provider: 'dtek', city: 'м. Одеса', street: 'вул. Тестова', house: '3' });
assert.deepEqual((await db.activeAddresses()).map((a) => Number(a.chat_id)), [1], 'адреса pending-пользователей не проверяются');
assert.equal(await db.deleteAddress(3), true);
assert.equal(await db.deleteAddress(3), false);
await db.setDraft(2, { step: 'street', provider: 'dtek', city: 'м. Одеса' });
assert.deepEqual((await db.getUser(2)).draft, { step: 'street', provider: 'dtek', city: 'м. Одеса' });
await db.setDraft(2, null);
assert.equal((await db.getUser(2)).draft, null);

await db.setMeta('x', { a: 1 });
assert.deepEqual(await db.getMeta('x'), { a: 1 });
assert.equal(await db.getMeta('нет', 'по умолчанию'), 'по умолчанию');
assert.ok((await db.listUsers()).find((r) => Number(r.chat_id) === 1).subs.includes('dtek:6.2'));
// Два адреса: номер 1 и 2, удаление по номеру и всех сразу
await db.saveAddress({ chatId: 1, slot: 2, provider: 'dtek', city: 'м. Одеса', street: 'вул. Друга', house: '5' });
assert.deepEqual((await db.getAddresses(1)).map((a) => `${a.slot}:${a.street}`), ['1:вул. Тестова', '2:вул. Друга']);
await db.setAddressState(1, { announced: true }, 2);
assert.deepEqual((await db.getAddress(1, 1)).state, {}, 'состояние второго адреса не задевает первый');
assert.equal((await db.activeAddresses()).length, 2);
assert.equal(await db.deleteAddress(1, 2), true);
assert.equal((await db.getAddresses(1)).length, 1);
await db.saveAddress({ chatId: 1, slot: 2, provider: 'dtek', city: 'м. Одеса', street: 'вул. Друга', house: '5' });
assert.equal(await db.deleteAddress(1), true);
assert.equal((await db.getAddresses(1)).length, 0, 'без номера — удаляются все');

// Миграция базы из версии с одним адресом (PRIMARY KEY chat_id): адрес сохраняется как №1, можно добавить №2
const { PGlite } = await import('@electric-sql/pglite');
const old = new PGlite();
db.setSqlClient(async (strings, ...values) => (await old.query(strings.reduce((acc, s, i) => acc + s + (i < values.length ? `$${i + 1}` : ''), ''), values)).rows);
await old.exec(`CREATE TABLE users (chat_id BIGINT PRIMARY KEY, name TEXT, username TEXT, status TEXT NOT NULL DEFAULT 'pending', invited_by TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
  CREATE TABLE addresses (chat_id BIGINT PRIMARY KEY REFERENCES users(chat_id) ON DELETE CASCADE, provider TEXT NOT NULL, city TEXT NOT NULL,
    street TEXT NOT NULL, house TEXT NOT NULL, state JSONB NOT NULL DEFAULT '{}'::jsonb, updated_at TIMESTAMPTZ NOT NULL DEFAULT now());
  INSERT INTO users (chat_id, status) VALUES (7, 'active');
  INSERT INTO addresses (chat_id, provider, city, street, house, state) VALUES (7, 'dtek', 'м. Одеса', 'вул. Стара', '1', '{"announced":true}');`);
await db.migrate();
await db.migrate(); // повторно — без ошибок
assert.deepEqual((await db.getAddress(7)).state, { announced: true }, 'старый адрес на месте как №1');
await db.saveAddress({ chatId: 7, slot: 2, provider: 'dtek', city: 'м. Одеса', street: 'вул. Нова', house: '2' });
assert.deepEqual((await db.getAddresses(7)).map((a) => a.slot), [1, 2]);
console.log('db: ok');
