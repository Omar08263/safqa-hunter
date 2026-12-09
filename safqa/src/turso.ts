// Dual-write to Turso (heavy catalogue store, 10M rows written/month free — indexes count).
// Mirrors the Worker matching exactly (guessBrand -> matchKey -> productId, same shared core),
// so Turso product ids are identical to D1 ids. Flat schema: products + offers (one row per offer).
// Best-effort only: a Turso failure never fails a hunt; D1 remains the read source until cutover.
import { TURSO_DB_TOKEN, TURSO_DB_URL } from './config.ts';
import type { Item } from './extract/jsonld.ts';
import { flushLivePush, livePushPending, noteLivePush } from './live-push.ts';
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
/**
 * Drop-detection context (2026-12-06 fix): the hunter's direct Turso write is often the
 * FIRST writer to land a new price in the serving DB (overflow batches never reach Edge
 * upsertOffer, concurrent workflows race), which erased the price-drop signal before
 * Edge saveOffers could read the old price — drops recording died at the Turso-only
 * flip (2026-12-04T05:24:50Z, ~3,000/day before, zero after). Detection therefore also
 * lives here, at the source: `curPrice`/`curHist`/`curUpdatedAt` are the offer's stored
 * state per canonical URL, `prodBest` the product's current best in-stock price. All
 * fetched by tursoUpsert with batched SELECTs riding idx_offers_url (cheap: one SELECT
 * per 90 URLs + one per 90 product ids, same trip pattern as the owner lookup).
 */
export interface TursoWriteCtx {
  curPrice?: Map<string, number>;
  curHist?: Map<string, string | null>;
  curUpdatedAt?: Map<string, string>;
  prodBest?: Map<string, number>;
  /**
   * Summary-counter bumps (2026-12-06 read-economy fix): meta() serves headline
   * counts from catalog_counters (~40 rows) instead of full-table COUNT(*) scans,
   * but hunter writes bypassed the Edge bump() path, so the counters drifted until
   * the 6-hourly reconcile and the homepage badge lagged. When BOTH sets below are
   * provided (fetched by tursoUpsert), buildTursoRequests appends aggregated
   * counter UPSERTs for genuinely new products / offers / (product,store) pairs.
   * Absent ctx = legacy behaviour (no bumps; reconcile heals).
   */
  existingProducts?: Set<string>;
  prodStores?: Map<string, Set<string>>;
}

