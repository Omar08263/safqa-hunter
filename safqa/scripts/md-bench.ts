import { readFileSync, readdirSync } from 'node:fs';
import { htmlToMarkdown } from 'mdream';
import { readabilityProposal } from '../src/extract/readability.ts';
import { extract } from '../src/extract/jsonld.ts';
const dir = process.argv[2]!;
for (const f of readdirSync(dir).filter((x) => x.endsWith('.html'))) {
  const html = readFileSync(`${dir}/${f}`, 'utf8'); if (!html.trim()) continue;
  const price = extract(html, 'https://x.example/p').item?.price;
  let t = performance.now(); const md = htmlToMarkdown(html, { origin: 'https://x.example' } as any); const tMd = performance.now() - t;
  t = performance.now(); const rp = readabilityProposal(html, 'https://x.example/p'); const tRd = performance.now() - t;
  const pstr = String(price); const has = md.replace(/[,٬]/g, '').includes(pstr);
  console.log(f.padEnd(20), 'html', (html.length / 1024).toFixed(0) + 'KB', 'md', (md.length / 1024).toFixed(1) + 'KB', 'mdMs', tMd.toFixed(0), 'priceInMd', has, '| readability ms', tRd.toFixed(0), 'cands', rp?.candidates.length ?? null);
}
