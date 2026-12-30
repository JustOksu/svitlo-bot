// Резервный источник графиков (outage-data-ua): разбор и отказ от непонятных или старых данных.
import assert from 'node:assert/strict';
import { parseBackup, emergencyKind } from '../lib/sources/dtek-backup.js';
import { fingerprint } from '../lib/schedule.js';

const now = new Date('2026-12-30T20:51:00Z');
const midnight = Date.parse('2026-12-29T22:00:00Z') / 1000; // 30.12 00:00 по Киеву
const hours = (over = {}) => Object.fromEntries(Array.from({ length: 24 }, (_, i) => [String(i + 1), over[i + 1] || 'yes']));
const json = (over = {}) => ({
  lastUpdated: '2026-12-30T20:31:22.610Z',
  lastUpdateStatus: { ok: true },
  fact: { update: null, data: { [midnight]: { 'GPV6.2': hours({ 11: 'second', 12: 'no', 13: 'no' }) } } },
  ...over,
});

const res = parseBackup(json(), now);
assert.deepEqual(res.byGroup['6.2'].map((d) => `${d.date}:${fingerprint(d.slots)}`), [`2026-12-30:${'0'.repeat(21)}11111${'0'.repeat(22)}`]);
assert.equal(res.update, '30.12.2026 22:31 (резервный источник)', 'время — по Киеву');
assert.equal(res.at.toISOString(), '2026-12-30T20:31:22.610Z');
assert.equal(parseBackup(json({ fact: { ...json().fact, update: '30.12.2026 13:17' } }), now).update, '30.12.2026 13:17 (резервный источник)');

assert.throws(() => parseBackup({}, now), /нет графика/);
assert.throws(() => parseBackup(json({ lastUpdateStatus: { ok: false } }), now), /не удалось/);
assert.throws(() => parseBackup(json({ lastUpdated: '2026-12-28T20:00:00Z' }), now), /устарели/);
assert.throws(() => parseBackup(json({ lastUpdated: undefined }), now), /устарели/);
assert.throws(() => parseBackup(json({ fact: { data: { [midnight]: { 'GPV6.2': hours({ 5: 'broken' }) } } } }), now), /непонятное значение «broken»/);
assert.throws(() => parseBackup(json({ fact: { data: { [midnight]: { 'GPV6.2': { 1: 'yes' } } } } }), now), /непонятное значение/, 'неполные сутки');
// Экстренные отключения: сочетания, которые проект публиковал 30.12.2026, и отмена
assert.deepEqual(
  [['disruption', null], ['active', true], ['unknown', false], ['unknown', true], ['partial', null], ['cleared', false], ['cleared', null]].map(([bulletin, emergency]) => emergencyKind({ bulletin, emergency })),
  ['partial', 'active', 'unknown', 'active', 'partial', 'none', 'unknown'],
);
assert.equal(emergencyKind(undefined), 'unknown');
console.log('dtek-backup: ok');
