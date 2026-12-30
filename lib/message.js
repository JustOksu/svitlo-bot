// Тексты сообщений (Telegram, parse_mode HTML).
import { intervals, offMinutes, OFF, MAYBE, dayLabel } from './schedule.js';

export function escapeHtml(s) {
  return String(s ?? '').replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' })[c]);
}

function dayLines(day, mark = '') {
  const lines = [`📅 <b>${dayLabel(day.date)}</b>${mark}`];
  const off = intervals(day.slots, OFF);
  const maybe = intervals(day.slots, MAYBE);
  if (!off.length && !maybe.length) {
    lines.push('   ✅ отключений нет');
  } else {
    for (const i of off) lines.push(`   🔴 ${i.from}–${i.to}`);
    for (const i of maybe) lines.push(`   🟡 возможно ${i.from}–${i.to}`);
    if (off.length) lines.push(`   без света: ${formatDuration(offMinutes(day.slots))}`);
  }
  return lines;
}

// Подпись к картинке при изменении графика (до 1024 символов).
export function buildCaption({ provider, group, days, changed, update }) {
  const kinds = new Map(changed.map((d) => [d.date, d.kind]));
  const lines = [`⚡️ <b>График изменился</b> — ${escapeHtml(provider.short)}, подгруппа <b>${group}</b>`, ''];
  for (const day of days) {
    const kind = kinds.get(day.date);
    lines.push(...dayLines(day, kind === 'new' ? ' 🆕' : kind === 'changed' ? ' ✏️' : ''), '');
  }
  if (update) lines.push(`<i>Обновлено: ${escapeHtml(update)}</i>`);
  return lines.join('\n').trim();
}

// Текущий график текстом (для /now и сразу после подписки).
export function buildScheduleText({ provider, group, days, update }) {
  const lines = [`<b>${escapeHtml(provider.short)} · подгруппа ${group}</b>`];
  if (!days.length) {
    lines.push('Графика пока нет — пришлю, как только появится.');
  } else {
    for (const day of days) lines.push(...dayLines(day));
  }
  if (update) lines.push(`<i>Обновлено: ${escapeHtml(update)}</i>`);
  return lines.join('\n');
}

function formatDuration(min) {
  const h = Math.floor(min / 60);
  const m = min % 60;
  return m ? `${h} ч ${m} мин` : `${h} ч`;
}

// ---- Отключение по адресу (только для админа) ----

export function addressLabel(address, home) {
  return `${address.city}, ${home?.street || address.street}, ${home?.house || address.house}`;
}

export function buildOutageText({ address, home, outage, previous }) {
  const where = escapeHtml(addressLabel(address, home));
  if (!outage.active) {
    return `💡 <b>По данным ДТЕК отключение по адресу снято</b>\n${where}\n\nБыло: ${escapeHtml(previous?.subType || 'отключение')}`;
  }
  const sameOutage = previous?.active && previous.start === outage.start && previous.subType === outage.subType;
  const head = sameOutage ? '⏱ <b>ДТЕК обновил прогноз по отключению</b>' : '🚨 <b>Отключение по адресу</b>';
  const lines = [head, where, ''];
  if (outage.subType) lines.push(`Причина: ${escapeHtml(outage.subType)}`);
  if (outage.start) lines.push(`Начало: ${escapeHtml(outage.start)}`);
  if (outage.end) lines.push(`Ориентировочное восстановление: <b>${escapeHtml(outage.end)}</b>`);
  return lines.join('\n');
}

// ---- Экстренные отключения по области: state — meta «emergency:<компания>» { kind: active | partial } ----
export function emergencyNote(state) {
  if (state?.kind === 'active') return '\n🚨 <i>Экстренные отключения: график сейчас не действует</i>';
  if (state?.kind === 'partial') return '\n⚠️ <i>Возможны отключения вне графика</i>';
  return '';
}

export function emergencyText(provider, kind) {
  const tail = '\n\nПодробности — в канале ДТЕК @dtek_ua. Когда отключения отменят, бот сообщит.';
  if (kind === 'partial') {
    return `⚠️ <b>Возможны отключения вне графика</b>\n\nДТЕК сообщает об аварии или экстренных отключениях в части ${provider.region}. График может не соблюдаться.${tail}`;
  }
  return `🚨 <b>Экстренные отключения в ${provider.region}</b>\n\nПлановый график сейчас не действует: свет могут отключить в любое время.${tail}`;
}

// announced — ДТЕК прямо объявил об отмене; иначе просто давно нет сообщений
export function emergencyOverText(announced) {
  return announced
    ? '✅ <b>Экстренные отключения отменены</b>\n\nСнова действует плановый график: /now'
    : 'ℹ️ <b>Новых сообщений об экстренных отключениях нет</b>\n\nОбъявления об отмене бот не нашёл. Ориентируйся на плановый график (/now), но отключения вне его ещё возможны.';
}
