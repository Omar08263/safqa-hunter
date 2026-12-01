// Differential-test helper: prints our robots decisions as JSON for the same (file, url) set Protego sees.
// Usage: tsx scripts/robots-dump.ts <dir-with-robots-txt-files> > ours.json   (see scripts/robots-parity.py)
import { readdirSync, readFileSync } from 'node:fs';
import { parseRobots } from '../src/robots.ts';
const dir = process.argv[2]!;
const out: Record<string, { delay: number; sitemaps: string[]; allowed: Record<string, boolean> }> = {};
for (const f of readdirSync(dir).filter((x) => x.endsWith('.txt'))) {
  const host = f.replace(/\.txt$/, ''); const body = readFileSync(`${dir}/${f}`, 'utf8');
  const base = `https://${host}`;
  const r = parseRobots(`${base}/robots.txt`, body);
  const urls = new Set<string>(JSON.parse(readFileSync(process.argv[3] ?? '/dev/null', 'utf8') || '{}')[host] ?? []);
  out[host] = { delay: r.crawlDelaySec, sitemaps: r.sitemaps, allowed: Object.fromEntries([...urls].map((u) => [u, r.allowed(u)])) };
}
console.log(JSON.stringify(out));
