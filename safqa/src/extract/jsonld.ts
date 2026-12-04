// Structured-data extractor (the extruct idea, in TS): schema.org Product in JSON-LD (incl. @graph,
// ProductGroup/hasVariant, Offer/AggregateOffer), then microdata (itemscope), then OpenGraph product meta.
// Returns the store's own data only.
import { load } from 'cheerio';
import { parsePrice } from '../text.ts';

export interface Item { url: string; title: string; brand: string | null; price: number | null; listPrice: number | null; currency: string; inStock: boolean; image: string | null; gtin: string | null; mpn: string | null; crumbs: string[] }

const num = parsePrice; // Arabic-Indic digits (٠١٢٣) convert before parsing — the old strip silently dropped them
function flat(x: any): any[] { if (!x) return []; if (Array.isArray(x)) return x.flatMap(flat); if (x['@graph']) return flat(x['@graph']); return [x, ...(x.hasVariant ? flat(x.hasVariant) : [])]; }
// @type may be a bare name, an array, or a full IRI ("https://schema.org/Product" — Egyptlaptop/CS-Cart,
// "schema:Product"): compare the local name only, so such stores' structured data is not silently dropped.
const typeName = (x: unknown) => String(x).split(/[/#:]/).pop()!.trim().toLowerCase();
const isType = (o: any, t: string) => [].concat(o?.['@type'] ?? []).some((x) => typeName(x) === t.toLowerCase());

/** Only absolute http(s) image URLs survive; anything else (an ImageObject without url — IKEA's
 *  shape — the literal string "undefined", junk) becomes null instead of failing the whole item
 *  at the Zod gate. Relative URLs resolve against the page URL. */
export function validImageUrl(raw: unknown, pageUrl?: string): string | null {
  let v: unknown = raw;
  if (v && typeof v === 'object') v = (v as { url?: unknown; contentUrl?: unknown }).url ?? (v as { contentUrl?: unknown }).contentUrl ?? null;
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!s || s === 'undefined' || s === 'null' || s === '[object Object]') return null;
  try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null; } catch { /* relative URL: resolve below */ }
  if (pageUrl) { try { const u = new URL(s, pageUrl); return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null; } catch { return null; } }
  return null;
}
/** First valid image among the structured candidates, else a valid og:image, else null. */
function pickImage(image: unknown, pageUrl: string, og: string | null): string | null {
  for (const c of Array.isArray(image) ? image : [image]) { const u = validImageUrl(c, pageUrl); if (u) return u; }
  return validImageUrl(og, pageUrl);
}

export type Layer = 'jsonld' | 'microdata' | 'opengraph' | 'dom';

/** DOM price layer (2026-12-04 hot-lane noprice fix): some platforms publish NO structured
 *  price at all — Amazon product pages carry zero JSON-LD (price lives in the buybox DOM and
 *  the twister buybox JSON) and WooCommerce stores may emit BreadcrumbList-only JSON-LD with
 *  the price solely in the summary block. Structured layers above always win; this layer only
 *  fires when they produced no price, and only on platform main-price structures (never on
 *  generic [class*=price] text, which stays heal-llm candidate material). */
