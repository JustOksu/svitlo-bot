// Картинка с графиком: HTML-карточка, снятая скриншотом в том же браузере.
import { OFF, MAYBE, dayLabel } from './schedule.js';
import { escapeHtml } from './message.js';

// Цвета полосы одинаковые в обеих темах: зелёный — свет есть, красный — отключение, жёлтый — возможно.
const COLORS = { on: '#3fb56b', off: '#e5484d', maybe: '#f5a524' };

export const THEMES = ['dark', 'light'];
export const DEFAULT_THEME = 'dark';
export const themeOf = (value) => (THEMES.includes(value) ? value : DEFAULT_THEME);

const PALETTES = {
  dark: {
    page: '#12161d', card: '#1c2029', border: '#2b303b', title: '#f3f4f6', text: '#e6e8eb',
    muted: '#8b95a3', legend: '#c3c9d2', badgeText: '#38bdf8', badgeBg: '#0b3a52',
  },
  light: {
    page: '#eef0f3', card: '#ffffff', border: '#ffffff', title: '#1b1f24', text: '#1b1f24',
    muted: '#6b7280', legend: '#374151', badgeText: '#ffffff', badgeBg: '#2563eb',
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

function color(state) {
  if (state === OFF) return COLORS.off;
  if (state === MAYBE) return COLORS.maybe;
  return COLORS.on;
}
