// Mega-fetch adapters for Noon + Amazon EG (Omar's order 2026-12-02: crazy volume, strongest tools,
// anti-ban layer scoped to these two stores only — every other store keeps the honest SafqaBot path).
// Anti-ban layer: impit (Apify's Rust client — real browser TLS/HTTP2 fingerprint, JA3 included) as the
// primary transport, got-scraping kept as the A/B fallback (SAFQA_MEGA_TRANSPORT=got); adaptive per-host
// delay (backs off on 429/503, honours Retry-After), jittered retries on transient errors, one consistent
// session per host (fingerprint + headers + cookie jar fixed for the whole run). A hard refusal
// (403 / captcha / Robot Check) still stops the store — we never solve captchas, never use paid proxies.
import { mkdirSync, writeFileSync } from 'node:fs';
import { gotScraping } from 'got-scraping';
import { Impit } from 'impit';
import { Session as ImpersSession } from 'impers';
import { CookieJar } from 'tough-cookie';
import { load } from 'cheerio';
import type { Item } from '../extract/jsonld.ts';
import { plausibleEgp } from '../safqa-core.ts';
import { parsePrice } from '../text.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (ms: number) => ms * (0.8 + Math.random() * 0.4);
export const looksLikeChallenge = (html: string) => /captcha|cf-chl|challenge-platform|Attention Required|are you a robot|Robot Check|Enter the characters you see|Type the characters/i.test(html.slice(0, 40000));

interface HostState { delayMs: number; floorMs: number; last: number; cookies: string }
const hosts = new Map<string, HostState>();
const hostState = (key: string): HostState => {
  let s = hosts.get(key);
  if (!s) { s = { delayMs: 1000, floorMs: 1000, last: 0, cookies: '' }; hosts.set(key, s); }
  return s;
};

/** WARP egress pool (Omar's order 2026-12-02): SAFQA_MEGA_PROXIES = comma-separated SOCKS5 URLs
 *  (usque identities started by the workflow). Each proxy is a distinct egress IP with its OWN pace
 *  floor and session — the per-IP request rate never exceeds the measured safe pace, and a blocked
 *  IP stops only its own walkers. Empty = direct egress (previous behaviour). */
export const PROXIES: string[] = (process.env.SAFQA_MEGA_PROXIES ?? '').split(',').map((p) => p.trim()).filter(Boolean);
const statKey = (host: string, proxy?: string) => (proxy ? `${host} via ${proxy}` : host);

const hostChains = new Map<string, Promise<void>>();
/** Serialize request *starts* per host (same discipline as http.ts): concurrent callers queue for the
 *  next slot instead of bursting past the delay. The floor (baseDelayMs) is never undercut by the
 *  success ease-back, so parallel seed walkers keep exactly the proven per-host request rate. */
function pace(host: string, st: HostState): Promise<void> {
  const prev = hostChains.get(host) ?? Promise.resolve();
  const slot = prev.then(async () => {
    const gap = st.last + Math.max(st.delayMs, st.floorMs) - Date.now();
    if (gap > 0) await sleep(jitter(gap));
    st.last = Date.now();
  });
  hostChains.set(host, slot.then(() => undefined, () => undefined));
  return slot;
}

export interface MegaGot { status: number; text: string; url: string }

/** Per-host timing counters (diagnostics): where does mega-fetch time actually go — network,
 *  throttles, or parsing? Surfaced in health.json so rate claims rest on measured splits.
 *  emptyPages counts HTTP-200 pages that parsed to ZERO items (soft-block signal, 2026-12-03:
 *  run 46898155412 fetched 152 amazon pages with 0 items and reported a silent "ok"). */
export interface MegaStats { transport: string; fetches: number; fetchMs: number; throttles: number; retries: number; parses: number; parseMs: number; emptyPages: number; bytes: number }
const megaStatsMap = new Map<string, MegaStats>();
const statsFor = (host: string): MegaStats => {
  let s = megaStatsMap.get(host);
  if (!s) { s = { transport: TRANSPORT, fetches: 0, fetchMs: 0, throttles: 0, retries: 0, parses: 0, parseMs: 0, emptyPages: 0, bytes: 0 }; megaStatsMap.set(host, s); }
  return s;
};

