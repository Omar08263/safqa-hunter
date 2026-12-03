// One polite hunt over the configured stores, driven by Crawlee's BasicCrawler (queue, retries, autoscaled pool,
// statistics). Every HTTP request goes through politeFetch (honest SafqaBot UA, per-host delay); robots.txt is
// checked before anything is queued. An explicit refusal (401/403 or a challenge page) stops that store for 24 h
// and is never evaded; a throttle signal (429/503) stops the run for that store and honours Retry-After.
// Sitemaps and product pages use conditional requests (ETag/Last-Modified): unchanged pages cost no body,
// no parse and no writes. Stores run in parallel (different hosts; the per-host delay still applies).
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { BasicCrawler, Configuration, log, RequestQueue } from 'crawlee';
import { cooldownMs, HEAL_CAP, isShardStore, MIN_ROOM, REFUSAL_STATUSES, ROBOTS_FALLBACK_MAX_FILES, ROBOTS_FALLBACK_MAX_URLS, SHARD_API, THROTTLE_STATUSES, TIGHT_ROOM, UNCHANGED_WINDOW_MS } from './config.ts';
import { browserFetch, closeBrowser } from './browser.ts';
import { shopify, woocommerce } from './adapters/feeds.ts';
import { amazonSearch, megaStats, noonEg } from './adapters/mega.ts';
import { streamSitemap } from './adapters/sitemap.ts';
import { extract, type Item } from './extract/jsonld.ts';
import { markdownProposal, readabilityProposal } from './extract/readability.ts';
import { looksLikeChallenge, parseRetryAfter, politeFetch } from './http.ts';
import { loadRobots } from './robots.ts';
import { countAnomalies, matchKey, plausibleEgp } from './safqa-core.ts';
import { prioritise } from './scheduler.ts';
import { getBudget, getPlan, heal, report, Sink } from './sink.ts';
import { loadState, saveState, SITEMAP_CACHE_MAX, type State } from './state.ts';
import { checkItem } from './validate.ts';
import { guarded, throttledHeal } from './resilience.ts';
import { HealLlmBudget, HealLlmSession, healLlmMode, type HealLlmSummary } from './heal-llm.ts';
import { parsePrice } from './text.ts';
import { log as plog, storeLog } from './log.ts';
import { STORES, type Store } from './stores.ts';
import { classifyChange, countEvents, significant, type ChangeEvent, type EventCounts } from './watch.ts';
import { discoverUcp, type UcpInfo } from './ucp.ts';

Configuration.getGlobalConfig().set('persistStorage', false);

/** Per-store, per-crawl request queue (2026-11-27 fix): parallel BasicCrawlers must never share
 *  Crawlee's default queue, or one store's URLs get handled (and attributed) by another store. */
let queueSeq = 0;
export function storeQueueName(storeId: string): string {
  return `safqa-${storeId}-${process.pid}-${Date.now()}-${++queueSeq}`.replace(/[^a-zA-Z0-9-_]/g, '-');
}
export async function openStoreQueue(storeId: string): Promise<RequestQueue> {
  return RequestQueue.open(storeQueueName(storeId));
}
/** First N sitemap files only (robots-fallback cap); no cap when maxFiles is unset. */
export function limitSitemapList(list: string[], maxFiles?: number): string[] {
  return maxFiles && maxFiles > 0 ? list.slice(0, maxFiles) : [...list];
}

const H = 3600_000;
const itemHash = (it: Item) => createHash('sha1').update([it.title, it.price, it.listPrice, it.inStock].join('|')).digest('hex').slice(0, 16);

