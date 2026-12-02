import { describe, expect, it } from 'vitest';
import { parseNoonEg, parseAmazonSearch } from '../src/adapters/mega.ts';

const NOON_CARD = `
<div class="_linkWrapper_1ts6x_1" data-qa="plp-product-box">
  <a href="/egypt-en/iphone-17-pro-max-256gb/N70211580V/p/?nav_ctx=x" class="_productBoxLink_1ts6x_5">
    <div data-qa="productImagePLP_iPhone 17 Pro Max 256GB">
      <img class="_productImage_1yztz_82" src="https://f.nooncdn.com/p/pzsku/Z1/45/_/1/a.jpg?width=800" alt="Apple iPhone 17 Pro Max 256GB - Image 1">
    </div>
    <div class="_container_1bn4n_1 _pBox_1bn4n_104">
      <div class="_sellingPrice_1bn4n_13"><span class="_currency_1bn4n_30">EGP</span><strong class="_amount_1bn4n_61">94,800</strong></div>
      <div class="_preReductionRow_1bn4n_76"><span class="_oldPrice_1bn4n_87 strikeThrough">103,000</span><span>7% Off</span></div>
    </div>
  </a>
</div>`;

const NOON_CARD_AED = NOON_CARD.replace('EGP', 'AED').replace('94,800', '5,099').replace('103,000', '5,499');

const AMZ_CARD = `
<div data-component-type="s-search-result" data-asin="B0TEST1234">
  <h2><a href="/dp/B0TEST1234/ref=sr_1_1"><span>Apple iPhone 16 (128 GB) - Black</span></a></h2>
  <img class="s-image" src="https://m.media-amazon.com/images/I/test.jpg">
  <span class="a-price"><span class="a-offscreen">EGP 52,999.00</span><span class="a-price-whole">52,999</span><span class="a-price-fraction">00</span></span>
  <span class="a-text-price"><span class="a-offscreen">EGP 59,999.00</span></span>
</div>`;

describe('parseNoonEg', () => {
  it('parses an Egypt card with EGP price, list price, sku and image', () => {
    const items = parseNoonEg(`<html><body>${NOON_CARD}</body></html>`);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      url: 'https://www.noon.com/egypt-en/iphone-17-pro-max-256gb/N70211580V/p/',
      title: 'Apple iPhone 17 Pro Max 256GB', price: 94800, listPrice: 103000,
      currency: 'EGP', inStock: true, mpn: 'N70211580V',
    });
    expect(items[0]!.image).toContain('f.nooncdn.com');
  });
  it('skips foreign-market cards (never writes AED as EGP)', () => {
    expect(parseNoonEg(`<html><body>${NOON_CARD_AED}</body></html>`)).toHaveLength(0);
  });
});

describe('parseAmazonSearch', () => {
  it('parses a search-result card', () => {
    const items = parseAmazonSearch(`<html><body>${AMZ_CARD}</body></html>`);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      url: 'https://www.amazon.eg/dp/B0TEST1234', title: 'Apple iPhone 16 (128 GB) - Black',
      price: 52999, listPrice: 59999, currency: 'EGP', mpn: 'B0TEST1234',
    });
  });
});
