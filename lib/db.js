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
export async function listUsers() {
  return sql`SELECT u.*, COALESCE(string_agg(s.provider || ':' || s.grp, ', ' ORDER BY s.provider, s.grp), '') AS subs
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
export async function clearSubscriptions(chatId) {
  await sql`DELETE FROM subscriptions WHERE chat_id = ${chatId}`;
}
// Подгруппы, на которые кто-то активно подписан: [{provider, grp, chat_ids: [...]}]
export async function activeSubscriptionGroups() {
  return sql`SELECT s.provider, s.grp, array_agg(s.chat_id) AS chat_ids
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
