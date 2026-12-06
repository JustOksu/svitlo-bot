// Картинка с графиком: HTML-карточка, снятая скриншотом в том же браузере.
import { OFF, MAYBE, dayLabel } from './schedule.js';
import { escapeHtml } from './message.js';

const COLORS = { on: '#3fb56b', off: '#e5484d', maybe: '#f5a524' };

export async function renderSchedulePng(browser, { provider, group, days, changed, update }) {
  const context = await browser.newContext({ deviceScaleFactor: 2, viewport: { width: 1000, height: 600 } });
  try {
    const page = await context.newPage();
    await page.setContent(buildHtml({ provider, group, days, changed, update }), { waitUntil: 'load' });
    return await page.locator('#card').screenshot({ type: 'png' });
  } finally {
    await context.close();
  }
}

function buildHtml({ provider, group, days, changed, update }) {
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
    body { background: #eef0f3; font-family: "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; padding: 20px; }
    #card { width: 960px; background: #fff; border-radius: 16px; padding: 24px 24px 18px; color: #1b1f24; }
    h1 { font-size: 24px; font-weight: 700; }
    .sub { color: #6b7280; font-size: 14px; margin: 4px 0 18px; }
    .row { display: flex; align-items: center; margin-bottom: 10px; }
    .day { width: 130px; font-size: 16px; font-weight: 600; display: flex; flex-direction: column; gap: 4px; }
    .badge { font-size: 11px; font-weight: 600; color: #fff; background: #2563eb; border-radius: 6px; padding: 2px 6px; width: fit-content; }
    .grid, .hours { display: grid; grid-template-columns: repeat(24, 1fr); gap: 3px; flex: 1; }
    .hours { margin: 0 0 6px 130px; }
    .h { font-size: 11px; color: #6b7280; text-align: center; }
    .cell { display: flex; height: 38px; border-radius: 5px; overflow: hidden; }
    .cell i { flex: 1; }
    .legend { display: flex; gap: 18px; margin-top: 14px; font-size: 13px; color: #374151; align-items: center; }
    .legend span::before { content: ""; display: inline-block; width: 12px; height: 12px; border-radius: 3px; margin-right: 6px; vertical-align: -1px; background: var(--c); }
    .upd { margin-left: auto; color: #6b7280; }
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
