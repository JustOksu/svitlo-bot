// Картинка с графиком: HTML-карточка, снятая скриншотом в том же браузере.
import { OFF, MAYBE, dayLabel, intervals } from './schedule.js';
import { escapeHtml } from './message.js';

// Цвета полосы одинаковые в обеих темах: зелёный — свет есть, красный — отключение, жёлтый — возможно.
const COLORS = { on: '#3fb56b', off: '#e5484d', maybe: '#f5a524' };

export const THEMES = ['dark', 'light'];
export const DEFAULT_THEME = 'dark';
export const themeOf = (value) => (THEMES.includes(value) ? value : DEFAULT_THEME);

// Ключи готовых картинок в таблице images: /now по подгруппе и «Все графики» (mine — подсвеченные подгруппы через запятую)
export const nowImageKey = (providerId, grp, theme) => `now:${providerId}:${grp}:${themeOf(theme)}`;
export const overviewKey = (providerId, date, theme, mine = '') => `all:${providerId}:${date}:${themeOf(theme)}:${mine}`;

const PALETTES = {
  dark: {
    page: '#12161d', card: '#1c2029', border: '#2b303b', title: '#f3f4f6', text: '#e6e8eb',
    muted: '#8b95a3', legend: '#c3c9d2', badgeText: '#38bdf8', badgeBg: '#0b3a52',
    mineBg: '#0b3a52', mineText: '#38bdf8',
  },
  light: {
    page: '#eef0f3', card: '#ffffff', border: '#ffffff', title: '#1b1f24', text: '#1b1f24',
    muted: '#6b7280', legend: '#374151', badgeText: '#ffffff', badgeBg: '#2563eb',
    mineBg: '#dbeafe', mineText: '#1d4ed8',
  },
};

export async function renderSchedulePng(browser, { provider, group, days, changed, update, theme }) {
  const context = await browser.newContext({ deviceScaleFactor: 2, viewport: { width: 1000, height: 600 } });
  try {
    const page = await context.newPage();
    await page.setContent(buildHtml({ provider, group, days, changed, update, theme }), { waitUntil: 'load' });
    return await page.locator('#card').screenshot({ type: 'png' });
  } finally {
    await context.close();
  }
}

export function buildHtml({ provider, group, days, changed, update, theme }) {
  const p = PALETTES[themeOf(theme)];
  const kindByDate = new Map(changed.map((d) => [d.date, d.kind]));
  const hoursHeader = Array.from({ length: 24 }, (_, h) => `<div class="h">${String(h).padStart(2, '0')}</div>`).join('');

  const rows = days
    .map((day) => {
      const cells = [];
      for (let h = 0; h < 24; h++) {
        const a = day.slots[h * 2];
        const b = day.slots[h * 2 + 1];
        cells.push(`<div class="cell"><i style="background:${color(a)}"></i><i style="background:${color(b)}"></i></div>`);
      }
      const kind = kindByDate.get(day.date);
      const badge = kind ? `<span class="badge">${kind === 'new' ? 'новый' : 'изменён'}</span>` : '';
      return `<div class="row"><div class="day">${escapeHtml(dayLabel(day.date))}${badge}</div><div class="grid">${cells.join('')}</div></div>`;
    })
    .join('');

  return `<!doctype html><html><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; margin: 0; }
    body { background: ${p.page}; font-family: "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; padding: 20px; }
    #card { width: 960px; background: ${p.card}; border: 1px solid ${p.border}; border-radius: 16px; padding: 24px 24px 18px; color: ${p.text}; }
    h1 { font-size: 24px; font-weight: 700; color: ${p.title}; }
    .sub { color: ${p.muted}; font-size: 14px; margin: 4px 0 18px; }
    .row { display: flex; align-items: center; margin-bottom: 10px; }
    .day { width: 130px; font-size: 16px; font-weight: 600; display: flex; flex-direction: column; gap: 4px; }
    .badge { font-size: 11px; font-weight: 600; color: ${p.badgeText}; background: ${p.badgeBg}; border-radius: 6px; padding: 2px 6px; width: fit-content; }
    .grid, .hours { display: grid; grid-template-columns: repeat(24, 1fr); gap: 3px; flex: 1; }
    .hours { margin: 0 0 6px 130px; }
    .h { font-size: 11px; color: ${p.muted}; text-align: center; }
    .cell { display: flex; height: 38px; border-radius: 5px; overflow: hidden; }
    .cell i { flex: 1; }
    .legend { display: flex; gap: 18px; margin-top: 14px; font-size: 13px; color: ${p.legend}; align-items: center; }
    .legend span::before { content: ""; display: inline-block; width: 12px; height: 12px; border-radius: 3px; margin-right: 6px; vertical-align: -1px; background: var(--c); }
    .upd { margin-left: auto; color: ${p.muted}; }
  </style></head><body><div id="card">
    <h1>График отключений · подгруппа ${escapeHtml(group)}</h1>
    <div class="sub">${escapeHtml(provider.title)}</div>
    <div class="hours">${hoursHeader}</div>
    ${rows}
    <div class="legend">
      <span style="--c:${COLORS.on}">свет есть</span>
      <span style="--c:${COLORS.off}">отключение</span>
      <span style="--c:${COLORS.maybe}">возможно</span>
      <span class="upd">${update ? 'Обновлено: ' + escapeHtml(update) : ''}</span>
    </div>
  </div></body></html>`;
}

// ---- Сводная картинка: все подгруппы компании за один день ----
// byGroup: { "1.1": slots[48], ... }; nowMin — минуты от полуночи для линии «сейчас» (null — без линии);
// mine — подгруппы пользователя, их строки подсвечиваются.
export async function renderOverviewPng(browser, opts) {
  const context = await browser.newContext({ deviceScaleFactor: 2, viewport: { width: 1200, height: 900 } });
  try {
    const page = await context.newPage();
    await page.setContent(buildOverviewHtml(opts), { waitUntil: 'load' });
    return await page.locator('#card').screenshot({ type: 'png' });
  } finally {
    await context.close();
  }
}

