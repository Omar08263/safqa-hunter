// Merchant-published agent interfaces (UCP = Universal Commerce Protocol, ucp.dev). A store that advertises
// /.well-known/ucp has told agents which catalog/checkout services it offers (Shopify stores: MCP at
// /api/ucp/mcp). We use that as a SIGNAL only — one polite, robots-checked GET per store per day:
//   • ucp.catalog tells us a store is agent-ready (priority for future live price checks);
//   • we do NOT page a store's catalog through its UCP/MCP endpoint: Shopify's Catalog terms forbid bulk harvesting,
//     a standing product index and caching price/availability beyond 10 minutes. Safqa's index is built from the
//     public sitemap/JSON-LD/products.json channels (which are not under those terms) instead.
import { politeFetch } from './http.ts';
import type { State } from './state.ts';

export interface UcpInfo { advertised: boolean; version?: string; mcp?: string; rest?: string; capabilities: string[]; catalog: boolean; checkedAt: string }
const DAY = 86_400_000;

/** Pure parser over a profile document (tolerant: unknown shapes → advertised:false). */
export function parseUcpProfile(doc: unknown, now = new Date()): UcpInfo {
  const none: UcpInfo = { advertised: false, capabilities: [], catalog: false, checkedAt: now.toISOString() };
  const ucp = (doc as { ucp?: Record<string, unknown> } | null)?.ucp;
  if (!ucp || typeof ucp !== 'object') return none;
  const caps = Object.keys((ucp.capabilities as Record<string, unknown> | undefined) ?? {});
  let mcp: string | undefined, rest: string | undefined;
  for (const entries of Object.values((ucp.services as Record<string, unknown> | undefined) ?? {})) {
    for (const e of Array.isArray(entries) ? entries : []) {
      const t = (e as { transport?: string; endpoint?: string });
      if (t.transport === 'mcp' && t.endpoint && !mcp) mcp = t.endpoint;
      if (t.transport === 'rest' && t.endpoint && !rest) rest = t.endpoint;
    }
  }
  return { advertised: true, version: typeof ucp.version === 'string' ? ucp.version : undefined, mcp, rest, capabilities: caps, catalog: caps.some((c) => /catalog/.test(c)) || Boolean(mcp || rest), checkedAt: now.toISOString() };
}

/** Cached per store for 24 h in the hunter state (an advertised profile or its absence both count as an answer). */
export async function discoverUcp(base: string, robots: { allowed: (u: string) => boolean }, st: State, store: string, fetcher: typeof politeFetch = politeFetch): Promise<UcpInfo | undefined> {
  const cached = (st.ucp ??= {})[store];
  if (cached && Date.now() - cached.at < DAY) return cached.info;
  const url = new URL('/.well-known/ucp', base).toString();
  if (!robots.allowed(url)) return undefined;
  try {
    const r = await fetcher(url, { accept: 'application/json', timeoutMs: 15_000 });
    const info = r.status === 200 && /json/i.test(r.headers.get('content-type') ?? '') ? parseUcpProfile(await r.text().then((t) => JSON.parse(t) as unknown).catch(() => null)) : parseUcpProfile(null);
    st.ucp[store] = { at: Date.now(), info };
    return info;
  } catch { return undefined; } // discovery must never break a hunt
}
