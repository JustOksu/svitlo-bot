// Разбор страницы ЦЕК.
import assert from 'node:assert/strict';
import { parseCekHtml } from '../lib/sources/cek.js';
import { intervals, OFF } from '../lib/schedule.js';
import { intervalsToSlots } from '../lib/schedule.js';

const shell = (inner, script = '') =>
  `<form method="post"><select id="queue" name="queue"><option value="6.2" selected> 6.2 черга </option></select></form>
   <h2 class="queue-heading" id="heading">Усі відключення</h2><div class="form-container">${inner}</div>
   <script>window.onload = function() { ${script} }</script>`;

// Настоящий ответ ЦЕК 06.12.2026 (сокращён): отключений нет
const empty = shell('<h2 class="no-records-message">На цей день відключень немає.</h2>', "updateColors('on');");
assert.equal(parseCekHtml(empty, '2026-12-06').status, 'empty');

// Массивы times1…times12 (6.2 = times12), JSON и JS-литерал, чужая дата отбрасывается
const withTimes = shell('', `var times1 = [{"start_time":"08:00:00","end_time":"11:00:00","date":"2026-12-07"}];
  var times11 = [{start_time: '19:30:00', end_time: '22:00:00', date: '2026-12-07'}];
  var times12 = [{"start_time":"10:00:00","end_time":"13:00:00","date":"2026-12-07"},{"start_time":"23:00:00","end_time":"00:00:00","date":"2026-12-07"},{"start_time":"05:00:00","end_time":"06:00:00","date":"2026-12-08"}];`);
const r = parseCekHtml(withTimes, '2026-12-07');
assert.equal(r.status, 'data');
assert.deepEqual(r.byGroup['6.2'], [{ from: '10:00', to: '13:00' }, { from: '23:00', to: '00:00' }]);
assert.deepEqual(r.byGroup['6.1'], [{ from: '19:30', to: '22:00' }]);
assert.deepEqual(intervals(intervalsToSlots(r.byGroup['6.2']), OFF), [{ from: '10:00', to: '13:00' }, { from: '23:00', to: '24:00' }]);

// Запасной путь: таблицы текстом
const table = shell('<div class="tableView"><h3>3.1 черга</h3><p>14:00 - 16:30</p></div><div class="tableView"><h3>3.2 черга</h3><p>14:00:00 – 18:00:00</p></div>');
const t = parseCekHtml(table, '2026-12-07');
assert.equal(t.status, 'data');
assert.deepEqual(t.byGroup['3.2'], [{ from: '14:00', to: '18:00' }]);

// Непонятная страница — не «отключений нет», а unknown
const weird = shell('<p>Технічні роботи на сайті</p>');
assert.equal(parseCekHtml(weird, '2026-12-07').status, 'unknown');

// Округление наружу до получаса
assert.deepEqual(intervals(intervalsToSlots([{ from: '10:15', to: '12:40' }]), OFF), [{ from: '10:00', to: '13:00' }]);
console.log('cek: ok');
