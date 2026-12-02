// Write-budget-aware sink. Sends small batches to the Safqa Worker, which owns matching, price history and the
// D1 write budget (100k rows/day for the whole account on the free plan). Stops the moment the API says the
// budget is used up. Dry runs write JSONL instead.
import { appendFileSync, mkdirSync } from 'node:fs';
import { API, BATCH_SIZE, isShardStore, SHARD_API, SHARD_TOKEN, TOKEN } from './config.ts';
import { tursoUpsert } from './turso.ts';

/** Write target for a store: heavy catalogues go to the second shard (own budget), the rest to the main site. */
export function sinkTarget(store: string, cfg: { api: string; token: string; shardApi: string; shardToken: string } = { api: API, token: TOKEN, shardApi: SHARD_API, shardToken: SHARD_TOKEN }): { api: string; token: string } {
  return isShardStore(store) && cfg.shardToken ? { api: cfg.shardApi, token: cfg.shardToken } : { api: cfg.api, token: cfg.token };
}
import type { Item } from './extract/jsonld.ts';

export interface SinkStats { sent: number; created: number; merged: number; rejected: number; unknown: number; budgetStop: boolean; unknownStop: boolean; lastUsed?: number; tursoSent?: number; tursoErrors?: number }
/** The Worker answers `unknown_store` for a store id it has no entry for. After this many such answers with nothing accepted, the store run stops: crawling on only burns requests (and, before this guard, silently marked every URL as sent). */
export const UNKNOWN_STOP_AFTER = 12;
export class Sink {
  private buf: Item[] = [];
  stats: SinkStats = { sent: 0, created: 0, merged: 0, rejected: 0, unknown: 0, budgetStop: false, unknownStop: false };
  /** Per-item verdicts of a flushed batch (aligned by index), so the caller can un-mark items the Worker did not take. */
  onResults?: (items: Item[], statuses: string[]) => void;
  constructor(private store: string, private dry: boolean, private batch = BATCH_SIZE) { if (dry) mkdirSync('out', { recursive: true }); }
  async add(it: Item) { if (this.stats.budgetStop || this.stats.unknownStop) return false; this.buf.push(it); if (this.buf.length >= this.batch) await this.flush(); return !this.stats.budgetStop && !this.stats.unknownStop; }
  async flush() {
    if (!this.buf.length) return;
    const items = this.buf.splice(0);
    if (this.dry) { for (const it of items) appendFileSync(`out/${this.store}.jsonl`, JSON.stringify(it) + '\n'); this.stats.sent += items.length; return; }
    const target = sinkTarget(this.store);
    for (let attempt = 0; attempt < 3; attempt++) {
      const r = await fetch(`${target.api}/api/v5/hunter/batch`, { method: 'POST', headers: { authorization: `Bearer ${target.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ store: this.store, items }) }).catch(() => null);
      if (r?.ok) {
        const j = await r.json() as { ok: boolean; budget?: boolean; used?: number; results?: { status: string }[] };
        this.stats.lastUsed = j.used;
        if (j.budget || !j.ok) { this.stats.budgetStop = true; return; }
        const results = j.results ?? [];
        for (const x of results) { this.stats.sent++; if (x.status === 'created') this.stats.created++; else if (x.status === 'merged') this.stats.merged++; else if (x.status === 'unknown_store') this.stats.unknown++; else this.stats.rejected++; }
        if (results.length === items.length) this.onResults?.(items, results.map((x) => x.status));
        // Turso dual-write (shadow): mirror exactly what D1 accepted; failure never fails the hunt.
        const accepted = items.filter((_, i) => results[i]?.status === 'created' || results[i]?.status === 'merged');
        if (accepted.length) {
          const t = await tursoUpsert(accepted, this.store);
          this.stats.tursoSent = (this.stats.tursoSent ?? 0) + t.sent;
          if (t.error) this.stats.tursoErrors = (this.stats.tursoErrors ?? 0) + 1;
        }
        if (this.stats.unknown >= UNKNOWN_STOP_AFTER && this.stats.created + this.stats.merged === 0) this.stats.unknownStop = true;
        return;
      }
      await new Promise((res) => setTimeout(res, 5000 * (attempt + 1)));
    }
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
