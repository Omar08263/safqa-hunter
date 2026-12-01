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

export type Layer = 'jsonld' | 'microdata' | 'opengraph';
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
  // Price-like text candidates for the AI self-healing fallback (only used when structured data has no price).
  const candidates: { cls: string; text: string }[] = [];
  if (!item?.price) $('[class*="price" i],[id*="price" i],[itemprop="price"]').slice(0, 30).each((_, el) => { const t = $(el).text().replace(/\s+/g, ' ').trim(); if (/\d/.test(t) && t.length < 80) candidates.push({ cls: ($(el).attr('class') ?? $(el).attr('id') ?? 'itemprop').slice(0, 100), text: t }); });
  if (!item) layer = null;
  return { item, candidates, pageTitle: (meta('og:title') ?? $('title').text()).trim(), layer };
}