export async function buildTursoRequests(items: Item[], store: string, now: string, owners: Map<string, string> = new Map(), ctx: TursoWriteCtx = {}): Promise<TursoReq[]> {
  const reqs: TursoReq[] = [];
  const seen = new Map<string, string>(owners); // canonical URL -> product id that owns it
  const prodBest = new Map<string, number>(ctx.prodBest ?? []); // running best per product (in-batch drops update it)
  const nowMin = Math.floor(Date.parse(now) / 60000);
  // Counter-bump bookkeeping (2026-12-06): only when tursoUpsert fetched both
  // existence sets — a partial view would bump wrongly, so all-or-nothing.
  const bumpCtx = ctx.existingProducts && ctx.prodStores ? { existing: ctx.existingProducts, stores: ctx.prodStores } : null;
  const deltas = new Map<string, number>();
  const countedProducts = new Set<string>(); const countedPairs = new Set<string>(); const countedUrls = new Set<string>();
  const bump = (k: string) => deltas.set(k, (deltas.get(k) ?? 0) + 1);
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
    if (bumpCtx) {
      // Genuinely-new detection against the fetched DB state (in-batch dupes counted once).
      if (id === titleId && !bumpCtx.existing.has(id) && !countedProducts.has(id)) {
        countedProducts.add(id);
        bump('products');
        bump(`cat:${categorize(it.title, it.crumbs) || 'other'}`);
      }
      if (!owners.has(curl) && !countedUrls.has(curl)) { countedUrls.add(curl); bump('offers'); }
      const pair = `${id}|${store}`;
      if (!bumpCtx.stores.get(id)?.has(store) && !countedPairs.has(pair)) { countedPairs.add(pair); bump(`store:${store}`); }
    }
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
    // Price history (2026-12-06): Edge's med30/low derive from offers.hist, but the
    // hunter's direct UPDATE never appended it — Edge later recomputed low from a
    // hist missing hunter-observed prices. Append here in the same guarded UPDATE
    // (same row, no extra write): seed from the stored price at its updated_at
    // minute when hist is still NULL, cap 240 points like Edge.
    const oldPrice = ctx.curPrice?.get(curl);
    let histArg: string | null | undefined; // undefined = no ctx: keep legacy SQL (never wipe hist blind)
    if (ctx.curPrice) {
      const curHistRaw = ctx.curHist?.get(curl) ?? null;
      let hist: [number, number][] = [];
      if (curHistRaw) { try { const p = JSON.parse(curHistRaw); if (Array.isArray(p)) hist = p.filter((x) => Array.isArray(x) && x.length === 2); } catch { hist = []; } }
      if (oldPrice !== undefined && oldPrice !== it.price) {
        if (!hist.length) {
          const seedMin = Math.floor(Date.parse(ctx.curUpdatedAt?.get(curl) ?? now) / 60000) || nowMin;
          hist = [[seedMin, oldPrice]];
        }
        if (hist[hist.length - 1]![1] !== it.price) hist.push([nowMin, it.price]);
        hist = hist.slice(-240);
      }
      histArg = hist.length ? JSON.stringify(hist) : curHistRaw;
    }
    reqs.push({
      type: 'execute',
      stmt: histArg === undefined
        ? {
          sql: 'UPDATE offers SET price=?, list_price=?, updated_at=? WHERE product_id=? AND url=? AND (price IS NOT ? OR list_price IS NOT ?)',
          args: [it.price, listPrice, now, id, curl, it.price, listPrice].map(arg),
        }
        : {
          sql: 'UPDATE offers SET price=?, list_price=?, hist=?, updated_at=? WHERE product_id=? AND url=? AND (price IS NOT ? OR list_price IS NOT ?)',
          args: [it.price, listPrice, histArg, now, id, curl, it.price, listPrice].map(arg),
        },
    });
    reqs.push({
      type: 'execute',
      stmt: {
        sql: 'UPDATE offers SET in_stock=?, updated_at=? WHERE product_id=? AND url=? AND in_stock IS NOT ?',
        args: [inStock, now, id, curl, inStock].map(arg),
      },
    });
    // Drop detection at the source (2026-12-06): a real product-best fall (>0.5%,
    // same threshold as Edge saveOffers) records drops + watchlist alerts +
    // price_events (>=5%) + products drop fields — exactly what Edge records when
    // it is the first writer. First sighting (no stored price) never records.
    // Exactly-once vs Edge: in the normal sink order Edge POST lands first and this
    // batch's SELECT then reads the NEW price (old == new -> no record); when the
    // hunter lands first (overflow/race), Edge later reads the new price as r.price
    // and its own branch stays silent. In-batch: prodBest tracks the running best.
    const refBest = prodBest.get(id) ?? oldPrice;
    if (oldPrice !== undefined && refBest !== undefined && inStock === 1 && it.price < oldPrice && it.price < refBest * 0.995) {
      const pct = Math.round(((refBest - it.price) / refBest) * 1000) / 10;
      reqs.push({
        type: 'execute',
        stmt: {
          sql: 'INSERT INTO drops (product_id, store, old, new, pct, at) VALUES (?,?,?,?,?,?)',
          args: [id, store, refBest, it.price, pct, now].map(arg),
        },
      });
      reqs.push({
        type: 'execute',
        stmt: {
          sql: `INSERT INTO alerts (id,user_id,type,title,body,product_id,read,created_at) SELECT 'al_'||lower(hex(randomblob(8))), user_id, 'price_drop', ?, ?, ?, 0, ? FROM watchlist WHERE product_id=? AND (target IS NULL OR target >= ?)`,
          args: [`📉 نزل ${pct}%: ${it.title.slice(0, 80)}`, `من ${Math.round(refBest)} لـ ${Math.round(it.price)} ج.م`, id, now, id, it.price].map(arg),
        },
      });
      if (pct >= 5) {
        reqs.push({
          type: 'execute',
          stmt: {
            sql: 'INSERT INTO price_events (product_id,old_price,new_price,drop_pct,category,headline,at) VALUES (?,?,?,?,?,?,?)',
            args: [id, refBest, it.price, pct, categorize(it.title, it.crumbs), it.title.slice(0, 120), now].map(arg),
          },
        });
      }
      reqs.push({
        type: 'execute',
        stmt: {
          sql: 'UPDATE products SET drop_pct=?, drop_at=?, low=CASE WHEN low IS NULL OR low>? THEN ? ELSE low END WHERE id=?',
          args: [pct, now, it.price, it.price, id].map(arg),
        },
      });
      if (pct >= 5) noteLivePush({ id, url: curl, title: it.title, image: it.image, price: it.price, prev: refBest, inStock: true, at: now }); // ⚡ live feed (src/live-push.ts)
      prodBest.set(id, it.price);
    } else if (inStock === 1 && (refBest === undefined || it.price < refBest)) {
      prodBest.set(id, it.price); // keep the running best truthful for later items in this batch
    }
  }
  // Aggregated summary-counter bumps (same UPSERT the Edge bump() uses). Sorted by
  // key for deterministic batches/tests. Best-effort by construction: these ride the
  // same pipeline as the writes they count; any drift is healed by the 6-hourly
  // reconcileCounters exact scan.
  for (const [k, d] of [...deltas.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    reqs.push({
      type: 'execute',
      stmt: {
        sql: 'INSERT INTO catalog_counters (key, n) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET n = n + excluded.n',
        args: [k, d].map(arg),
      },
    });
  }
  return reqs;
}

