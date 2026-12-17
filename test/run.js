// npm test — все проверки по очереди
for (const f of ['schedule', 'dtek-address', 'db', 'bot', 'reminders', 'checker']) await import(`./${f}.test.js`);
