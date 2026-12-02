// Probe round 6: learn noon egypt-en search card DOM structure (one fetch, fresh runner).
import { gotScraping } from 'got-scraping';
import { load } from 'cheerio';

const r = await gotScraping({
  url: 'https://www.noon.com/egypt-en/search/?q=iphone',
  headers: { 'accept-language': 'en-US,en;q=0.9,ar;q=0.8' },
  timeout: { request: 30000 }, retry: { limit: 0 }, throwHttpErrors: false,
}).catch((e) => ({ statusCode: 0, body: '', error: String(e).slice(0, 160) }));
const html = r.body ?? '';
const $ = load(html);
const candidates = {};
for (const sel of ['[data-qa="product-block"]', '[class*="productContainer"]', '[class*="ProductCard"]', '[class*="productCard"]', 'a[href*="/p-"]', '[data-testid*="product"]']) {
  candidates[sel] = $(sel).length;
}
const links = [...new Set([...html.matchAll(/href="([^"]*\/p-[A-Z0-9]+[^"]*)"/g)].map((m) => m[1]))];
let cardHtml = '';
const first = $('[data-qa="product-block"]').first().length ? $('[data-qa="product-block"]').first() : $('a[href*="/p-"]').first().closest('div');
if (first.length) cardHtml = $.html(first).slice(0, 1800);
console.log(JSON.stringify({ status: r.statusCode, bytes: html.length, error: r.error ?? null, candidates, productLinkCount: links.length, firstLinks: links.slice(0, 3), cardHtml }));
console.log('PROBE6 DONE');
