#!/usr/bin/env node
// safqa-hunter CLI
//   tsx src/cli.ts hunt [--stores btech,2b] [--max 500] [--dry]
//   tsx src/cli.ts probe https://store.example     store-adapter generator (robots, feeds, sitemap, JSON-LD)
//   tsx src/cli.ts budget                           today's D1 write budget as the Safqa API sees it
//   tsx src/cli.ts match [--model id] [--embedder fake] [--rerank bgem3|fake] [--in out]   cross-store matching over hunt JSONL
import { SHARD_API, STOP_STATUSES, TOKEN, UA } from './config.ts';
import { streamSitemap } from './adapters/sitemap.ts';
import { extract } from './extract/jsonld.ts';
import { politeFetch } from './http.ts';
import { hunt } from './hunt.ts';
import { loadRobots } from './robots.ts';
import { getBudget } from './sink.ts';
import { hotLane } from './hot.ts';
import { liveLane } from './live.ts';
import { fakeEmbedder, runMatch } from './match/run-match.ts';
import { loadEmbedder, type ModelId } from './match/embed.ts';

const args = process.argv.slice(2);
const opt = (n: string) => { const i = args.indexOf(`--${n}`); return i >= 0 ? args[i + 1] : undefined; };
const cmd = args[0];

async function probe(input: string) {
  const base = new URL(input).origin; const host = new URL(base).hostname.replace(/^www\./, '');
  console.log(`probing ${base} as ${UA}`);
  const robots = await loadRobots(base);
  if (robots.refused) return console.log('robots.txt refuses crawlers: stop (no evasion).');
  let kind = '';
  for (const [k, path] of [['shopify', '/products.json?limit=1'], ['woocommerce', '/wp-json/wc/store/v1/products?per_page=1']] as const) {
    if (kind || !robots.allowed(base + path)) continue;
    const r = await politeFetch(base + path, { accept: 'application/json' }).catch(() => null);
    if (r?.status === 200) { try { const j = JSON.parse(await r.text()); if ((k === 'shopify' && j.products) || (k === 'woocommerce' && Array.isArray(j))) kind = k; } catch { /* not json */ } }
    if (r && STOP_STATUSES.has(r.status)) return console.log(`HTTP ${r.status}: the site refuses our honest bot; stop.`);
  }
  if (kind) return console.log(`public ${kind} feed found.\n  { id: '${host.split('.')[0]}', base: '${base}', kind: '${kind}', maxPages: 40 },`);
  const sm = robots.sitemaps[0] ?? `${base}/sitemap.xml`; const sample: string[] = [];
  try { for await (const e of streamSitemap(sm, { timeoutMs: 300_000 })) { if ('loc' in e && /\d|-[a-z]+-[a-z]+-/.test(e.loc)) sample.push(e.loc); if (sample.length >= 200) break; } } catch (e) { console.log(String(e)); }
  console.log(`sitemap ${sm}: sampled ${sample.length} urls`);
  const u = sample.find((x) => robots.allowed(x));
  if (!u) return console.log('no crawlable product URLs found; use paste-a-link or the extension for this store.');
  const r = await politeFetch(u); const { item, candidates } = extract(r.status === 200 ? await r.text() : '', u);
  console.log(`sample ${u}: HTTP ${r.status}; structured price: ${item?.price ?? 'none'}; price-like candidates: ${candidates.length}`);
  const re = new URL(u).pathname.replace(/[a-z0-9]+(?:-[a-z0-9]+)+/i, '[a-z0-9-]+').replace(/\d+/g, '\\d+').replace(/\//g, '\\/');
  console.log(`  { id: '${host.split('.')[0]}', base: '${base}', kind: 'sitemap', sitemaps: ['${sm}'], product: /${re}$/, maxPages: 300 },`);
}

if (cmd === 'hunt') {
  if (!args.includes('--dry') && !TOKEN) { console.error('SAFQA_HUNTER_TOKEN is not set: refusing a real hunt whose every batch would fail auth. Set the secret, or run with --dry.'); process.exit(2); }
  const r = await hunt({ stores: opt('stores')?.split(',').filter(Boolean), kinds: opt('kinds')?.split(',').filter(Boolean), max: Number(opt('max')) || undefined, dry: args.includes('--dry') });
  console.log(JSON.stringify((r as { totals?: unknown }).totals ?? r));
  // Exit-code semantics (Omar's permanent fix 2026-12-02): a store refusal (403/block) or a budget
  // skip is an EXPECTED operational event for a hunter, not a job failure — the hunt completed its
  // work, so exit 0 (no red run, no failure email). Partial fetches before a refusal are recorded
  // as partial successes in health.json. Non-zero exits remain only for real faults: missing token
  // (exit 2 above), uncaught code/infra errors (Node exits 1), and a hunt where NOTHING succeeded
  // and at least one store threw ('error' = exception, a real-fault signal) — exit 4.
  if ((r as { status?: string }).status === 'skipped') { console.error(`hunt skipped (operational, not a failure): ${(r as { reason?: string }).reason}`); }
  const sr = (r as { stores?: { status: string }[] }).stores;
  if (sr?.length && sr.every((x) => x.status === 'error' || x.status === 'refused')) {
    if (sr.some((x) => x.status === 'error')) { console.error('hunt failed: no store succeeded and at least one threw (real fault — see health.json)'); process.exit(4); }
    console.error('hunt completed: every store refused (operational, not a failure — see health.json)');
  }
} else if (cmd === 'hot') {
  if (!args.includes('--dry') && !TOKEN) { console.error('SAFQA_HUNTER_TOKEN is not set: refusing a real hot lane. Set the secret, or run with --dry.'); process.exit(2); }
  const t = await hotLane({ minutes: Number(opt('minutes')) || 4, perStore: Number(opt('per-store')) || 20, dry: args.includes('--dry'), stores: opt('stores')?.split(',').filter(Boolean) });
  console.log(JSON.stringify({ hot: t }));
} else if (cmd === 'live') {
  // ⚡ live deal lane (src/live.ts): changed products only → edge → instant live feed.
  if (!args.includes('--dry') && !TOKEN) { console.error('SAFQA_HUNTER_TOKEN is not set: refusing a real live lane. Set the secret, or run with --dry.'); process.exit(2); }
  const t = await liveLane({ dry: args.includes('--dry'), force: args.includes('--force'), stores: opt('stores')?.split(',').filter(Boolean), perStore: Number(opt('per-store')) || undefined, minutes: Number(opt('minutes')) || undefined });
  console.log(JSON.stringify({ live: t.totals, push: t.push, stores: t.stores.map((r) => `${r.store}:${r.status}:${r.discovered}/${r.fetched}→${r.changed}Δ ${r.deals}⚡${r.note ? ` (${r.note})` : ''}`) }));
} else if (cmd === 'probe' && args[1]) await probe(args[1]);
else if (cmd === 'budget') console.log(JSON.stringify({ main: await getBudget(), shard: await getBudget(SHARD_API) }, null, 2));
else if (cmd === 'match') {
  const dir = opt('in') ?? 'out';
  const embed = opt('embedder') === 'fake'
    ? fakeEmbedder
    : await loadEmbedder((opt('model') as ModelId | undefined) ?? undefined, process.env.SAFQA_MODEL_CACHE ?? '.model-cache');
  // --rerank bgem3: grey pairs only get a second opinion from BGE-M3 (uint8 ONNX); --rerank fake is for tests/dry runs.
  const rr = opt('rerank');
  const rerank = rr === 'fake' ? fakeEmbedder : rr ? await loadEmbedder(rr as ModelId, process.env.SAFQA_MODEL_CACHE ?? '.model-cache') : undefined;
  const r = await runMatch({ dir, embed, rerank, vecPath: `${dir}/vecindex.db` });
  console.log(JSON.stringify({ products: r.products, keptPairs: r.pairs.length, clusters: r.clusters.length, vecIndexed: r.vecIndexed, stats: r.stats }));
}
else console.log('usage: live [--stores a,b] [--per-store N] [--minutes N] [--force] [--dry] | hunt [--stores a,b] [--kinds shopify,woocommerce] [--max N] [--dry] | probe <url> | budget | match [--model id] [--embedder fake] [--rerank bgem3|fake] [--in out]');
