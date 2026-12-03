import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Sink } from '../src/sink.ts';

// Audit 2026-12-03 regression: every non-delivery ending must report via onDropped.
describe('audit: sink failure reporting (B-02/B-03/B-04)', () => {
  beforeEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  it('total POST failure -> onDropped + dropped counted', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new Error('net down'); }));
    const s = new Sink('noon', false, 2);
    let dropped: unknown[] = [];
    s.onDropped = (items) => { dropped = dropped.concat(items); };
    await s.add({ url: 'https://x/1', title: 'A', price: 100 } as never);
    await s.add({ url: 'https://x/2', title: 'B', price: 200 } as never);
    await s.flush();
    expect(dropped.length).toBe(2);
    expect(s.stats.dropped).toBe(2);
    expect(s.stats.failedBatches).toBe(1);
  }, 60000);
  it('budget stop on in-flight batch -> items reported dropped', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ ok: false, budget: true, used: 40000 }) })));
    const s = new Sink('noon', false, 2);
    let dropped: unknown[] = [];
    s.onDropped = (items) => { dropped = dropped.concat(items); };
    await s.add({ url: 'https://x/1', title: 'A', price: 100 } as never);
    await s.add({ url: 'https://x/2', title: 'B', price: 200 } as never);
    await s.flush();
    expect(s.stats.budgetStop).toBe(true);
    expect(dropped.length).toBe(2);
  }, 30000);
  it('paused is not budget: pausedStop set, budgetStop false, items dropped', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ ok: false, paused: true }) })));
    const s = new Sink('noon', false, 2);
    let dropped: unknown[] = [];
    s.onDropped = (items) => { dropped = dropped.concat(items); };
    await s.add({ url: 'https://x/1', title: 'A', price: 100 } as never);
    await s.add({ url: 'https://x/2', title: 'B', price: 200 } as never);
    await s.flush();
    expect(s.stats.pausedStop).toBe(true);
    expect(s.stats.budgetStop).toBe(false);
    expect(dropped.length).toBe(2);
  }, 30000);
  it('truncated results -> prefix onResults, tail onDropped', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ ok: true, used: 1, results: [{ status: 'created' }] }) })));
    const s = new Sink('noon', false, 2);
    let got: string[] = [], dropped: unknown[] = [];
    s.onResults = (items, sts) => { got = items.map((x) => x.url); expect(sts).toEqual(['created']); };
    s.onDropped = (items) => { dropped = dropped.concat(items); };
    await s.add({ url: 'https://x/1', title: 'A', price: 100 } as never);
    await s.add({ url: 'https://x/2', title: 'B', price: 200 } as never);
    await s.flush();
    expect(got).toEqual(['https://x/1']);
    expect(dropped.length).toBe(1);
  }, 30000);
});

describe('audit C-6ج: budget stop with delivered prefix', () => {
  it('prefix reported via onResults, only tail dropped', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({ ok: false, budget: true, used: 40000, results: [{ status: 'created' }] }) })));
    const s = new Sink('noon', false, 3);
    const got: string[] = []; const dropped: string[] = [];
    s.onResults = (its) => its.forEach((i) => got.push(i.url));
    s.onDropped = (its) => its.forEach((i) => dropped.push(i.url));
    await s.add({ url: 'https://x/1', title: 'A', price: 100 } as never);
    await s.add({ url: 'https://x/2', title: 'B', price: 200 } as never);
    await s.add({ url: 'https://x/3', title: 'C', price: 300 } as never);
    await s.flush();
    expect(got).toEqual(['https://x/1']);
    expect(dropped.sort()).toEqual(['https://x/2', 'https://x/3']);
    expect(s.stats.budgetStop).toBe(true);
  });
});
