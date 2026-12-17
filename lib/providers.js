// Компании (операторы сетей), за которыми следит бот, и их подгруппы.

export const GROUPS = ['1.1', '1.2', '2.1', '2.2', '3.1', '3.2', '4.1', '4.2', '5.1', '5.2', '6.1', '6.2'];

export const PROVIDERS = {
  dtek: {
    id: 'dtek',
    title: 'ДТЕК Одеські електромережі',
    short: 'ДТЕК Одеса',
    // ДТЕК публикует день целиком, поэтому даже «без отключений» на новый день — полезная новость
    notifyEmptyNewDay: true,
    url: 'https://www.dtek-oem.com.ua/ua/shutdowns',
    hint: 'Свою подгруппу можно узнать по адресу на dtek-oem.com.ua/ua/shutdowns.',
    // На сайте можно найти дом и текущее отключение по нему (getHomeNum) — значит, работает /address
    defaultCity: 'м. Одеса',
  },
  cek: {
    id: 'cek',
    title: 'ЦЕК (Дніпро та область)',
    short: 'ЦЕК',
    // ЦЕК отвечает «відключень немає» и тогда, когда график ещё не опубликован, — молчим, пока не появятся отключения
    notifyEmptyNewDay: false,
    hint: 'Свою очередь можно узнать на cek.dp.ua или в квитанции.',
  },
};

// Компании, которые бот больше не отслеживает. Подписки и адреса по ним остаются в базе, но не проверяются и не показываются
// (адрес виден в /address с пометкой, чтобы его можно было изменить или удалить).
export const REMOVED_PROVIDERS = {
  dtek_dnem: { short: 'ДТЕК Дніпро', title: 'ДТЕК Дніпровські електромережі' },
};

export function isValidGroup(g) {
  return GROUPS.includes(g);
}

// Компании, по которым можно указать адрес (/address): сайт ДТЕК умеет искать дом
export const ADDRESS_PROVIDERS = Object.values(PROVIDERS).filter((p) => p.defaultCity);
