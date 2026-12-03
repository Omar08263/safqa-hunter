import { describe, expect, it, vi, beforeEach } from 'vitest';
import { Sink } from '../src/sink.ts';
import type { Item } from '../src/extract/jsonld.ts';

const it_ = (n: number): Item => ({ url: `https://x.eg/p${n}`, title: `t${n}`, brand: null, price: 100 + n, listPrice: null, currency: 'EGP', inStock: true, image: null, gtin: null, mpn: null, crumbs: [] });

function mockFetch(budgetAtCall = Infinity) {
  const calls: { store: string; items: Item[] }[] = [];
  let n = 0;
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init: { body: string }) => {
    n++;
    const body = JSON.parse(init.body) as { store: string; items: Item[] };
    calls.push(body);
    if (n >= budgetAtCall) return { ok: true, json: async () => ({ ok: false, budget: true, used: 40000 }) };
    return { ok: true, json: async () => ({ ok: true, used: n * 10, results: body.items.map(() => ({ status: 'created' })) }) };
  }));
  return calls;
}

describe('Sink write priority (offers > new > coverage)', () => {
  beforeEach(() => vi.unstubAllGlobals());
  it('priority-2 items are sent only after flushDeferred, after all hi items', async () => {
    const calls = mockFetch();
    const sink = new Sink('noon', false, 2);
    await sink.add(it_(1), 2); // coverage first in arrival order...
    await sink.add(it_(2), 0); // ...but the drop must be written first
    await sink.add(it_(3), 1);
    await sink.flush();
    const sentBeforeDeferred = calls.flatMap((c) => c.items.map((i) => i.url));
    expect(sentBeforeDeferred).toEqual(['https://x.eg/p2', 'https://x.eg/p3']);
    await sink.flushDeferred();
    expect(calls.flatMap((c) => c.items.map((i) => i.url))).toContain('https://x.eg/p1');
    expect(sink.stats.sentHi).toBe(2); expect(sink.stats.sentLo).toBe(1); expect(sink.stats.deferred).toBe(1);
  });
  it('budget stop drops deferred items and reports them via onDropped', async () => {
    mockFetch(1); // first POST already budget-stops
    const sink = new Sink('noon', false, 2);
    const dropped: string[] = [];
    sink.onDropped = (items) => dropped.push(...items.map((i) => i.url));
    await sink.add(it_(1), 2);
    await sink.add(it_(2), 0); await sink.add(it_(3), 0);
    await sink.flush();
    expect(sink.stats.budgetStop).toBe(true);
    await sink.flushDeferred();
    // Audit 2026-12-03 (B-02): the budget-stopped in-flight batch (p2,p3) is now reported
    // via onDropped too — previously only the deferred p1 was, and p2/p3 vanished silently.
    expect(dropped.sort()).toEqual(['https://x.eg/p1', 'https://x.eg/p2', 'https://x.eg/p3']);
    expect(sink.stats.dropped).toBe(3);
  });
});
