// Instant lane (Omar's order 2026-12-02): a fast, stateless re-check of the hottest known
// product URLs (plan = watched > hot > stale) so a price drop is caught within one cycle
// (~60 s) instead of waiting for the hourly/two-hourly batch hunts. Stateless by design:
// the plan carries the last known price, so only real changes are sent (delta-only writes).
// noon/amazon product pages go through the WARP pool + impit (megaFetch); every other store
// through the standard polite fetch. Refusals/challenges are respected and counted, never evaded.
//
// 2026-12-03 cycle-time fix (measured: cycle degraded 82.7 s -> ~187-194 s, worst-case
// capture ~190 s vs the <=120 s goal): inside a store the 20 URLs were fetched strictly
// sequentially, so cycle time = slowest store's serial sum. Now each store fetches with
// bounded concurrency (default 5 in flight, SAFQA_HOT_CONCURRENCY clamped to [1, 8]).
// Politeness is unchanged: request *starts* stay paced per host inside politeFetch
// (MIN_DELAY_MS 2.5 s -> max 1,440 starts/h/host) and per (host, proxy) inside megaFetch
// (1 s floor per egress IP); concurrency only overlaps in-flight requests, it never raises
// the per-host start rate. Budget at the 60 s target cycle: 20 URLs x 60 cycles/h = 1,200
// req/h/store (under the 1,440 polite ceiling); plan reads stay cached (1 per store per
// 10 cycles = 54/h for 9 stores); writes stay delta-only (a change is written once).
// Sink adds are serialized per store so concurrent workers cannot race batch flushes.
// Per-store counters (incl. missed reasons) are logged every cycle so a store that fails
// every cycle is named in the log instead of hiding inside the aggregate missed count.
import { megaFetch, PROXIES } from './adapters/mega.ts';
import { extract } from './extract/jsonld.ts';
import { looksLikeChallenge, politeFetch } from './http.ts';
import { mapLimit } from './resilience.ts';
import { getPlan, Sink } from './sink.ts';
import { STORES } from './stores.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** In-flight fetches per store. Default 5; SAFQA_HOT_CONCURRENCY overrides, clamped to [1, 8]. Pure function of env for testing. */
export function hotConcurrency(env: NodeJS.ProcessEnv = process.env): number {
  const v = env.SAFQA_HOT_CONCURRENCY;
  if (v === undefined || v === '') return 5;
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 5;
  return Math.min(8, Math.max(1, Math.floor(n)));
}

export interface HotStoreStats { checked: number; changed: number; sent: number; missed: number; refused: number; reasons: Record<string, number>; ms: number }
export interface HotTotals { cycles: number; checked: number; changed: number; sent: number; missed: number; refused: number; cycleMs: number[]; perStore: Record<string, HotStoreStats> }

