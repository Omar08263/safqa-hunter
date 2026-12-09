// ⚡ Live deal lane (2026-12-09, Omar t242u): find price changes within minutes and push real deals to the site
// instantly. Runs every ~10 min in GitHub Actions (safqa-live-deals.yml), separate from the full hunts.
//
//  1 DISCOVER (only what changed — cheapest signal first, every request conditional where the server allows):
//     • Shopify: products sitemap <lastmod> deltas (sitemap.xml → sitemap_products_N.xml), then /products/<h>.js
//       for just the changed handles. Fallback when a store's sitemap has no lastmod: /products.json page 1–2
//       filtered by updated_at.
//     • WooCommerce: Store API /wp-json/wc/store/v1/products?orderby=modified&order=desc (one page).
//     • JSON-LD stores (opt-in list): robots-declared sitemap <lastmod> deltas, then the changed product pages.
//  2 FETCH: politeFetch only (honest SafqaBot UA, ≥2.5 s per host, Crawl-delay honoured), robots.txt checked per
//     URL, ETag/If-Modified-Since reused, 401/403 → store refused (cool-down), 429/503 → stop + Retry-After.
//  3 EXTRACT + VALIDATE: store JSON / JSON-LD / OG (extract()), zod checkItem() + placeholder-price gate.
//  4 DETECT: vs. our own observed history per URL (last price, 30-day median, lowest seen) — never the store's
//     «was» price alone. Pure (evidence()), unit-tested.
//  5 PUBLISH: changed items → Sink (edge batch: authoritative history, it publishes drops itself); deals with
//     evidence → POST /api/v5/hunter/live-deals (edge re-validates, DO fans out over WebSockets).
// Budgets: per-store item cap, per-run time cap, edge write budget checked first (sink skipped when tight).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isShardStore, REFUSAL_STATUSES, SHARD_API, THROTTLE_STATUSES } from './config.ts';
import { streamSitemap } from './adapters/sitemap.ts';
import { extract, type Item } from './extract/jsonld.ts';
import { looksLikeChallenge, parseRetryAfter, politeFetch } from './http.ts';
import { flushLivePush, noteLivePush, type LivePushDeal } from './live-push.ts';
import { loadRobots, type Robots } from './robots.ts';
import { canonicalUrl, plausibleEgp } from './safqa-core.ts';
import { getBudget, Sink } from './sink.ts';
import { STORES, type Store } from './stores.ts';
import { checkItem } from './validate.ts';

// ---------------- pure: evidence from our own history ----------------
export type Pt = [number, number]; // [epoch minute, price]
export interface Evidence { prev: number | null; med30: number | null; low: number | null; points: number; dropPct: number; belowMedPct: number; newLowPct: number }
export const LIVE_MIN_DROP = 5; export const LIVE_MIN_MED = 8; export const LIVE_MIN_LOW = 3;