const sumCounts = (xs: (Record<string, number | undefined> | undefined)[]) => xs.reduce<Record<string, number>>((a, x) => { for (const [k, v] of Object.entries(x ?? {})) a[k] = (a[k] ?? 0) + (v ?? 0); return a; }, {});
export interface StoreRun { store: string; status: string; candidates: number; queued: number; fetched: number; extracted: number; healed: number; unchanged: number; invalid?: number; layers?: Record<string, number>; events?: EventCounts; ucp?: UcpInfo; anomalies?: number; sink?: Sink['stats']; groups?: number; ms: number; note?: string; llmHeal?: HealLlmSummary; mega?: Record<string, unknown> }

export async function huntStore(s: Store, st: State, o: { max?: number; dry: boolean; tight?: boolean; llmBudget?: HealLlmBudget }): Promise<StoreRun> {
  const t0 = Date.now();
  const run: StoreRun = { store: s.id, status: 'ok', candidates: 0, queued: 0, fetched: 0, extracted: 0, healed: 0, unchanged: 0, ms: 0 };
  const slog = storeLog(s.id);
  // LLM heal layer (off by default): per-store session, shared per-run call budget (≤30).
  const llmSession = healLlmMode() !== 'off' ? new HealLlmSession(s.id, { budget: o.llmBudget }) : null;
  const layers: Record<string, number> = {}; const events: EventCounts = {}; const evLog: string[] = [];
  const flushWatch = () => { if (evLog.length) { try { mkdirSync('out', { recursive: true }); appendFileSync('out/events.jsonl', evLog.join('\n') + '\n'); } catch { /* artifact is best-effort */ } evLog.length = 0; } };
  const done = (status: string, note?: string) => { flushWatch(); const r = { ...run, status, note, ms: Date.now() - t0, ...(Object.keys(layers).length ? { layers: layers } : {}), ...(Object.keys(events).length ? { events: events } : {}), ...(llmSession ? { llmHeal: llmSession.summary() } : {}) }; slog.info({ run: r }, 'store run finished'); return r; };
  // Graduated escalation: a refusal is never final — re-test after 1 h, then 3/6/12/24 h if it repeats;
  // any successful fetch resets the ladder. Throttles (429/503) use the server's Retry-After when given.
  const noteRefusal = (ms?: number) => { const n = (st.refusals[s.id] ?? 0) + 1; st.refusals[s.id] = n; st.refusedUntil[s.id] = Date.now() + (ms ?? cooldownMs(n)); };
  if (s.disabled) return done('disabled', s.disabled);
  if ((st.refusedUntil[s.id] ?? 0) > Date.now()) return done('paused', 'store refused us recently; cooling down (graduated)');
  const robots = await loadRobots(s.base);
  if (robots.refused) { noteRefusal(); return done('refused', 'robots.txt answered 401/403'); }
  run.ucp = await discoverUcp(s.base, robots, st, s.id); // merchant agent-interface signal (1 polite GET/day/store); never used to bulk-read catalogs
  const sink = new Sink(s.id, o.dry);
  // Items the Worker did not take because it does not know this store id are NOT 'sent': forget their fingerprint so the next run retries them.
  const unknownUrls = new Set<string>();
  const forget = (u: string) => { const p = (st.urls[s.id] ?? {})[u]; if (p) { delete p.hash; delete p.sentAt; delete p.price; delete p.inStock; } };
  sink.onResults = (items, sts) => items.forEach((it, i) => { if (sts[i] === 'unknown_store') { unknownUrls.add(it.url); forget(it.url); } });
  // Deferred (priority-2) items dropped on budget stop were never written: forget their
  // fingerprint so the next run re-sends them instead of suppressing them as "unchanged".
  sink.onDropped = (items) => items.forEach((it) => forget(it.url));
  const endStatus = () => (sink.stats.unknownStop ? 'unknown-store' : sink.stats.budgetStop ? 'budget' : 'ok');
  const unknownNote = 'Worker does not know this store id (unknown_store): register it in STORE_NAMES';
  const seen = (st.urls[s.id] ??= {});
  const keys = new Set<string>();
  const priced: { key: string; price: number }[] = [];
  const accept = async (raw: Item, validators?: { etag?: string; lastModified?: string }, layer = 'feed') => {
    run.extracted++;
    const prev = seen[raw.url];
    const checked = checkItem(raw); // Zod gate: price>0, EGP, valid URL, non-empty title — before anything reaches D1
    if (!checked.ok) {
      run.invalid = (run.invalid ?? 0) + 1;
      seen[raw.url] = { ...(prev ?? { first: Date.now() }), last: Date.now(), fails: (prev?.fails ?? 0) + 1, scrapeStatus: 'failed' };
      return true;
    }
    const it = checked.item;
    layers[layer] = (layers[layer] ?? 0) + 1; // which (cheapest-first) stage produced a validated item
    if (!plausibleEgp(it.price)) { // NaN/0/placeholder/absurd price: never sent; back the URL off like a failure
      // scrapeStatus records the failure WITHOUT touching hash/sentAt: the last known-good value stays authoritative.
      seen[it.url] = { ...(prev ?? { first: Date.now() }), last: Date.now(), fails: (prev?.fails ?? 0) + 1, scrapeStatus: 'failed' };
      return true;
    }
    const key = matchKey({ title: it.title, brand: it.brand, gtin: it.gtin, mpn: it.mpn });
    keys.add(key);
    if (it.price) priced.push({ key, price: it.price });
    const h = itemHash(it);
    const keepValidators = { ...(validators?.etag ? { etag: validators.etag } : {}), ...(validators?.lastModified ? { lastModified: validators.lastModified } : {}) };
    // Delta-only, strictly: an item whose fingerprint did not change is re-sent only when the refresh
    // window since its last SEND has elapsed (legacy rows without sentAt fall back to last fetch).
    const lastSent = prev?.sentAt ?? prev?.last;
    if (prev?.hash === h && lastSent && Date.now() - lastSent < UNCHANGED_WINDOW_MS) { seen[it.url] = { ...prev, last: Date.now(), scrapeStatus: 'unchanged', ...keepValidators }; run.unchanged++; return true; } // unchanged: costs no writes
    // changedetection-style events from the previous snapshot (price move / restock / sold out). Items first seen before
    // snapshots existed (hash but no price) only establish the baseline — no false 'new' flood.
    const evs: ChangeEvent[] = !prev ? [{ kind: 'new', to: it.price ?? undefined }] : prev.price == null ? [] : classifyChange(prev, it).filter(significant);
    if (evs.length) { countEvents(events, evs); if (evLog.length < 500) for (const e of evs.filter((x) => x.kind !== 'new')) evLog.push(JSON.stringify({ at: new Date().toISOString(), store: s.id, url: it.url, title: it.title.slice(0, 80), ...e })); }
    // Write priority (Omar 2026-12-02): offers (drop/restock) first, then new products,
    // then everything else (rises/sold-outs/coverage) — deferred until offers+new are sent.
    // Audit 2026-12-03 (A-19): a legacy snapshot without a price (prev.price == null) cannot
    // classify the move — treat it as prio 1, never defer it as coverage: a real drop against
    // the site price was being dropped at budget exhaustion.
    const prio = evs.some((e) => e.kind === 'drop' || e.kind === 'restock') ? 0 : evs.some((e) => e.kind === 'new') || (prev && prev.price == null) ? 1 : 2;
    const ok = await sink.add(it, prio as 0 | 1 | 2);
    seen[it.url] = { ...(prev ?? { first: Date.now() }), last: Date.now(), hash: h, fails: 0, sentAt: Date.now(), price: it.price ?? undefined, inStock: it.inStock, changes: (prev?.changes ?? 0) + (prev?.hash && prev.hash !== h ? 1 : 0), scrapeStatus: 'ok', ...keepValidators };
    if (unknownUrls.has(it.url)) forget(it.url); // this very item was in the batch the Worker answered unknown_store to
    if (!ok) forget(it.url); // sink refused it (budget/unknown stop): never mark unsent items as sent
    return ok;
  };

  if (s.kind !== 'sitemap') {
    const feedPath = s.kind === 'shopify' ? '/products.json' : s.kind === 'woocommerce' ? '/wp-json/wc/store/v1/products' : s.kind === 'nooneg' ? '/egypt-en/search/' : '/s';
    if (!robots.allowed(s.base + feedPath)) return done('robots', `${feedPath} disallowed`);
    const pages = Math.min(o.max ?? s.maxPages, s.maxPages); // --max bounds feed depth too (rate proofs, smoke runs)
    const feed = s.kind === 'shopify' ? shopify(s.base, pages) : s.kind === 'woocommerce' ? woocommerce(s.base, pages) : s.kind === 'nooneg' ? noonEg(pages) : amazonSearch(pages);
    let acceptMs = 0; // mega stats accumulate per process (one hunt per invocation); no reset — parallel stores share the map by host
    try { for await (const it of feed) { run.fetched++; const at0 = Date.now(); const ok = await accept(it); acceptMs += Date.now() - at0; if (!ok) break; } }
    catch (e) {
      const status = (e as { status?: number }).status; const ra = (e as { retryAfterMs?: number | null }).retryAfterMs;
      if (s.kind === 'nooneg' || s.kind === 'amazonsearch') run.mega = { ...megaStats(), acceptMs };
      // Partial success stays success: whatever was fetched before the refusal is kept and reported.
      const partial = run.fetched > 0 ? `partial: ` : '';
      if (status && REFUSAL_STATUSES.has(status)) { noteRefusal(); await sink.flush(); run.sink = sink.stats; run.groups = keys.size; return done('refused', `${partial}HTTP ${status}${run.fetched > 0 ? ` after ${run.fetched} fetched` : ''}`); }
      if (status && THROTTLE_STATUSES.has(status)) { noteRefusal(Math.min(ra ?? cooldownMs((st.refusals[s.id] ?? 0) + 1), 24 * H)); await sink.flush(); run.sink = sink.stats; run.groups = keys.size; return done('refused', `${partial}HTTP ${status} (Retry-After honoured)${run.fetched > 0 ? ` after ${run.fetched} fetched` : ''}`); }
      throw e;
    }
    await sink.flush(); await sink.flushDeferred(); run.sink = sink.stats; run.groups = keys.size; run.anomalies = countAnomalies(priced);
    if (s.kind === 'nooneg' || s.kind === 'amazonsearch') run.mega = { ...megaStats(), acceptMs };
    if (run.fetched > 0) st.refusals[s.id] = 0; // store answered: reset the escalation ladder
    return done(endStatus(), sink.stats.unknownStop ? unknownNote : undefined);
  }

  // 1) stream the sitemap(s) (chunked; ETag reuse when unchanged — a 304 replays the cached entry list).
  //    If the configured sitemaps yield nothing, fall back to the sitemaps robots.txt declares.
  const urls: string[] = [];
  const lastmods: Record<string, string> = {};
  const collectSitemaps = async (list: string[], caps?: { maxFiles?: number; maxUrls?: number }) => {
  let added = 0; // product URLs collected by THIS call (the fallback budget counts these)
  for (const sm of limitSitemapList(list, caps?.maxFiles)) {
    if (caps?.maxUrls && added >= caps.maxUrls) break;
    if (!robots.allowed(sm)) continue;
    const cached = st.sitemapCache[sm];
    const fresh: { loc: string; lastmod?: string; alternates: Record<string, string> }[] = [];
    let notModified = false;
    const collect = async (etag?: string) => {
      // Capped calls stop streaming early (shared entry budget incl. nested files) instead of
      // downloading every declared sitemap; uncapped primary sitemaps stream as before.
      const remaining = caps?.maxUrls ? Math.max(0, caps.maxUrls - added) : undefined;
      for await (const e of streamSitemap(sm, { etag, ...(remaining !== undefined ? { maxEntries: remaining, maxNested: caps?.maxFiles } : {}) })) {
        if ('etag' in e && !('loc' in e)) { if (e.etag) st.etags[sm] = e.etag; continue; }
        if ('notModified' in e) { notModified = true; continue; }
        fresh.push(e as { loc: string; lastmod?: string; alternates: Record<string, string> });
      }
    };
    try {
      // Only send the ETag when we hold the entry list to replay on a 304; a bare ETag
      // (state written before the cache existed) would turn a 304 into an empty store.
      await collect(cached?.entries?.length ? cached.etag : undefined);
      if (notModified && !cached?.entries?.length) { notModified = false; await collect(undefined); }
    } catch (err) { log.warning(`${s.id}: ${String(err)}`); }
    if (!notModified && fresh.length) st.sitemapCache[sm] = { etag: st.etags[sm], entries: fresh.slice(0, SITEMAP_CACHE_MAX) }; // cap: a multi-million-entry sitemap must not blow up state
    const entries = notModified && cached ? cached.entries : fresh.length ? fresh : (cached?.entries ?? []);
    for (const ent of entries) {
      if (caps?.maxUrls && added >= caps.maxUrls) break;
      const u = (s.preferLang && ent.alternates[s.preferLang]) || ent.loc;
      if (s.product?.test(u) && robots.allowed(u)) { urls.push(u); added++; if (ent.lastmod) lastmods[u] = ent.lastmod; }
    }
  }
  };
  // Configured sitemaps are the primary channel (uncapped); anything read from robots.txt is the
  // fallback and is hard-capped (first N files / M URLs) so a refused store declaring dozens of
  // sitemaps cannot stretch the whole hunt. Cached entries still respect SITEMAP_CACHE_MAX above.
  const fallbackCaps = { maxFiles: ROBOTS_FALLBACK_MAX_FILES, maxUrls: ROBOTS_FALLBACK_MAX_URLS };
  if (s.sitemaps?.length) await collectSitemaps(s.sitemaps);
  else await collectSitemaps(robots.sitemaps, fallbackCaps);
  if (!urls.length && s.sitemaps?.length && robots.sitemaps.length) await collectSitemaps(robots.sitemaps, fallbackCaps);
  run.candidates = urls.length;
  const max = Math.min(o.max ?? s.maxPages, s.maxPages);
  const queue = prioritise([...new Set(urls)], seen, o.tight ? [] : await getPlan(s.id), max, Date.now(), lastmods); // tight budget: skip the plan read
  run.queued = queue.length;
  if (!queue.length) return done(urls.length ? 'idle' : 'no-urls');

  // 2) fetch product pages through Crawlee's BasicCrawler. Concurrency 4 only overlaps fetch/parse/heal latency:
  //    politeFetch still serializes request starts per host at the polite delay, so the per-host rate is unchanged
  //    (ceiling = 3600s/delay pages per hour — 1,440/h at the 2.5s floor; handler-bound stores get closer to it).
  let refused = '';
  let refusedMs: number | undefined; // undefined = graduated ladder step; set only for throttles (Retry-After)
  let browserBudget = 10; // browser-grade renders per store run (JS-only public pages)
  const browserDeadline = Date.now() + 120_000; // total browser time per store run is capped at 2 min
  let firstHtml = ''; // kept for the extraction-break snapshot below
  const requestQueue = await openStoreQueue(s.id); // isolated per store+crawl: never Crawlee's shared default queue
  const crawler = new BasicCrawler({
    requestQueue,
    maxConcurrency: 4, maxRequestRetries: 1, requestHandlerTimeoutSecs: 90, maxRequestsPerCrawl: max,
    async requestHandler({ request }) {
      if (refused || sink.stats.budgetStop || sink.stats.unknownStop) return;
      const prev = seen[request.url];
      const cond: Record<string, string> = {};
      if (prev?.etag) cond['if-none-match'] = prev.etag;
      if (prev?.lastModified) cond['if-modified-since'] = prev.lastModified;
      const r = await politeFetch(request.url, { headers: cond });
      run.fetched++;
      if (r.status === 304) { seen[request.url] = { ...(prev ?? { first: Date.now() }), last: Date.now(), fails: 0, scrapeStatus: 'unchanged' }; run.unchanged++; return; } // unchanged: no body, no parse, no writes
      if (REFUSAL_STATUSES.has(r.status)) { refused = `HTTP ${r.status}`; await crawler.autoscaledPool?.abort(); return; }
      if (THROTTLE_STATUSES.has(r.status)) { refused = `HTTP ${r.status}`; refusedMs = Math.min(parseRetryAfter(r.headers) ?? cooldownMs((st.refusals[s.id] ?? 0) + 1), 24 * H); await crawler.autoscaledPool?.abort(); return; }
      if (r.status !== 200) { const p = seen[request.url]; seen[request.url] = { ...(p ?? { first: Date.now() }), last: Date.now(), fails: (p?.fails ?? 0) + 1 }; return; }
      const html = await r.text();
      if (!firstHtml) firstHtml = html;
      if (looksLikeChallenge(html)) { refused = 'challenge page (we never solve captchas)'; await crawler.autoscaledPool?.abort(); return; }
      const validators = { etag: r.headers.get('etag') ?? undefined, lastModified: r.headers.get('last-modified') ?? undefined };
      let { item, candidates, pageTitle, layer } = extract(html, request.url);
      let stage: string = layer ?? 'unknown';
      if (!item && !candidates.length && browserBudget > 0 && Date.now() < browserDeadline) {
        // Public page answered 200 but carries no structured price and no price-like text:
        // it may render prices with JS. One browser-grade render (honest UA, same delay) — never for refusals.
        browserBudget--;
        const rendered = await browserFetch(request.url);
        if (rendered && !looksLikeChallenge(rendered)) { ({ item, candidates, pageTitle, layer } = extract(rendered, request.url)); stage = item ? `browser-${layer}` : stage; }
      }
      let it = item;
      // Fifth layer (proposal-only): Readability mines the main text for price-like lines when
      // structured layers found nothing. Proposals still pass heal + plausibleEgp + Zod.
      if (!it && !candidates.length) {
        // Cheapest first: mdream markdown (ms), then Readability (tens of ms) only when markdown found no price line.
        let prop: { title: string; candidates: { cls: string; text: string }[] } | null = markdownProposal(html, request.url);
        if (!prop?.candidates.length) prop = readabilityProposal(html, request.url) ?? prop;
        if (prop?.candidates.length) { candidates.push(...prop.candidates); if (!pageTitle && prop.title) pageTitle = prop.title; }
      }
      // Self-heal is capped per store run (each call costs a Worker request + potential writes),
      // throttled (<=2 in flight, 1 start/s) and behind the store's circuit breaker.
      const tryHeal = async (title: string) => guarded(s.id, async () => {
        const r = await throttledHeal(() => heal(new URL(request.url).host, title, candidates));
        if (!r) throw new Error('heal returned nothing');
        return r;
      });
      if (it && !it.price && candidates.length && run.healed < HEAL_CAP) { const ai = await tryHeal(it.title); if (ai?.price && plausibleEgp(ai.price)) { it = { ...it, price: ai.price }; run.healed++; stage = 'ai-heal'; } }
      if (!it && candidates.length && pageTitle && run.healed < HEAL_CAP) { const ai = await tryHeal(pageTitle); if (ai?.price && plausibleEgp(ai.price)) { it = { url: request.url, title: pageTitle, brand: null, price: ai.price, listPrice: null, currency: 'EGP', inStock: true, image: null, gtin: null, mpn: null, crumbs: [] }; run.healed++; stage = 'ai-heal'; } }
      // Sixth layer (LLM, off by default, shadow-first): only after every deterministic layer
      // failed. The model proposes a selector; code reads + validates the price (5 checks).
      // Shadow mode only records into health/logs; adoption needs proven selector + adopt flag.
      if (llmSession && (!it || !it.price)) {
        try {
          const known = candidates.map((c) => parsePrice(c.text)).filter((p): p is number => p != null && plausibleEgp(p));
          const r = await llmSession.tryHeal(html, request.url, known, it?.title ?? pageTitle ?? '');
          if (r) {
            if (it) it = { ...it, price: r.price };
            else if (pageTitle) it = { url: request.url, title: pageTitle, brand: null, price: r.price, listPrice: null, currency: 'EGP', inStock: true, image: null, gtin: null, mpn: null, crumbs: [] };
            if (it) { run.healed++; stage = 'llm-selector'; }
          }
        } catch { /* LLM heal must never break a hunt */ }
      }
      if (it?.title && it.price) { if (!(await accept(it, validators, stage))) await crawler.autoscaledPool?.abort(); }
      else { const p = seen[request.url]; seen[request.url] = { ...(p ?? { first: Date.now() }), last: Date.now(), fails: (p?.fails ?? 0) + 1 }; }
    },
    failedRequestHandler({ request }) { const p = seen[request.url]; seen[request.url] = { ...(p ?? { first: Date.now() }), last: Date.now(), fails: (p?.fails ?? 0) + 1 }; },
  });
  try { await crawler.run(queue.map((url) => ({ url, uniqueKey: url }))); }
  finally { try { await requestQueue.drop(); } catch { /* in-memory queue: best-effort cleanup */ } }
  await sink.flush(); await sink.flushDeferred();
  // Extraction-break detection: pages answered but nothing extracted → the store likely changed its
  // markup. Keep one HTML snapshot in the run artifact so the extractor can be repaired from evidence.
  if (!refused && run.fetched >= 10 && run.extracted === 0 && firstHtml) {
    try { mkdirSync('out', { recursive: true }); writeFileSync(`out/${s.id}-break.html`, firstHtml); } catch { /* snapshot is best-effort */ }
  }
  if (refused) noteRefusal(refusedMs);
  else if (run.fetched > 0) st.refusals[s.id] = 0; // store answered: reset the escalation ladder
  run.sink = sink.stats; run.groups = keys.size; run.anomalies = countAnomalies(priced);
  return done(refused ? 'refused' : endStatus(), refused || (sink.stats.unknownStop ? unknownNote : undefined));
}

