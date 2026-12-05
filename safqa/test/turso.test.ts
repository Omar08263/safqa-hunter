import { describe, expect, it } from 'vitest';
import { buildTursoRequests } from '../src/turso.ts';
import { canonicalUrl, guessBrand, matchKey, productId } from '../src/safqa-core.ts';
import type { Item } from '../src/extract/jsonld.ts';

// Turso dual-write must mirror Worker matching exactly (same product ids as D1), or the shadow
// comparison and future read cutover break. These tests pin the id chain and the SQL shape.
const item: Item = {
  url: 'https://www.noon.com/egypt-en/iphone-15/N123/p/', title: 'Apple iPhone 15 128GB', brand: null,
  price: 45000, listPrice: 50000, currency: 'EGP', inStock: true, image: null, gtin: null, mpn: null, crumbs: ['Mobiles'],
};

describe('buildTursoRequests — dual-write parity with Worker matching', () => {
  it('uses the Worker id chain: productId(matchKey(guessBrand))', async () => {
    const reqs = await buildTursoRequests([item], 'noon', '2026-12-02T00:00:00.000Z');
    const expectedId = await productId(matchKey({ title: item.title, brand: guessBrand(item.title, item.brand), gtin: null, mpn: null }));
    expect(reqs).toHaveLength(4);
    expect(reqs[0]!.stmt.args[0]).toEqual({ type: 'text', value: expectedId });
    expect(reqs[1]!.stmt.args[0]).toEqual({ type: 'text', value: expectedId });
  });
  it('products insert refreshes metadata on conflict (guarded), offers insert is DO NOTHING', async () => {
    const reqs = await buildTursoRequests([item], 'noon', '2026-12-02T00:00:00.000Z');
    expect(reqs[0]!.stmt.sql).toContain('ON CONFLICT(id) DO UPDATE SET');
    expect(reqs[0]!.stmt.sql).toContain('WHERE products.title IS NOT excluded.title');
    expect(reqs[1]!.stmt.sql).toContain('ON CONFLICT(product_id,url) DO NOTHING');
  });
  it('offers insert carries the duplicate-link NOT EXISTS guard (2026-12-05)', async () => {
    const reqs = await buildTursoRequests([item], 'noon', '2026-12-02T00:00:00.000Z');
    expect(reqs[1]!.stmt.sql).toContain('WHERE NOT EXISTS (SELECT 1 FROM offers WHERE url=? AND product_id<>?)');
    expect(reqs[1]!.stmt.args[7]).toEqual({ type: 'text', value: canonicalUrl(item.url) });
  });
  it('stock UPDATE targets the canonical URL, not the raw one (was it.url)', async () => {
    const reqs = await buildTursoRequests([{ ...item, url: item.url + '?utm_source=x' }], 'noon', '2026-12-02T00:00:00.000Z');
    expect(reqs[3]!.stmt.args[3]).toEqual({ type: 'text', value: canonicalUrl(item.url) });
  });
  it('offers delta-skip: guarded price + stock UPDATEs (unchanged re-crawl writes 0)', async () => {
    const reqs = await buildTursoRequests([item], 'noon', '2026-12-02T00:00:00.000Z');
    expect(reqs[2]!.stmt.sql).toContain('UPDATE offers SET price=?');
    expect(reqs[2]!.stmt.sql).toContain('price IS NOT ?');
    expect(reqs[3]!.stmt.sql).toContain('UPDATE offers SET in_stock=?');
    expect(reqs[3]!.stmt.sql).toContain('in_stock IS NOT ?');
  });
  it('skips priceless/titleless items and nulls a non-discount list price', async () => {
    const noPrice = { ...item, price: null };
    const flat = { ...item, listPrice: 40000 }; // below price -> not a discount
    const reqs = await buildTursoRequests([noPrice, flat], 'noon', '2026-12-02T00:00:00.000Z');
    expect(reqs).toHaveLength(4);
    expect(reqs[1]!.stmt.args[4]).toEqual({ type: 'null' }); // list_price
    expect(reqs[1]!.stmt.args[3]).toEqual({ type: 'integer', value: '45000' }); // price
  });
});

// Duplicate-link root fix (2026-12-05): one store URL must never land on two products.
// Title variants of the same listing derive different ids; the URL owner wins.
describe('buildTursoRequests — duplicate-link prevention (2026-12-05)', () => {
  const url = 'https://bloompharmacy.com/products/nuit-born-in-mexico-extrait-de-perfume-for-women-50ml';
  const v1: Item = { url, title: 'Nuit Born In Mexico Extrait De Perfume For Women 50ml', brand: null, price: 3200, listPrice: null, currency: 'EGP', inStock: true, image: null, gtin: null, mpn: null, crumbs: [] };
  const v2: Item = { ...v1, title: 'Nuit Born in Mexico Extrait de Parfum 50 ml - Women', price: 3150 };
  const v3: Item = { ...v1, title: 'Born In Mexico Nuit Extrait Perfume 50ml', gtin: '3614273880000' };

  it('title variants really do derive different ids (the reproduced root)', async () => {
    const ids = new Set<string>();
    for (const v of [v1, v2, v3]) ids.add(await productId(matchKey({ title: v.title, brand: guessBrand(v.title, v.brand), gtin: v.gtin, mpn: v.mpn })));
    expect(ids.size).toBe(3);
  });

  it('within one batch: first item claims the URL, later variants write to it, no duplicate product rows', async () => {
    const reqs = await buildTursoRequests([v1, v2, v3], 'bloompharmacy', '2026-12-05T00:00:00.000Z');
    const productInserts = reqs.filter((r) => r.stmt.sql.startsWith('INSERT INTO products'));
    const offerInserts = reqs.filter((r) => r.stmt.sql.startsWith('INSERT INTO offers'));
    expect(productInserts).toHaveLength(1);
    expect(offerInserts).toHaveLength(3);
    const pids = new Set(offerInserts.map((r) => (r.stmt.args[0] as { value: string }).value));
    expect(pids.size).toBe(1);
    // every offer statement (insert + both updates) targets the single owner id
    for (const r of reqs.filter((x) => x.stmt.sql.includes('offers'))) {
      const pidArg = r.stmt.sql.startsWith('INSERT') ? r.stmt.args[0]
        : r.stmt.sql.includes('SET price=') ? r.stmt.args[3] : r.stmt.args[2];
      expect((pidArg as { value: string }).value).toBe([...pids][0]);
    }
  });

  it('known owner from the DB: offer write remaps to the owner, product insert skipped', async () => {
    const owner = 'p0000000000000000000aa';
    const owners = new Map([[canonicalUrl(url), owner]]);
    const reqs = await buildTursoRequests([v2], 'bloompharmacy', '2026-12-05T00:00:00.000Z', owners);
    expect(reqs).toHaveLength(3); // offer insert + 2 updates, NO product insert
    expect(reqs.every((r) => !r.stmt.sql.startsWith('INSERT INTO products'))).toBe(true);
    expect((reqs[0]!.stmt.args[0] as { value: string }).value).toBe(owner);
  });

  it('owner == title-derived id: normal path unchanged (4 statements)', async () => {
    const ownId = await productId(matchKey({ title: v1.title, brand: guessBrand(v1.title, v1.brand), gtin: null, mpn: null }));
    const owners = new Map([[canonicalUrl(url), ownId]]);
    const reqs = await buildTursoRequests([v1], 'bloompharmacy', '2026-12-05T00:00:00.000Z', owners);
    expect(reqs).toHaveLength(4);
    expect(reqs[0]!.stmt.sql).toContain('INSERT INTO products');
  });
});
