import { describe, expect, it } from 'vitest';
import { STORES } from '../src/stores.ts';

const store = (id: string) => STORES.find((s) => s.id === id)!;
describe('quick-win store adapters', () => {
  it('registers egyptlaptop and raneen as active sitemap stores with caps', () => {
    for (const id of ['egyptlaptop', 'raneen', 'dream2000', 'homzmart']) { const s = store(id); expect(s, id).toBeTruthy(); expect(s.disabled, id).toBeUndefined(); expect(s.maxPages).toBeGreaterThan(0); }
    expect(store('raneen').maxPages).toBeLessThanOrEqual(100); // Crawl-Delay 10 s: keep a run short
    expect(store('dream2000').kind).toBe('shopify');
  });
  it('egyptlaptop product regex takes product URLs and skips ?variation_id duplicates', () => {
    const re = store('egyptlaptop').product!;
    expect(re.test('https://egyptlaptop.com/laptops/asus-vivobook-16-x1605va')).toBe(true);
    expect(re.test('https://egyptlaptop.com/laptops/lenovo-loq-15irx9/?variation_id=9805')).toBe(false);
  });
  it('raneen product regex takes model-code / long-name slugs and skips short category slugs and deep paths', () => {
    const re = store('raneen').product!;
    for (const u of ['https://www.raneen.com/ar/b0dz32jbpv', 'https://www.raneen.com/ar/ho1054152slv', 'https://www.raneen.com/ar/dry-fit-leggings-pants-for-girls', 'https://www.raneen.com/ar/dice-cotton-sleeveless-undershirt-for-men-one-piece-xxl-multicolor']) expect(re.test(u), u).toBe(true);
    for (const u of ['https://www.raneen.com/ar/sneaker-for-boys', 'https://www.raneen.com/ar/eid-ar', 'https://www.raneen.com/ar/11-11', 'https://www.raneen.com/ar/back-to-school-en', 'https://www.raneen.com/ar/privacy-policy-cookie-restriction-mode', 'https://www.raneen.com/ar/help-center-about-us', 'https://www.raneen.com/ar/electronics/computers/laptop-accessories']) expect(re.test(u), u).toBe(false);
  });
});
