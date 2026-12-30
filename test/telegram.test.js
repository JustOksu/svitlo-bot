// Клиент Telegram: при сбое сети — одна повторная попытка, отказ Telegram не повторяется.
import assert from 'node:assert/strict';
import { createTelegram } from '../lib/telegram.js';

const realFetch = globalThis.fetch;
let calls = 0;
let answers = [];
globalThis.fetch = async () => {
  calls++;
  const next = answers.shift();
  if (next instanceof Error) throw next;
  return { status: next.ok ? 200 : 403, json: async () => next };
};
const tg = createTelegram('test', { retryMs: 1 });
try {
  answers = [new TypeError('fetch failed'), { ok: true, result: { message_id: 7 } }];
  assert.equal((await tg.sendMessage(1, 'x')).message_id, 7);
  assert.equal(calls, 2);
  calls = 0;
  answers = [new TypeError('fetch failed'), new TypeError('fetch failed')];
  await assert.rejects(tg.sendMessage(1, 'x'), /fetch failed/);
  assert.equal(calls, 2);
  calls = 0;
  answers = [{ ok: false, error_code: 403, description: 'Forbidden: bot was blocked by the user' }];
  await assert.rejects(tg.sendMessage(1, 'x'), (e) => e.userGone);
  assert.equal(calls, 1);
} finally {
  globalThis.fetch = realFetch;
}
console.log('telegram: ok');
