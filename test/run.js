// npm test — все проверки по очереди
for (const f of ['schedule', 'telegram', 'dtek-address', 'dtek-backup', 'db', 'bot', 'reminders', 'checker']) await import(`./${f}.test.js`);
