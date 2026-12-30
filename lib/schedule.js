// Общий формат графика: день = 48 получасовых слотов (0 — свет есть, 1 — отключение, 2 — возможно).
// Источник (ДТЕК) приводит свои данные к этому формату.

export const ON = 0;
export const OFF = 1;
export const MAYBE = 2;

export const TZ = 'Europe/Kyiv';

// ---- ДТЕК: DisconSchedule.fact.data = { "<unix ts начала суток>": { "GPV6.2": { "1": "yes", ..., "24": "no" } } }
// Час "1" — это 00:00–01:00. first / second — нет первые / вторые 30 минут, m* — «возможно».
export const HOUR_VALUE = {
  yes: [ON, ON],
  no: [OFF, OFF],
  first: [OFF, ON],
  second: [ON, OFF],
  maybe: [MAYBE, MAYBE],
  mfirst: [MAYBE, ON],
  msecond: [ON, MAYBE],
};

// Все подгруппы ДТЕК: { "6.2": [ {date, slots}, ... ], ... }
export function dtekFactToDays(fact, now = new Date()) {
  const today = kyivDate(now);
  const byGroup = {};
  for (const [tsKey, groups] of Object.entries(fact?.data || {})) {
    const ts = Number(tsKey);
    if (!Number.isFinite(ts)) continue;
    const date = kyivDate(new Date(ts * 1000));
    if (date < today) continue;
    for (const [key, hours] of Object.entries(groups || {})) {
      const m = key.match(/^GPV(\d\.\d)$/);
      if (!m || !hours) continue;
      const slots = [];
      for (let h = 1; h <= 24; h++) slots.push(...(HOUR_VALUE[String(hours[String(h)]).toLowerCase()] || [MAYBE, MAYBE]));
      (byGroup[m[1]] ||= []).push({ date, slots });
    }
  }
  for (const days of Object.values(byGroup)) days.sort((a, b) => a.date.localeCompare(b.date));
  return byGroup;
}

// Интервалы «HH:MM–HH:MM» → 48 слотов. Края округляются наружу до получаса (отключение не прячем).
export function intervalsToSlots(intervals) {
  const slots = new Array(48).fill(ON);
  for (const { from, to } of intervals) {
    const a = Math.floor(toMinutes(from) / 30);
    let b = Math.ceil(toMinutes(to) / 30);
    if (b === 0 || b <= a) b = 48; // «23:00–00:00» и интервалы до конца суток
    for (let i = a; i < Math.min(b, 48); i++) slots[i] = OFF;
  }
  return slots;
}

function toMinutes(hhmm) {
  const [h, m] = String(hhmm).split(':').map(Number);
  return (h % 24) * 60 + (m || 0);
}

export const fingerprint = (slots) => slots.join('');

// Отпечаток набора дней: по нему понятно, совпадает ли сохранённая картинка с текущим графиком
export const daysKey = (days) => days.map((d) => `${d.date}:${d.fingerprint}`).join('|');

// Непрерывные интервалы с заданным состоянием: [{ from: "08:00", to: "11:30" }]
export function intervals(slots, state) {
  const out = [];
  for (let i = 0; i < slots.length; i++) {
    if (slots[i] !== state) continue;
    let j = i;
    while (j + 1 < slots.length && slots[j + 1] === state) j++;
    out.push({ from: slotTime(i), to: slotTime(j + 1) });
    i = j;
  }
  return out;
}

export function offMinutes(slots) {
  return slots.filter((s) => s === OFF).length * 30;
}

export function hasOutages(slots) {
  return slots.some((s) => s !== ON);
}

export function slotTime(slot) {
  const m = slot * 30;
  return `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
}

// Дата в Киеве: "YYYY-MM-DD"
export function kyivDate(date = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date);
}

// Время по Киеву (день "YYYY-MM-DD" + минуты от полуночи) → момент времени (Date), с учётом перехода на летнее время
export function kyivTime(ymd, minutes) {
  const [y, m, d] = ymd.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d, 0, minutes);
  let t = wall - tzOffset(new Date(wall)) * 60000;
  const again = tzOffset(new Date(t));
  if (wall - again * 60000 !== t) t = wall - again * 60000;
  return new Date(t);
}

// Смещение Киева от UTC в минутах (+120 зимой, +180 летом)
function tzOffset(date) {
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: TZ, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(date)
      .map((x) => [x.type, x.value]),
  );
  const asUtc = Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second);
  return Math.round((asUtc - Math.floor(date.getTime() / 1000) * 1000) / 60000);
}

export function addDays(ymd, n) {
  const d = new Date(`${ymd}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// «пн, 07.12»
export function dayLabel(ymd) {
  const d = new Date(`${ymd}T12:00:00Z`);
  return new Intl.DateTimeFormat('ru-RU', { timeZone: 'UTC', weekday: 'short', day: '2-digit', month: '2-digit' }).format(d);
}

// Что изменилось относительно сохранённых отпечатков { "YYYY-MM-DD": "0001..." }
export function diffDays(days, saved, { notifyEmptyNewDay }) {
  const changed = [];
  for (const d of days) {
    const fp = fingerprint(d.slots);
    const prev = saved[d.date];
    if (prev === fp) continue;
    if (prev === undefined && !notifyEmptyNewDay && !hasOutages(d.slots)) continue;
    changed.push({ ...d, kind: prev === undefined ? 'new' : 'changed' });
  }
  return changed;
}
