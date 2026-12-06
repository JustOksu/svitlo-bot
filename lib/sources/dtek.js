// Получение данных с сайта ДТЕК.
// Сайт закрыт антибот-защитой, поэтому страница открывается в настоящем браузере (Playwright):
// график читается из объекта DisconSchedule.fact, а данные по дому — запросом getHomeNum изнутри страницы.
import { chromium } from 'playwright';
import { lookupHome } from './dtek-address.js';
import { dtekFactToDays } from '../schedule.js';

const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export async function launchBrowser(chromePath) {
  return chromium.launch({
    headless: true,
    executablePath: chromePath,
    args: ['--disable-blink-features=AutomationControlled', '--no-sandbox'],
  });
}

export const DTEK_URL = 'https://www.dtek-oem.com.ua/ua/shutdowns';

// Возвращает { byGroup: { "6.2": [{date, slots}] }, update, home, homeError }.
// Ошибка поиска адреса не ломает получение графика.
export async function fetchDtek(browser, { url = DTEK_URL, address = null } = {}) {
  const context = await browser.newContext({
    locale: 'uk-UA',
    timezoneId: 'Europe/Kyiv',
    userAgent: USER_AGENT,
    viewport: { width: 1366, height: 900 },
  });
  try {
    const page = await context.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60_000 });

    // Защита может сначала показать заглушку и перезагрузить страницу — ждём появления данных.
    const readFact = () =>
      typeof DisconSchedule !== 'undefined' && DisconSchedule && DisconSchedule.fact && DisconSchedule.fact.data
        ? DisconSchedule.fact
        : null;
    await page.waitForFunction(readFact, null, { timeout: 45_000 }).catch(() => {});

    let fact = await page.evaluate(readFact).catch(() => null);
    if (!fact) fact = extractFactFromHtml(await page.content());
    if (!fact || !fact.data) {
      const title = await page.title().catch(() => '');
      throw new Error(`На странице нет DisconSchedule.fact (заголовок: "${title}"). Возможно, сработала антибот-защита.`);
    }

    let home = null;
    let homeError = null;
    if (address) {
      try {
        home = await lookupHome(page, address);
      } catch (err) {
        homeError = err.message;
      }
    }
    return { byGroup: dtekFactToDays(fact), update: fact.update || null, home, homeError };
  } finally {
    await context.close();
  }
}

// Запасной путь: вытащить JSON из текста «DisconSchedule.fact = {...}» в HTML.
export function extractFactFromHtml(html) {
  const marker = html.indexOf('DisconSchedule.fact');
  if (marker === -1) return null;
  const start = html.indexOf('{', marker);
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let quote = '';
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (ch === '\\') i++;
      else if (ch === quote) inString = false;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = true;
      quote = ch;
    } else if (ch === '{') depth++;
    else if (ch === '}' && --depth === 0) {
      try {
        return JSON.parse(html.slice(start, i + 1));
      } catch {
        return null;
      }
    }
  }
  return null;
}
