// Neon Postgres (через HTTP-драйвер — работает и в Vercel Functions, и в GitHub Actions).
import { neon } from '@neondatabase/serverless';

let sqlClient;
// Для тестов: подменить клиент (например, на PGlite — настоящий Postgres в памяти).
export function setSqlClient(client) {
  sqlClient = client;
}
export function sql(...args) {
  if (!sqlClient) {
    if (!process.env.DATABASE_URL) throw new Error('Не задан DATABASE_URL');
    sqlClient = neon(process.env.DATABASE_URL);
  }
  return sqlClient(...args);
}

// Таблицы создаются сами при первом запуске (CREATE IF NOT EXISTS).
export async function migrate() {
  await sql`CREATE TABLE IF NOT EXISTS users (
    chat_id     BIGINT PRIMARY KEY,
    name        TEXT,
    username    TEXT,
    status      TEXT NOT NULL DEFAULT 'pending',   -- pending | active | blocked | gone
    invited_by  TEXT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  await sql`CREATE TABLE IF NOT EXISTS subscriptions (
    chat_id   BIGINT NOT NULL REFERENCES users(chat_id) ON DELETE CASCADE,
    provider  TEXT NOT NULL,
    grp       TEXT NOT NULL,
    PRIMARY KEY (chat_id, provider, grp)
  )`;
  await sql`CREATE TABLE IF NOT EXISTS invites (
    code        TEXT PRIMARY KEY,
    uses_left   INT NOT NULL DEFAULT 1,
    created_by  BIGINT,
    created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
  await sql`CREATE TABLE IF NOT EXISTS schedules (
    provider    TEXT NOT NULL,
    grp         TEXT NOT NULL,
    day         TEXT NOT NULL,               -- YYYY-MM-DD (Киев)
    fingerprint TEXT NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (provider, grp, day)
  )`;
  await sql`CREATE TABLE IF NOT EXISTS meta (
    key   TEXT PRIMARY KEY,
    value JSONB
  )`;
  // Незаконченный ввод адреса в диалоге с ботом: { step, provider, city, street }
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS draft JSONB`;
  // Адрес пользователя для уведомлений об аварийных отключениях (один на пользователя).
  // state — что checker уже сообщил: { announced, errorSent, error, found: {street, house, queue}, outage }
  await sql`CREATE TABLE IF NOT EXISTS addresses (
    chat_id     BIGINT NOT NULL REFERENCES users(chat_id) ON DELETE CASCADE,
    slot        SMALLINT NOT NULL DEFAULT 1,  -- 1 или 2: у пользователя до двух адресов
    provider    TEXT NOT NULL,
    city        TEXT NOT NULL,
    street      TEXT NOT NULL,
    house       TEXT NOT NULL,
    state       JSONB NOT NULL DEFAULT '{}'::jsonb,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (chat_id, slot)
  )`;
  // Таблица из версии с одним адресом: добавить slot и сделать ключ (chat_id, slot)
  await sql`ALTER TABLE addresses ADD COLUMN IF NOT EXISTS slot SMALLINT NOT NULL DEFAULT 1`;
  await sql`DO $$ BEGIN
    IF NOT EXISTS (SELECT 1 FROM information_schema.key_column_usage
                   WHERE table_name = 'addresses' AND constraint_name = 'addresses_pkey' AND column_name = 'slot') THEN
      ALTER TABLE addresses DROP CONSTRAINT addresses_pkey;
      ALTER TABLE addresses ADD PRIMARY KEY (chat_id, slot);
    END IF;
  END $$`;
  // Напоминания перед отключением: за сколько минут предупреждать, например [15, 60]. Пусто — выключены.
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS reminders JSONB NOT NULL DEFAULT '[]'::jsonb`;
  // Тема картинки графика: 'dark' (по умолчанию) или 'light'
  await sql`ALTER TABLE users ADD COLUMN IF NOT EXISTS theme TEXT NOT NULL DEFAULT 'dark'`;
  // Какие напоминания уже отправлены (чтобы не повторять): key = "dtek:6.2:2026-12-06T14:00:15"
  await sql`CREATE TABLE IF NOT EXISTS reminder_log (
    chat_id  BIGINT NOT NULL,
    key      TEXT NOT NULL,
    sent_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (chat_id, key)
  )`;
  // Готовые картинки графиков для /now и «Все графики»: checker рисует и кладёт сюда,
  // бот при первом показе загружает в Telegram и запоминает file_id (без служебных сообщений админу).
  // version — отпечаток графика, по которому нарисована картинка.
  await sql`CREATE TABLE IF NOT EXISTS images (
    key         TEXT PRIMARY KEY,
    version     TEXT NOT NULL,
    png         TEXT NOT NULL,               -- base64
    file_id     TEXT,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
  )`;
}

// ---- images: картинки графиков ----
export async function getImageInfo(key) {
  const rows = await sql`SELECT version, file_id FROM images WHERE key = ${key}`;
  return rows.length ? { version: rows[0].version, fileId: rows[0].file_id } : null;
}
export async function getImagePng(key) {
  const rows = await sql`SELECT png FROM images WHERE key = ${key}`;
  return rows.length ? Buffer.from(rows[0].png, 'base64') : null;
}
export async function saveImage(key, version, png) {
  await sql`INSERT INTO images (key, version, png) VALUES (${key}, ${version}, ${Buffer.from(png).toString('base64')})
            ON CONFLICT (key) DO UPDATE SET version = EXCLUDED.version, png = EXCLUDED.png, file_id = NULL, updated_at = now()`;
}
export async function setImageFileId(key, version, fileId) {
  await sql`UPDATE images SET file_id = ${fileId} WHERE key = ${key} AND version = ${version}`;
}
export async function pruneImages(olderThanDays = 3) {
  await sql`DELETE FROM images WHERE updated_at < now() - make_interval(days => ${olderThanDays})`;
}
// Для «Все графики»: какие подгруппы у каждого активного пользователя в каждой компании (и его тема)
export async function overviewCombos() {
  return sql`SELECT s.provider, u.theme, string_agg(s.grp, ',' ORDER BY s.grp) AS mine
             FROM subscriptions s JOIN users u ON u.chat_id = s.chat_id AND u.status = 'active'
             GROUP BY s.chat_id, s.provider, u.theme`;
}

// ---- meta: состояние checker'а (ошибки, отключение по адресу, время обновления у источника) ----
export async function getMeta(key, fallback = null) {
  const rows = await sql`SELECT value FROM meta WHERE key = ${key}`;
  return rows.length ? rows[0].value : fallback;
}
export async function setMeta(key, value) {
  await sql`INSERT INTO meta (key, value) VALUES (${key}, ${JSON.stringify(value)}::jsonb)
            ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`;
}

// ---- users ----
export async function getUser(chatId) {
  const rows = await sql`SELECT * FROM users WHERE chat_id = ${chatId}`;
  return rows[0] || null;
}
export async function upsertUser({ chatId, name, username, status, invitedBy }) {
  const rows = await sql`
    INSERT INTO users (chat_id, name, username, status, invited_by)
    VALUES (${chatId}, ${name}, ${username}, COALESCE(${status}::text, 'pending'), ${invitedBy ?? null})
    ON CONFLICT (chat_id) DO UPDATE SET
      name = EXCLUDED.name, username = EXCLUDED.username,
      status = COALESCE(${status}::text, users.status),
      invited_by = COALESCE(users.invited_by, EXCLUDED.invited_by)
    RETURNING *`;
  return rows[0];
}
export async function setUserStatus(chatId, status) {
  await sql`UPDATE users SET status = ${status} WHERE chat_id = ${chatId}`;
}
export async function setDraft(chatId, draft) {
  await sql`UPDATE users SET draft = ${draft ? JSON.stringify(draft) : null}::jsonb WHERE chat_id = ${chatId}`;
}

// ---- addresses ----
export const MAX_ADDRESSES = 2;

export async function getAddresses(chatId) {
  return sql`SELECT * FROM addresses WHERE chat_id = ${chatId} ORDER BY slot`;
}
export async function getAddress(chatId, slot = 1) {
  const rows = await sql`SELECT * FROM addresses WHERE chat_id = ${chatId} AND slot = ${slot}`;
  return rows[0] || null;
}
// Новый или изменённый адрес: состояние сбрасывается, checker проверит его заново.
export async function saveAddress({ chatId, slot = 1, provider, city, street, house, state = {} }) {
  await sql`INSERT INTO addresses (chat_id, slot, provider, city, street, house, state)
            VALUES (${chatId}, ${slot}, ${provider}, ${city}, ${street}, ${house}, ${JSON.stringify(state)}::jsonb)
            ON CONFLICT (chat_id, slot) DO UPDATE SET provider = EXCLUDED.provider, city = EXCLUDED.city, street = EXCLUDED.street,
              house = EXCLUDED.house, state = EXCLUDED.state, updated_at = now()`;
}
export async function setAddressState(chatId, state, slot = 1) {
  await sql`UPDATE addresses SET state = ${JSON.stringify(state)}::jsonb WHERE chat_id = ${chatId} AND slot = ${slot}`;
}
// Без slot — удалить все адреса пользователя
export async function deleteAddress(chatId, slot = null) {
  const rows = slot
    ? await sql`DELETE FROM addresses WHERE chat_id = ${chatId} AND slot = ${slot} RETURNING chat_id`
    : await sql`DELETE FROM addresses WHERE chat_id = ${chatId} RETURNING chat_id`;
  return rows.length > 0;
}
// Адреса активных пользователей — их проверяет checker
export async function activeAddresses() {
  return sql`SELECT a.* FROM addresses a JOIN users u ON u.chat_id = a.chat_id AND u.status = 'active' ORDER BY a.chat_id, a.slot`;
}
export async function activeUserIds() {
  return (await sql`SELECT chat_id FROM users WHERE status = 'active' ORDER BY chat_id`).map((r) => Number(r.chat_id));
}

// ---- тема картинки графика ----
export async function setTheme(chatId, theme) {
  await sql`UPDATE users SET theme = ${theme} WHERE chat_id = ${chatId}`;
}

// ---- напоминания перед отключением ----
export async function setReminders(chatId, minutes) {
  await sql`UPDATE users SET reminders = ${JSON.stringify(minutes)}::jsonb WHERE chat_id = ${chatId}`;
}
// Активные пользователи с включёнными напоминаниями и их подгруппы: [{chat_id, reminders, provider, grp}]
export async function reminderTargets() {
  return sql`SELECT u.chat_id, u.reminders, s.provider, s.grp
             FROM users u JOIN subscriptions s ON s.chat_id = u.chat_id
             WHERE u.status = 'active' AND jsonb_array_length(u.reminders) > 0
             ORDER BY u.chat_id, s.provider, s.grp`;
}
// true — напоминание ещё не отправлялось (и теперь помечено отправленным)
export async function claimReminder(chatId, key) {
  const rows = await sql`INSERT INTO reminder_log (chat_id, key) VALUES (${chatId}, ${key}) ON CONFLICT DO NOTHING RETURNING key`;
  return rows.length > 0;
}
export async function pruneReminderLog() {
  await sql`DELETE FROM reminder_log WHERE sent_at < now() - interval '3 days'`;
}

export async function listUsers() {
  return sql`SELECT u.*, COALESCE(string_agg(s.provider || ':' || s.grp, ', ' ORDER BY s.provider, s.grp), '') AS subs,
                    EXISTS (SELECT 1 FROM addresses a WHERE a.chat_id = u.chat_id) AS has_address
             FROM users u LEFT JOIN subscriptions s ON s.chat_id = u.chat_id
             GROUP BY u.chat_id ORDER BY u.created_at`;
}

// ---- invites ----
export async function createInvite(code, uses, createdBy) {
  await sql`INSERT INTO invites (code, uses_left, created_by) VALUES (${code}, ${uses}, ${createdBy})`;
}
// Атомарно «тратит» одно использование приглашения. true — приглашение было действительным.
export async function useInvite(code) {
  const rows = await sql`UPDATE invites SET uses_left = uses_left - 1 WHERE code = ${code} AND uses_left > 0 RETURNING code`;
  return rows.length > 0;
}

// ---- subscriptions ----
export async function getSubscriptions(chatId) {
  return sql`SELECT provider, grp FROM subscriptions WHERE chat_id = ${chatId} ORDER BY provider, grp`;
}
export async function toggleSubscription(chatId, provider, grp) {
  const del = await sql`DELETE FROM subscriptions WHERE chat_id = ${chatId} AND provider = ${provider} AND grp = ${grp} RETURNING grp`;
  if (del.length) return false;
  await sql`INSERT INTO subscriptions (chat_id, provider, grp) VALUES (${chatId}, ${provider}, ${grp}) ON CONFLICT DO NOTHING`;
  return true;
}
export async function deleteProviderSubscriptions(chatId, provider) {
  await sql`DELETE FROM subscriptions WHERE chat_id = ${chatId} AND provider = ${provider}`;
}
export async function clearSubscriptions(chatId) {
  await sql`DELETE FROM subscriptions WHERE chat_id = ${chatId}`;
}
// Подгруппы, на которые кто-то активно подписан: [{provider, grp, chat_ids: [...]}]
export async function activeSubscriptionGroups() {
  // themes[i] — тема картинки у chat_ids[i]
  return sql`SELECT s.provider, s.grp, array_agg(s.chat_id ORDER BY s.chat_id) AS chat_ids,
                    array_agg(u.theme ORDER BY s.chat_id) AS themes
             FROM subscriptions s JOIN users u ON u.chat_id = s.chat_id AND u.status = 'active'
             GROUP BY s.provider, s.grp`;
}

// ---- schedules (последний известный график) ----
export async function getStoredDays(provider, grp, fromDay) {
  return sql`SELECT day, fingerprint FROM schedules WHERE provider = ${provider} AND grp = ${grp} AND day >= ${fromDay} ORDER BY day`;
}
export async function storeDays(provider, grp, days) {
  for (const d of days) {
    await sql`INSERT INTO schedules (provider, grp, day, fingerprint) VALUES (${provider}, ${grp}, ${d.date}, ${d.fingerprint})
              ON CONFLICT (provider, grp, day) DO UPDATE SET fingerprint = EXCLUDED.fingerprint, updated_at = now()
              WHERE schedules.fingerprint <> EXCLUDED.fingerprint`;
  }
}
export async function pruneDays(beforeDay) {
  await sql`DELETE FROM schedules WHERE day < ${beforeDay}`;
}
