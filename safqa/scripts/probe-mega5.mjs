// Probe round 5: ONE egypt-en search fetch (fresh runner IP) — measure DOM cards + RSC hits + EGP prices.
import { gotScraping } from 'got-scraping';
import { load } from 'cheerio';

const r = await gotScraping({
  url: 'https://www.noon.com/egypt-en/search/?q=iphone',
  headers: { 'accept-language': 'en-US,en;q=0.9,ar;q=0.8' },
  timeout: { request: 30000 }, retry: { limit: 0 }, throwHttpErrors: false,
}).catch((e) => ({ statusCode: 0, body: '', error: String(e).slice(0, 160) }));

const html = r.body ?? '';
const $ = load(html);
const unesc = html.replace(/\\"/g, '"');
const salePrices = [...unesc.matchAll(/"sale_price"\s*:\s*(\d+(?:\.\d+)?)/g)].map((m) => Number(m[1]));
const skus = [...new Set([...unesc.matchAll(/"sku"\s*:\s*"([A-Z0-9]{8,})"/g)].map((m) => m[1]))];
const productLinks = [...new Set([...html.matchAll(/href="(\/egypt-en\/[^"]*\/p-[A-Z0-9]+[^"]*)"/g)].map((m) => m[1]))];
const priceTexts = [];
$('[class*="price"], [data-qa*="price"]').each((_, el) => { const t = $(el).text().trim(); if (t && /\d/.test(t) && priceTexts.length < 8) priceTexts.push(t.slice(0, 40)); });
console.log(JSON.stringify({
  status: r.statusCode, bytes: html.length, error: r.error ?? null,
  rscSalePrices: salePrices.length, firstSalePrices: salePrices.slice(0, 6),
  rscSkus: skus.length, firstSkus: skus.slice(0, 4),
  productLinks: productLinks.length, firstLinks: productLinks.slice(0, 3),
  domPriceTexts: priceTexts,
  egpMentions: (html.match(/EGP|جنيه/g) ?? []).length,
  nbHits: (unesc.match(/"nbHits"\s*:\s*(\d+)/) ?? [])[1] ?? null,
}));
console.log('PROBE5 DONE');
