// Fifth healing layer (proposal-only): when JSON-LD, microdata, OpenGraph and the price-class
// candidates all come up empty, Mozilla Readability extracts the page's main text and we mine
// it for price-like lines. It only ever PROPOSES candidates to the existing heal step —
// the deterministic gates (plausibleEgp + Zod) still decide what is sent.
import { Readability } from '@mozilla/readability';
import { htmlToMarkdown } from 'mdream';
import { parseHTML } from 'linkedom';
import { parsePrice } from '../text.ts';

export interface ReadabilityProposal { title: string; candidates: { cls: string; text: string }[] }

const PRICE_LINE = /(?:EGP|ج\.?م|جنيه|LE)\s*[\d٠-٩][\d٠-٩,٬.٫]*|[\d٠-٩][\d٠-٩,٬.٫]*\s*(?:EGP|ج\.?م|جنيه|LE)/g;

export function readabilityProposal(html: string, url: string): ReadabilityProposal | null {
  try {
    const { document } = parseHTML(html);
    // linkedom documents lack a few DOM bits Readability touches; it degrades gracefully.
    const article = new Readability(document as never, { charThreshold: 100 }).parse();
    const text = (article?.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text) return null;
    const candidates: { cls: string; text: string }[] = [];
    for (const m of text.matchAll(PRICE_LINE)) {
      const t = m[0].trim();
      if (parsePrice(t) != null) candidates.push({ cls: 'readability', text: t });
      if (candidates.length >= 10) break;
    }
    return { title: (article?.title ?? '').trim(), candidates };
  } catch {
    return null; // proposal layer must never break a crawl
  }
}

/** Fifth layer, cheap half: mdream (MIT, zero-dep, LLM-oriented HTML→Markdown) turns a 0.2–1.4 MB page into 4–44 KB of
 *  markdown in 1–5 ms; price-like lines are mined from that. Measured on 9 real Egyptian product pages
 *  (scripts/md-bench.ts): the price was present in the markdown 9/9, and Readability found candidates on only 5/9
 *  at 12–121 ms each. Like Readability it only PROPOSES candidates; heal + plausibleEgp + Zod still decide. */
export function markdownProposal(html: string, url: string): (ReadabilityProposal & { markdown: string }) | null {
  try {
    const markdown = htmlToMarkdown(html, { origin: new URL(url).origin } as never);
    if (!markdown) return null;
    const title = /^#\s+(.+)$/m.exec(markdown)?.[1]?.trim() ?? '';
    const candidates: { cls: string; text: string }[] = [];
    const seen = new Set<number>();
    for (const m of markdown.matchAll(PRICE_LINE)) {
      const t = m[0].trim(); const v = parsePrice(t);
      if (v == null || seen.has(v)) continue;
      seen.add(v); candidates.push({ cls: 'markdown', text: t });
      if (candidates.length >= 10) break;
    }
    return { title, candidates, markdown };
  } catch {
    return null; // proposal layer must never break a crawl
  }
}
