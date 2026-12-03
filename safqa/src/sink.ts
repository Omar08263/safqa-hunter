// Write-budget-aware sink. Sends small batches to the Safqa Worker, which owns matching, price history and the
// D1 write budget (100k rows/day for the whole account on the free plan). Stops the moment the API says the
// budget is used up. Dry runs write JSONL instead.
//
// Write priority (Omar's order 2026-12-02, enforced 2026-12-03): the daily write budget is the
// scarce resource, so it is spent in strict order — 0: real offers (price drops / restocks),
// 1: new products, 2: everything else (rises, sold-outs, coverage refreshes). Priority-2 items
// are deferred and only sent after every priority 0/1 item of the run; if the budget dies first
// they are dropped (onDropped lets the caller forget their fingerprint so the next run retries).
// Batches are pipelined (≤3 POSTs in flight) and the Turso dual-write is fire-and-forget until
// flush(), so the accept loop is no longer serialized behind ~1 POST per 6 items (2026-12-03:
// acceptMs was 1030s of a 1032s mega run — the sink, not the fetch, capped the rate).
import { appendFileSync, mkdirSync } from 'node:fs';
import { API, BATCH_SIZE, isShardStore, SHARD_API, SHARD_TOKEN, TOKEN } from './config.ts';
import { tursoUpsert } from './turso.ts';

/** Write target for a store: heavy catalogues go to the second shard (own budget), the rest to the main site. */
export function sinkTarget(store: string, cfg: { api: string; token: string; shardApi: string; shardToken: string } = { api: API, token: TOKEN, shardApi: SHARD_API, shardToken: SHARD_TOKEN }): { api: string; token: string } {
  return isShardStore(store) && cfg.shardToken ? { api: cfg.shardApi, token: cfg.shardToken } : { api: cfg.api, token: cfg.token };
}
import type { Item } from './extract/jsonld.ts';

export interface SinkStats { sent: number; created: number; merged: number; rejected: number; unknown: number; budgetStop: boolean; unknownStop: boolean; pausedStop?: boolean; failedBatches?: number; lastUsed?: number; tursoSent?: number; tursoErrors?: number; deferred?: number; dropped?: number; sentHi?: number; sentLo?: number; overflow?: number }
/** The Worker answers `unknown_store` for a store id it has no entry for. After this many such answers with nothing accepted, the store run stops: crawling on only burns requests (and, before this guard, silently marked every URL as sent). */
export const UNKNOWN_STOP_AFTER = 12;
/** Max batch POSTs in flight at once. The Worker caps each batch at 6 items; pipelining
 *  overlaps network latency without changing the per-batch contract or the budget accounting. */
export const SINK_CONCURRENCY = 3;
/** Deferred (priority-2) buffer cap: beyond this, oldest deferred batches flush in the
 *  background so a huge run cannot grow memory without bound. Priority 0/1 still go first
 *  because their batches are started immediately while deferred ones only start at the cap. */
export const DEFERRED_CAP = 3000;

export type SinkPriority = 0 | 1 | 2;

export class Sink {
  private buf: Item[] = [];
  private deferredBuf: Item[] = [];
  private inflight = new Set<Promise<void>>();
  private tursoPending: Promise<void>[] = [];
  stats: SinkStats = { sent: 0, created: 0, merged: 0, rejected: 0, unknown: 0, budgetStop: false, unknownStop: false, pausedStop: false, failedBatches: 0, deferred: 0, dropped: 0, sentHi: 0, sentLo: 0 };
  /** Per-item verdicts of a flushed batch (aligned by index), so the caller can un-mark items the Worker did not take. */
  onResults?: (items: Item[], statuses: string[]) => void;
  /** Deferred items that will never be sent because the budget stopped: caller forgets them. */
  onDropped?: (items: Item[]) => void;
  constructor(private store: string, private dry: boolean, private batch = BATCH_SIZE) { if (dry) mkdirSync('out', { recursive: true }); }

  async add(it: Item, priority: SinkPriority = 1) {
    if (this.stats.budgetStop || this.stats.unknownStop || this.stats.pausedStop) return false;
    if (priority === 2) {
      this.deferredBuf.push(it); this.stats.deferred = (this.stats.deferred ?? 0) + 1;
      if (this.deferredBuf.length >= DEFERRED_CAP) void this.pumpDeferred();
      return true; // accepted locally; written only after all priority 0/1 (or dropped on budget stop)
    }
    this.buf.push(it);
    if (this.buf.length >= this.batch) void this.pump();
    return !this.stats.budgetStop && !this.stats.unknownStop && !this.stats.pausedStop;
  }

