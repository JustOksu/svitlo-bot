// ЦЕК (ПрАТ «ПЕЕМ «ЦЕК», cek.dp.ua): страница «Графік погодинних відключень».
// Форма отправляет POST queue=<черга|all>&date=YYYY-MM-DD, сервер отдаёт HTML.
// Если отключений нет — «На цей день відключень немає.». Если есть — в скрипте страницы заполняются
// массивы times1…times12 (по одному на очередь 1.1…6.2) с объектами { start_time, end_time, date },
// а для таблиц рисуются блоки .tableView.
import { GROUPS } from '../providers.js';
import { intervalsToSlots } from '../schedule.js';

export const CEK_URL = 'https://cek.dp.ua/index.php/cpojivaham/vidkliuchennia/2-uncategorised/921-grafik-pogodinikh-vidklyuchen.html';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// Возвращает { byGroup: { "6.2": [{date, slots}] }, unknown: [{date, snippet}] }
export async function fetchCek(dates, { url = CEK_URL } = {}) {
  const byGroup = {};
  const unknown = [];
  for (const date of dates) {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'User-Agent': UA, 'Accept-Language': 'uk-UA,uk;q=0.9' },
      body: new URLSearchParams({ queue: 'all', date }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) throw new Error(`ЦЕК ответил ${res.status} на дату ${date}`);
    const parsed = parseCekHtml(await res.text(), date);
    if (parsed.status === 'unknown') {
      unknown.push({ date, snippet: parsed.snippet });
      continue; // день не трогаем: лучше промолчать, чем разослать неправильный график
    }
    for (const g of GROUPS) {
      (byGroup[g] ||= []).push({ date, slots: intervalsToSlots(parsed.byGroup[g] || []) });
    }
  }
  return { byGroup, unknown };
}

// status: 'empty' — отключений нет; 'data' — есть интервалы; 'unknown' — страница не похожа на ожидаемую
export function parseCekHtml(html, date) {
  const byGroup = {};
  let found = false;

  // 1) Массивы times1…times12 из скрипта страницы
  for (const m of html.matchAll(/var\s+times(\d{1,2})\s*=\s*(\[[\s\S]*?\])\s*;/g)) {
    const group = GROUPS[Number(m[1]) - 1];
    if (!group) continue;
    const items = parseTimeItems(m[2]).filter((it) => !it.date || it.date.startsWith(date));
    if (items.length) {
      byGroup[group] = items.map(({ from, to }) => ({ from, to }));
      found = true;
    }
  }
  if (found) return { status: 'data', byGroup };

  // 2) Запасной путь: текст таблиц — заголовок «6.2 черга» и под ним интервалы «10:00 - 13:00»
  const text = html
    .replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<option[\s\S]*?<\/option>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ');
  const parts = text.split(/(?=\b[1-6]\.[12]\s*черг)/i);
  for (const part of parts) {
    const g = part.match(/^([1-6]\.[12])\s*черг/i)?.[1];
    if (!g) continue;
    const ranges = [...part.matchAll(/(\d{1,2}:\d{2})(?::\d{2})?\s*[-–—]\s*(\d{1,2}:\d{2})/g)].map((r) => ({ from: r[1], to: r[2] }));
    if (ranges.length) {
      byGroup[g] = ranges;
      found = true;
    }
  }
  if (found) return { status: 'data', byGroup };

  if (/відключень\s+немає/i.test(text)) return { status: 'empty', byGroup: {} };

  const i = text.search(/Графіки відключення/i);
  return { status: 'unknown', byGroup: {}, snippet: text.slice(Math.max(0, i), i + 600).trim() };
}

// Объекты вида {"start_time":"10:00:00","end_time":"13:00:00","date":"2026-12-06"} — JSON или JS-литерал.
function parseTimeItems(arrayText) {
  const items = [];
  for (const obj of arrayText.matchAll(/\{[^{}]*\}/g)) {
    const get = (key) => obj[0].match(new RegExp(`["']?${key}["']?\\s*:\\s*["']([^"']*)["']`))?.[1];
    const start = get('start_time');
    const end = get('end_time');
    if (!start || !end) continue;
    items.push({ from: start.slice(0, 5), to: end.slice(0, 5), date: get('date') || null });
  }
  return items;
}
