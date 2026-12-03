import { describe, expect, it } from 'vitest';
import { parseNoonEg, parseAmazonSearch, parallelSeeds, NOON_SEEDS, AMAZON_SEEDS } from '../src/adapters/mega.ts';
import type { Item } from '../src/extract/jsonld.ts';

const fakeItem = (url: string): Item => ({ url, title: 't', brand: null, price: 100, listPrice: null, currency: 'EGP', inStock: true, image: null, gtin: null, mpn: null, crumbs: [] });
const tick = () => new Promise((r) => setTimeout(r, 1));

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

describe('parallelSeeds', () => {
  it('yields every item from parallel walkers', async () => {
    const got: string[] = [];
    for await (const it of parallelSeeds(['a', 'b', 'c'], 2, async (seed, emit) => {
      await tick();
      emit([fakeItem(`${seed}1`), fakeItem(`${seed}2`)]);
    })) got.push(it.url);
    expect(got.sort()).toEqual(['a1', 'a2', 'b1', 'b2', 'c1', 'c2']);
  });

  it('a refusal in one walker throws to the consumer and stops the store', async () => {
    const walked: string[] = [];
    await expect(async () => {
      for await (const _it of parallelSeeds(['a', 'b', 'c', 'd'], 1, async (seed, emit) => {
        walked.push(seed);
        if (seed === 'b') throw Object.assign(new Error('HTTP 403'), { status: 403 });
        emit([fakeItem(seed)]);
      })) { /* drain */ }
    }).rejects.toMatchObject({ status: 403 });
    expect(walked).toEqual(['a', 'b']); // c and d never walked after the refusal
  });

  it('consumer early-stop winds the walkers down', async () => {
    let pages = 0;
    for await (const _it of parallelSeeds(['a'], 1, async (_seed, emit, stopped) => {
      for (let p = 0; p < 1000 && !stopped(); p++) { pages++; emit([fakeItem(`p${p}`)]); await tick(); }
    })) break; // budget stop after the first item
    await new Promise((r) => setTimeout(r, 20));
    expect(pages).toBeLessThan(100);
  });

  it('seed lists are deep enough to sustain an hour at mega pace', () => {
    expect(NOON_SEEDS.length).toBeGreaterThanOrEqual(150); // 150+ seeds × 40 pages × 50 = 300k ceiling
    expect(AMAZON_SEEDS.length).toBeGreaterThanOrEqual(140); // 140+ seeds × 20 pages × ~48 = 134k ceiling
  });
});

import { noteParsedPage, resetEmptyStreaks, EMPTY_BLOCK_AFTER, megaStats, resetMegaStats } from '../src/adapters/mega.ts';

describe('empty-page soft-block detection (2026-12-03: 152 pages, 0 items, silent ok)', () => {
  it('five consecutive empty first pages on one proxy trip the block; a good page resets; big pages never count (A-20)', () => {
    resetEmptyStreaks(); resetMegaStats();
    const k = 'www.amazon.eg via socks5://127.0.0.1:40000';
    for (let i = 0; i < 4; i++) expect(noteParsedPage(k, 'amazon-eg', 1, 0, '<html>stub</html>')).toBe(false);
    expect(noteParsedPage(k, 'amazon-eg', 1, 0, '<html>stub</html>')).toBe(true); // EMPTY_BLOCK_AFTER = 5
    expect(EMPTY_BLOCK_AFTER).toBe(5);
    resetEmptyStreaks();
    expect(noteParsedPage(k, 'amazon-eg', 1, 0, 'x')).toBe(false);
    expect(noteParsedPage(k, 'amazon-eg', 1, 48, 'x')).toBe(false); // good page resets streak
    expect(noteParsedPage(k, 'amazon-eg', 1, 0, 'x')).toBe(false);
    expect(noteParsedPage(k, 'amazon-eg', 3, 0, 'x')).toBe(false); // deep-page empty = dry tail, never a block
    expect(megaStats()[k]!.emptyPages).toBe(8); // 5 tripped + 1 + 1 + 1 deep-page empty
    // A large real category page with 0 parsed cards must never advance the kill streak.
    resetEmptyStreaks();
    const big = 'x'.repeat(60_000);
    for (let i = 0; i < 6; i++) expect(noteParsedPage(k, 'amazon-eg', 1, 0, big)).toBe(false);
  });
  it('amazon price falls back to .a-offscreen when whole/fraction are absent', () => {
    const card = `<div data-component-type="s-search-result" data-asin="B0TEST9999">
      <h2><a href="/dp/B0TEST9999"><span>Fallback Price Item</span></a></h2>
      <span class="a-price"><span class="a-offscreen">EGP 1,299.00</span></span></div>`;
    const items = parseAmazonSearch(`<html><body>${card}</body></html>`);
    expect(items).toHaveLength(1);
    expect(items[0]!.price).toBe(1299);
  });
});
