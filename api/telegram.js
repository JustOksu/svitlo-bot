// Vercel Function: Telegram webhook. Telegram присылает сюда каждое сообщение и нажатие кнопки.
import { createBot } from '../lib/bot.js';
import { createTelegram } from '../lib/telegram.js';

const tg = createTelegram(process.env.TELEGRAM_BOT_TOKEN);
const bot = createBot({ tg });

export default async function handler(req, res) {
  if (req.method !== 'POST') return res.status(200).send('ok');
  // Секрет из setWebhook: так никто, кроме Telegram, не сможет слать запросы от имени пользователей
  if (req.headers['x-telegram-bot-api-secret-token'] !== process.env.WEBHOOK_SECRET) {
    return res.status(401).send('unauthorized');
  }
  try {
    const update = typeof req.body === 'string' ? JSON.parse(req.body) : req.body;
    await bot.handleUpdate(update);
  } catch (err) {
    console.error('update failed:', err);
  }
  // Всегда 200: иначе Telegram будет повторять один и тот же update
  res.status(200).send('ok');
}