/** Resolve which product already owns each canonical URL in the batch (one SELECT per
 * 90 URLs, riding idx_offers_url), plus each offer's stored price/hist/updated_at for
 * source-side drop detection + hist append (2026-12-06). Best-effort: on failure
 * returns what it has — the INSERT guard still prevents a duplicate owner, only
 * price/stock refresh may defer to the next crawl. */
async function fetchOfferState(items: Item[]): Promise<{ owners: Map<string, string>; curPrice: Map<string, number>; curHist: Map<string, string | null>; curUpdatedAt: Map<string, string> }> {
  const owners = new Map<string, string>();
  const curPrice = new Map<string, number>();
  const curHist = new Map<string, string | null>();
  const curUpdatedAt = new Map<string, string>();
  const curls = [...new Set(items.filter((it) => it.price && it.title).map((it) => canonicalUrl(it.url)))];
  for (let i = 0; i < curls.length; i += 90) {
    const chunk = curls.slice(i, i + 90);
    try {
      const r = await fetch(`${TURSO_DB_URL}/v2/pipeline`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TURSO_DB_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          requests: [
            { type: 'execute', stmt: { sql: `SELECT product_id,url,price,hist,updated_at FROM offers WHERE url IN (${chunk.map(() => '?').join(',')})`, args: chunk.map(arg) } },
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
        if (typeof url === 'string' && !curPrice.has(url)) {
          const price = Number(row[2]?.value);
          if (Number.isFinite(price)) curPrice.set(url, price);
          curHist.set(url, typeof row[3]?.value === 'string' ? row[3].value : null);
          if (typeof row[4]?.value === 'string') curUpdatedAt.set(url, row[4].value);
        }
      }
    } catch { break; }
  }
  return { owners, curPrice, curHist, curUpdatedAt };
}

/** Current best in-stock price per product (one SELECT per 90 ids) — the reference a
 * new price must beat by >0.5% to count as a product-level drop. Best-effort. */
async function fetchProdBest(ids: string[]): Promise<Map<string, number>> {
  const best = new Map<string, number>();
  const uniq = [...new Set(ids)];
  for (let i = 0; i < uniq.length; i += 90) {
    const chunk = uniq.slice(i, i + 90);
    try {
      const r = await fetch(`${TURSO_DB_URL}/v2/pipeline`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TURSO_DB_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          requests: [
            { type: 'execute', stmt: { sql: `SELECT product_id, MIN(price) AS best FROM offers WHERE product_id IN (${chunk.map(() => '?').join(',')}) AND in_stock=1 GROUP BY product_id`, args: chunk.map(arg) } },
            { type: 'close' },
          ],
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) break;
      const j = (await r.json()) as { results?: { type: string; response?: { result?: { rows?: { type: string; value?: unknown }[][] } } }[] };
      const rows = j.results?.[0]?.response?.result?.rows ?? [];
      for (const row of rows) {
        const pid = row[0]?.value; const b = Number(row[1]?.value);
        if (typeof pid === 'string' && Number.isFinite(b)) best.set(pid, b);
      }
    } catch { break; }
  }
  return best;
}

/** Existence state for counter bumps (2026-12-06): which of the batch's product ids
 * already exist, and which stores already carry each product (one SELECT per 90 ids,
 * PK / idx_offers_product). `ok=false` on any fetch failure — caller then skips bumps
 * entirely (all-or-nothing; reconcile heals). */
async function fetchCounterState(ids: string[]): Promise<{ existingProducts: Set<string>; prodStores: Map<string, Set<string>>; ok: boolean }> {
  const existingProducts = new Set<string>();
  const prodStores = new Map<string, Set<string>>();
  const uniq = [...new Set(ids)];
  let ok = true;
  for (let i = 0; i < uniq.length && ok; i += 90) {
    const chunk = uniq.slice(i, i + 90);
    try {
      const r = await fetch(`${TURSO_DB_URL}/v2/pipeline`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TURSO_DB_TOKEN}`, 'content-type': 'application/json' },
        body: JSON.stringify({
          requests: [
            { type: 'execute', stmt: { sql: `SELECT id FROM products WHERE id IN (${chunk.map(() => '?').join(',')})`, args: chunk.map(arg) } },
            { type: 'execute', stmt: { sql: `SELECT DISTINCT product_id, store FROM offers WHERE product_id IN (${chunk.map(() => '?').join(',')})`, args: chunk.map(arg) } },
            { type: 'close' },
          ],
        }),
        signal: AbortSignal.timeout(15_000),
      });
      if (!r.ok) { ok = false; break; }
      const j = (await r.json()) as { results?: { type: string; response?: { result?: { rows?: { type: string; value?: unknown }[][] } } }[] };
      if ((j.results ?? []).some((x) => x.type === 'error')) { ok = false; break; }
      for (const row of j.results?.[0]?.response?.result?.rows ?? []) {
        if (typeof row[0]?.value === 'string') existingProducts.add(row[0].value);
      }
      for (const row of j.results?.[1]?.response?.result?.rows ?? []) {
        const pid = row[0]?.value; const st = row[1]?.value;
        if (typeof pid === 'string' && typeof st === 'string') (prodStores.get(pid) ?? prodStores.set(pid, new Set()).get(pid)!).add(st);
      }
    } catch { ok = false; }
  }
  return { existingProducts, prodStores, ok };
}

export async function tursoUpsert(items: Item[], store: string): Promise<{ sent: number; error?: string }> {
  if (!TURSO_DB_URL || !TURSO_DB_TOKEN || !items.length) return { sent: 0 };
  try {
    const state = await fetchOfferState(items);
    // Product-best reference for drop detection: superset of resolved ids (DB owners
    // + title-derived ids) — buildTursoRequests picks the final id per item.
    const titleIds: string[] = [];
    for (const it of items) {
      if (!it.price || !it.title) continue;
      titleIds.push(await productId(matchKey({ title: it.title, brand: guessBrand(it.title, it.brand), gtin: it.gtin, mpn: it.mpn })));
    }
    const prodBest = await fetchProdBest([...state.owners.values(), ...titleIds]);
    // Counter-bump existence state (2026-12-06): only passed through when fully
    // fetched — a partial view must never bump (reconcile heals the rest).
    const counterState = await fetchCounterState([...state.owners.values(), ...titleIds]);
    const reqs = await buildTursoRequests(items, store, new Date().toISOString(), state.owners, {
      curPrice: state.curPrice, curHist: state.curHist, curUpdatedAt: state.curUpdatedAt, prodBest,
      ...(counterState.ok ? { existingProducts: counterState.existingProducts, prodStores: counterState.prodStores } : {}),
    });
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
    // ⚡ Drops this write recorded → live feed (best-effort, only when there are any).
    if (livePushPending()) await flushLivePush().catch(() => undefined);
    // Items actually mirrored (a remapped item emits 3 statements, not 4 — count items, not reqs/4).
    return { sent: items.filter((it) => it.price && it.title).length };
  } catch (e) {
    return { sent: 0, error: String(e).slice(0, 120) };
  }
}
