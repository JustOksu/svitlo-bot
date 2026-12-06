import assert from 'node:assert/strict';
import { streetCandidates, findHouse, lookupHome, parseOutage, findStreetInList } from '../lib/sources/dtek-address.js';

assert.deepEqual(streetCandidates('вул, Петра Тестового'), ['вул. Петра Тестового', 'вул. Тестового Петра', 'вул Петра Тестового']);
assert.equal(streetCandidates('Петра Тестового')[1], 'вул. Тестового Петра');
assert.equal(findHouse({ '12/1': {}, '12/4': { x: 1 }, '12/40': {} }, '12/4').key, '12/4');
assert.equal(findHouse({ '12/40': {} }, '12/4'), null);
assert.equal(findStreetInList(['вул. Тестового Петра', 'вул. Генуезька'], 'Петра Тестового'), 'вул. Тестового Петра');

// Имитация сайта: ДТЕК знает улицу только как «вул. Тестового Петра»
const fakePage = {
  async evaluate(fn, arg) {
    if (arg && arg.street !== undefined) {
      return arg.street === 'вул. Тестового Петра'
        ? { result: true, data: { '12/4': { sub_type: '', start_date: '', end_date: '', sub_type_reason: ['GPV6.2'] } } }
        : { result: true, data: {} };
    }
    return null;
  },
};
const home = await lookupHome(fakePage, { city: 'м. Одеса', street: 'вул, Петра Тестового', house: '12/4' });
assert.equal(home.street, 'вул. Тестового Петра');
assert.deepEqual(home.info.sub_type_reason, ['GPV6.2']);
await assert.rejects(lookupHome(fakePage, { city: 'м. Одеса', street: 'Тестового', house: '9' }), /не найден/);

const emergency = parseOutage({ sub_type: 'Екстренні відключення (Аварійне без застосування графіку погодинних відключень)', start_date: '13:58 06.12.2026', end_date: '17:30 06.12.2026', sub_type_reason: ['GPV6.2'] });
assert.equal(emergency.active, true);
assert.equal(emergency.bySchedule, false);
const stab = parseOutage({ sub_type: 'Стабілізаційне відключення (Згідно графіку погодинних відключень)', start_date: '12:00 06.12.2026', end_date: '15:00 06.12.2026' });
assert.equal(stab.bySchedule, true);
assert.equal(parseOutage({ sub_type: '', start_date: '', end_date: '' }).active, false);
console.log('Проверки адреса пройдены');
