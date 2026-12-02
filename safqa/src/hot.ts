// Instant lane (Omar's order 2026-12-02): a fast, stateless re-check of the hottest known
// product URLs (plan = watched > hot > stale) so a price drop is caught within one cycle
// (~60 s) instead of waiting for the hourly/two-hourly batch hunts. Stateless by design:
// the plan carries the last known price, so only real changes are sent (delta-only writes).
// noon/amazon product pages go through the WARP pool + impit (megaFetch); every other store
// through the standard polite fetch. Refusals/challenges are respected and counted, never evaded.
import { megaFetch, PROXIES } from './adapters/mega.ts';
import { extract } from './extract/jsonld.ts';
import { looksLikeChallenge, politeFetch } from './http.ts';
import { getPlan, Sink } from './sink.ts';
import { STORES } from './stores.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export interface HotTotals { cycles: number; checked: number; changed: number; sent: number; missed: number; refused: number; cycleMs: number[] }

export async function hotLane(o: { minutes?: number; perStore?: number; dry?: boolean; stores?: string[] } = {}): Promise<HotTotals> {
  const deadline = Date.now() + (o.minutes ?? 4) * 60000;
  const perStore = o.perStore ?? 20;
  const storeIds = o.stores?.length ? o.stores : STORES.map((s) => s.id);
  const totals: HotTotals = { cycles: 0, checked: 0, changed: 0, sent: 0, missed: 0, refused: 0, cycleMs: [] };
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
    await Promise.all(storeIds.map(async (store) => {
      let cached = planCache.get(store);
      if (!cached || cycle - cached.cycle >= PLAN_TTL_CYCLES) {
        const fresh = await getPlan(store).catch(() => []);
        if (fresh.length) { cached = { cycle, urls: fresh }; planCache.set(store, cached); }
        else if (!cached) cached = { cycle, urls: [] };
      }
      const plan = cached.urls;
      const offset = plan.length > perStore ? ((cycle - 1) * perStore) % plan.length : 0;
      const urls = [...plan.slice(offset, offset + perStore), ...plan.slice(0, Math.max(0, perStore - (plan.length - offset)))];
      if (!urls.length) return;
      const sink = new Sink(store, !!o.dry);
      let idx = 0;
      for (const p of urls) {
        checked++; idx++;
        try {
          let status = 0, html = '';
          if (store === 'noon' || store === 'amazon-eg') {
            const proxy = PROXIES.length ? PROXIES[idx % PROXIES.length] : undefined;
            const r = await megaFetch(p.url, { proxy, timeoutMs: 20000 });
            status = r.status; html = r.text;
          } else {
            const r = await politeFetch(p.url, { timeoutMs: 20000 });
            status = r.status; html = status === 200 ? await r.text() : '';
          }
          if (status === 401 || status === 403 || status === 429 || status === 503) { refused++; continue; }
          if (status !== 200 || !html || looksLikeChallenge(html)) { missed++; continue; }
          const { item } = extract(html, p.url);
          if (!item?.price) { missed++; continue; }
          const known = (p as { price?: number | null }).price ?? null;
          if (known != null && item.price === known) continue; // unchanged: zero writes
          changed++;
          if (await sink.add(item)) { sent++; (p as { price?: number | null }).price = item.price; }
        } catch { missed++; }
      }
      await sink.flush();
    }));
    const ms = Date.now() - t0;
    totals.cycles++; totals.checked += checked; totals.changed += changed; totals.sent += sent; totals.missed += missed; totals.refused += refused; totals.cycleMs.push(ms);
    console.log(JSON.stringify({ cycle, checked, changed, sent, missed, refused, ms }));
    const wait = 60000 - ms;
    if (wait > 0 && Date.now() + wait < deadline) await sleep(wait);
  }
  return totals;
}