/** Consecutive empty first-pages per (host, proxy). A broad seed's first page always has
 *  results on a healthy channel, so repeated 200+0-item first pages = soft block / degraded
 *  markup, not a dry tail. After EMPTY_BLOCK_AFTER in a row the proxy is treated as refused
 *  (killed for this run; the store is refused only if every proxy dies this way). */
export const EMPTY_BLOCK_AFTER = 5;
const emptyStreak = new Map<string, number>();
const snapshotSaved = new Set<string>();
/** Record one parsed page. Returns true when this proxy should stop as soft-blocked. */
export function noteParsedPage(key: string, store: string, page: number, itemCount: number, html: string): boolean {
  const ps = statsFor(key);
  ps.bytes += html.length;
  if (itemCount > 0) { emptyStreak.set(key, 0); return false; }
  ps.emptyPages++;
  if (page !== 1) return false; // deep-page empties are a normal dry tail
  // Audit 2026-12-03 (A-20): a large page (>50 KB) with 0 parsed cards is a real category
  // page (niche/JS-heavy), not a soft-block stub — never count it toward the kill streak.
  // Block stubs are small. Legitimately empty niche seeds must not kill a healthy proxy.
  if (html.length > 50_000) return false;
  const streak = (emptyStreak.get(key) ?? 0) + 1;
  emptyStreak.set(key, streak);
  if (!snapshotSaved.has(store)) {
    snapshotSaved.add(store);
    try { mkdirSync('out', { recursive: true }); writeFileSync(`out/${store}-empty.html`, html); } catch { /* snapshot is best-effort evidence */ }
  }
  return streak >= EMPTY_BLOCK_AFTER;
}
export function resetEmptyStreaks(): void { emptyStreak.clear(); snapshotSaved.clear(); }

/** Transport for noon/amazon fetches: impit (browser TLS fingerprint) by default; SAFQA_MEGA_TRANSPORT
 *  =impers|got switches transport for A/B measurement. One client/session per host = one consistent
 *  session (fingerprint + headers + cookies fixed for the whole run). */
export const TRANSPORT: 'impit' | 'impers' | 'got' = process.env.SAFQA_MEGA_TRANSPORT === 'got' ? 'got' : process.env.SAFQA_MEGA_TRANSPORT === 'impers' ? 'impers' : 'impit';
const impitClients = new Map<string, Impit>();
const impitFor = (key: string, proxy?: string): Impit => {
  let c = impitClients.get(key);
  if (!c) { c = new Impit({ browser: 'chrome', cookieJar: new CookieJar(), timeout: 30_000, ...(proxy ? { proxyUrl: proxy } : {}) }); impitClients.set(key, c); }
  return c;
};
const impersSessions = new Map<string, ImpersSession>();
const impersFor = (key: string, proxy?: string): ImpersSession => {
  let s = impersSessions.get(key);
  if (!s) { s = new ImpersSession({ impersonate: 'chrome131', ...(proxy ? { proxy } : {}) }); impersSessions.set(key, s); }
  return s;
};

