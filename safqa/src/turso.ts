// Dual-write to Turso (heavy catalogue store, 10M rows written/month free — indexes count).
// Mirrors the Worker matching exactly (guessBrand -> matchKey -> productId, same shared core),
// so Turso product ids are identical to D1 ids. Flat schema: products + offers (one row per offer).
// Best-effort only: a Turso failure never fails a hunt; D1 remains the read source until cutover.
import { TURSO_DB_TOKEN, TURSO_DB_URL } from './config.ts';
import type { Item } from './extract/jsonld.ts';
import { canonicalUrl, categorize, condition, guessBrand, matchKey, productId } from './safqa-core.ts';

export interface TursoReq { type: 'execute'; stmt: { sql: string; args: { type: string; value?: unknown }[] } }
const arg = (v: unknown): { type: string; value?: unknown } =>
  v === null || v === undefined ? { type: 'null' }
    : typeof v === 'number' ? (Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: v })
      : { type: 'text', value: String(v) };

/**
 * Duplicate-link root fix (2026-12-05): product identity is derived from the title
 * (matchKey -> productId), but a store URL is the true identity of a listing. The same
 * URL crawled with a title/identifier variant (store retitle, extractor differences,
 * GTIN present in one crawl and absent in another, matchKey code churn) produced a
 * different product id, and the offer was inserted under it too — one URL on two
 * products (reproduced: 1 URL -> 3 product ids). Prevention at the source:
 *  1. `owners` (canonical URL -> product_id already holding it, resolved by tursoUpsert
 *     with one batched SELECT per batch) remaps the offer write to the owner product
 *     and skips creating the duplicate product row.
 *  2. Within one batch, the first item for a URL claims it; later items reuse its id.
 *  3. The offer INSERT carries a NOT EXISTS guard so a race between parallel hunts
 *     (both read "no owner" before either writes) still cannot create a second owner;
 *     the loser's guarded UPDATEs then no-op and the next crawl remaps correctly.
 * The NOT EXISTS probe rides idx_offers_url (created 2026-12-05 on the live DB).
 */
export async function buildTursoRequests(items: Item[], store: string, now: string, owners: Map<string, string> = new Map()): Promise<TursoReq[]> {
  const reqs: TursoReq[] = [];
  const seen = new Map<string, string>(owners); // canonical URL -> product id that owns it
  for (const it of items) {
    if (!it.price || !it.title) continue;
    const brand = guessBrand(it.title, it.brand);
    const key = matchKey({ title: it.title, brand, gtin: it.gtin, mpn: it.mpn });
    const titleId = await productId(key);
    // Audit 2026-12-03 (C-3): store the canonical URL (as the Worker does) — raw URLs
    // with tracking params made the same real offer appear twice after the Turso union.
    const curl = canonicalUrl(it.url);
    const owner = seen.get(curl);
    const id = owner ?? titleId;
    if (!owner) seen.set(curl, titleId);
    if (id === titleId) {
      const isAr = /[\u0600-\u06FF]/.test(it.title);
      reqs.push({
        type: 'execute',
        stmt: {
          sql: 'INSERT INTO products (id,mkey,title,title_ar,brand,category,image,gtin,cond,first_seen,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title, title_ar=excluded.title_ar, brand=excluded.brand, category=excluded.category, image=excluded.image, updated_at=excluded.updated_at WHERE products.title IS NOT excluded.title OR products.title_ar IS NOT excluded.title_ar OR products.category IS NOT excluded.category OR products.image IS NOT excluded.image',
          args: [id, key, it.title.slice(0, 200), isAr ? it.title.slice(0, 200) : null, brand, categorize(it.title, it.crumbs), it.image ?? null, it.gtin ?? null, condition(it.title), now, now].map(arg),
        },
      });
    }
    // Delta-skip split-write (Phase A 2026-12-02, measured on Turso rows_written):
    // INSERT..DO NOTHING (new offer = row+partial-index, existing = 0), then guarded UPDATEs —
    // price/list change = 1 row, stock flip = 1 row, unchanged re-crawl = 0 rows total.
    // A single upsert DO UPDATE cost 2 on WITHOUT ROWID (in_stock in SET rewrites the partial
    // index entry); splitting keeps every real change at exactly 1 and loses nothing:
    // any price move passes its guard, any stock flip passes its guard.
    const listPrice = it.listPrice && it.listPrice > it.price ? it.listPrice : null;
    const inStock = it.inStock === false ? 0 : 1;
    reqs.push({
      type: 'execute',
      stmt: {
        sql: 'INSERT INTO offers (product_id,store,url,price,list_price,in_stock,updated_at) SELECT ?,?,?,?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM offers WHERE url=? AND product_id<>?) ON CONFLICT(product_id,url) DO NOTHING',
        args: [id, store, curl, it.price, listPrice, inStock, now, curl, id].map(arg),
      },
    });
    reqs.push({
      type: 'execute',
      stmt: {
        sql: 'UPDATE offers SET price=?, list_price=?, updated_at=? WHERE product_id=? AND url=? AND (price IS NOT ? OR list_price IS NOT ?)',
        args: [it.price, listPrice, now, id, curl, it.price, listPrice].map(arg),
      },
    });
    reqs.push({
      type: 'execute',
      stmt: {
        sql: 'UPDATE offers SET in_stock=?, updated_at=? WHERE product_id=? AND url=? AND in_stock IS NOT ?',
        args: [inStock, now, id, curl, inStock].map(arg),
      },
    });
  }
  return reqs;
}