export function evidence(hist: Pt[], price: number, nowMin = Math.floor(Date.now() / 60000)): Evidence {
  const pts = hist.filter(([, v]) => Number.isFinite(v) && v > 0 && v < 1_000_000);
  const prev = pts.length ? pts[pts.length - 1]![1] : null;
  const recent = pts.filter(([t]) => t >= nowMin - 30 * 1440).map(([, v]) => v).sort((a, b) => a - b);
  const med30 = recent.length >= 3 ? recent[Math.floor(recent.length / 2)]! : null;
  const low = pts.length ? Math.min(...pts.map(([, v]) => v)) : null;
  const pct = (ref: number | null) => (ref && ref > price ? Math.round(((ref - price) / ref) * 1000) / 10 : 0);
  return { prev, med30, low, points: pts.length, dropPct: pct(prev), belowMedPct: pct(med30), newLowPct: pts.length >= 3 ? pct(low) : 0 };
}
/** Worth sending to the live feed? (the edge re-checks; this only avoids noise). ≤80% guards parse errors. */
export const isLiveCandidate = (e: Evidence) => {
  const ok = (p: number, min: number) => p >= min && p <= 80;
  return ok(e.dropPct, LIVE_MIN_DROP) || ok(e.belowMedPct, LIVE_MIN_MED) || ok(e.newLowPct, LIVE_MIN_LOW);
};
/** Append an observation: keep a point when the price moved or the last one is >24 h old; ≤40 points, ≤45 days. */
export function pushPoint(hist: Pt[], price: number, nowMin = Math.floor(Date.now() / 60000)): Pt[] {
  const last = hist[hist.length - 1];
  const out = last && last[1] === price && nowMin - last[0] < 1440 ? hist : [...hist, [nowMin, price] as Pt];
  return out.filter(([t]) => t >= nowMin - 45 * 1440).slice(-40);
}
/** Sitemap entries changed since the cursor, newest first. Missing lastmod → not a delta signal. */
export function changedSince(entries: { loc: string; lastmod?: string }[], cursorMs: number, match?: RegExp): { loc: string; at: number }[] {
  return entries
    .map((e) => ({ loc: e.loc, at: e.lastmod ? Date.parse(e.lastmod) : Number.NaN }))
    .filter((e) => Number.isFinite(e.at) && e.at > cursorMs && (!match || match.test(e.loc)))
    .sort((a, b) => b.at - a.at);
}
/** Shopify /products/<h>.js → Item (prices are in minor units). */
export function shopifyJsItem(base: string, j: any): Item | null {
  if (!j?.handle || !j?.title) return null;
  const v = (j.variants ?? []).find((x: any) => x.available) ?? j.variants?.[0];
  if (!v) return null;
  const price = Number(v.price) / 100; const cmp = Number(v.compare_at_price) / 100;
  if (!plausibleEgp(price)) return null;
  let img: string | null = j.featured_image ?? j.images?.[0] ?? null;
  if (img && img.startsWith('//')) img = `https:${img}`;
  return { url: `${base}/products/${j.handle}`, title: String(j.title), brand: j.vendor || null, price, listPrice: cmp > price ? cmp : null, currency: 'EGP', inStock: Boolean(v.available ?? j.available), image: img, gtin: v.barcode || null, mpn: v.sku || null, crumbs: j.type ? [j.type] : [] };
}
export function wooItem(p: any): Item | null {
  const minor = Number(p?.prices?.currency_minor_unit ?? 2);
  const price = Number(p?.prices?.price) / 10 ** minor; const reg = Number(p?.prices?.regular_price) / 10 ** minor;
  if (!p?.permalink || !plausibleEgp(price)) return null;
  return { url: p.permalink, title: String(p.name ?? '').replace(/<[^>]+>/g, '').trim(), brand: null, price, listPrice: reg > price ? reg : null, currency: p.prices?.currency_code ?? 'EGP', inStock: Boolean(p.is_in_stock), image: p.images?.[0]?.src ?? null, gtin: null, mpn: p.sku || null, crumbs: (p.categories ?? []).map((c: any) => String(c.name)) };
}

