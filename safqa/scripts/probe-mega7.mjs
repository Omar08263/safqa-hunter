// Probe round 7: find where noon egypt-en product data lives (RSC chunks vs DOM) with full unescaping.
import { gotScraping } from 'got-scraping';

const r = await gotScraping({
  url: 'https://www.noon.com/egypt-en/search/?q=iphone',
  headers: { 'accept-language': 'en-US,en;q=0.9,ar;q=0.8' },
  timeout: { request: 30000 }, retry: { limit: 0 }, throwHttpErrors: false,
}).catch((e) => ({ statusCode: 0, body: '', error: String(e).slice(0, 160) }));
const html = r.body ?? '';
const unesc = html.replace(/\\u002[fF]/g, '/').replace(/\\\//g, '/').replace(/\\"/g, '"').replace(/\\n/g, ' ');
const around = (needle, span = 700) => { const i = unesc.indexOf(needle); return i < 0 ? null : unesc.slice(Math.max(0, i - 200), i + span); };
const salePrices = [...unesc.matchAll(/"sale_price"\s*:\s*(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
const skus = [...new Set([...unesc.matchAll(/"sku"\s*:\s*"([A-Z0-9]{8,})"/g)].map((m) => m[1]))];
const pLinks = [...new Set([...unesc.matchAll(/\/egypt-en\/[^" ]*\/p-([A-Z0-9]+)/g)].map((m) => m[0]))];
console.log(JSON.stringify({
  status: r.statusCode, bytes: html.length, error: r.error ?? null,
  nextFChunks: (html.match(/__next_f/g) ?? []).length,
  salePriceCount: salePrices.length, firstSalePrices: salePrices.slice(0, 6),
  skuCount: skus.length, firstSkus: skus.slice(0, 4),
  pLinkCount: pLinks.length, firstPLinks: pLinks.slice(0, 3),
  around94800: around('94,800'),
  aroundSku: around('"sku"'),
}));
console.log('PROBE7 DONE');
