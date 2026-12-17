// Vercel Function: одноразовая настройка. Открыть в браузере после деплоя:
//   https://<твой-проект>.vercel.app/api/setup?key=<WEBHOOK_SECRET>
// Создаёт таблицы в Neon, подключает webhook и меню команд бота. Повторный запуск безопасен.
import { migrate } from '../lib/db.js';
import { createTelegram } from '../lib/telegram.js';

export default async function handler(req, res) {
  const secret = process.env.WEBHOOK_SECRET;
  if (!secret || req.query.key !== secret) return res.status(401).json({ ok: false, error: 'неверный key' });

  const tg = createTelegram(process.env.TELEGRAM_BOT_TOKEN);
  const url = `https://${req.headers['x-forwarded-host'] || req.headers.host}/api/telegram`;
  try {
    await migrate();
    await tg.call('setWebhook', { url, secret_token: secret, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
    await tg.call('setMyCommands', {
      commands: [
        { command: 'groups', description: 'Выбрать компанию и подгруппы' },
        { command: 'now', description: 'Текущий график' },
        { command: 'all', description: 'Все подгруппы одной картинкой' },
        { command: 'remind', description: 'Напоминать за 15–60 минут до отключения' },
        { command: 'theme', description: 'Тёмная или светлая картинка графика' },
        { command: 'address', description: 'Мои адреса: аварийные отключения по дому' },
        { command: 'stop', description: 'Отписаться от всего' },
        { command: 'help', description: 'Помощь' },
      ],
    });
    const me = await tg.getMe();
    res.status(200).json({ ok: true, bot: `@${me.username}`, webhook: url, next: `Напиши боту /start: https://t.me/${me.username}` });
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
}
