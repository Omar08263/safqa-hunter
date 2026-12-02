// Mega-fetch adapters for Noon + Amazon EG (Omar's order 2026-12-02: crazy volume, strongest tools,
// anti-ban layer scoped to these two stores only — every other store keeps the honest SafqaBot path).
// Anti-ban layer: got-scraping browser-like headers/TLS (Crawlee's own client, already a dependency),
// adaptive per-host delay (backs off on 429/503, honours Retry-After), jittered retries on transient
// errors, session-cookie rotation. A hard refusal (403 / captcha / Robot Check) still stops the store —
// we never solve captchas and never use paid proxies or solver services.
import { gotScraping } from 'got-scraping';
import { load } from 'cheerio';
import type { Item } from '../extract/jsonld.ts';
import { plausibleEgp } from '../safqa-core.ts';
import { parsePrice } from '../text.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms: number) => ms * (0.8 + Math.random() * 0.4);
export const looksLikeChallenge = (html: string) => /captcha|cf-chl|challenge-platform|Attention Required|are you a robot|Robot Check|Enter the characters you see|Type the characters/i.test(html.slice(0, 40000));

interface HostState { delayMs: number; last: number; cookies: string }
const hosts = new Map<string, HostState>();
const hostState = (host: string): HostState => {
  let s = hosts.get(host);
  if (!s) { s = { delayMs: 1000, last: 0, cookies: '' }; hosts.set(host, s); }
  return s;
};

export interface MegaGot { status: number; text: string; url: string }

/** Browser-grade fetch for noon/amazon only. Throws {status} on refusal/throttle so hunt.ts applies its ladders. */
export async function megaFetch(url: string, o: { accept?: string; timeoutMs?: number; baseDelayMs?: number } = {}): Promise<MegaGot> {
  const host = new URL(url).host;
  const st = hostState(host);
  if (o.baseDelayMs) st.delayMs = Math.max(st.delayMs, o.baseDelayMs);
  for (let attempt = 0; attempt < 3; attempt++) {
    const gap = st.last + st.delayMs - Date.now();
    if (gap > 0) await sleep(jitter(gap));
    st.last = Date.now();
    type GotResp = { statusCode: number; body: string; headers: Record<string, string | string[] | undefined>; url: string };
    let r: GotResp | null = null;
    try {
      r = (await gotScraping({
        url,
        headers: {
          accept: o.accept ?? 'application/json,text/html;q=0.9,*/*;q=0.5',
          'accept-language': 'en-US,en;q=0.9,ar;q=0.8',
          ...(st.cookies ? { cookie: st.cookies } : {}),
        },
        timeout: { request: o.timeoutMs ?? 30_000 },
        retry: { limit: 0 },
        throwHttpErrors: false,
      })) as unknown as GotResp;
    } catch (e) {
      // Transient network error: back off and retry; after 3 attempts surface as status 0.
      st.delayMs = Math.min(30_000, st.delayMs * 2);
      if (attempt === 2) throw Object.assign(new Error(`megaFetch network: ${String(e).slice(0, 120)}`), { status: 0 });
      await sleep(jitter(1500 * (attempt + 1)));
      continue;
    }
    if (!r) continue; // unreachable: catch either retries or throws
    // Session rotation: keep the freshest cookies the store sets (rotates naturally per response).
    const sc = r.headers['set-cookie'];
    if (Array.isArray(sc) && sc.length) st.cookies = sc.map((c) => c.split(';')[0]).join('; ');
    if (r.statusCode === 429 || r.statusCode === 503) {
      const ra = Number(r.headers['retry-after']);
      st.delayMs = Math.min(60_000, Math.max(st.delayMs * 2, Number.isFinite(ra) ? ra * 1000 : 0));
      if (attempt === 2) throw Object.assign(new Error(`megaFetch HTTP ${r.statusCode}`), { status: r.statusCode, retryAfterMs: Number.isFinite(ra) ? ra * 1000 : undefined });
      await sleep(jitter(st.delayMs));
      continue;
    }
    if (r.statusCode === 200) st.delayMs = Math.max(1000, Math.floor(st.delayMs / 2)); // success: ease back toward base pace
    return { status: r.statusCode, text: r.body, url: r.url };
  }
  throw Object.assign(new Error('megaFetch exhausted'), { status: 0 });
}

// ---------------- Noon Egypt storefront (egypt-en search pages, 50 products/page, EGP) ----------------
// Market note (proven 2026-12-02): Noon's public catalog API picks the market by IP (US runner →
// UAE/AED), so it cannot serve Egypt prices from GitHub Actions. The egypt-en storefront URL picks
// Egypt by path regardless of IP — that is the honest Egypt channel. Cards verified live:
// [data-qa="plp-product-box"], link /egypt-en/<slug>/<SKU>/p/, price in [class*="sellingPrice"].
const NOON_EG = 'https://www.noon.com/egypt-en/search/';

/** Seed queries/categories that together cover the catalogue. Broad terms per department. */
export const NOON_SEEDS = [
  'iphone', 'samsung', 'xiaomi', 'laptop', 'headphones', 'smart watch', 'tv', 'air conditioner',
  'refrigerator', 'washing machine', 'microwave', 'air fryer', 'coffee', 'perfume', 'shoes',
  'sneakers', 'dress', 'bag', 'makeup', 'skincare', 'hair dryer', 'toys', 'baby', 'diapers',
  'protein', 'vitamins', 'office chair', 'desk', 'sofa', 'bed', 'kitchen', 'blender', 'vacuum',
  'camera', 'playstation', 'xbox', 'nintendo', 'tablet', 'monitor', 'keyboard', 'mouse', 'printer',
];