// ---------------- state ----------------
interface LiveState {
  v: 1; cursors: Record<string, number>; lastRun: Record<string, number>; px: Record<string, Pt[]>;
  cond: Record<string, { etag?: string; lm?: string }>; refusedUntil: Record<string, number>;
  /** lastmod already processed per URL (sitemap deltas never re-read the same change). */
  mod?: Record<string, number>;
  /** Shopify stores whose sitemap lastmod is too noisy (inventory syncs touch everything): products.json window instead. */
  noisy?: Record<string, number>; page?: Record<string, number>;
  /** Lane totals across runs (for the report). */
  totals: { runs: number; deals: number; changed: number };
}
const FILE = process.env.SAFQA_LIVE_STATE ?? 'state/live-state.json';
function loadLive(): LiveState {
  try { const s = JSON.parse(readFileSync(FILE, 'utf8')); if (s?.v === 1) return s as LiveState; } catch { /* fresh */ }
  return { v: 1, cursors: {}, lastRun: {}, px: {}, cond: {}, refusedUntil: {}, totals: { runs: 0, deals: 0, changed: 0 } };
}
function saveLive(s: LiveState) {
  // prune: price history older than 45 days, conditional-GET memo for >2000 URLs
  const cut = Math.floor(Date.now() / 60000) - 45 * 1440;
  for (const [u, h] of Object.entries(s.px)) { const k = h.filter(([t]) => t >= cut); if (k.length) s.px[u] = k; else delete s.px[u]; }
  const mk = Object.keys(s.mod ?? {}); if (mk.length > 20000) for (const k of mk.slice(0, mk.length - 20000)) delete s.mod![k];
  const ck = Object.keys(s.cond); if (ck.length > 2000) for (const k of ck.slice(0, ck.length - 2000)) delete s.cond[k];
  mkdirSync(dirname(FILE), { recursive: true });
  writeFileSync(`${FILE}.tmp`, JSON.stringify(s)); renameSync(`${FILE}.tmp`, FILE);
}
/** Seed history from the full hunt's state (restored read-only in CI): last SENT price per URL = one observation. */
function seedFromHunt(s: LiveState) {
  try {
    const h = JSON.parse(readFileSync(process.env.SAFQA_STATE ?? 'state/state.json', 'utf8')) as { urls?: Record<string, Record<string, { price?: number; sentAt?: number; last?: number }>> };
    let n = 0;
    for (const rec of Object.values(h.urls ?? {})) for (const [u, x] of Object.entries(rec)) {
      const key = canonicalUrl(u);
      if (s.px[key]?.length || !x.price) continue;
      s.px[key] = [[Math.floor((x.sentAt ?? x.last ?? Date.now()) / 60000), x.price]]; n++;
    }
    return n;
  } catch { return 0; }
}

// ---------------- I/O ----------------
class Stop extends Error { constructor(public kind: 'refused' | 'throttled', public retryMs: number | null) { super(kind); } }
async function getJson(url: string, st: LiveState, robots: Robots): Promise<any | null> {
  if (!robots.allowed(url)) return null;
  const c = st.cond[url];
  const r = await politeFetch(url, { accept: 'application/json', timeoutMs: 25_000, headers: { ...(c?.etag ? { 'if-none-match': c.etag } : {}), ...(c?.lm ? { 'if-modified-since': c.lm } : {}) } });
  if (REFUSAL_STATUSES.has(r.status)) throw new Stop('refused', null);
  if (THROTTLE_STATUSES.has(r.status)) throw new Stop('throttled', parseRetryAfter(r.headers));
  if (r.status === 304) return { __notModified: true };
  if (r.status !== 200) return null;
  const etag = r.headers.get('etag') ?? undefined; const lm = r.headers.get('last-modified') ?? undefined;
  if (etag || lm) st.cond[url] = { etag, lm };
  const t = await r.text();
  if (looksLikeChallenge(t)) throw new Stop('refused', null);
  try { return JSON.parse(t); } catch { return null; }
}

export interface LiveStoreRun { store: string; status: string; discovered: number; fetched: number; changed: number; deals: number; notModified: number; firstSeen?: number; ms: number; note?: string }

export const SHOPIFY_WINDOW_PAGES = 8; // products.json pages per run in window mode (250 each, ≥2.5 s apart)
/** Pure: pick the sitemap deltas we have not processed yet. */
export function unseen(changed: { loc: string; at: number }[], mod: Record<string, number>) { return changed.filter((c) => (mod[c.loc] ?? 0) < c.at); }

