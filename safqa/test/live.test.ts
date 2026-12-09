import { describe, expect, it } from 'vitest';
import { changedSince, evidence, isLiveCandidate, pushPoint, shopifyJsItem, wooItem, type Pt } from '../src/live.ts';

const now = 30_000_000; // epoch minutes
describe('live lane: evidence from our own history', () => {
  it('real drop vs last observed price', () => {
    const e = evidence([[now - 100, 1000]], 900, now);
    expect(e.prev).toBe(1000); expect(e.dropPct).toBe(10); expect(isLiveCandidate(e)).toBe(true);
  });
  it('first sighting is never a deal', () => { const e = evidence([], 900, now); expect(e.prev).toBeNull(); expect(isLiveCandidate(e)).toBe(false); });
  it('below the 30-day median needs ≥3 recent points', () => {
    const h: Pt[] = [[now - 3000, 1000], [now - 2000, 1000], [now - 1000, 960]];
    const e = evidence(h, 900, now);
    expect(e.med30).toBe(1000); expect(e.belowMedPct).toBe(10); expect(isLiveCandidate(e)).toBe(true);
    expect(evidence(h.slice(1), 900, now).med30).toBeNull();
  });
  it('placeholder history and absurd falls are ignored', () => {
    expect(evidence([[now - 10, 1_010_000]], 1010, now).prev).toBeNull();
    expect(isLiveCandidate(evidence([[now - 10, 10000]], 100, now))).toBe(false); // −99% = parse error
  });
  it('pushPoint keeps moves, dedupes same price within a day, caps length', () => {
    let h: Pt[] = [];
    h = pushPoint(h, 100, now); h = pushPoint(h, 100, now + 10); expect(h).toHaveLength(1);
    h = pushPoint(h, 90, now + 20); expect(h).toHaveLength(2);
    h = pushPoint(h, 90, now + 20 + 1500); expect(h).toHaveLength(3);
    for (let i = 0; i < 60; i++) h = pushPoint(h, 50 + i, now + 3000 + i);
    expect(h.length).toBe(40);
  });
});
describe('live lane: discovery', () => {
  it('sitemap lastmod delta: only changed, newest first, product regex', () => {
    const c = Date.parse('2026-12-09T10:00:00Z');
    const r = changedSince([
      { loc: 'https://s/products/a', lastmod: '2026-12-09T11:00:00Z' }, { loc: 'https://s/products/b', lastmod: '2026-12-09T09:00:00Z' },
      { loc: 'https://s/products/c', lastmod: '2026-12-09T12:00:00Z' }, { loc: 'https://s/products/d' }, { loc: 'https://s/pages/x', lastmod: '2026-12-09T12:30:00Z' },
    ], c, /\/products\//);
    expect(r.map((x) => x.loc)).toEqual(['https://s/products/c', 'https://s/products/a']);
  });
  it('Shopify .js → item (minor units, protocol-relative image)', () => {
    const it = shopifyJsItem('https://kimostore.net', { handle: 'x', title: 'Redmi Note 14', vendor: 'Xiaomi', type: 'Phones', featured_image: '//cdn.shopify.com/a.jpg', variants: [{ price: 1250000, compare_at_price: 1400000, available: true, barcode: '6941812345678' }] });
    expect(it).toMatchObject({ url: 'https://kimostore.net/products/x', price: 12500, listPrice: 14000, inStock: true, image: 'https://cdn.shopify.com/a.jpg' });
  });
  it('Woo Store API → item', () => {
    const it = wooItem({ permalink: 'https://egytools.net/p/x', name: 'Bosch <b>drill</b> GSB', prices: { price: '150000', regular_price: '175000', currency_minor_unit: 2, currency_code: 'EGP' }, is_in_stock: true, images: [{ src: 'https://egytools.net/a.jpg' }], categories: [{ name: 'Tools' }] });
    expect(it).toMatchObject({ title: 'Bosch drill GSB', price: 1500, listPrice: 1750 });
  });
});
import { unseen } from '../src/live.ts';
describe('live lane: unseen deltas', () => {
  it('never re-reads the same lastmod twice', () => {
    const ch = [{ loc: 'a', at: 10 }, { loc: 'b', at: 20 }];
    expect(unseen(ch, { a: 10 }).map((x) => x.loc)).toEqual(['b']);
    expect(unseen(ch, { a: 5 }).map((x) => x.loc)).toEqual(['a', 'b']);
  });
});