/** Parse one Noon Egypt search page into Items. Cards whose currency is not EGP are skipped. */
export function parseNoonEg(html: string): Item[] {
  const $ = load(html);
  const items: Item[] = [];
  $('[data-qa="plp-product-box"]').each((_, el) => {
    const $el = $(el);
    const href = $el.find('a[href]').first().attr('href') || '';
    const sku = (href.match(/\/([A-Z0-9]{8,})\/p\//) ?? [])[1] || '';
    if (!href || !sku) return;
    const img = $el.find('img[class*="productImage"]').first();
    const title = (img.attr('alt') || '').replace(/\s*-\s*Image \d+\s*$/i, '').trim();
    const currency = $el.find('[class*="sellingPrice"] [class*="currency"]').first().text().trim();
    if (currency && currency !== 'EGP') return; // never write a foreign-market price as EGP
    const price = parsePrice($el.find('[class*="sellingPrice"] [class*="amount"]').first().text());
    const listPrice = parsePrice($el.find('[class*="oldPrice"]').first().text());
    if (!title || !plausibleEgp(price)) return;
    const out = /out of stock|نفدت|غير متوفر/i.test($el.text());
    items.push({
      url: `https://www.noon.com${href.split('?')[0]}`, title, brand: null,
      price: price!, listPrice: listPrice && listPrice > price! ? listPrice : null,
      currency: 'EGP', inStock: !out, image: img.attr('src') || null, gtin: null, mpn: sku, crumbs: [],
    });
  });
  return items;
}

/** Walk Noon Egypt search pages per seed (50/page). Akamai-fronted: polite 2.5s base pace, adaptive. */
export async function* noonEg(maxPagesPerSeed = 20, seeds: string[] = NOON_SEEDS): AsyncGenerator<Item> {
  for (const q of seeds) {
    for (let page = 1; page <= maxPagesPerSeed; page++) {
      const url = `${NOON_EG}?q=${encodeURIComponent(q)}${page > 1 ? `&page=${page}` : ''}`;
      const r = await megaFetch(url, { accept: 'text/html', baseDelayMs: 2500 });
      if (r.status !== 200) throw Object.assign(new Error(`noon eg HTTP ${r.status}`), { status: r.status });
      if (looksLikeChallenge(r.text)) throw Object.assign(new Error('noon challenge page'), { status: 403 });
      const items = parseNoonEg(r.text);
      if (!items.length) break;
      for (const it of items) yield it;
    }
  }
}

// ---------------- Amazon EG search pages (HTML cards, ~48/page) ----------------
export const AMAZON_SEEDS = [
  'iphone', 'samsung galaxy', 'laptop', 'headphones', 'smart watch', 'television', 'air conditioner',
  'refrigerator', 'washing machine', 'air fryer', 'perfume', 'shoes', 'makeup', 'skincare', 'toys',
  'baby stroller', 'protein powder', 'office chair', 'camera', 'playstation 5', 'tablet', 'monitor',
  'coffee machine', 'vacuum cleaner', 'blender', 'microwave', 'dress', 'handbag', 'sunglasses', 'keyboard',
];

/** Parse one Amazon search-results page into Items (selectors per browser-act/amazon-search-listing, MIT). */
export function parseAmazonSearch(html: string): Item[] {
  const $ = load(html);
  const items: Item[] = [];
  $('[data-component-type="s-search-result"]').each((_, el) => {
    const $el = $(el);
    const asin = $el.attr('data-asin') || '';
    const href = $el.find('h2 a, a.a-link-normal.s-no-outline, a[href*="/dp/"]').first().attr('href') || (asin ? `/dp/${asin}` : '');
    if (!href) return;
    const url = asin ? `https://www.amazon.eg/dp/${asin}` : new URL(href, 'https://www.amazon.eg').href.split('?')[0]!;
    const title = $el.find('h2 span').first().text().trim() || $el.find('h2').first().text().trim();
    const whole = $el.find('.a-price-whole').first().text().replace(/[^\d٠-٩]/g, '');
    const frac = $el.find('.a-price-fraction').first().text().replace(/[^\d٠-٩]/g, '');
    const price = parsePrice(whole ? `${whole}.${frac || '00'}` : '');
    const listText = $el.find('.a-text-price .a-offscreen').first().text();
    const listPrice = parsePrice(listText);
    if (!title || !plausibleEgp(price)) return;
    items.push({
      url, title, brand: null, price: price!, listPrice: listPrice && listPrice > price! ? listPrice : null,
      currency: 'EGP', inStock: true, image: $el.find('img.s-image').first().attr('src') || null,
      gtin: null, mpn: asin || null, crumbs: [],
    });
  });
  return items;
}

/** Walk Amazon EG search pages per seed. Stops the store (throws {status}) on challenge/refusal. */
export async function* amazonSearch(maxPagesPerSeed = 7, seeds: string[] = AMAZON_SEEDS): AsyncGenerator<Item> {
  for (const q of seeds) {
    for (let page = 1; page <= maxPagesPerSeed; page++) {
      const url = `https://www.amazon.eg/s?k=${encodeURIComponent(q)}${page > 1 ? `&page=${page}` : ''}`;
      const r = await megaFetch(url, { accept: 'text/html' });
      if (r.status !== 200) throw Object.assign(new Error(`amazon search HTTP ${r.status}`), { status: r.status });
      if (looksLikeChallenge(r.text)) throw Object.assign(new Error('amazon challenge page'), { status: 403 });
      const items = parseAmazonSearch(r.text);
      if (!items.length) break;
      for (const it of items) yield it;
    }
  }
}