async function discoverShopify(s: Store, st: LiveState, robots: Robots, cap: number, deadline: number): Promise<{ items: Item[]; discovered: number; nm: number; fetched: number }> {
  st.mod ??= {}; st.noisy ??= {}; st.page ??= {};
  const cursor = st.cursors[s.id] ?? Date.now() - 45 * 60_000;
  let nm = 0; let fetched = 0; const items: Item[] = [];
  const noisyUntil = st.noisy[s.id] ?? 0;
  // 1. sitemap <lastmod> deltas (skipped while the store is known-noisy; re-tested every 6 h)
  if (noisyUntil < Date.now()) {
    const entries: { loc: string; lastmod?: string }[] = [];
    const idx = `${s.base}/sitemap.xml`;
    if (robots.allowed(idx)) {
      try {
        for await (const e of streamSitemap(idx, { timeoutMs: 60_000, maxEntries: 60_000, maxNested: 8 })) {
          if ('notModified' in e) { nm++; continue; }
          if ('etag' in e && !('loc' in e)) continue;
          const x = e as { loc: string; lastmod?: string };
          if (/\/products\//.test(x.loc)) entries.push(x);
        }
        fetched++;
      } catch (e) { if (/HTTP (401|403)/.test(String(e))) throw new Stop('refused', null); if (/HTTP (429|503)/.test(String(e))) throw new Stop('throttled', null); }
    }
    const changed = unseen(changedSince(entries, cursor), st.mod);
    if (entries.some((e) => e.lastmod) && changed.length <= cap * 4) {
      for (const c of changed.slice(0, cap)) {
        if (Date.now() > deadline) break;
        const handle = new URL(c.loc).pathname.split('/products/')[1]?.split(/[/?#]/)[0];
        st.mod[c.loc] = c.at;
        if (!handle) continue;
        const j = await getJson(`${s.base}/products/${handle}.js`, st, robots); fetched++;
        if (!j || j.__notModified) continue;
        const it = shopifyJsItem(s.base, j); if (it) items.push(it);
      }
      st.cursors[s.id] = Math.max(cursor, Date.now() - 6 * 3_600_000);
      return { items, discovered: changed.length, nm, fetched };
    }
    // lastmod missing or touches most of the catalogue (inventory syncs): not a useful delta signal here.
    st.noisy[s.id] = Date.now() + 6 * 3_600_000;
  }
  // 2. window mode: a rotating slice of products.json — every product's price vs. our history (changes only go on).
  let page = st.page[s.id] ?? 1; let read = 0;
  for (let i = 0; i < SHOPIFY_WINDOW_PAGES && Date.now() < deadline; i++, page++) {
    const j = await getJson(`${s.base}/products.json?limit=250&page=${page}`, st, robots); fetched++;
    if (j?.__notModified) { nm++; continue; }
    if (!j?.products?.length) { page = 0; break; } // end of catalogue → wrap
    for (const p of j.products) {
      const it = shopifyJsItem(s.base, { ...p, variants: (p.variants ?? []).map((v: any) => ({ ...v, price: Math.round(Number(v.price) * 100), compare_at_price: Math.round(Number(v.compare_at_price) * 100) })), featured_image: p.images?.[0]?.src });
      if (it) { items.push(it); read++; }
    }
  }
  st.page[s.id] = Math.max(1, page);
  return { items, discovered: read, nm, fetched };
}

async function discoverWoo(s: Store, st: LiveState, robots: Robots): Promise<{ items: Item[]; discovered: number; nm: number; fetched: number }> {
  let j = await getJson(`${s.base}/wp-json/wc/store/v1/products?per_page=50&orderby=modified&order=desc`, st, robots);
  let fetched = 1;
  if (j && !Array.isArray(j) && !j.__notModified) { j = await getJson(`${s.base}/wp-json/wc/store/v1/products?per_page=50&orderby=date&order=desc`, st, robots); fetched++; }
  if (j?.__notModified) return { items: [], discovered: 0, nm: 1, fetched };
  const items = (Array.isArray(j) ? j : []).map(wooItem).filter(Boolean) as Item[];
  return { items, discovered: items.length, nm: 0, fetched };
}

/** JSON-LD stores whose robots-declared sitemaps carry reliable <lastmod> (opt-in, checked at most hourly). */
export const LIVE_SITEMAP_STORES = (process.env.SAFQA_LIVE_SITEMAP_STORES ?? 'btech,2b,raya,decathlon').split(',').map((x) => x.trim()).filter(Boolean);
async function discoverSitemap(s: Store, st: LiveState, robots: Robots, cap: number, deadline: number): Promise<{ items: Item[]; discovered: number; nm: number; fetched: number }> {
  const cursor = st.cursors[s.id] ?? Date.now() - 6 * 3_600_000;
  const entries: { loc: string; lastmod?: string }[] = []; let nm = 0; let fetched = 0;
  for (const sm of (s.sitemaps ?? []).slice(0, 5)) {
    if (!robots.allowed(sm)) continue;
    const key = `sm:${sm}`;
    try {
      for await (const e of streamSitemap(sm, { etag: st.cond[key]?.etag, timeoutMs: 180_000, maxEntries: 120_000, maxNested: 20 })) {
        if ('notModified' in e) { nm++; continue; }
        if ('etag' in e && !('loc' in e)) { st.cond[key] = { etag: (e as { etag: string }).etag }; continue; }
        entries.push(e as { loc: string; lastmod?: string });
      }
    } catch (e) { if (/HTTP (401|403)/.test(String(e))) throw new Stop('refused', null); }
  }
  st.mod ??= {};
  const changed = unseen(changedSince(entries, cursor, s.product), st.mod);
  const items: Item[] = []; let newest = cursor;
  for (const c of changed.slice(0, cap)) {
    if (Date.now() > deadline || !robots.allowed(c.loc)) continue;
    st.mod[c.loc] = c.at;
    const r = await politeFetch(c.loc, { timeoutMs: 30_000 }); fetched++;
    if (REFUSAL_STATUSES.has(r.status)) throw new Stop('refused', null);
    if (THROTTLE_STATUSES.has(r.status)) throw new Stop('throttled', parseRetryAfter(r.headers));
    if (r.status !== 200) continue;
    const html = await r.text();
    if (looksLikeChallenge(html)) throw new Stop('refused', null);
    const { item } = extract(html, r.url || c.loc);
    if (item) items.push(item);
    newest = Math.max(newest, c.at);
  }
  st.cursors[s.id] = Math.max(cursor, Math.min(newest, Date.now() - 6 * 3_600_000));
  return { items, discovered: changed.length, nm, fetched };
}

const INTERVAL_MIN: Record<string, number> = { shopify: 20, woocommerce: 10, sitemap: 60 };

export async function liveLane(o: { dry: boolean; stores?: string[]; perStore?: number; minutes?: number; force?: boolean }) {
  const t0 = Date.now(); const deadline = t0 + (o.minutes ?? 7) * 60_000; const cap = o.perStore ?? 30;
  const st = loadLive();
  const seeded = Object.keys(st.px).length ? 0 : seedFromHunt(st);
  const targets = STORES.filter((s) => !s.disabled && (o.stores?.length ? o.stores.includes(s.id) : s.kind === 'shopify' || s.kind === 'woocommerce' || (s.kind === 'sitemap' && LIVE_SITEMAP_STORES.includes(s.id))));
  // Write budget first (the edge owns it): when tight, deals are still pushed live but items are not written.
  let writeMain = !o.dry, writeShard = !o.dry;
  if (!o.dry) {
    const [mb, sb] = await Promise.all([getBudget(), getBudget(SHARD_API)]);
    // Changed prices are the highest-priority writes there are (Omar's order: drops first). Past the background cap
    // the Worker parks them in its overflow queue (replayed through saveOffers → live feed later), so only a hard
    // "exhausted" or an unreachable budget endpoint stops writes here; the live push itself never needs the budget.
    writeMain = Boolean(mb && !mb.exhausted);
    writeShard = Boolean(sb && !sb.exhausted);
  }
  const now = Date.now();
  const runs: LiveStoreRun[] = await Promise.all(targets.map(async (s): Promise<LiveStoreRun> => {
    const r0 = Date.now();
    const base: LiveStoreRun = { store: s.id, status: 'ok', discovered: 0, fetched: 0, changed: 0, deals: 0, notModified: 0, ms: 0 };
    if ((st.refusedUntil[s.id] ?? 0) > now) return { ...base, status: 'cooldown' };
    const due = (st.lastRun[s.id] ?? 0) + (INTERVAL_MIN[s.kind] ?? 20) * 60_000 - 30_000;
    if (!o.force && due > now) return { ...base, status: 'not_due' };
    try {
      const robots = await loadRobots(s.base);
      if (robots.refused) { st.refusedUntil[s.id] = now + 6 * 3_600_000; return { ...base, status: 'refused', ms: Date.now() - r0 }; }
      const d = s.kind === 'shopify' ? await discoverShopify(s, st, robots, cap, deadline) : s.kind === 'woocommerce' ? await discoverWoo(s, st, robots) : await discoverSitemap(s, st, robots, cap, deadline);
      st.lastRun[s.id] = Date.now();
      const write = isShardStore(s.id) ? writeShard : writeMain;
      const sink = write ? new Sink(s.id, false) : o.dry ? new Sink(s.id, true) : null;
      let changed = 0, deals = 0, seen = 0;
      for (const raw of d.items) {
        const ck = checkItem(raw); if (!ck.ok) continue;
        const it = ck.item; const key = canonicalUrl(it.url);
        const hist = st.px[key] ?? [];
        const ev = evidence(hist, it.price!);
        st.px[key] = pushPoint(hist, it.price!);
        // First sighting = history only (new products are the full hunt's job; sending them here would burn the write budget).
        if (ev.prev == null) { seen++; continue; }
        if (Math.abs(ev.prev - it.price!) / ev.prev < 0.005) continue;
        changed++;
        const live = it.inStock && isLiveCandidate(ev);
        if (sink) await sink.add(it, live || it.price! < ev.prev ? 0 : 1);
        if (live) {
          deals++;
          const push: LivePushDeal = { url: key, title: it.title, image: it.image, price: it.price!, prev: ev.prev, med30: ev.med30, low: ev.low, points: ev.points, inStock: true, at: new Date().toISOString(), cat: it.crumbs[0] ?? null };
          noteLivePush(push);
          if (o.dry) console.log(JSON.stringify({ liveDeal: { store: s.id, ...push, ev } }));
        }
      }
      if (sink) await sink.flush();
      return { ...base, discovered: d.discovered, fetched: d.fetched, notModified: d.nm, changed, deals, firstSeen: seen, ms: Date.now() - r0, ...(sink && !o.dry ? { note: `sink ${sink.stats.created}+${sink.stats.merged}${sink.stats.budgetStop ? ' budget-stop' : ''}` } : !write && !o.dry ? { note: 'write budget tight: live push only' } : {}) };
    } catch (e) {
      if (e instanceof Stop) {
        if (e.kind === 'refused') st.refusedUntil[s.id] = now + 6 * 3_600_000;
        else st.refusedUntil[s.id] = now + Math.max(e.retryMs ?? 0, 30 * 60_000);
        return { ...base, status: e.kind, ms: Date.now() - r0 };
      }
      return { ...base, status: 'error', note: String(e).slice(0, 160), ms: Date.now() - r0 };
    }
  }));
  // Edge-batch drops were already published by the Worker; this pushes the hunter's own evidence (shard stores,
  // median/new-low signals). The DO dedupes by product, so nothing shows twice.
  const push = o.dry ? { sent: 0, added: 0, errors: 0 } : await flushLivePush();
  st.totals.runs++; st.totals.deals += runs.reduce((a, r) => a + r.deals, 0); st.totals.changed += runs.reduce((a, r) => a + r.changed, 0);
  saveLive(st);
  const summary = { at: new Date().toISOString(), lane: 'live', dry: o.dry, seededFromHunt: seeded, ms: Date.now() - t0, stores: runs, totals: { discovered: runs.reduce((a, r) => a + r.discovered, 0), fetched: runs.reduce((a, r) => a + r.fetched, 0), changed: runs.reduce((a, r) => a + r.changed, 0), deals: runs.reduce((a, r) => a + r.deals, 0) }, push, laneTotals: st.totals };
  mkdirSync('out', { recursive: true }); writeFileSync('out/live.json', JSON.stringify(summary, null, 2));
  return summary;
}
