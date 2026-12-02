// Probe round 2: (a) Noon market/currency mechanics — can we get Egypt (EGP) from Actions?
// (b) Amazon EG via real Chrome (Playwright) — does a browser pass where HTTP clients got 503?
import { gotScraping } from 'got-scraping';
import { chromium } from 'playwright-core';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const challenge = (t) => /captcha|cf-chl|challenge-platform|Attention Required|are you a robot|Robot Check|Enter the characters you see|Type the characters/i.test(t.slice(0, 40000));
const API = 'https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/search?q=iphone';

async function browser(url, headers = {}) {
  const t0 = Date.now();
  try {
    const r = await gotScraping({ url, headers: { 'accept-language': 'en-US,en;q=0.9,ar;q=0.8', ...headers }, timeout: { request: 30000 }, retry: { limit: 0 }, throwHttpErrors: false, cookieJar: undefined });
    return { status: r.statusCode, ms: Date.now() - t0, text: r.body, headers: r.headers, url: r.url };
  } catch (e) { return { status: 0, ms: Date.now() - t0, text: '', error: String(e).slice(0, 160) }; }
}
function noonDeep(text) {
  try {
    const j = JSON.parse(text);
    const h = j.hits?.[0] ?? {};
    const flat = JSON.stringify(j).slice(0, 400000);
    const currencies = [...new Set([...flat.matchAll(/"(?:currency|currency_code|price_currency)"\s*:\s*"([A-Z]{3})"/g)].map((m) => m[1]))];
    const countries = [...new Set([...flat.matchAll(/"(?:country|country_code|market|store_code|locale)"\s*:\s*"([A-Za-z_-]{2,12})"/g)].map((m) => m[1]))].slice(0, 8);
    return { json: true, nbHits: j.nbHits, price: h.price, sale: h.sale_price, sku: h.sku, currencies, countries, hitKeys: Object.keys(h) };
  } catch { return { json: false, head: text.slice(0, 200) }; }
}
const log = (name, r, extra = {}) => console.log(JSON.stringify({ name, status: r.status, ms: r.ms, error: r.error ?? null, ...extra }));

console.log('== NOON deep inspect ==');
let r = await browser(API); log('noon-deep', r, noonDeep(r.text)); await sleep(1500);

console.log('== NOON country param variants ==');
for (const u of [`${API}&country=eg`, `${API}&country_code=EG`, 'https://www.noon.com/egypt-en/_vs/nc/mp-customer-catalog-api/api/v3/u/search?q=iphone']) {
  r = await browser(u); log('noon-variant', r, { url: u.slice(0, 90), ...noonDeep(r.text) }); await sleep(1500);
}

console.log('== NOON session flow: egypt-en home -> cookies -> API ==');
const home = await browser('https://www.noon.com/egypt-en/');
const setCookie = home.headers?.['set-cookie'];
log('noon-home-eg', home, { finalUrl: home.url, setCookieCount: Array.isArray(setCookie) ? setCookie.length : 0, challenge: challenge(home.text) });
const cookieHeader = (Array.isArray(setCookie) ? setCookie : []).map((c) => c.split(';')[0]).join('; ');
if (cookieHeader) { await sleep(1500); r = await browser(API, { cookie: cookieHeader }); log('noon-api-with-session', r, noonDeep(r.text)); }

console.log('== AMAZON via real Chrome (Playwright) ==');
const CHROME = process.env.CHROME_PATH ?? '/usr/bin/google-chrome';
let br = null;
try { br = await chromium.launch({ executablePath: CHROME, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] }); } catch (e) { console.log(JSON.stringify({ name: 'chrome-launch', error: String(e).slice(0, 200) })); }
if (br) {
  for (const [name, url] of [['amz-search-chrome', 'https://www.amazon.eg/s?k=iphone'], ['amz-bestsellers-chrome', 'https://www.amazon.eg/gp/bestsellers'], ['amz-deals-chrome', 'https://www.amazon.eg/deals']]) {
    const t0 = Date.now();
    const page = await br.newPage();
    try {
      const resp = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 });
      await page.waitForTimeout(3000);
      const html = await page.content();
      const cards = (html.match(/data-component-type="s-search-result"/g) ?? []).length;
      const priceNodes = (html.match(/a-price-whole/g) ?? []).length;
      const asinLinks = (html.match(/\/dp\/[A-Z0-9]{10}/g) ?? []).length;
      console.log(JSON.stringify({ name, status: resp?.status() ?? null, ms: Date.now() - t0, bytes: html.length, cards, priceNodes, asinLinks, challenge: challenge(html), title: (await page.title()).slice(0, 80) }));
    } catch (e) { console.log(JSON.stringify({ name, error: String(e).slice(0, 200), ms: Date.now() - t0 })); }
    await page.close().catch(() => undefined);
    await sleep(2000);
  }
  await br.close().catch(() => undefined);
}
console.log('PROBE2 DONE');
