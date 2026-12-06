// Vercel Function: отправить напоминания «через N минут отключение», которые уже пора отправить.
// Нужна для точности: внешний планировщик (например, cron-job.org) открывает
//   https://<проект>.vercel.app/api/remind
// раз в 1–5 минут. Без него напоминания всё равно уходят при каждой проверке графиков (раз в 10 минут).
// Ключ не нужен: функция только досылает положенные напоминания, повторно ничего не отправляет,
// и не чаще раза в 50 секунд.
import * as db from '../lib/db.js';
import { createTelegram } from '../lib/telegram.js';
import { sendReminders } from '../lib/reminders.js';

const tg = createTelegram(process.env.TELEGRAM_BOT_TOKEN);

export default async function handler(req, res) {
  try {
    const last = await db.getMeta('remind:last-run');
    if (last && Date.now() - Date.parse(last) < 50_000) return res.status(200).json({ ok: true, skipped: 'слишком часто' });
    await db.setMeta('remind:last-run', new Date().toISOString());
    const result = await sendReminders({ db, tg });
    res.status(200).json({ ok: true, ...result });
  } catch (err) {
    console.error('remind failed:', err);
    res.status(500).json({ ok: false });
  }
}
