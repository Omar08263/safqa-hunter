// Probe: can GitHub Actions reach Noon catalog API + Amazon EG search at volume?
// Compares honest SafqaBot UA vs browser-like got-scraping headers. Read-only, few requests.
import { gotScraping } from 'got-scraping';

const UA = 'SafqaBot/5.0 (+https://safqaeg.pages.dev/about; price comparison; contact via site)';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const challenge = (t) => /captcha|cf-chl|challenge-platform|Attention Required|are you a robot|Robot Check|Enter the characters you see/i.test(t.slice(0, 30000));

async function plain(url, headers = {}) {
  const t0 = Date.now();
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json,text/html;q=0.9,*/*;q=0.5', 'accept-language': 'en,ar;q=0.8', ...headers }, redirect: 'follow', signal: AbortSignal.timeout(30000) });
    const text = await r.text();
    return { status: r.status, ms: Date.now() - t0, bytes: text.length, text, finalUrl: r.url };
  } catch (e) { return { status: 0, ms: Date.now() - t0, bytes: 0, text: '', error: String(e).slice(0, 160) }; }
}
async function browser(url, headers = {}) {
  const t0 = Date.now();
  try {
    const r = await gotScraping({ url, headers: { 'accept-language': 'en-US,en;q=0.9,ar;q=0.8', ...headers }, timeout: { request: 30000 }, retry: { limit: 0 }, throwHttpErrors: false });
    return { status: r.statusCode, ms: Date.now() - t0, bytes: r.body.length, text: r.body, finalUrl: r.url };
  } catch (e) { return { status: 0, ms: Date.now() - t0, bytes: 0, text: '', error: String(e).slice(0, 160) }; }
}

function noonInfo(text) {
  try {
    const j = JSON.parse(text);
    const hits = j.hits ?? j.data?.hits ?? j.results ?? [];
    const first = Array.isArray(hits) ? hits[0] : null;
    return { json: true, nbHits: j.nbHits ?? j.data?.nbHits ?? null, nbPages: j.nbPages ?? j.data?.nbPages ?? null, hitsOnPage: Array.isArray(hits) ? hits.length : null,
      sample: first ? { sku: first.sku ?? first.id ?? null, name: (first.name ?? first.title ?? '').slice(0, 50), price: first.price ?? first.sale_price ?? first.offer_price ?? null, currency: first.currency ?? first.price_currency ?? null, keys: Object.keys(first).slice(0, 18) } : null,
      topKeys: Object.keys(j).slice(0, 12) };
  } catch { return { json: false, head: text.slice(0, 200) }; }
}
function amazonInfo(text) {
  const cards = (text.match(/data-component-type="s-search-result"/g) ?? []).length;
  const prices = (text.match(/a-price-whole/g) ?? []).length;
  return { cards, priceNodes: prices, challenge: challenge(text) };
}

const NOON_SEARCH = 'https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/search?q=iphone';
const NOON_SEARCH_P2 = 'https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/search?q=iphone&page=2';
const AMZ_SEARCH = 'https://www.amazon.eg/s?k=iphone';
const out = [];
const log = (name, r, extra = {}) => { const row = { name, status: r.status, ms: r.ms, bytes: r.bytes, error: r.error ?? null, ...extra }; out.push(row); console.log(JSON.stringify(row)); };

console.log('== NOON API plain ==');
let r = await plain(NOON_SEARCH); log('noon-api-plain', r, noonInfo(r.text)); await sleep(2600);
console.log('== NOON API browser ==');
r = await browser(NOON_SEARCH); log('noon-api-browser', r, noonInfo(r.text)); await sleep(2600);
console.log('== NOON API page2 browser ==');
r = await browser(NOON_SEARCH_P2); log('noon-api-p2', r, noonInfo(r.text)); await sleep(2600);
console.log('== NOON API country-hint headers ==');
r = await browser(NOON_SEARCH, { 'x-country': 'EG', 'x-noon-country': 'EG', cookie: 'noon_country=EG; country=EG' }); log('noon-api-eg-hint', r, noonInfo(r.text)); await sleep(2600);
console.log('== NOON sitemap ==');
r = await plain('https://www.noon.com/sitemap.xml'); log('noon-sitemap', r, { head: r.text.slice(0, 150) }); await sleep(2600);
console.log('== AMAZON search plain ==');
r = await plain(AMZ_SEARCH); log('amz-search-plain', r, amazonInfo(r.text)); await sleep(2600);
console.log('== AMAZON search browser ==');
r = await browser(AMZ_SEARCH); log('amz-search-browser', r, amazonInfo(r.text)); await sleep(2600);
console.log('== AMAZON sitemap ==');
r = await plain('https://www.amazon.eg/sitemap.xml'); log('amz-sitemap', r, { head: r.text.slice(0, 150) }); await sleep(2600);
console.log('== AMAZON search p2 browser ==');
r = await browser('https://www.amazon.eg/s?k=iphone&page=2'); log('amz-search-p2', r, amazonInfo(r.text));

console.log('== RATE TEST: 10 noon API pages sequential (browser client, 1s gap) ==');
const t0 = Date.now(); let ok = 0, items = 0;
for (let p = 1; p <= 10; p++) {
  const rr = await browser(`https://www.noon.com/_vs/nc/mp-customer-catalog-api/api/v3/u/search?q=samsung&page=${p}`);
  const info = noonInfo(rr.text);
  if (rr.status === 200 && info.json) { ok++; items += info.hitsOnPage ?? 0; }
  console.log(JSON.stringify({ page: p, status: rr.status, ms: rr.ms, hits: info.hitsOnPage ?? null, currency: info.sample?.currency ?? null }));
  await sleep(1000);
}
console.log(JSON.stringify({ rateTest: { pagesOk: ok, items, totalMs: Date.now() - t0, itemsPerHourAtThisPace: Math.round(items / ((Date.now() - t0) / 3600000)) } }));
console.log('PROBE DONE');
