// RFC 9309 robots.txt matcher (group selection, longest-match, `*` and `$`, Allow wins ties, per-group
// Crawl-delay). Replaces Crawlee's RobotsTxtFile for decisions: a differential test against Protego (Scrapy's
// parser) on 73 real Egyptian-store robots files found Crawlee allowing `/x?` where `Disallow: /*?` forbids it
// and applying another bot's Crawl-delay to us (scripts/robots-parity.py keeps this honest).
interface Rule { allow: boolean; pattern: string; re: RegExp }
interface Group { agents: string[]; rules: Rule[]; delay: number | null }

const esc = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
function compile(pattern: string): RegExp { const end = pattern.endsWith('$'); const p = end ? pattern.slice(0, -1) : pattern; return new RegExp('^' + p.split('*').map(esc).join('.*') + (end ? '$' : '')); }
/** Percent-encoding normalisation: unreserved escapes decode, everything else upper-cases (RFC 9309 §2.2.2). */
function norm(s: string): string {
  const enc = s.replace(/[^\x00-\x7f]+/g, (m) => encodeURIComponent(m)); // non-ASCII (Arabic slugs) match as UTF-8 percent-escapes
  return enc.replace(/%[0-9a-f]{2}/gi, (m) => { const c = String.fromCharCode(parseInt(m.slice(1), 16)); return /[A-Za-z0-9\-._~]/.test(c) ? c : m.toUpperCase(); });
}
/** Path+query exactly as written (a bare trailing `?` counts — `new URL().search` would drop it). */
function pathOf(url: string): string | null { const m = /^[a-z][a-z0-9+.-]*:\/\/[^/?#]*([^#]*)/i.exec(url); if (!m) return null; const p = m[1]!; return p.startsWith('/') ? p : '/' + p; }

export class RobotsRules {
  private groups: Group[] = [];
  sitemaps: string[] = [];
  constructor(body: string) {
    let cur: Group | null = null; let lastWasAgent = false;
    for (const raw of body.split(/\r?\n/)) {
      const line = raw.replace(/#.*$/, '').trim(); const i = line.indexOf(':'); if (i < 0) continue;
      const key = line.slice(0, i).trim().toLowerCase(); const val = line.slice(i + 1).trim();
      if (key === 'sitemap') { if (val) this.sitemaps.push(val); continue; }
      if (key === 'user-agent') { if (!cur || !lastWasAgent) { cur = { agents: [], rules: [], delay: null }; this.groups.push(cur); } cur.agents.push(val.toLowerCase()); lastWasAgent = true; continue; }
      lastWasAgent = false;
      if (!cur) continue;
      if (key === 'allow' || key === 'disallow') { if (val === '') continue; /* empty Disallow = allow all; empty Allow = no-op */ const pattern = norm(val); cur.rules.push({ allow: key === 'allow', pattern, re: compile(pattern) }); }
      else if (key === 'crawl-delay') { const n = Number(val); if (Number.isFinite(n) && n >= 0) cur.delay = n; }
    }
  }
  /** Groups for this product token; the `*` groups only when no specific group names us. */
  private pick(token: string): Group[] {
    const t = token.toLowerCase();
    const specific = this.groups.filter((g) => g.agents.some((a) => a !== '*' && a && t.startsWith(a)));
    return specific.length ? specific : this.groups.filter((g) => g.agents.includes('*'));
  }
  isAllowed(url: string, token: string): boolean {
    const raw = pathOf(url); if (raw === null) return true; const path = norm(raw);
    let best: Rule | null = null;
    for (const g of this.pick(token)) for (const r of g.rules) {
      if (!r.re.test(path)) continue;
      if (!best || r.pattern.length > best.pattern.length || (r.pattern.length === best.pattern.length && r.allow && !best.allow)) best = r;
    }
    return best ? best.allow : true;
  }
  crawlDelay(token: string): number { return this.pick(token).reduce((m, g) => Math.max(m, g.delay ?? 0), 0); }
}
