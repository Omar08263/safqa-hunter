// ⚡ Live-deal push (2026-12-09): hunter-observed deals → POST /api/v5/hunter/live-deals on the main Worker, which
// re-checks them (price sanity + the same evidence rules as its own detector) and fans them out over WebSockets.
// Used by the live lane (src/live.ts) and by the Turso source-side drop detector (src/turso.ts), so shard-store
// drops (noon/amazon/azzam/wayup — never seen by the main Worker's saveOffers) reach the live feed too.
import { API, TOKEN } from './config.ts';

export interface LivePushDeal {
  url: string; title: string; image?: string | null; price: number; prev?: number | null; med30?: number | null; low?: number | null;
  points?: number; inStock?: boolean; at?: string; id?: string | null; cat?: string | null;
}
let queue: LivePushDeal[] = [];
export const livePushEnabled = () => process.env.SAFQA_LIVE_PUSH !== '0' && Boolean(TOKEN);
export function noteLivePush(d: LivePushDeal) { if (livePushEnabled() && queue.length < 200) queue.push(d); }
export const livePushPending = () => queue.length;

/** POST everything queued, 20 per request. Never throws; returns how many the Worker published. */
export async function flushLivePush(api: string = API, token: string = TOKEN): Promise<{ sent: number; added: number; errors: number }> {
  const out = { sent: 0, added: 0, errors: 0 };
  if (!token) { queue = []; return out; }
  while (queue.length) {
    const deals = queue.splice(0, 20);
    try {
      const r = await fetch(`${api}/api/v5/hunter/live-deals`, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ deals }), signal: AbortSignal.timeout(15_000) });
      if (!r.ok) { out.errors++; continue; }
      const j = (await r.json()) as { added?: number };
      out.sent += deals.length; out.added += Number(j.added ?? 0);
    } catch { out.errors++; }
  }
  return out;
}
