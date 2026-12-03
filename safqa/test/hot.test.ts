import { describe, expect, it, vi } from 'vitest';

// Hot lane (2026-12-03 cycle-time fix): bounded in-store concurrency + per-store
// accounting. Network and sink are mocked; the real JSON-LD extractor runs.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const page = (price: number) => `<script type="application/ld+json">{"@type":"Product","name":"Widget","offers":{"@type":"Offer","priceCurrency":"EGP","price":${price},"availability":"https://schema.org/InStock"}}</script>`;

const state = {
  plans: {} as Record<string, { url: string; price: number | null }[]>,
  latencyMs: 0,
  inFlight: 0,
  maxInFlight: 0,
  sinkAdds: [] as { store: string; url: string }[],
  sinkInFlight: 0,
  sinkMaxInFlight: 0,
  flushed: [] as string[],
};
const reset = () => {
  state.plans = {}; state.latencyMs = 0; state.inFlight = 0; state.maxInFlight = 0;
  state.sinkAdds = []; state.sinkInFlight = 0; state.sinkMaxInFlight = 0; state.flushed = [];
};

vi.mock('../src/sink.ts', () => ({
  getPlan: async (store: string) => state.plans[store] ?? [],
  Sink: class {
    onResults?: (items: { url: string; price?: number }[], sts: string[]) => void;
    private buf: { url: string; price?: number }[] = [];
    constructor(private store: string, private dry: boolean) { void this.dry; }
    async add(it: { url: string; price?: number }) {
      state.sinkInFlight++; state.sinkMaxInFlight = Math.max(state.sinkMaxInFlight, state.sinkInFlight);
      await sleep(5);
      state.sinkAdds.push({ store: this.store, url: it.url });
      this.buf.push(it);
      state.sinkInFlight--;
      return true;
    }
    async flush() { state.flushed.push(this.store); const items = this.buf.splice(0); this.onResults?.(items, items.map(() => 'created')); }
    async flushDeferred() { /* audit 2026-12-03 (A-22): hot lane flushes deferred too */ }
  },
}));
vi.mock('../src/http.ts', async (orig) => {
  const real = await orig<typeof import('../src/http.ts')>();
  return {
    ...real,
    politeFetch: async (url: string) => {
      state.inFlight++; state.maxInFlight = Math.max(state.maxInFlight, state.inFlight);
      if (state.latencyMs) await sleep(state.latencyMs);
      state.inFlight--;
      const res = (status: number, body = '') => ({ status, url, headers: new Headers(), text: async () => body, body: null });
      if (url.includes('/boom')) throw new Error('timeout');
      if (url.includes('/refused')) return res(403);
      if (url.includes('/http404')) return res(404);
      if (url.includes('/challenge')) return res(200, '<html>Please solve the captcha to continue</html>');
      if (url.includes('/noprice')) return res(200, '<html><body><div class="product-price">EGP 1,250</div></body></html>');
      const m = url.match(/\/ok-(\d+)/);
      return res(200, page(m ? Number(m[1]) : 100));
    },
  };
});
vi.mock('../src/adapters/mega.ts', () => ({
  PROXIES: [],
  megaFetch: async (url: string) => ({ status: 200, text: page(999), url }),
}));

const { hotLane, hotConcurrency } = await import('../src/hot.ts');

describe('hotConcurrency clamp', () => {
  it('defaults to 5 and clamps overrides to [1, 8]', () => {
    expect(hotConcurrency({} as NodeJS.ProcessEnv)).toBe(5);
    expect(hotConcurrency({ SAFQA_HOT_CONCURRENCY: '3' } as NodeJS.ProcessEnv)).toBe(3);
    expect(hotConcurrency({ SAFQA_HOT_CONCURRENCY: '99' } as NodeJS.ProcessEnv)).toBe(8);
    expect(hotConcurrency({ SAFQA_HOT_CONCURRENCY: '0' } as NodeJS.ProcessEnv)).toBe(5);
    expect(hotConcurrency({ SAFQA_HOT_CONCURRENCY: 'x' } as NodeJS.ProcessEnv)).toBe(5);
  });
});

