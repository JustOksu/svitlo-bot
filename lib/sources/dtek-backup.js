// Запасной источник графиков ДТЕК Одеса — когда сайт ДТЕК не пускает серверы GitHub.
// Публичный неофициальный проект uapowerguardkit/outage-data-ua: JSON в том же формате, что DisconSchedule.fact.
// Данных по домам (аварийные отключения по адресу) в нём нет — их даёт только сайт ДТЕК.
import { dtekFactToDays, HOUR_VALUE } from '../schedule.js';

export const BACKUP_URL = 'https://raw.githubusercontent.com/uapowerguardkit/outage-data-ua/main/data/odesa.json';
const MAX_AGE_MS = 48 * 3600_000;

export async function fetchDtekBackup({ url = BACKUP_URL, now = new Date() } = {}) {
  const res = await fetch(url, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`резервный источник ответил ${res.status}`);
  return parseBackup(await res.json(), now);
}

// Лучше промолчать, чем разослать неверный график: всё непонятное или старое — ошибка.
export function parseBackup(json, now = new Date()) {
  const data = json?.fact?.data;
  if (!data || typeof data !== 'object') throw new Error('резервный источник: нет графика');
  if (json.lastUpdateStatus?.ok === false) throw new Error('резервный источник: последнее обновление не удалось');
  const at = new Date(json.lastUpdated);
  if (!(now - at < MAX_AGE_MS)) throw new Error(`резервный источник: данные устарели (${json.lastUpdated || 'без даты'})`);
  for (const groups of Object.values(data)) {
    for (const [key, hours] of Object.entries(groups || {})) {
      for (let h = 1; h <= 24; h++) {
        const value = String(hours?.[String(h)]).toLowerCase();
        if (!Object.hasOwn(HOUR_VALUE, value)) throw new Error(`резервный источник: непонятное значение «${value.slice(0, 20)}» (${key}, час ${h})`);
      }
    }
  }
  return { at, emergency: emergencyKind(json.meta), byGroup: dtekFactToDays(json.fact, now), update: `${json.fact.update || kyivStamp(at)} (резервный источник)` };
}

// Экстренные отключения по области (проект берёт их из канала ДТЕК):
// active — график не действует; partial — авария или часть области; none — ДТЕК объявил об отмене;
// unknown — сообщений нет или канал не прочитался (это не отмена).
export function emergencyKind(meta) {
  const { bulletin, emergency } = meta || {};
  if (bulletin === 'partial' || bulletin === 'disruption') return 'partial';
  if (bulletin === 'active' || emergency === true) return 'active';
  return bulletin === 'cleared' && emergency === false ? 'none' : 'unknown';
}

function kyivStamp(date) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('ru-RU', { timeZone: 'Europe/Kyiv', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
      .formatToParts(date)
      .map((x) => [x.type, x.value]),
  );
  return `${p.day}.${p.month}.${p.year} ${p.hour}:${p.minute}`;
}