/** Resolve which product already owns each canonical URL in the batch (one SELECT per
 * 90 URLs, riding idx_offers_url). Best-effort: on failure returns what it has — the
 * INSERT guard still prevents a duplicate owner, only price/stock refresh may defer
 * to the next crawl. */
async function fetchUrlOwners(items: Item[]): Promise<Map<string, string>> {
  const owners = new Map<string, string>();
  const curls = [...new Set(items.filter((it) => it.price && it.title).map((it) => canonicalUrl(it.url)))];
  for (let i = 0; i < curls.length; i += 90) {
    const chunk = curls.slice(i, i + 90);
    try {
      const r = await fetch(`${TURSO_DB_URL}/v2/pipeline`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TURSO_DB_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          requests: [
            { type: 'execute', stmt: { sql: `SELECT product_id,url FROM offers WHERE url IN (${chunk.map(() => '?').join(',')})`, args: chunk.map(arg) } },
            { type: 'close' },
          ],
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) break;
      const j = (await r.json()) as { results?: { type: string; response?: { result?: { rows?: { type: string; value?: unknown }[][] } } }[] };
      const rows = j.results?.[0]?.response?.result?.rows ?? [];
      for (const row of rows) {
        const pid = row[0]?.value; const url = row[1]?.value;
        if (typeof pid === 'string' && typeof url === 'string' && !owners.has(url)) owners.set(url, pid);
      }
    } catch { break; }
  }
  return owners;
}

export async function tursoUpsert(items: Item[], store: string): Promise<{ sent: number; error?: string }> {
  if (!TURSO_DB_URL || !TURSO_DB_TOKEN || !items.length) return { sent: 0 };
  try {
    const owners = await fetchUrlOwners(items);
    const reqs = await buildTursoRequests(items, store, new Date().toISOString(), owners);
    if (!reqs.length) return { sent: 0 };
    const r = await fetch(`${TURSO_DB_URL}/v2/pipeline`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TURSO_DB_TOKEN}`, 'content-type': 'application/json' },
      body: JSON.stringify({ requests: [...reqs, { type: 'close' }] }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!r.ok) return { sent: 0, error: `http ${r.status}` };
    const j = (await r.json()) as { results?: { type: string; error?: { message?: string } }[] };
    const bad = (j.results ?? []).find((x) => x.type === 'error');
    if (bad) return { sent: 0, error: bad.error?.message ?? 'turso error' };
    // Items actually mirrored (a remapped item emits 3 statements, not 4 — count items, not reqs/4).
    return { sent: items.filter((it) => it.price && it.title).length };
  } catch (e) {
    return { sent: 0, error: String(e).slice(0, 120) };
  }
}
