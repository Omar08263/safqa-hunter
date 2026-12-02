// Probe round 4: does noon egypt-en search HTML (RSC payload) carry EGP hits parseable at volume?
import { gotScraping } from 'got-scraping';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function browser(url) {
  const t0 = Date.now();
  try {
    const r = await gotScraping({ url, headers: { 'accept-language': 'en-US,en;q=0.9,ar;q=0.8' }, timeout: { request: 30000 }, retry: { limit: 0 }, throwHttpErrors: false });
    return { status: r.statusCode, ms: Date.now() - t0, text: r.body };
  } catch (e) { return { status: 0, ms: Date.now() - t0, text: '', error: String(e).slice(0, 160) }; }
}
function analyze(html) {
  const unesc = html.replace(/\\"/g, '"').replace(/\\u0026/g, '&');
  const salePrices = [...unesc.matchAll(/"sale_price"\s*:\s*(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  const prices = [...unesc.matchAll(/"price"\s*:\s*(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
  const skus = [...new Set([...unesc.matchAll(/"sku"\s*:\s*"([A-Z0-9]{8,})"/g)].map((m) => m[1]))];
  const currencies = [...new Set([...unesc.matchAll(/"(?:currency|currency_code)"\s*:\s*"([A-Z]{3})"/g)].map((m) => m[1]))];
  const egpMentions = (html.match(/EGP|جنيه|ج\.م/g) ?? []).length;
  const aedMentions = (html.match(/AED|درهم/g) ?? []).length;
  const nbHits = (unesc.match(/"nbHits"\s*:\s*(\d+)/) ?? [])[1] ?? null;
  return { salePriceCount: salePrices.length, firstSalePrices: salePrices.slice(0, 6), priceCount: prices.length, skuCount: skus.length, firstSkus: skus.slice(0, 4), currencies, egpMentions, aedMentions, nbHits };
}
for (const [name, url] of [
  ['eg-search-iphone', 'https://www.noon.com/egypt-en/search/?q=iphone'],
  ['eg-search-iphone-p2', 'https://www.noon.com/egypt-en/search/?q=iphone&page=2'],
  ['eg-search-samsung', 'https://www.noon.com/egypt-en/search/?q=samsung'],
]) {
  const r = await browser(url);
  console.log(JSON.stringify({ name, status: r.status, ms: r.ms, bytes: r.text.length, error: r.error ?? null, ...analyze(r.text) }));
  await sleep(2000);
}
console.log('PROBE4 DONE');
