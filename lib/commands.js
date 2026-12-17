// Меню команд бота («/» в Telegram). Ставит /api/setup и, если список изменился, проверка (checker) при запуске.
export const BOT_COMMANDS = [
  { command: 'groups', description: 'Выбрать компанию и подгруппы' },
  { command: 'now', description: 'Текущий график' },
  { command: 'all', description: 'Все подгруппы одной картинкой' },
  { command: 'remind', description: 'Напоминать за 15–60 минут до отключения' },
  { command: 'theme', description: 'Тёмная или светлая картинка графика' },
  { command: 'address', description: 'Мои адреса: аварийные отключения по дому' },
  { command: 'stop', description: 'Отписаться от всего' },
  { command: 'help', description: 'Помощь' },
];