/** Default hunt = EVERY store kind. Feed stores (Shopify/WooCommerce public catalogues) are the
 *  fastest legitimate channel — thousands of products per minute in a handful of polite requests —
 *  so excluding them from the default run (the old sitemap-only default) starved the catalogue.
 *  Disabled stores and refusal cooldowns still short-circuit inside huntStore; the D1 write budget
 *  still gates every batch. An explicit --stores list still narrows the run. */
export function selectTargets(stores?: string[], kinds?: string[]) {
  return STORES.filter((x) => (stores?.length ? stores.includes(x.id) : kinds?.length ? kinds.includes(x.kind) : true));
}

export async function hunt(o: { stores?: string[]; kinds?: string[]; max?: number; dry: boolean; minRoom?: number }) {
  const st = loadState();
  // Stores are different hosts, so they hunt in parallel: the per-host delay still applies to every host,
  // and the shared D1 write budget is enforced server-side per batch (each sink stops on its budget flag).
  const targets = selectTargets(o.stores, o.kinds);
  // Per-shard budget gate (2026-12-02): heavy stores write to the second shard with its own daily
  // budget, so a low MAIN budget must not skip a shard-only hunt (and vice versa). A group is
  // blocked when its budget fetch fails, is exhausted, or has < MIN_ROOM rows left.
  let activeTargets = targets;
  let tight = false;
  if (!o.dry) {
    const needMain = targets.some((t) => !isShardStore(t.id));
    const needShard = targets.some((t) => isShardStore(t.id));
    const [mb, sb] = await Promise.all([needMain ? getBudget() : null, needShard ? getBudget(SHARD_API) : null]);
    const blocked = (b: Awaited<ReturnType<typeof getBudget>>) => !b || b.exhausted || (b.bgCap - b.used) < (o.minRoom ?? MIN_ROOM);
    const mainBlocked = needMain && blocked(mb);
    const shardBlocked = needShard && blocked(sb);
    activeTargets = targets.filter((t) => (isShardStore(t.id) ? !shardBlocked : !mainBlocked));
    const rooms = [needMain && !mainBlocked ? mb!.bgCap - mb!.used : Infinity, needShard && !shardBlocked ? sb!.bgCap - sb!.used : Infinity];
    tight = Math.min(...rooms) < TIGHT_ROOM; // tight budget: no plan reads, no report writes
    if (!activeTargets.length) {
      const fmt = (name: string, b: Awaited<ReturnType<typeof getBudget>>) => b ? `${name} ${b.used}/${b.bgCap}${b.exhausted ? ' exhausted' : ''}` : `${name} budget endpoint failed`;
      const r = { at: new Date().toISOString(), status: 'skipped', reason: `write budget too low (${[needMain ? fmt('main', mb) : '', needShard ? fmt('shard', sb) : ''].filter(Boolean).join(', ')})` };
      plog.warn({ run: r }, 'hunt skipped'); console.log(JSON.stringify(r)); await report(r).catch(() => undefined); return r;
    }
    if (activeTargets.length < targets.length) plog.warn({ skippedStores: targets.filter((t) => !activeTargets.includes(t)).map((t) => t.id) }, 'stores skipped: their shard budget is low');
  }
  const llmBudget = new HealLlmBudget(); // one shared ≤30-call budget for the whole run
  const runs: StoreRun[] = await Promise.all(activeTargets.map(async (s) => {
    try { return await huntStore(s, st, { ...o, tight, llmBudget }); } catch (e) { return { store: s.id, status: 'error', note: String(e).slice(0, 200), candidates: 0, queued: 0, fetched: 0, extracted: 0, healed: 0, unchanged: 0, ms: 0 } as StoreRun; }
  }));
  await closeBrowser();
  await saveState(st);
  for (const r of runs) console.log(JSON.stringify(r));
  plog.info({ stores: runs.length, fetched: runs.reduce((a, r) => a + r.fetched, 0), sent: runs.reduce((a, r) => a + (r.sink?.sent ?? 0), 0), unchanged: runs.reduce((a, r) => a + r.unchanged, 0) }, 'hunt finished');
  const summary = { at: new Date().toISOString(), dry: o.dry, stores: runs, totals: { fetched: runs.reduce((a, r) => a + r.fetched, 0), sent: runs.reduce((a, r) => a + (r.sink?.sent ?? 0), 0), created: runs.reduce((a, r) => a + (r.sink?.created ?? 0), 0), layers: sumCounts(runs.map((r) => r.layers)), events: sumCounts(runs.map((r) => r.events)), ucpAdvertised: runs.filter((r) => r.ucp?.advertised).map((r) => r.store) }, budgetAfter: o.dry ? null : await getBudget(), shardBudgetAfter: o.dry || !runs.some((r) => isShardStore(r.store)) ? null : await getBudget(SHARD_API) };
  mkdirSync('out', { recursive: true }); writeFileSync('out/health.json', JSON.stringify(summary, null, 2));
  if (!o.dry && !tight) await report({ status: 'done', ...summary, stores: runs.map((r) => `${r.store}:${r.status}:${r.fetched}/${r.queued}${r.sink ? `→${r.sink.created}+${r.sink.merged}` : ''}${r.note ? ` (${r.note})` : ''}`) });
  return summary;
}
