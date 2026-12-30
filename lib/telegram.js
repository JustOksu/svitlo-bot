// Telegram Bot API без сторонних библиотек (работает и в Vercel, и в GitHub Actions).

export class TelegramError extends Error {
  constructor(method, json, status) {
    super(`Telegram ${method}: ${json.description || status}`);
    this.code = json.error_code || status;
    // 403 — пользователь заблокировал бота; 400 «chat not found» — чата больше нет
    this.userGone = this.code === 403 || /chat not found|user is deactivated/i.test(json.description || '');
  }
}

export function createTelegram(token, { retryMs = 2000 } = {}) {
  async function call(method, params = {}, file) {
    let body;
    let headers;
    if (file) {
      body = new FormData();
      for (const [k, v] of Object.entries(params)) if (v !== undefined) body.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
      body.append(file.field, new Blob([file.data], { type: file.type }), file.name);
    } else {
      body = JSON.stringify(params);
      headers = { 'Content-Type': 'application/json' };
    }
    const request = () => fetch(`https://api.telegram.org/bot${token}/${method}`, { method: 'POST', body, headers });
    // Сеть моргнула (ответа нет совсем) — ещё одна попытка. Отказ самого Telegram не повторяем.
    const res = await request().catch(async () => {
      await new Promise((r) => setTimeout(r, retryMs));
      return request();
    });
    const json = await res.json().catch(() => ({}));
    if (!json.ok) throw new TelegramError(method, json, res.status);
    return json.result;
  }

  return {
    call,
    sendMessage: (chatId, text, extra = {}) =>
      call('sendMessage', { chat_id: chatId, text, parse_mode: 'HTML', link_preview_options: { is_disabled: true }, ...extra }),
    editMessageText: (chatId, messageId, text, extra = {}) =>
      call('editMessageText', { chat_id: chatId, message_id: messageId, text, parse_mode: 'HTML', ...extra }),
    answerCallbackQuery: (id, text) => call('answerCallbackQuery', { callback_query_id: id, text }),
    // photo: Buffer (первая отправка) или file_id (повторная — без повторной загрузки)
    sendPhoto: (chatId, photo, caption, extra = {}) =>
      typeof photo === 'string'
        ? call('sendPhoto', { chat_id: chatId, photo, caption, parse_mode: 'HTML', ...extra })
        : call('sendPhoto', { chat_id: chatId, caption, parse_mode: 'HTML', ...extra }, { field: 'photo', data: photo, type: 'image/png', name: 'schedule.png' }),
    deleteMessage: (chatId, messageId) => call('deleteMessage', { chat_id: chatId, message_id: messageId }),
    getMe: () => call('getMe'),
  };
}
