import { describe, expect, it } from 'vitest';
import { classifyChange, countEvents, significant } from '../src/watch.ts';
import { discoverUcp, parseUcpProfile } from '../src/ucp.ts';
import { extract } from '../src/extract/jsonld.ts';
import { mkdtempSync, readFileSync } from 'node:fs';

describe('changedetection-style events (watch.ts)', () => {
  it('classifies new / drop / rise / restock / soldout from the last snapshot', () => {
    expect(classifyChange(undefined, { price: 100, inStock: true })).toEqual([{ kind: 'new', to: 100 }]);
    expect(classifyChange({ price: 200, inStock: true }, { price: 150, inStock: true })).toEqual([{ kind: 'drop', from: 200, to: 150, pct: -25 }]);
    expect(classifyChange({ price: 100, inStock: true }, { price: 110, inStock: true })[0]).toMatchObject({ kind: 'rise', pct: 10 });
    expect(classifyChange({ price: 100, inStock: false }, { price: 100, inStock: true })).toEqual([{ kind: 'restock', to: 100 }]);
    expect(classifyChange({ price: 100, inStock: true }, { price: 100, inStock: false })).toEqual([{ kind: 'soldout', from: 100 }]);
    expect(classifyChange({ price: 100, inStock: false }, { price: 90, inStock: true }).map((e) => e.kind)).toEqual(['drop', 'restock']);
    expect(classifyChange({ price: 100, inStock: true }, { price: 100, inStock: true })).toEqual([]);
  });
  it('ignores sub-0.5% repricing noise and counts events', () => {
    expect(significant({ kind: 'drop', pct: -0.2 })).toBe(false); expect(significant({ kind: 'drop', pct: -3 })).toBe(true); expect(significant({ kind: 'restock' })).toBe(true);
    const c = {}; countEvents(c, [{ kind: 'drop' }, { kind: 'drop' }, { kind: 'restock' }]); expect(c).toEqual({ drop: 2, restock: 1 });
  });
});

describe('UCP discovery (signal only)', () => {
  const dream = { ucp: { version: '2026-08-25', services: { 'dev.ucp.shopping': [{ transport: 'mcp', endpoint: 'https://dream-2000.myshopify.com/api/ucp/mcp' }, { transport: 'embedded' }] }, capabilities: { 'dev.ucp.shopping.catalog.search': [{}], 'dev.ucp.shopping.checkout': [{}] }, payment_handlers: {} } };
  it('parses a Shopify-style profile (Dream 2000 shape) and tolerates junk', () => {
    expect(parseUcpProfile(dream)).toMatchObject({ advertised: true, version: '2026-08-25', mcp: 'https://dream-2000.myshopify.com/api/ucp/mcp', catalog: true });
    expect(parseUcpProfile({ nope: 1 }).advertised).toBe(false); expect(parseUcpProfile(null).advertised).toBe(false);
  });
  it('is robots-checked, cached for 24 h, and never throws', async () => {
    const st = { urls: {}, etags: {}, refusedUntil: {}, refusals: {}, sitemapCache: {} } as never;
    let calls = 0;
    const f = (async () => { calls++; return { status: 200, headers: new Headers({ 'content-type': 'application/json' }), text: async () => JSON.stringify(dream) }; }) as never;
    expect((await discoverUcp('https://s.eg', { allowed: () => true }, st, 's', f))?.catalog).toBe(true);
    await discoverUcp('https://s.eg', { allowed: () => true }, st, 's', f); expect(calls).toBe(1);
    expect(await discoverUcp('https://t.eg', { allowed: () => false }, st, 't', f)).toBeUndefined(); expect(calls).toBe(1);
    expect(await discoverUcp('https://u.eg', { allowed: () => true }, st, 'u', (async () => { throw new Error('boom'); }) as never)).toBeUndefined();
    const nf = (async () => ({ status: 404, headers: new Headers(), text: async () => '' })) as never;
    expect((await discoverUcp('https://v.eg', { allowed: () => true }, st, 'v', nf))?.advertised).toBe(false);
  });
});

describe('extract() reports which structured layer answered', () => {
  it('jsonld / microdata / opengraph / null', () => {
    expect(extract('<script type="application/ld+json">{"@type":"Product","name":"A","offers":{"price":99,"priceCurrency":"EGP"}}</script>', 'u').layer).toBe('jsonld');
    expect(extract('<div itemscope itemtype="https://schema.org/Product"><span itemprop="name">B</span><meta itemprop="price" content="120"></div>', 'u').layer).toBe('microdata');
    expect(extract('<meta property="og:title" content="C"><meta property="product:price:amount" content="55">', 'u').layer).toBe('opengraph');
    expect(extract('<p>nothing</p>', 'u').layer).toBeNull();
  });
});

describe('state persists ucp discovery', () => {
  it('round-trips through saveState/loadState', async () => {
    const dir = mkdtempSync('/tmp/qw-st-'); process.env.SAFQA_STATE = `${dir}/s.json`;
    // FILE is read at import time, so exercise the serializer shape through a fresh module instance
    // @ts-expect-error query suffix forces a fresh module instance that reads SAFQA_STATE
    const mod = (await import('../src/state.ts?ucp')) as typeof import('../src/state.ts');
    const s = mod.loadState(); s.ucp = { a: { at: 1, info: { advertised: true, capabilities: [], catalog: false, checkedAt: 'x' } } };
    await mod.saveState(s); expect(JSON.parse(readFileSync(`${dir}/s.json`, 'utf8')).ucp.a.info.advertised).toBe(true);
  });
});
