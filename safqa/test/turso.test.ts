import { describe, expect, it } from 'vitest';
import { buildTursoRequests } from '../src/turso.ts';
import { guessBrand, matchKey, productId } from '../src/safqa-core.ts';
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