function domExtract($: ReturnType<typeof load>, meta: (p: string) => string | null): { price: number; listPrice: number | null; title: string; inStock: boolean; currency: string } | null {
  const firstPrice = (sel: string, root?: ReturnType<typeof $>): number | null => {
    let v: number | null = null;
    (root ? root.find(sel) : $(sel)).each((_, el) => { if (v == null) v = num($(el).text()); });
    return v;
  };
  // Amazon buybox: apex price-to-pay, then the twister buybox JSON (machine-readable),
  // then the core price display (skipping the strikethrough basis/list price).
  let price = firstPrice('.apex-pricetopay-value .a-offscreen') ?? firstPrice('#tp_price_block_total_price_ww .a-offscreen');
  if (!price) {
    const tw = $('.twister-plus-buying-options-price-data').first().text().trim();
    if (tw) { try { price = num((JSON.parse(tw) as { desktop_buybox_group_1?: { priceAmount?: unknown }[] })?.desktop_buybox_group_1?.[0]?.priceAmount); } catch { /* not JSON: fall through */ } }
  }
  if (!price) {
    $('#corePriceDisplay_desktop_feature_div .a-price, #corePrice_feature_div .a-price').each((_, el) => {
      if (price != null) return;
      const cls = $(el).attr('class') ?? '';
      if (/basisPrice|a-text-price/.test(cls) || $(el).closest('.basisPrice').length) return;
      price = num($(el).find('.a-offscreen').first().text());
    });
  }
  if (price) {
    const list = firstPrice('.basisPrice .a-offscreen');
    const avail = $('#availability').first().text();
    return { price, listPrice: list && list > price ? list : null, title: $('#productTitle').first().text().replace(/\s+/g, ' ').trim(), inStock: !/currently unavailable|غير متوفر/i.test(avail), currency: 'EGP' };
  }
  // WooCommerce summary price: sale price lives in <ins>, regular in <del>; a plain
  // .woocommerce-Price-amount when not on sale. Scoped to the summary block so related
  // products / widgets / zero placeholders elsewhere on the page never win.
  const block = $('.summary .price').first().length ? $('.summary .price').first() : $('.product .price').first();
  if (block.length && block.find('.woocommerce-Price-amount').length) {
    const ins = firstPrice('ins .woocommerce-Price-amount', block);
    const del = firstPrice('del .woocommerce-Price-amount', block);
    const p = ins ?? firstPrice('.woocommerce-Price-amount', block);
    if (p) {
      const sym = block.find('.woocommerce-Price-currencySymbol').first().text().trim();
      return { price: p, listPrice: del && del > p ? del : null, title: (meta('og:title') ?? $('h1.product_title').first().text() ?? $('h1').first().text()).replace(/\s+/g, ' ').trim(), inStock: !$('.stock.out-of-stock').length, currency: /EGP|ج/.test(sym) || !sym ? 'EGP' : sym };
    }
  }
  return null;
}
export function extract(html: string, url: string): { item: Item | null; candidates: { cls: string; text: string }[]; pageTitle: string; layer: Layer | null } {
  const $ = load(html);
  const nodes: any[] = [];
  $('script[type="application/ld+json"]').each((_, el) => { try { nodes.push(...flat(JSON.parse($(el).text().trim()))); } catch { /* skip broken block */ } });
  const crumbs = nodes.filter((n) => isType(n, 'BreadcrumbList')).flatMap((b) => (b.itemListElement ?? []).map((e: any) => String(e.name ?? e.item?.name ?? ''))).filter(Boolean).slice(1, -1);
  const prod = nodes.find((n) => isType(n, 'Product') && n.offers) ?? nodes.find((n) => isType(n, 'Product'));
  const meta = (p: string) => $(`meta[property="${p}"],meta[name="${p}"]`).attr('content') ?? null;
  let item: Item | null = null; let layer: Layer | null = null;
  if (prod) {
    layer = 'jsonld';
    const offers = flat(prod.offers);
    const o = offers.find((x) => num(x.price ?? x.lowPrice)) ?? offers[0] ?? {};
    const price = num(o.price ?? o.lowPrice);
    const list = num(o.priceSpecification?.price && o.priceSpecification?.priceType?.includes?.('ListPrice') ? o.priceSpecification.price : o.highPrice);
    item = {
      url, title: String(prod.name ?? meta('og:title') ?? '').trim(), brand: typeof prod.brand === 'string' ? prod.brand : prod.brand?.name ?? null,
      price, listPrice: list && price && list > price ? list : null, currency: String(o.priceCurrency ?? 'EGP'),
      inStock: !/OutOfStock|SoldOut|Discontinued/i.test(String(o.availability ?? '')), image: pickImage(prod.image, url, meta('og:image')),
      gtin: String(prod.gtin13 ?? prod.gtin ?? prod.gtin12 ?? prod.gtin14 ?? prod.gtin8 ?? '') || null, mpn: String(prod.mpn ?? '') || null, crumbs, // sku is store-internal: never used for cross-store matching
    };
  } else if ($('[itemscope][itemtype*="Product" i]').length) {
    // Microdata layer: many stores publish schema.org Product as itemscope/itemprop instead of JSON-LD.
    layer = 'microdata';
    const scope = $('[itemscope][itemtype*="Product" i]').first();
    const prop = (p: string) => { const el = scope.find(`[itemprop="${p}"]`).first(); return (el.attr('content') ?? el.attr('href') ?? el.attr('src') ?? el.text()).trim(); };
    const price = num(prop('price'));
    const name = prop('name') || meta('og:title') || $('title').text().trim();
    if (price && name) item = {
      url, title: name, brand: prop('brand') || null, price, listPrice: null,
      currency: prop('priceCurrency') || 'EGP', inStock: !/OutOfStock|SoldOut|Discontinued/i.test(prop('availability')),
      image: pickImage(prop('image'), url, meta('og:image')), gtin: prop('gtin13') || prop('gtin') || null, mpn: prop('mpn') || null, crumbs,
    };
  }
  if (!item && (meta('product:price:amount') || meta('og:price:amount'))) {
    layer = 'opengraph';
    item = { url, title: meta('og:title') ?? $('title').text().trim(), brand: meta('product:brand'), price: num(meta('product:price:amount') ?? meta('og:price:amount')), listPrice: null, currency: meta('product:price:currency') ?? 'EGP', inStock: !/oos|out of stock/i.test(meta('product:availability') ?? ''), image: validImageUrl(meta('og:image'), url), gtin: null, mpn: null, crumbs };
  }
  // DOM layer: only when structured layers produced no price (Amazon buybox / WooCommerce summary).
  if (!item?.price) {
    const dom = domExtract($, meta);
    if (dom) {
      if (item) { item.price = dom.price; item.listPrice = dom.listPrice ?? item.listPrice; if (!item.title) item.title = dom.title; }
      else item = { url, title: dom.title || $('title').text().trim(), brand: null, price: dom.price, listPrice: dom.listPrice, currency: dom.currency, inStock: dom.inStock, image: validImageUrl(meta('og:image'), url), gtin: null, mpn: null, crumbs };
      layer = 'dom';
    }
  }
  // Price-like text candidates for the AI self-healing fallback (only used when structured data has no price).
  const candidates: { cls: string; text: string }[] = [];
  if (!item?.price) $('[class*="price" i],[id*="price" i],[itemprop="price"]').slice(0, 30).each((_, el) => { const t = $(el).text().replace(/\s+/g, ' ').trim(); if (/\d/.test(t) && t.length < 80) candidates.push({ cls: ($(el).attr('class') ?? $(el).attr('id') ?? 'itemprop').slice(0, 100), text: t }); });
  if (!item) layer = null;
  return { item, candidates, pageTitle: (meta('og:title') ?? $('title').text()).trim(), layer };
}