interface RawGot { status: number; text: string; url: string; retryAfter: string | null }
async function rawFetch(url: string, key: string, st: HostState, o: { accept?: string; timeoutMs?: number; proxy?: string }): Promise<RawGot> {
  const headers = { accept: o.accept ?? 'application/json,text/html;q=0.9,*/*;q=0.5', 'accept-language': 'en-US,en;q=0.9,ar;q=0.8' };
  if (TRANSPORT === 'impit') {
    const res = await impitFor(key, o.proxy).fetch(url, { headers, timeout: o.timeoutMs ?? 30_000 });
    return { status: res.status, text: await res.text(), url: res.url, retryAfter: res.headers.get('retry-after') };
  }
  if (TRANSPORT === 'impers') {
    const res = await impersFor(key, o.proxy).get(url, { headers, timeout: Math.ceil((o.timeoutMs ?? 30_000) / 1000) });
    return { status: res.status, text: res.text, url: res.url, retryAfter: res.headers.get('retry-after') };
  }
  type GotResp = { statusCode: number; body: string; headers: Record<string, string | string[] | undefined>; url: string };
  const r = (await gotScraping({
    url,
    headers: { ...headers, ...(st.cookies ? { cookie: st.cookies } : {}) },
    timeout: { request: o.timeoutMs ?? 30_000 },
    retry: { limit: 0 },
    throwHttpErrors: false,
    ...(o.proxy ? { proxyUrl: o.proxy } : {}),
  })) as unknown as GotResp;
  // Session rotation (got path): keep the freshest cookies the store sets.
  const sc = r.headers['set-cookie'];
  if (Array.isArray(sc) && sc.length) st.cookies = sc.map((c) => c.split(';')[0]).join('; ');
  const ra = r.headers['retry-after'];
  return { status: r.statusCode, text: r.body, url: r.url, retryAfter: typeof ra === 'string' ? ra : null };
}
export function megaStats(): Record<string, MegaStats> { return Object.fromEntries(megaStatsMap); }
export function resetMegaStats(): void { megaStatsMap.clear(); }

/** Drop the per-host session (fresh fingerprint client + cookie jar on next request). Used once after
 *  a plain 403 — a rotated session after a long backoff; a persistent 403 is then respected as refusal. */
function rotateSession(key: string, st: HostState): void {
  impitClients.delete(key);
  impersSessions.delete(key);
  st.cookies = '';
}

/** Browser-grade fetch for noon/amazon only. Throws {status} on refusal/throttle so hunt.ts applies its ladders.
 *  With o.proxy set, pacing/session/stats are per (host, proxy) — each egress IP keeps its own safe pace. */
export async function megaFetch(url: string, o: { accept?: string; timeoutMs?: number; baseDelayMs?: number; proxy?: string } = {}): Promise<MegaGot> {
  const host = new URL(url).host;
  const key = statKey(host, o.proxy);
  const st = hostState(key);
  if (o.baseDelayMs) { st.delayMs = Math.max(st.delayMs, o.baseDelayMs); st.floorMs = Math.max(st.floorMs, o.baseDelayMs); }
  let retried403 = false;
  for (let attempt = 0; attempt < 3; attempt++) {
    await pace(key, st);
    let r: RawGot | null = null;
    const stats = statsFor(key);
    const fetchT0 = Date.now();
    try {
      r = await rawFetch(url, key, st, o);
    } catch (e) {
      stats.fetches++; stats.fetchMs += Date.now() - fetchT0; stats.retries++;
      // Transient network error: back off and retry; after 3 attempts surface as status 0.
      st.delayMs = Math.min(30_000, st.delayMs * 2);
      if (attempt === 2) throw Object.assign(new Error(`megaFetch network: ${String(e).slice(0, 120)}`), { status: 0 });
      await sleep(jitter(1500 * (attempt + 1)));
      continue;
    }
    stats.fetches++; stats.fetchMs += Date.now() - fetchT0;
    if (!r) continue; // unreachable: catch either retries or throws
    if (r.status === 429 || r.status === 503) {
      stats.throttles++; stats.retries++;
      const ra = Number(r.retryAfter);
      st.delayMs = Math.min(60_000, Math.max(st.delayMs * 2, Number.isFinite(ra) ? ra * 1000 : 0));
      if (attempt === 2) throw Object.assign(new Error(`megaFetch HTTP ${r.status}`), { status: r.status, retryAfterMs: Number.isFinite(ra) ? ra * 1000 : undefined });
      await sleep(jitter(st.delayMs));
      continue;
    }
    // Plain 403 (no challenge markers): one long backoff + fresh session, then retry once. A second
    // 403 — or any challenge/captcha page — is returned as-is and respected as a refusal upstream.
    if (r.status === 403 && !retried403 && !looksLikeChallenge(r.text)) {
      retried403 = true; stats.retries++;
      rotateSession(key, st);
      st.delayMs = Math.min(60_000, Math.max(st.delayMs * 2, 30_000));
      await sleep(jitter(30_000));
      attempt--; // the 403 retry does not consume the network-attempt budget
      continue;
    }
    // Audit B-19: after a successful 403-retry the host accepted us — drop the
    // 30 s penalty back near the floor instead of halving it over ~5 requests
    // (which throttled the whole store for a minute after one transient refusal).
    if (r.status === 200) st.delayMs = retried403 ? Math.max(st.floorMs, st.floorMs * 2) : Math.max(st.floorMs, Math.floor(st.delayMs / 2)); // success: ease back toward the floor, never below it
    return { status: r.status, text: r.text, url: r.url };
  }
  throw Object.assign(new Error('megaFetch exhausted'), { status: 0 });
}