  /** Start POSTs for full high-priority batches, up to SINK_CONCURRENCY in flight. */
  private async pump(): Promise<void> {
    while (this.buf.length >= this.batch && this.inflight.size < SINK_CONCURRENCY && !this.stats.budgetStop && !this.stats.unknownStop && !this.stats.pausedStop) {
      const items = this.buf.splice(0, this.batch);
      const p = this.postBatch(items, 'hi').finally(() => { this.inflight.delete(p); void this.pump(); });
      this.inflight.add(p);
    }
  }

  private async pumpDeferred(): Promise<void> {
    while (this.deferredBuf.length >= this.batch && this.inflight.size < SINK_CONCURRENCY && !this.stats.budgetStop && !this.stats.unknownStop && !this.stats.pausedStop) {
      const items = this.deferredBuf.splice(0, this.batch);
      const p = this.postBatch(items, 'lo').finally(() => { this.inflight.delete(p); void this.pumpDeferred(); });
      this.inflight.add(p);
    }
  }

  private async postBatch(items: Item[], tier: 'hi' | 'lo'): Promise<void> {
    if (this.dry) { for (const it of items) appendFileSync(`out/${this.store}.jsonl`, JSON.stringify(it) + '\n'); this.stats.sent += items.length; if (tier === 'hi') this.stats.sentHi = (this.stats.sentHi ?? 0) + items.length; else this.stats.sentLo = (this.stats.sentLo ?? 0) + items.length; this.onResults?.(items, items.map(() => 'created')); return; }
    const target = sinkTarget(this.store);
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await fetch(`${target.api}/api/v5/hunter/batch`, { method: 'POST', headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ store: this.store, items }) }).catch(() => null);
      if (r?.ok) {
        const j = await r.json() as { ok: boolean; budget?: boolean; paused?: boolean; used?: number; results?: { status: string }[] };
        this.stats.lastUsed = j.used;
        // Audit 2026-12-03 (B-02/B-04): every non-delivery ending must report its items via
        // onDropped so callers forget their fingerprints — otherwise items marked "sent" at
        // accept time vanish silently until the 7-day unchanged window. `paused` (source
        // disabled by the brain) is NOT budget exhaustion: separate flag, same reporting.
        if (j.paused) { this.stats.pausedStop = true; this.stats.dropped = (this.stats.dropped ?? 0) + items.length; this.onDropped?.(items); this.dropDeferred(); return; }
        if (j.budget || !j.ok) {
          this.stats.budgetStop = true;
          // Audit 2026-12-03 (C-6ج): a mid-batch budget stop returns a delivered prefix
          // in results — report it via onResults and drop only the tail. Reporting the
          // whole batch dropped made the hunter forget fingerprints of items actually
          // written to D1 (re-sent next cycle, burning write budget).
          const pre = j.results ?? [];
          if (pre.length) { for (const x of pre) { this.stats.sent++; if (x.status === 'created') this.stats.created++; else if (x.status === 'merged') this.stats.merged++; else if (x.status === 'overflow') this.stats.overflow = (this.stats.overflow ?? 0) + 1; } this.onResults?.(items.slice(0, pre.length), pre.map((x) => x.status)); }
          const tail = items.slice(pre.length);
          this.stats.dropped = (this.stats.dropped ?? 0) + tail.length; this.onDropped?.(tail); this.dropDeferred(); return;
        }
        const results = j.results ?? [];
        for (const x of results) { this.stats.sent++; if (tier === 'hi') this.stats.sentHi = (this.stats.sentHi ?? 0) + 1; else this.stats.sentLo = (this.stats.sentLo ?? 0) + 1; if (x.status === 'created') this.stats.created++; else if (x.status === 'merged') this.stats.merged++; else if (x.status === 'overflow') this.stats.overflow = (this.stats.overflow ?? 0) + 1; else if (x.status === 'unknown_store') this.stats.unknown++; else this.stats.rejected++; }
        // Audit B-03: a truncated batch (Worker room < items) returns fewer results than items.
        // Report the aligned prefix via onResults and the truncated tail via onDropped.
        if (results.length) this.onResults?.(items.slice(0, results.length), results.map((x) => x.status));
        if (results.length < items.length) { const tail = items.slice(results.length); this.stats.dropped = (this.stats.dropped ?? 0) + tail.length; this.onDropped?.(tail); }
        // Turso dual-write (shadow): mirror exactly what D1 accepted; failure never fails the hunt.
        // Fire-and-forget so the accept loop is not serialized behind Turso latency; flush() awaits.
        // Phase C: overflow items (captured to Neon because D1 budget was dead) mirror too —
        // Turso is the heavy catalogue, so they are captured there immediately as well.
        const accepted = items.filter((_, i) => results[i]?.status === 'created' || results[i]?.status === 'merged' || results[i]?.status === 'overflow');
        if (accepted.length) {
          this.tursoPending.push(tursoUpsert(accepted, this.store).then((t) => {
            this.stats.tursoSent = (this.stats.tursoSent ?? 0) + t.sent;
            if (t.error) this.stats.tursoErrors = (this.stats.tursoErrors ?? 0) + 1;
          }).catch(() => { this.stats.tursoErrors = (this.stats.tursoErrors ?? 0) + 1; }));
        }
        if (this.stats.unknown >= UNKNOWN_STOP_AFTER && this.stats.created + this.stats.merged === 0) this.stats.unknownStop = true;
        return;
      }
      await new Promise((res) => setTimeout(res, 5000 * (attempt + 1)));
    }
    // Audit B-02: all attempts failed — report, never vanish silently.
    this.stats.failedBatches = (this.stats.failedBatches ?? 0) + 1;
    this.stats.dropped = (this.stats.dropped ?? 0) + items.length;
    this.onDropped?.(items);
  }

  private dropDeferred(): void {
    if (!this.deferredBuf.length) return;
    const dropped = this.deferredBuf.splice(0);
    this.stats.dropped = (this.stats.dropped ?? 0) + dropped.length;
    this.onDropped?.(dropped);
  }

  /** Send every buffered high-priority item and wait for all in-flight POSTs + Turso mirrors. */
  async flush() {
    if (this.buf.length && !this.stats.budgetStop && !this.stats.unknownStop && !this.stats.pausedStop) {
      const items = this.buf.splice(0);
      const p = this.postBatch(items, 'hi').finally(() => { this.inflight.delete(p); });
      this.inflight.add(p);
    } else if (this.buf.length) { const discarded = this.buf.splice(0); this.stats.dropped = (this.stats.dropped ?? 0) + discarded.length; this.onDropped?.(discarded); }
    await Promise.all([...this.inflight]);
    await Promise.all(this.tursoPending); this.tursoPending = [];
  }

  /** Send deferred (priority-2) items — call ONLY after flush() so offers/new always win
   *  the budget first. No-op when the budget already stopped (items dropped + reported). */
  async flushDeferred() {
    if (this.stats.budgetStop || this.stats.unknownStop || this.stats.pausedStop) { this.dropDeferred(); return; }
    while (this.deferredBuf.length && !this.stats.budgetStop && !this.stats.unknownStop && !this.stats.pausedStop) {
      const items = this.deferredBuf.splice(0, this.batch);
      const p = this.postBatch(items, 'lo').finally(() => { this.inflight.delete(p); });
      this.inflight.add(p);
      if (this.inflight.size >= SINK_CONCURRENCY) await Promise.race([...this.inflight]);
    }
    await Promise.all([...this.inflight]);
    await Promise.all(this.tursoPending); this.tursoPending = [];
    if (this.stats.budgetStop || this.stats.unknownStop || this.stats.pausedStop) this.dropDeferred();
  }
}
export async function getBudget(api: string = API): Promise<{ used: number; bgCap: number; exhausted?: boolean; state: string } | null> {
  const r = await fetch(`${api}/api/v5/budget`).catch(() => null);
  return r?.ok ? r.json() as Promise<{ used: number; bgCap: number; exhausted?: boolean; state: string }> : null;
}
export async function getPlan(store: string) {
  const target = sinkTarget(store);
  if (!target.token) return [];
  const r = await fetch(`${target.api}/api/v5/hunter/plan?store=${encodeURIComponent(store)}&limit=300`, { headers: { authorization: `Bearer ${target.token}` } }).catch(() => null);
  return r?.ok ? ((await r.json()) as { urls: { url: string; heat: number; checked_at: string | null; watchers: number; price?: number | null }[] }).urls : [];
}
export async function heal(host: string, title: string, candidates: { cls: string; text: string }[]) {
  if (!TOKEN || !candidates.length) return null;
  const r = await fetch(`${API}/api/v5/hunter/heal`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ host, title, candidates }) }).catch(() => null);
  return r?.ok ? ((await r.json()) as { result: { price: number; title: string } | null }).result : null;
}
export async function report(run: Record<string, unknown>) {
  if (!TOKEN) return;
  await fetch(`${API}/api/v5/hunter/report`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify(run) }).catch(() => undefined);
}
