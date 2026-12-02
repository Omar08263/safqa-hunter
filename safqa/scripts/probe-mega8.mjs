// Probe round 8: dump card ancestor HTML around noon egypt-en price blocks to learn title/link/image selectors.
import { gotScraping } from 'got-scraping';
import { load } from 'cheerio';

const r = await gotScraping({
  url: 'https://www.noon.com/egypt-en/search/?q=iphone',
  headers: { 'accept-language': 'en-US,en;q=0.9,ar;q=0.8' },
  timeout: { request: 30000 }, retry: { limit: 0 }, throwHttpErrors: false,
}).catch((e) => ({ statusCode: 0, body: '', error: String(e).slice(0, 160) }));
const html = r.body ?? '';
const $ = load(html);
const priceBlocks = $('[class*="sellingPrice"]');
let cardHtml = '';
if (priceBlocks.length) {
  let el = priceBlocks.first();
  for (let i = 0; i < 6 && el.length; i++) el = el.parent();
  cardHtml = $.html(el).slice(0, 2600);
}
const amounts = [];
$('[class*="sellingPrice"] [class*="amount"]').each((_, e) => { if (amounts.length < 6) amounts.push($(e).text().trim()); });
console.log(JSON.stringify({ status: r.statusCode, bytes: html.length, error: r.error ?? null, priceBlockCount: priceBlocks.length, firstAmounts: amounts, cardHtml }));
console.log('PROBE8 DONE');