export function buildOverviewHtml({ provider, date, byGroup, update, nowMin = null, mine = [], theme }) {
  const p = PALETTES[themeOf(theme)];
  const groups = Object.keys(byGroup);
  const hoursHeader = Array.from({ length: 24 }, (_, h) => `<div class="h">${String(h).padStart(2, '0')}</div>`).join('');
  const rows = groups
    .map((grp) => {
      const slots = byGroup[grp];
      const cells = [];
      for (let h = 0; h < 24; h++) {
        cells.push(`<div class="cell"><i style="background:${color(slots[h * 2])}"></i><i style="background:${color(slots[h * 2 + 1])}"></i></div>`);
      }
      const off = intervals(slots, OFF).map((i) => `${i.from}–${i.to}`);
      const maybe = intervals(slots, MAYBE).map((i) => `<span class="maybe">${i.from}–${i.to}</span>`);
      const text = off.length || maybe.length ? [...off, ...maybe].join(', ') : '<span class="none">без отключений</span>';
      const cls = mine.includes(grp) ? 'row mine' : 'row';
      return `<div class="${cls}"><div class="grp">${escapeHtml(grp)}</div><div class="grid">${cells.join('')}</div><div class="iv">${text}</div></div>`;
    })
    .join('');

  // Линия «сейчас» поверх сетки
  const now = nowMin === null ? '' : `<div class="now" style="left:calc(${(nowMin / 1440) * 100}% - 1px)"><span>${clock(nowMin)}</span></div>`;

  return `<!doctype html><html><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; margin: 0; }
    body { background: ${p.page}; font-family: "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; padding: 20px; }
    #card { width: 1160px; background: ${p.card}; border: 1px solid ${p.border}; border-radius: 16px; padding: 24px 24px 18px; color: ${p.text}; }
    .top { display: flex; align-items: baseline; justify-content: space-between; }
    h1 { font-size: 28px; font-weight: 700; color: ${p.title}; }
    .prov { color: ${p.muted}; font-size: 15px; }
    .sub { color: ${p.muted}; font-size: 14px; margin: 4px 0 40px; }
    .hours, .row { display: grid; grid-template-columns: 56px 1fr 250px; align-items: center; gap: 12px; }
    .hours { margin-bottom: 8px; }
    .hh { display: grid; grid-template-columns: repeat(24, 1fr); gap: 3px; }
    .h { font-size: 11px; color: ${p.muted}; text-align: center; }
    .rows { position: relative; }
    .row { padding: 4px 6px; margin: 0 -6px 4px; border-radius: 8px; }
    .row.mine { background: ${p.mineBg}; }
    .row.mine .grp { color: ${p.mineText}; }
    .grp { font-size: 17px; font-weight: 700; }
    .grid { display: grid; grid-template-columns: repeat(24, 1fr); gap: 3px; }
    .cell { display: flex; height: 30px; border-radius: 4px; overflow: hidden; }
    .cell i { flex: 1; }
    .iv { font-size: 13px; color: ${p.legend}; line-height: 1.3; font-variant-numeric: tabular-nums; }
    .iv .maybe { color: ${COLORS.maybe}; }
    .iv .none { color: ${p.muted}; }
    .nowlayer { position: absolute; top: 0; bottom: 4px; left: 68px; right: 262px; pointer-events: none; }
    .now { position: absolute; top: -4px; bottom: 0; width: 2px; background: ${p.title}; }
    .now span { position: absolute; top: -50px; left: 50%; transform: translateX(-50%); font-size: 12px; font-weight: 700; color: ${p.card}; background: ${p.title}; border-radius: 6px; padding: 1px 6px; white-space: nowrap; }
    .legend { display: flex; gap: 18px; margin-top: 14px; font-size: 13px; color: ${p.legend}; align-items: center; }
    .legend span::before { content: ""; display: inline-block; width: 12px; height: 12px; border-radius: 3px; margin-right: 6px; vertical-align: -1px; background: var(--c); }
    .legend .you::before { background: ${p.mineBg}; border: 1px solid ${p.mineText}; }
    .upd { margin-left: auto; color: ${p.muted}; }
  </style></head><body><div id="card">
    <div class="top"><h1>${escapeHtml(dayTitle(date))}</h1><div class="prov">${escapeHtml(provider.title)}</div></div>
    <div class="sub">График отключений по подгруппам</div>
    <div class="hours"><div></div><div class="hh">${hoursHeader}</div><div></div></div>
    <div class="rows">${rows}<div class="nowlayer">${now}</div></div>
    <div class="legend">
      <span style="--c:${COLORS.on}">свет есть</span>
      <span style="--c:${COLORS.off}">отключение</span>
      <span style="--c:${COLORS.maybe}">возможно</span>
      ${mine.length ? '<span class="you">твоя подгруппа</span>' : ''}
      <span class="upd">${update ? 'Обновлено: ' + escapeHtml(update) : ''}</span>
    </div>
  </div></body></html>`;
}

// «Среда, 16 декабря»
function dayTitle(ymd) {
  const d = new Date(`${ymd}T12:00:00Z`);
  const s = new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', weekday: 'long', day: 'numeric', month: 'long' }).format(d);
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function clock(min) {
  return `${String(Math.floor(min / 60)).padStart(2, '0')}:${String(min % 60).padStart(2, '0')}`;
}

function color(state) {
  if (state === OFF) return COLORS.off;
  if (state === MAYBE) return COLORS.maybe;
  return COLORS.on;
}
