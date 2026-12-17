// Общие заглушки для тестов: настоящий Postgres в памяти (PGlite) вместо Neon и Telegram, который всё записывает.
import { PGlite } from '@electric-sql/pglite';
import * as db from '../lib/db.js';

export async function memoryDb() {
  const pg = new PGlite();
  db.setSqlClient(async (strings, ...values) => {
    const text = strings.reduce((acc, s, i) => acc + s + (i < values.length ? `$${i + 1}` : ''), '');
    return (await pg.query(text, values)).rows;
  });
  await db.migrate();
  return db;
}

export function fakeTelegram({ goneChats = [] } = {}) {
  const sent = [];
  let msgId = 100;
  const gone = new Set(goneChats.map(Number));
  const check = (chatId) => {
    if (gone.has(Number(chatId))) {
      const e = new Error('Forbidden: bot was blocked by the user');
      e.userGone = true;
      throw e;
    }
  };
  const calls = []; // прочие методы Bot API (setMyCommands и т.п.) — отдельно от сообщений
  return {
    sent,
    calls,
    async call(method, params = {}) {
      calls.push({ method, params });
      return true;
    },
    byChat: (id) => sent.filter((m) => Number(m.chatId) === Number(id)),
    async sendMessage(chatId, text, extra = {}) {
      check(chatId);
      sent.push({ type: 'message', chatId, text, extra });
      return { message_id: ++msgId };
    },
    async editMessageText(chatId, messageId, text, extra = {}) {
      sent.push({ type: 'edit', chatId, messageId, text, extra });
      return {};
    },
    async answerCallbackQuery(id, text) {
      sent.push({ type: 'answer', id, text });
    },
    async sendPhoto(chatId, photo, caption, extra = {}) {
      check(chatId);
      sent.push({ type: 'photo', chatId, photo: typeof photo === 'string' ? photo : `<upload ${photo.length} bytes>`, caption, extra });
      return { message_id: ++msgId, photo: [{ file_id: 'small' }, { file_id: 'FILE_ID_123' }] };
    },
    async deleteMessage(chatId, messageId) {
      sent.push({ type: 'delete', chatId, messageId });
      return true;
    },
    async getMe() {
      return { username: 'svitlo_test_bot' };
    },
  };
}

export const msg = (from, text) => ({ message: { from, chat: { id: from.id, type: 'private' }, text } });
export const click = (from, data, messageId = 1) => ({
  callback_query: { id: 'cq', from, data, message: { message_id: messageId, text: 'старое сообщение' } },
});
