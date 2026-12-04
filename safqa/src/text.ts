// Text utilities: Arabic-Indic digit conversion (via Intl's own digit set, so it stays correct
// for both ٠١٢٣ and ۰۱۲۳), price parsing on top of it, and HTML description cleaning with turndown.
import TurndownService from 'turndown';

const ARABIC_DIGITS = new Intl.NumberFormat('ar-EG-u-nu-arab', { useGrouping: false }).format(1234567890); // '١٢٣٤٥٦٧٨٩٠'
const EXT_ARABIC_DIGITS = new Intl.NumberFormat('fa-IR-u-nu-arabext', { useGrouping: false }).format(1234567890); // '۱۲۳۴۵۶۷۸۹۰'
const DIGIT_MAP = new Map<string, string>();
[...ARABIC_DIGITS].forEach((d, i) => DIGIT_MAP.set(d, String((i + 1) % 10)));
[...EXT_ARABIC_DIGITS].forEach((d, i) => DIGIT_MAP.set(d, String((i + 1) % 10)));

/** Convert Arabic-Indic digits (٠-٩ / ۰-۹) to Latin digits; everything else passes through. */
export function toLatinDigits(s: string): string {
  return s.replace(/[٠-٩۰-۹]/g, (d) => DIGIT_MAP.get(d) ?? d);
}

/** Parse a price from free text: Arabic digits, thousands separators (`,` `٬`), decimal `٫`.
 * Audit 2026-12-03 (A-21): installment texts ("EGP 108.25 x 12", "شهريًا") and price ranges
 * ("EGP 100 – EGP 200") must never become a price — concatenating their digits produced a
 * fake 108 EGP "deal" (or 100200 EGP). Installments → null; ranges → first amount only. */
export function parsePrice(v: unknown): number | null {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) && v > 0 ? v : null;
  const raw = toLatinDigits(String(v));
  if (/\d\s*[x×]\s*\d|per\s*month|monthly|شهري|قسط|تقسيط/i.test(raw)) return null;
  const range = raw.match(/([\d][\d,٬]*(?:[.٫]\d+)?)\s*[–—-]\s*(?:EGP|ج\.?م\.?)?\s*[\d]/i);
  const src = range ? range[1]! : raw;
  // Decimal-comma locales (WooCommerce EGP renders "300,00"): a comma followed by exactly
  // two digits (and no dot decimal) is a decimal separator, not a thousands separator —
  // stripping it turned 300.00 EGP into 30,000. Thousands groups are always 3 digits, so
  // "18,999" / "1,250.50" keep the old path. Also handles "1.250,00" (dot thousands).
  const token = (src.match(/[\d][\d.,]*/)?.[0] ?? '').replace(/[.,]+$/, '');
  const cleaned = /^\d+,\d{2}$/.test(token) ? token.replace(',', '.')
    : /^\d{1,3}(\.\d{3})+,\d{2}$/.test(token) ? token.replace(/\./g, '').replace(',', '.')
    : src.replace(/٬/g, ',').replace(/٫/g, '.').replace(/[^\d.,]/g, '').replace(/,/g, '');
  const n = Number(cleaned);
  return Number.isFinite(n) && n > 0 ? n : null;
}

const turndown = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-' });
turndown.remove(['script', 'style', 'iframe', 'noscript']);

/** Clean a store's HTML description to plain markdown-ish text (no scripts, no tracking markup). */
export function cleanDescription(html: string | null | undefined, maxLen = 4000): string | null {
  if (!html?.trim()) return null;
  const text = turndown.turndown(html).replace(/\n{3,}/g, '\n\n').trim();
  return text ? text.slice(0, maxLen) : null;
}
