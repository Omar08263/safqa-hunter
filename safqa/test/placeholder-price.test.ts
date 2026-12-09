import { describe, expect, it } from 'vitest';
import { checkItem, isPlaceholderPrice } from '../src/validate.ts';

const base = { url: 'https://store.example/p/1', title: 'RAM LAP SAMSUNG 16G', brand: 'Samsung', price: 1010, listPrice: null, currency: 'EGP', inStock: true, image: null, gtin: null, mpn: null, crumbs: [] } as never;

describe('placeholder prices at the observation gate', () => {
  it('detects sentinels', () => {
    expect([1_010_000, 999999, 111111, 123456].every((v) => isPlaceholderPrice(v))).toBe(true);
    expect([1010, 18999, 54321, 100000].some((v) => isPlaceholderPrice(v))).toBe(false);
  });
  it('fails an item priced at a sentinel', () => {
    const r = checkItem({ ...(base as object), price: 1_010_000 } as never);
    expect(r.ok).toBe(false);
  });
  it('keeps the item but drops a sentinel or ×20 «was» price', () => {
    const a = checkItem({ ...(base as object), listPrice: 1_010_000 } as never);
    const b = checkItem({ ...(base as object), listPrice: 30_000 } as never);
    const c = checkItem({ ...(base as object), listPrice: 1300 } as never);
    expect(a.ok && a.item.listPrice).toBe(null);
    expect(b.ok && b.item.listPrice).toBe(null);
    expect(c.ok && c.item.listPrice).toBe(1300);
  });
});
