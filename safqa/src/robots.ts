// robots.txt decisions by our RFC 9309 matcher (src/robots-rfc9309.ts, Protego-checked), fetched with our honest UA. Missing robots = allowed;
// a robots.txt that answers 401/403 = the site refuses crawlers, so we stop.
import { RobotsRules } from './robots-rfc9309.ts';
import { UA_TOKEN } from './config.ts';
import { politeFetch, setHostDelay } from './http.ts';

export interface Robots { allowed: (url: string) => boolean; sitemaps: string[]; refused: boolean }
export async function loadRobots(base: string): Promise<Robots> {
  const url = new URL('/robots.txt', base).toString();
  let body = ''; let status = 0;
  try { const r = await politeFetch(url, { accept: 'text/plain,*/*', timeoutMs: 30_000 }); status = r.status; body = r.status === 200 ? await r.text() : ''; } catch { /* unreachable = no rules */ }
  if (status === 401 || status === 403) return { allowed: () => false, sitemaps: [], refused: true };
  const r = parseRobots(url, body);
  if (r.crawlDelaySec) setHostDelay(new URL(base).host, r.crawlDelaySec * 1000);
  return { allowed: r.allowed, sitemaps: r.sitemaps, refused: false };
}
/** Pure parse step (no network): exported so the Protego parity script can run the same code on saved robots files. */
export function parseRobots(_url: string, body: string): { allowed: (u: string) => boolean; sitemaps: string[]; crawlDelaySec: number } {
  const rules = new RobotsRules(body);
  return { allowed: (u) => rules.isAllowed(u, UA_TOKEN), sitemaps: rules.sitemaps, crawlDelaySec: rules.crawlDelay(UA_TOKEN) };
}
