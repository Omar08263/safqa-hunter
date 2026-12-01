// changedetection.io-style watching, but write-on-change and free: we already keep a per-URL fingerprint, so a
// price move or a stock flip is classified from the previous snapshot (price, inStock) — no extra fetches, no extra
// writes. Events go to out/events.jsonl (a run artifact) and into the run summary; the Worker's own drop detection
// stays authoritative for notifications. Pure functions, unit-tested.
export type ChangeKind = 'new' | 'drop' | 'rise' | 'restock' | 'soldout';
export interface Snapshot { price?: number; inStock?: boolean }
export interface ChangeEvent { kind: ChangeKind; from?: number; to?: number; pct?: number }

/** What changed between the last snapshot and the item we just read. A price AND a stock flip yield two events. */
export function classifyChange(prev: Snapshot | undefined, next: { price: number | null; inStock: boolean }): ChangeEvent[] {
  if (!prev || prev.price == null) return [{ kind: 'new', to: next.price ?? undefined }];
  const out: ChangeEvent[] = [];
  if (next.price != null && prev.price > 0 && next.price !== prev.price) {
    const pct = Math.round(((next.price - prev.price) / prev.price) * 1000) / 10;
    out.push({ kind: next.price < prev.price ? 'drop' : 'rise', from: prev.price, to: next.price, pct });
  }
  if (prev.inStock === false && next.inStock) out.push({ kind: 'restock', to: next.price ?? undefined });
  if (prev.inStock === true && !next.inStock) out.push({ kind: 'soldout', from: prev.price });
  return out;
}

export type EventCounts = Partial<Record<ChangeKind, number>>;
export const countEvents = (c: EventCounts, evs: ChangeEvent[]) => { for (const e of evs) c[e.kind] = (c[e.kind] ?? 0) + 1; };
/** Drops/rises under this are rounding noise (a store re-pricing by 0.1%); not reported as events. */
export const MIN_MOVE_PCT = 0.5;
export const significant = (e: ChangeEvent) => (e.kind === 'drop' || e.kind === 'rise' ? Math.abs(e.pct ?? 0) >= MIN_MOVE_PCT : true);