/** Run seed-walkers in parallel, yielding items as they arrive. Request starts stay serialized per
 *  host by pace(), so parallelism only overlaps fetch latency with parse/accept — the per-host rate
 *  is unchanged. A refusal/challenge in any walker stops the whole store: the error is thrown to the
 *  consumer after already-fetched items drain, and sibling walkers wind down. If the consumer stops
 *  early (budget), the finally flag stops the walkers too. */
export async function* parallelSeeds(
  seeds: string[],
  concurrency: number,
  walk: (seed: string, emit: (items: Item[]) => void, stopped: () => boolean, workerId: number) => Promise<void>,
): AsyncGenerator<Item> {
  const queue: Item[] = [];
  let head = 0;
  let active = 0;
  let closed = false;
  let failure: unknown = null;
  let wake: (() => void) | null = null;
  const notify = () => { const w = wake; wake = null; w?.(); };
  const emit = (items: Item[]) => { queue.push(...items); notify(); };
  let next = 0;
  const worker = async (workerId: number) => {
    active++;
    try {
      while (!failure && !closed) {
        const i = next++;
        if (i >= seeds.length) return;
        await walk(seeds[i]!, emit, () => failure != null || closed, workerId);
      }
    } catch (e) {
      failure ??= e;
    } finally {
      active--;
      notify();
    }
  };
  const n = Math.max(1, Math.min(concurrency, seeds.length));
  const workers = Array.from({ length: n }, (_, i) => worker(i));
  void Promise.all(workers).then(notify);
  try {
    while (true) {
      while (head < queue.length) yield queue[head++]!;
      if (head > 4096) { queue.splice(0, head); head = 0; } // don't retain a whole run's items
      if (failure) throw failure;
      if (active === 0) return;
      await new Promise<void>((r) => { wake = r; });
    }
  } finally {
    closed = true;
    notify();
  }
}

// ---------------- Noon Egypt storefront (egypt-en search pages, 50 products/page, EGP) ----------------
// Market note (proven 2026-12-02): Noon's public catalog API picks the market by IP (US runner →
// UAE/AED), so it cannot serve Egypt prices from GitHub Actions. The egypt-en storefront URL picks
// Egypt by path regardless of IP — that is the honest Egypt channel. Cards verified live:
// [data-qa="plp-product-box"], link /egypt-en/<slug>/<SKU>/p/, price in [class*="sellingPrice"].
const NOON_EG = 'https://www.noon.com/egypt-en/search/';

/** Seed queries/categories that together cover the catalogue. Broad terms per department, weighted
 *  to the best-selling departments (Omar's 2026-12-02 raise: deeper coverage so an hourly run can
 *  sustain ≥60k/h for a full hour instead of exhausting the seed list in ~35 min). */