describe('hotLane bounded concurrency (2026-12-03 fix)', () => {
  it('never exceeds the in-flight limit and beats the sequential cycle', async () => {
    reset();
    state.latencyMs = 100;
    state.plans['btech'] = Array.from({ length: 20 }, (_, i) => ({ url: `https://btech.com/p/${i}/ok-90`, price: 100 }));

    const t1 = Date.now();
    const seq = await hotLane({ minutes: 0.001, perStore: 20, stores: ['btech'], dry: true, concurrency: 1 });
    const seqMs = Date.now() - t1;
    expect(seq.checked).toBe(20); expect(seq.changed).toBe(20); expect(seq.sent).toBe(20);
    expect(state.maxInFlight).toBe(1);

    reset();
    state.latencyMs = 100;
    state.plans['btech'] = Array.from({ length: 20 }, (_, i) => ({ url: `https://btech.com/p/${i}/ok-90`, price: 100 }));
    const t2 = Date.now();
    const par = await hotLane({ minutes: 0.001, perStore: 20, stores: ['btech'], dry: true, concurrency: 5 });
    const parMs = Date.now() - t2;
    expect(par.checked).toBe(20); expect(par.changed).toBe(20); expect(par.sent).toBe(20);
    expect(state.maxInFlight).toBeLessThanOrEqual(5);
    expect(state.maxInFlight).toBeGreaterThan(1);
    // 20 x 100 ms sequential ~= 2,000 ms; 5-way overlap ~= 400 ms (+ serialized sink).
    expect(parMs).toBeLessThan(seqMs * 0.5);
    // Sink adds stay serialized per store despite concurrent fetchers.
    expect(state.sinkMaxInFlight).toBe(1);
    expect(state.sinkAdds).toHaveLength(20);
  });

  it('accounts missed/refused per store with reasons, and sends delta-only', async () => {
    reset();
    const u = (store: string, kind: string, i: number, price: number | null) => ({ url: `https://${store}.example/${kind}-${i}`, price });
    state.plans['btech'] = [0, 1, 2, 3].map((i) => u('btech', 'ok-100', i, 100)); // unchanged
    state.plans['raya'] = [0, 1, 2, 3].map((i) => u('raya', 'ok-90', i, 100)); // changed (first cycle only)
    state.plans['sigma'] = [0, 1, 2, 3].map((i) => u('sigma', 'http404', i, 100));
    state.plans['2b'] = [u('2b', 'challenge', 0, 100), u('2b', 'challenge', 1, 100), u('2b', 'noprice', 2, 100), u('2b', 'noprice', 3, 100)];
    state.plans['jumia'] = [u('jumia', 'refused', 0, 100), u('jumia', 'refused', 1, 100), u('jumia', 'boom', 2, 100), u('jumia', 'boom', 3, 100)];

    const logs: string[] = [];
    const spy = vi.spyOn(console, 'log').mockImplementation((s: string) => { logs.push(String(s)); });
    // perStore == plan size (4) so the rotation slice never wraps/duplicates; fast
    // mocks run several cycles inside the tiny deadline, so assert per-cycle on the
    // first log line and use cycles-multipliers for the cumulative totals.
    const t = await hotLane({ minutes: 0.001, perStore: 4, stores: ['btech', 'raya', 'sigma', '2b', 'jumia'], dry: true, concurrency: 5 });
    spy.mockRestore();

    expect(t.cycles).toBeGreaterThanOrEqual(1);
    expect(t.checked).toBe(20 * t.cycles);
    expect(t.changed).toBe(4); expect(t.sent).toBe(4); // delta-only: raya sends once, then cached price matches
    expect(t.missed).toBe(10 * t.cycles); expect(t.refused).toBe(2 * t.cycles);
    expect(t.perStore['btech']).toMatchObject({ checked: 4 * t.cycles, changed: 0, sent: 0, missed: 0, refused: 0 });
    expect(t.perStore['raya']).toMatchObject({ checked: 4 * t.cycles, changed: 4, sent: 4, missed: 0 });
    expect(t.perStore['sigma']).toMatchObject({ checked: 4 * t.cycles, missed: 4 * t.cycles, reasons: { http: 4 * t.cycles } });
    expect(t.perStore['2b']).toMatchObject({ checked: 4 * t.cycles, missed: 4 * t.cycles, reasons: { challenge: 2 * t.cycles, noprice: 2 * t.cycles } });
    expect(t.perStore['jumia']).toMatchObject({ checked: 4 * t.cycles, missed: 2 * t.cycles, refused: 2 * t.cycles, reasons: { error: 2 * t.cycles } });
    // Delta-only: only raya's 4 changed items reached the sink, exactly once.
    expect(state.sinkAdds).toHaveLength(4);
    expect(state.sinkAdds.every((a) => a.store === 'raya')).toBe(true);
    expect([...new Set(state.flushed)].sort()).toEqual(['2b', 'btech', 'jumia', 'raya', 'sigma']);
    // First cycle log line names every store (the missed=40 diagnosis path).
    const line = JSON.parse(logs.find((l) => l.includes('"cycle"'))!);
    expect(line).toMatchObject({ checked: 20, changed: 4, sent: 4, missed: 10, refused: 2 });
    expect(Object.keys(line.stores).sort()).toEqual(['2b', 'btech', 'jumia', 'raya', 'sigma']);
    expect(line.stores['sigma'].reasons).toEqual({ http: 4 });
    expect(line.stores['2b'].reasons).toEqual({ challenge: 2, noprice: 2 });
  });

  it('routes noon through megaFetch and still accounts per store', async () => {
    reset();
    state.plans['noon'] = [{ url: 'https://www.noon.com/eg-en/p/1', price: 1000 }, { url: 'https://www.noon.com/eg-en/p/2', price: 999 }];
    const t = await hotLane({ minutes: 0.001, perStore: 2, stores: ['noon'], dry: true, concurrency: 5 });
    expect(t.checked).toBe(2 * t.cycles); expect(t.changed).toBe(1); expect(t.sent).toBe(1); expect(t.missed).toBe(0);
    expect(t.perStore['noon']).toMatchObject({ checked: 2 * t.cycles, changed: 1, sent: 1 });
  });
});
