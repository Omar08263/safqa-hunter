// Probe round 3: Noon Egypt market — does the egypt-en storefront HTML embed EGP hits?
// Also retries the catalog API with HTTP/1.1 (probe2 hit NGHTTP2 stream errors) + session cookies.
import { gotScraping } from 'got-scraping';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function browser(url, headers = {}) {
  const t0 = Date.now();
  try {
    const r = await gotScraping({ url, headers: { 'accept-language': 'en-US,en;q=0.9,ar;q=0.8', ...headers }, timeout: { request: 30000 }, retry: { limit: 0 }, throwHttpErrors: false, http2: false });
    return { status: r.statusCode, ms: Date.now() - t0, text: r.body, headers: r.headers, url: r.url };
  } catch (e) { return { status: 0, ms: Date.now() - t0, text: '', error: String(e).slice(0, 160) }; }
}
function deep(text) {
  try {
    const j = JSON.parse(text);
    const h = j.hits?.[0] ?? {};
    const flat = JSON.stringify(j).slice(0, 600000);
    const currencies = [...new Set([...flat.matchAll(/"(?:currency|currency_code|price_currency)"\s*:\s*"([A-Z]{3})"/g)].map((m) => m[1]))];
    return { json: true, nbHits: j.nbHits, price: h.price, sale: h.sale_price, sku: h.sku, name: (h.name ?? '').slice(0, 50), currencies };
  } catch { return { json: false, head: text.slice(0, 160) }; }
}
const log = (name, r, extra = {}) => console.log(JSON.stringify({ name, status: r.status, ms: r.ms, error: r.error ?? null, ...extra }));

const API = 'https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/search?q=iphone';
console.log('== NOON API http1.1 ==');
let r = await browser(API); log('noon-api-h1', r, deep(r.text)); await sleep(1500);

console.log('== NOON egypt-en search HTML (__NEXT_DATA__) ==');
r = await browser('https://www.noon.com/egypt-en/search/?q=iphone');
const m = r.text.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
let nd = null;
if (m) {
  try {
    const j = JSON.parse(m[1]);
    const flat = JSON.stringify(j);
    const currencies = [...new Set([...flat.matchAll(/"(?:currency|currency_code|price_currency)"\s*:\s*"([A-Z]{3})"/g)].map((x) => x[1]))];
    const prices = [...flat.matchAll(/"(?:sale_price|price)"\s*:\s*(\d+(?:\.\d+)?)/g)].slice(0, 6).map((x) => x[1]);
    const skus = [...flat.matchAll(/"sku"\s*:\s*"([A-Z0-9]+)"/g)].slice(0, 4).map((x) => x[1]);
    nd = { found: true, bytes: m[1].length, currencies, firstPrices: prices, firstSkus: skus, hasHits: /"hits"/.test(flat) };
  } catch (e) { nd = { found: true, parseError: String(e).slice(0, 120) }; }
} else nd = { found: false };
log('noon-eg-html', r, { bytes: r.text.length, nextData: nd, challenge: /captcha|challenge-platform/i.test(r.text.slice(0, 30000)) });
const sc = r.headers?.['set-cookie'];
const cookieHeader = (Array.isArray(sc) ? sc : []).map((c) => c.split(';')[0]).join('; ');
console.log(JSON.stringify({ name: 'noon-eg-cookies', count: Array.isArray(sc) ? sc.length : 0, names: (Array.isArray(sc) ? sc : []).map((c) => c.split('=')[0]) }));

if (cookieHeader) {
  await sleep(1500);
  console.log('== NOON API with egypt session cookies ==');
  r = await browser(API, { cookie: cookieHeader }); log('noon-api-eg-session', r, deep(r.text));
}
console.log('PROBE3 DONE');
