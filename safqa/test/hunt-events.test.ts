import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';

// Shopify-feed store hunted twice with a price drop + a sold-out flip in between: the run summary must carry
// the (cheapest-first) layer counters, the UCP discovery answer, and write-on-change events from the stored snapshot.
let products: unknown[] = [];
vi.mock('../src/http.ts', async (orig) => {
  const real = await orig<typeof import('../src/http.ts')>();
  const res = (status: number, body = '', headers: Record<string, string> = {}) => ({ status, headers: new Headers(headers), text: async () => body });
  return { ...real, politeFetch: async (url: string) => {
    if (url.endsWith('/robots.txt')) return res(404);
    if (url.endsWith('/.well-known/ucp')) return res(200, JSON.stringify({ ucp: { version: 'v', services: { s: [{ transport: 'mcp', endpoint: 'https://x/api/ucp/mcp' }] }, capabilities: { 'dev.ucp.shopping.catalog.search': [{}] } } }), { 'content-type': 'application/json' });
    if (url.includes('page=1')) return res(200, JSON.stringify({ products }));
    return res(200, JSON.stringify({ products: [] }));
  } };
});
const { huntStore } = await import('../src/hunt.ts');

const p = (handle: string, price: string, available: boolean) => ({ handle, title: `Item ${handle}`, vendor: 'Acme', variants: [{ price, available, compare_at_price: null }], images: [] });
describe('huntStore: layers, ucp and change events', () => {
  it('emits new on first sight, then drop/soldout from the stored snapshot (and nothing for unchanged)', async () => {
    process.chdir(mkdtempSync('/tmp/qw-hunt-'));
    const store = { id: 'shop', base: 'https://shop.example', kind: 'shopify' as const, maxPages: 2 };
    const st = { urls: {}, etags: {}, refusedUntil: {}, refusals: {}, sitemapCache: {} } as never;
    products = [p('a', '1000', true), p('b', '500', true), p('c', '300', true)];
    const r1 = await huntStore(store, st, { dry: true });
    expect(r1.layers).toEqual({ feed: 3 }); expect(r1.events).toEqual({ new: 3 }); expect(r1.ucp).toMatchObject({ advertised: true, catalog: true, mcp: 'https://x/api/ucp/mcp' });
    products = [p('a', '800', true), p('b', '500', false), p('c', '300', true)];
    const r2 = await huntStore(store, st, { dry: true });
    expect(r2.events).toEqual({ drop: 1, soldout: 1 }); expect(r2.unchanged).toBe(1);
    const lines = readFileSync('out/events.jsonl', 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    expect(lines.map((l) => l.kind).sort()).toEqual(['drop', 'soldout']); expect(lines.find((l) => l.kind === 'drop')).toMatchObject({ from: 1000, to: 800, pct: -20, store: 'shop' });
    expect(existsSync('out/shop.jsonl')).toBe(true);
  });
});
