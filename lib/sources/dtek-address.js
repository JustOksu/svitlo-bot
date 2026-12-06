// Поиск дома на сайте ДТЕК и разбор текущего отключения по адресу.
// Сайт отвечает на POST /ua/ajax method=getHomeNum (city + street) списком домов улицы:
// { "12/4": { sub_type, start_date, end_date, sub_type_reason: ["GPV6.2"] }, ... }

const STREET_PREFIX = /^(вул\.?|вулиця|ул\.?|улица|пров\.?|провулок|переулок|пр-т|просп\.?|проспект|бул\.?|бульвар|узвіз|пл\.?|площа|шосе|туп\.?|тупик|дорога|майдан|алея|набережна|проїзд|в'їзд|сквер)\s+/i;

// Варианты написания улицы: ДТЕК часто пишет «вул. Філатова Академіка», а люди — «Академіка Філатова».
export function streetCandidates(input) {
  const raw = String(input || '').trim().replace(/\s+/g, ' ').replace(/^(\S+?),\s*/, '$1 ');
  const m = raw.match(STREET_PREFIX);
  let prefix = m ? m[1].toLowerCase() : 'вул.';
  if (/^(ул|вул|вулиця|улица)/.test(prefix)) prefix = 'вул.';
  const rest = m ? raw.slice(m[0].length) : raw;
  const words = rest.split(' ').filter(Boolean);
  const out = [`${prefix} ${words.join(' ')}`, `${prefix} ${[...words].reverse().join(' ')}`, raw];
  return [...new Set(out)];
}

const norm = (s) => String(s).toLowerCase().replace(/[\s«»"'’`]/g, '').replace(/[ʼ']/g, '');

// Слова улицы без префикса, без учёта порядка — для поиска в полном списке улиц.
function streetWords(s) {
  return String(s).toLowerCase().replace(STREET_PREFIX, '').replace(/[.,]/g, ' ').split(/\s+/).filter(Boolean).sort().join(' ');
}

export function findStreetInList(list, input) {
  const target = streetWords(input.replace(/^(\S+?),\s*/, '$1 '));
  return list.find((name) => streetWords(name) === target) || null;
}

export function findHouse(houses, house) {
  const want = norm(house);
  const key = Object.keys(houses).find((k) => k !== '-' && norm(k) === want);
  return key ? { key, info: houses[key] } : null;
}

// Код, который выполняется внутри страницы ДТЕК (там есть cookie сессии и csrf-токен).
export async function ajaxGetHomeNum({ city, street }) {
  const csrf = document.querySelector('meta[name="csrf-token"]')?.content || '';
  const body = new URLSearchParams({
    method: 'getHomeNum',
    'data[0][name]': 'city',
    'data[0][value]': city,
    'data[1][name]': 'street',
    'data[1][value]': street,
    'data[2][name]': 'house_num',
    'data[2][value]': '',
  });
  const res = await fetch('/ua/ajax', {
    method: 'POST',
    credentials: 'same-origin',
    headers: {
      'X-CSRF-Token': csrf,
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    },
    body,
  });
  return res.json();
}

export async function lookupHome(page, { city, street, house }) {
  const tried = [];
  const tryStreet = async (name) => {
    tried.push(name);
    const res = await page.evaluate(ajaxGetHomeNum, { city, street: name }).catch(() => null);
    const houses = res && res.data && typeof res.data === 'object' ? res.data : null;
    if (!houses || !Object.keys(houses).some((k) => k !== '-')) return null;
    const found = findHouse(houses, house);
    if (found) return { street: name, house: found.key, info: found.info };
    const similar = Object.keys(houses).filter((k) => norm(k).startsWith(norm(house).split('/')[0])).slice(0, 10);
    throw new Error(`Улица «${name}» найдена, но дома «${house}» в ней нет. Похожие номера: ${similar.join(', ') || '—'}`);
  };

  for (const name of streetCandidates(street)) {
    const hit = await tryStreet(name);
    if (hit) return hit;
  }

  // Запасной путь: полный список улиц, если сайт встраивает его в страницу.
  const streets = await page
    .evaluate((c) => {
      const s = typeof DisconSchedule !== 'undefined' && DisconSchedule.streets;
      if (!s) return null;
      return Array.isArray(s) ? s : s[c] || null;
    }, city)
    .catch(() => null);
  if (Array.isArray(streets)) {
    const name = findStreetInList(streets, street);
    if (name && !tried.includes(name)) {
      const hit = await tryStreet(name);
      if (hit) return hit;
    }
  }
  throw new Error(`Адрес не найден на сайте ДТЕК. Пробовал: ${city}, ${tried.join(' / ')}`);
}

// ---- Текущее отключение по адресу ----

export function parseOutage(info) {
  const subType = String(info?.sub_type || '').trim();
  const start = String(info?.start_date || '').trim();
  const end = String(info?.end_date || '').trim();
  const queues = [].concat(info?.sub_type_reason || []).map(String);
  const active = Boolean(subType || start);
  // Отключения строго по графику и так видны в графике — о них отдельно не пишем.
  const bySchedule = /стабілізац/i.test(subType) || (/згідно\s+графік/i.test(subType) && !/без\s+застосування/i.test(subType));
  return { active, bySchedule, subType, start, end, queues, fingerprint: `${subType}|${start}|${end}` };
}

// ---- Адреса пользователей ----

// Один и тот же дом у нескольких пользователей ищем на сайте один раз
export function addressKey({ city, street, house }) {
  return [city, street, house].map((s) => String(s || '').trim().toLowerCase().replace(/\s+/g, ' ')).join('|');
}

// «Одеса» → «м. Одеса»; «с. Фонтанка», «смт Авангард» оставляем как есть (так их пишет сайт ДТЕК)
export function normalizeCity(input) {
  const s = String(input || '').trim().replace(/\s+/g, ' ');
  if (!s) return '';
  if (/^(м|с|смт|сщ|с-ще|селище|село|місто)\.?\s/i.test(s)) return s.replace(/^м\s/i, 'м. ').replace(/^с\s/i, 'с. ');
  return `м. ${s}`;
}
