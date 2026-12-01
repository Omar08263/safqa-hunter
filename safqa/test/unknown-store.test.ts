import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync } from 'node:fs';

// The Worker answers `unknown_store` for ids it does not know. The hunter must (a) not remember those URLs as sent
// (they used to be blind for 7 days), and (b) stop crawling that store after a dozen such answers.
const seenPosts: number[] = [];
vi.mock('../src/http.ts', async (orig) => {
  const real = await orig<typeof import('../src/http.ts')>();
  const res = (status: number, body = '') => ({ status, headers: new Headers(), text: async () => body });
  return { ...real, politeFetch: async (url: string) => {
    if (url.includes('page=1')) return res(200, JSON.stringify({ products: Array.from({ length: 30 }, (_, i) => ({ handle: `p${i}`, title: `Item ${i}`, vendor: 'A', variants: [{ price: '500', available: true }], images: [] })) }));
    return res(url.includes('page=') ? 200 : 404, url.includes('page=') ? '{"products":[]}' : '');
  } };
});
vi.mock('../src/config.ts', async (orig) => ({ ...(await orig<typeof import('../src/config.ts')>()), API: 'https://api.test', TOKEN: 't' }));
const { huntStore } = await import('../src/hunt.ts');

describe('unknown_store handling', () => {
  it('does not mark unknown_store items as sent and stops the store run early', async () => {
    process.chdir(mkdtempSync('/tmp/qw-unk-'));
    vi.stubGlobal('fetch', vi.fn(async (_u: string, init: { body: string }) => {
      const items = (JSON.parse(init.body) as { items: { url: string }[] }).items; seenPosts.push(items.length);
      return { ok: true, json: async () => ({ ok: true, results: items.map((i) => ({ url: i.url, status: 'unknown_store' })) }) };
    }));
    const st = { urls: {}, etags: {}, refusedUntil: {}, refusals: {}, sitemapCache: {} } as never;
    const r = await huntStore({ id: 'newshop', base: 'https://newshop.example', kind: 'shopify', maxPages: 2 }, st, { dry: false });
    expect(r.status).toBe('unknown-store'); expect(r.note).toMatch(/STORE_NAMES/);
    expect(seenPosts.length).toBeLessThan(30 / 6 + 1); // stopped after 12 unknown answers (2-3 batches), not all 5
    const urls = (st as { urls: Record<string, Record<string, { hash?: string; sentAt?: number }>> }).urls.newshop!;
    expect(Object.values(urls).filter((u) => u.hash || u.sentAt)).toHaveLength(0); // nothing remembered as sent → retried next run
  });
});
