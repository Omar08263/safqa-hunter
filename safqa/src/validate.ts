// Observation gate: every item is schema-validated before it can reach the sink (and therefore D1).
// A failed observation is recorded as scrapeStatus 'failed' and never overwrites the last good value.
import { z } from 'zod';
import type { Item } from './extract/jsonld.ts';

export const itemSchema = z.object({
  url: z.string().url(),
  title: z.string().trim().min(1).max(500),
  brand: z.string().trim().min(1).max(120).nullable(),
  price: z.number().finite().positive(),
  listPrice: z.number().finite().positive().nullable(),
  currency: z.literal('EGP'),
  inStock: z.boolean(),
  image: z.string().url().nullable(),
  gtin: z.string().regex(/^\d{8,14}$/).nullable(),
  mpn: z.string().trim().min(1).max(80).nullable(),
  crumbs: z.array(z.string().max(120)).max(12),
}).refine((it) => it.listPrice == null || it.listPrice >= it.price, { message: 'listPrice below price' });

/** Sentinel prices stores use for unavailable items (1,000,000+, 99999, 123456…) — ops finding 2026-12-09:
 *  they polluted 30-day medians (RAM at 1,010 EGP with med30 1,010,000). Same rule as the Worker's price-sanity.ts. */
export function isPlaceholderPrice(v: number | null | undefined): boolean {
  if (v == null || !Number.isFinite(v) || v <= 0) return true;
  if (v >= 1_000_000) return true;
  const s = String(Math.round(v));
  return (s.length >= 5 && /^(\d)\1+$/.test(s)) || (s.length >= 6 && '1234567890'.startsWith(s));
}

export type ItemCheck = { ok: true; item: Item } | { ok: false; issues: string[] };

/** A non-URL image (e.g. the literal "undefined" from a url-less ImageObject) is dropped to null —
 *  like a junk GTIN — instead of failing the whole observation at the schema gate. */
const validImage = (raw: string | null | undefined): string | null => {
  const s = raw?.trim();
  if (!s || s === 'undefined' || s === 'null') return null;
  try { const u = new URL(s); return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null; } catch { return null; }
};

/** Normalise then validate: trims strings, drops a non-numeric GTIN, coerces empty optionals to null. */
export function checkItem(raw: Item): ItemCheck {
  const item: Item = {
    ...raw,
    title: raw.title?.trim() ?? '',
    brand: raw.brand?.trim() || null,
    currency: (raw.currency || 'EGP').toUpperCase(),
    gtin: raw.gtin && /^\d{8,14}$/.test(raw.gtin.replace(/\D/g, '')) ? raw.gtin.replace(/\D/g, '') : null,
    mpn: raw.mpn?.trim() || null,
    image: validImage(raw.image),
    // A sentinel «was» price is dropped (the item is still valid); a sentinel price fails the gate below.
    listPrice: raw.listPrice && raw.price && raw.listPrice > raw.price && !isPlaceholderPrice(raw.listPrice) && raw.listPrice <= raw.price * 20 ? raw.listPrice : null,
    crumbs: (raw.crumbs ?? []).map((c) => c.trim()).filter(Boolean).slice(0, 12),
  };
  if (item.price != null && isPlaceholderPrice(item.price)) return { ok: false, issues: [`price: placeholder/sentinel value ${item.price}`] };
  const r = itemSchema.safeParse(item);
  return r.success ? { ok: true, item: r.data as Item } : { ok: false, issues: r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`) };
}