export async function hotLane(o: { minutes?: number; perStore?: number; dry?: boolean; stores?: string[]; concurrency?: number } = {}): Promise<HotTotals> {
  const deadline = Date.now() + (o.minutes ?? 4) * 60000;
  const perStore = o.perStore ?? 20;
  const concurrency = o.concurrency ?? hotConcurrency();
  const storeIds = o.stores?.length ? o.stores : STORES.map((s) => s.id);
  const totals: HotTotals = { cycles: 0, checked: 0, changed: 0, sent: 0, missed: 0, refused: 0, cycleMs: [], perStore: {} };
  // 2026-12-02 read-quota fix: getPlan per store per 60 s cycle burnt the site D1 free
  // read quota (5M/day) by ~10:30 UTC. Plans change slowly — cache each store's plan for
  // 10 cycles and rotate through it (offset per cycle) so coverage widens instead of
  // re-checking the same top-N every minute. Cached prices are updated after a send.
  const PLAN_TTL_CYCLES = 10;
  const planCache = new Map<string, { cycle: number; urls: Awaited<ReturnType<typeof getPlan>> }>();
  let cycle = 0;
  while (Date.now() < deadline) {
    const t0 = Date.now(); cycle++;
    let checked = 0, changed = 0, sent = 0, missed = 0, refused = 0;
    const cycleStores: Record<string, HotStoreStats> = {};
    await Promise.all(storeIds.map(async (store) => {
      let cached = planCache.get(store);
      if (!cached || cycle - cached.cycle >= PLAN_TTL_CYCLES) {
        const fresh = await getPlan(store).catch(() => []);
        if (fresh.length) { cached = { cycle, urls: fresh }; planCache.set(store, cached); }
        // Audit B-20: an empty fresh plan must still bump the cache cycle, or the
        // plan endpoint is re-hit every cycle for the whole TTL window.
        else if (cached) cached.cycle = cycle;
        else cached = { cycle, urls: [] };
      }
      const plan = cached.urls;
      const offset = plan.length > perStore ? ((cycle - 1) * perStore) % plan.length : 0;
      const urls = [...new Set([...plan.slice(offset, offset + perStore), ...plan.slice(0, Math.max(0, perStore - (plan.length - offset)))])];
      if (!urls.length) return;
      const st0 = Date.now();
      const sc: HotStoreStats = { checked: 0, changed: 0, sent: 0, missed: 0, refused: 0, reasons: {}, ms: 0 };
      const miss = (reason: string) => { sc.missed++; missed++; sc.reasons[reason] = (sc.reasons[reason] ?? 0) + 1; };
      const sink = new Sink(store, !!o.dry);
      // Audit 2026-12-03 (B-02): add() only buffers now — the plan price must be marked
      // ONLY for items the Worker actually accepted, else a failed drop is suppressed
      // in-process as "unchanged" and the deal is lost. Track deliveries via onResults
      // and apply price marks after flush.
      const delivered = new Map<string, number>();
      sink.onResults = (items, sts) => items.forEach((it, i) => { if (sts[i] === 'created' || sts[i] === 'merged') delivered.set(it.url, it.price ?? 0); });
      const pendingMarks: { p: { url: string; price?: number | null }; price: number }[] = [];
      // Serialize sink adds per store: workers fetch concurrently, but batching/flush
      // keeps the exact sequential semantics (no overlapping flush POSTs, budgetStop
      // observed by every later add).
      let sinkChain: Promise<unknown> = Promise.resolve();
      const send = (item: Parameters<Sink['add']>[0], prio: 0 | 1 | 2 = 1) => {
        const r = sinkChain.then(() => sink.add(item, prio));
        sinkChain = r.then(() => undefined, () => undefined);
        return r;
      };
      await mapLimit(urls.map((p, i) => ({ p, i })), concurrency, async ({ p, i }) => {
        checked++; sc.checked++;
        try {
          let status = 0, html = '';
          if (store === 'noon' || store === 'amazon-eg') {
            const proxy = PROXIES.length ? PROXIES[i % PROXIES.length] : undefined;
            const r = await megaFetch(p.url, { proxy, timeoutMs: 20000 });
            status = r.status; html = r.text;
          } else {
            const r = await politeFetch(p.url, { timeoutMs: 20000 });
            status = r.status; html = status === 200 ? await r.text() : '';
          }
          if (status === 401 || status === 403 || status === 429 || status === 503) { refused++; sc.refused++; return; }
          if (status !== 200 || !html) { miss('http'); return; }
          if (looksLikeChallenge(html)) { miss('challenge'); return; }
          const { item } = extract(html, p.url);
          if (!item?.price) { miss('noprice'); return; }
          const known = (p as { price?: number | null }).price ?? null;
          if (known != null && item.price === known) return; // unchanged: zero writes
          changed++; sc.changed++;
          // Audit 2026-12-03 (A-22): hot-lane writes carry priority too — a drop vs the
          // plan price is prio 0, everything else prio 1; never let rises compete equally.
          if (await send(item, known != null && item.price < known ? 0 : 1)) pendingMarks.push({ p: p as { url: string; price?: number | null }, price: item.price });
        } catch { miss('error'); }
      });
      await sinkChain;
      await sink.flush();
      await sink.flushDeferred();
      for (const m of pendingMarks) if (delivered.get(m.p.url) === m.price) { m.p.price = m.price; sent++; sc.sent++; }
      sc.ms = Date.now() - st0;
      cycleStores[store] = sc;
      const acc = totals.perStore[store] ?? (totals.perStore[store] = { checked: 0, changed: 0, sent: 0, missed: 0, refused: 0, reasons: {}, ms: 0 });
      acc.checked += sc.checked; acc.changed += sc.changed; acc.sent += sc.sent; acc.missed += sc.missed; acc.refused += sc.refused; acc.ms += sc.ms;
      for (const [k, v] of Object.entries(sc.reasons)) acc.reasons[k] = (acc.reasons[k] ?? 0) + v;
    }));
    const ms = Date.now() - t0;
    totals.cycles++; totals.checked += checked; totals.changed += changed; totals.sent += sent; totals.missed += missed; totals.refused += refused; totals.cycleMs.push(ms);
    console.log(JSON.stringify({ cycle, checked, changed, sent, missed, refused, ms, stores: cycleStores }));
    const wait = 60000 - ms;
    if (wait > 0 && Date.now() + wait < deadline) await sleep(wait);
  }
  return totals;
}
