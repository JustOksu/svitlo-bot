import assert from 'node:assert/strict';
import fs from 'node:fs';
import { dtekFactToDays, diffDays, intervals, OFF, fingerprint } from '../lib/schedule.js';
import { extractFactFromHtml } from '../lib/sources/dtek.js';

const fact = JSON.parse(fs.readFileSync(new URL('./fact-sample.json', import.meta.url)));
const byGroup = dtekFactToDays(fact, new Date(fact.today * 1000 + 3600e3));
assert.equal(Object.keys(byGroup).length, 12);
const days = byGroup['3.1'];
assert.deepEqual(intervals(days[0].slots, OFF)[0], { from: '08:00', to: '10:00' });
const saved = Object.fromEntries(days.map((d) => [d.date, fingerprint(d.slots)]));
assert.equal(diffDays(days, saved, { notifyEmptyNewDay: true }).length, 0);
assert.equal(diffDays(days, {}, { notifyEmptyNewDay: true })[0].kind, 'new');
const allOn = [{ date: '2099-01-01', slots: new Array(48).fill(0) }];
assert.equal(diffDays(allOn, {}, { notifyEmptyNewDay: false }).length, 0, 'ЦЕК: пустой новый день — молчим');
assert.equal(diffDays(allOn, { '2099-01-01': '1'.repeat(48) }, { notifyEmptyNewDay: false }).length, 1, 'ЦЕК: отключения отменили — сообщаем');
assert.equal(extractFactFromHtml('<script>DisconSchedule.fact = {"data":{},"update":"x {y}"};</script>').update, 'x {y}');
console.log('schedule: ok');