export const NOON_SEEDS = [
  'iphone', 'samsung', 'xiaomi', 'laptop', 'headphones', 'smart watch', 'tv', 'air conditioner',
  'refrigerator', 'washing machine', 'microwave', 'air fryer', 'coffee', 'perfume', 'shoes',
  'sneakers', 'dress', 'bag', 'makeup', 'skincare', 'hair dryer', 'toys', 'baby', 'diapers',
  'protein', 'vitamins', 'office chair', 'desk', 'sofa', 'bed', 'kitchen', 'blender', 'vacuum',
  'camera', 'playstation', 'xbox', 'nintendo', 'tablet', 'monitor', 'keyboard', 'mouse', 'printer',
  'apple', 'airpods', 'ipad', 'macbook', 'hp', 'lenovo', 'dell', 'asus', 'sony', 'lg',
  'fan', 'water heater', 'electric kettle', 'oven', 'dishwasher', 'iron', 'shaver', 'sunglasses',
  'wallet', 'jacket', 'jeans', 'lipstick', 'shampoo', 'towel', 'curtain', 'carpet', 'lamp',
  'mattress', 'pillow', 'stroller', 'lego', 'bicycle', 'dumbbell', 'power bank', 'charger',
  'speaker', 'earbuds', 'drone', 'school bag', 'water bottle', 'frying pan', 'bed sheet',
  'blanket', 'heater', 'robot vacuum', 'pressure cooker', 'juicer', 'honey', 'chocolate',
  'detergent', 'phone case', 'massage gun', 'yoga mat', 'treadmill', 'coffee machine',
  'air purifier', 'baby formula', 'kids shoes', 'sunscreen', 'serum', 'oud', 'prayer mat',
  'gift', 'pet food', 'cat food', 'dog food', 'creatine', 'whey protein', 'omega 3', 'collagen',
  'toothpaste', 'deodorant', 'trimmer', 'hair color', 'body lotion', 'eyeliner', 'mascara',
  'foundation', 'wet wipes', 'hand sanitizer', 'backpack', 'luggage', 'gym bag', 'laptop bag',
  'diaper bag', 'baby carrier', 'toy car', 'doll', 'puzzle', 'football', 'camping tent',
  'garden tools', 'light bulb', 'tool kit', 'drill', 'storage box', 'mirror', 'clock', 'candle',
  'book', 'umbrella', 'gloves', 'scarf', 'hat', 'belt', 'boots', 'sandals', 'heels', 'abaya',
  'hijab', 'pajama', 'socks', 'slippers', 'swimsuit', 'running shoes', 'watch men', 'watch women',
  'gold', 'silver jewelry', 'perfume women', 'perfume men', 'makeup brush', 'nail polish',
  'hair oil', 'face cream', 'body wash', 'soap', 'tissue box', 'trash bag', 'bleach', 'dish soap',
  'laundry detergent', 'fabric softener', 'air freshener', 'insect killer', 'led strip',
  'extension cord', 'battery', 'flashlight', 'paint', 'ladder', 'tape', 'glue', 'scissors',
  'stapler', 'notebook', 'pen set', 'marker', 'calculator', 'thermos', 'mug', 'teapot',
  'water dispenser', 'mini fridge', 'freezer', 'popcorn maker', 'waffle maker', 'bbq grill',
  'gas stove', 'range hood', 'faucet', 'shower head', 'bath mat', 'laundry basket', 'hanger',
  'sewing machine', 'photo frame', 'vase', 'essential oil', 'alarm clock', 'planner',
  'phone holder', 'car charger', 'car perfume', 'seat cover', 'tire inflator', 'dash cam',
  'car organizer', 'mop', 'broom', 'water filter', 'tumbler', 'cooler bag', 'beach towel',
  'garden hose', 'plant pot', 'fertilizer', 'solar light', 'string lights', 'sleeping bag',
  'camping chair', 'hammock', 'binoculars', 'kitchen scale', 'multimeter', 'soldering iron',
  'heat gun', 'glue gun', 'pressure washer', 'steam cleaner', 'lint roller', 'garment steamer',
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

/** Per-IP pace floors (ms between request starts on ONE egress IP). Noon: 2500 proven refusal-free
 *  sequentially (2026-12-02). Amazon: mobile channel measured clean down to 500ms per IP over 120
 *  requests (probe 46835036496); desktop defaults to 1000 until a sustained desktop proof tightens it.
 *  Both env-tunable (SAFQA_NOON_DELAY_MS / SAFQA_AMAZON_DELAY_MS) so a measured change needs no code. */
const envMs = (name: string, dflt: number) => { const n = Number(process.env[name]); return Number.isFinite(n) && n >= 250 ? n : dflt; };
const NOON_DELAY_MS = envMs('SAFQA_NOON_DELAY_MS', 2500);
// Amazon safe pace per identity (research 2026-12-02, 16 sources): 1 request per 2-5 s sustained;
// faster bursts trigger CAPTCHA after 10-20 requests and 24-72 h bans after repeated failures.
// 2500 ms = 1,440 pages/h/identity x ~38 items ≈ 54k products/h/identity — the pool scales by
// adding identities, never by speeding one up.
const AMAZON_DELAY_MS = envMs('SAFQA_AMAZON_DELAY_MS', 2500);

/** Seed walkers over the egress pool: each walker is bound to one proxy (one IP, own pace/session).
 *  A refusal/challenge/transport failure kills ONLY that proxy's walkers; the store is refused only
 *  when every proxy is dead with a refusal-class error. Seeds of a dead proxy are skipped this run. */
async function* proxiedSeeds(
  seeds: string[],
  walkersPerProxy: number,
  walkPage: (seed: string, proxy: string | undefined, emit: (items: Item[]) => void, stopped: () => boolean) => Promise<void>,
): AsyncGenerator<Item> {
  const proxies: (string | undefined)[] = PROXIES.length ? PROXIES : [undefined];
  const dead = new Set<number>();
  let refusalErr: unknown = null;
  yield* parallelSeeds(seeds, proxies.length * walkersPerProxy, async (seed, emit, stopped, wid) => {
    const pi = wid % proxies.length;
    if (dead.has(pi)) return;
    try {
      await walkPage(seed, proxies[pi], emit, () => stopped() || dead.has(pi));
    } catch (e) {
      dead.add(pi);
      const status = (e as { status?: number }).status;
      if (status && [401, 403, 429, 503].includes(status)) refusalErr ??= e;
    }
  });
  if (dead.size >= proxies.length) {
    throw refusalErr ?? Object.assign(new Error('all egress proxies failed'), { status: 0 });
  }
}

/** Walk Noon Egypt search pages per seed (50/page), seeds in parallel over the egress pool.
 *  Akamai-fronted: request starts stay ≥2.5s apart per IP (pace()), so parallelism only overlaps
 *  latency. Proven: 52.7k/h on one IP sequential (zero refusals); repeated same-IP runs drew 403s
 *  (IP reputation), which the pool rotates around. Seeds stop at a dry tail (<20/page). */
export async function* noonEg(maxPagesPerSeed = 40, seeds: string[] = NOON_SEEDS, walkersPerProxy = 2): AsyncGenerator<Item> {
  yield* proxiedSeeds(seeds, walkersPerProxy, async (q, proxy, emit, stopped) => {
    for (let page = 1; page <= maxPagesPerSeed && !stopped(); page++) {
      const url = `${NOON_EG}?q=${encodeURIComponent(q)}${page > 1 ? `&page=${page}` : ''}`;
      const r = await megaFetch(url, { accept: 'text/html', baseDelayMs: NOON_DELAY_MS, proxy });
      if (r.status !== 200) throw Object.assign(new Error(`noon eg HTTP ${r.status}`), { status: r.status });
      if (looksLikeChallenge(r.text)) throw Object.assign(new Error('noon challenge page'), { status: 403 });
      const pt0 = Date.now();
      const items = parseNoonEg(r.text);
      const key = statKey(new URL(url).host, proxy);
      const ps = statsFor(key); ps.parses++; ps.parseMs += Date.now() - pt0;
      if (noteParsedPage(key, 'noon', page, items.length, r.text)) throw Object.assign(new Error('noon empty-page soft block (200 with 0 cards, repeated)'), { status: 403 });
      if (items.length) emit(items);
      if (items.length < 20) break; // dry tail: deep pages of niche seeds drag the items/page average
    }
  });
}

// ---------------- Amazon EG search pages (HTML cards, ~48/page) ----------------
export const AMAZON_SEEDS = [
  'iphone', 'samsung galaxy', 'laptop', 'headphones', 'smart watch', 'television', 'air conditioner',
  'refrigerator', 'washing machine', 'air fryer', 'perfume', 'shoes', 'makeup', 'skincare', 'toys',
  'baby stroller', 'protein powder', 'office chair', 'camera', 'playstation 5', 'tablet', 'monitor',
  'coffee machine', 'vacuum cleaner', 'blender', 'microwave', 'dress', 'handbag', 'sunglasses', 'keyboard',
  'airpods', 'ipad', 'macbook', 'xiaomi', 'sony headphones', 'jbl speaker', 'power bank', 'charger',
  'smart tv', 'washing machine lg', 'deep freezer', 'water heater', 'fan', 'heater', 'oven',
  'dishwasher', 'iron', 'hair dryer', 'shaver', 'electric toothbrush', 'massage gun', 'yoga mat',
  'dumbbell', 'treadmill', 'bicycle', 'lego', 'baby diapers', 'baby formula', 'kids shoes',
  'sneakers', 'running shoes', 'boots', 'sandals', 'wallet', 'watch men', 'watch women',
  'sunglasses men', 'backpack', 'luggage', 'school bag', 'water bottle', 'frying pan', 'knife set',
  'bed sheet', 'pillow', 'mattress', 'blanket', 'towel', 'curtain', 'carpet', 'lamp', 'desk',
  'gaming chair', 'printer', 'router', 'ssd', 'graphics card', 'mouse', 'speaker', 'earbuds',
  'drone', 'action camera', 'kindle', 'nintendo switch', 'xbox', 'controller', 'gaming headset',
  'protein bar', 'creatine', 'whey protein', 'vitamins', 'omega 3', 'collagen', 'sunscreen',
  'serum', 'face cream', 'shampoo', 'body lotion', 'lipstick', 'foundation', 'mascara', 'eyeliner',
  'nail polish', 'perfume men', 'perfume women', 'oud', 'honey', 'chocolate', 'coffee beans',
  'tea', 'detergent', 'tissue', 'phone case', 'screen protector', 'car vacuum', 'car charger',
  'dash cam', 'tire inflator', 'tool kit', 'drill', 'storage box', 'mirror', 'clock', 'candle',
  'book', 'umbrella', 'gloves', 'scarf', 'hat', 'belt', 'jacket', 'jeans', 't shirt', 'pajama',
  'socks', 'slippers', 'swimsuit', 'abaya', 'hijab', 'gold jewelry', 'silver jewelry', 'gift',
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
    // Fallback: some layouts carry the price only in .a-offscreen (screen-reader text).
    const price = parsePrice(whole ? `${whole}.${frac || '00'}` : $el.find('.a-price .a-offscreen').first().text());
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

/** Walk Amazon EG search pages per seed (~48/page), seeds in parallel over the egress pool.
 *  Proven live 2026-12-02 (probe 46835036496): desktop /s via impit+WARP = 200 with 56 cards where
 *  plain curl gets 503; mobile channel clean at 500ms pace/IP. Stops a proxy (never the whole store
 *  unless all proxies die) on challenge/refusal — never solved, never evaded. */
export async function* amazonSearch(maxPagesPerSeed = 20, seeds: string[] = AMAZON_SEEDS, walkersPerProxy = 2): AsyncGenerator<Item> {
  yield* proxiedSeeds(seeds, walkersPerProxy, async (q, proxy, emit, stopped) => {
    for (let page = 1; page <= maxPagesPerSeed && !stopped(); page++) {
      const url = `https://www.amazon.eg/s?k=${encodeURIComponent(q)}${page > 1 ? `&page=${page}` : ''}`;
      const r = await megaFetch(url, { accept: 'text/html', baseDelayMs: AMAZON_DELAY_MS, proxy });
      if (r.status !== 200) throw Object.assign(new Error(`amazon search HTTP ${r.status}`), { status: r.status });
      if (looksLikeChallenge(r.text)) throw Object.assign(new Error('amazon challenge page'), { status: 403 });
      const pt0 = Date.now();
      const items = parseAmazonSearch(r.text);
      const key = statKey(new URL(url).host, proxy);
      const ps = statsFor(key); ps.parses++; ps.parseMs += Date.now() - pt0;
      if (noteParsedPage(key, 'amazon-eg', page, items.length, r.text)) throw Object.assign(new Error('amazon empty-page soft block (200 with 0 cards, repeated)'), { status: 403 });
      if (items.length) emit(items);
      if (items.length < 10) break; // dry tail
    }
  });
}
