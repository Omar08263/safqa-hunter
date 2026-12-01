import { describe, expect, it } from 'vitest';
import { RobotsRules } from '../src/robots-rfc9309.ts';
import { parseRobots } from '../src/robots.ts';

const ok = (body: string, url: string) => new RobotsRules(body).isAllowed(url, 'SafqaBot');
describe('RFC 9309 matcher (Protego-checked on 73 real robots files)', () => {
  it('longest match wins, Allow wins ties, empty Disallow allows all', () => {
    const b = 'User-agent: *\nDisallow: /catalog/\nAllow: /catalog/product/view/\nDisallow: /catalog/product/view/*?\n';
    expect(ok(b, 'https://x.eg/catalog/foo')).toBe(false);
    expect(ok(b, 'https://x.eg/catalog/product/view/1')).toBe(true);
    expect(ok(b, 'https://x.eg/catalog/product/view/1?a=b')).toBe(false);
    expect(ok('User-agent: *\nDisallow:\n', 'https://x.eg/anything')).toBe(true);
    expect(ok('User-agent: *\nDisallow: /a\nAllow: /a\n', 'https://x.eg/a')).toBe(true);
  });
  it('a bare trailing ? counts and `*?` blocks every query URL (Crawlee missed this)', () => {
    const b = 'User-agent: *\nDisallow: /*?\nAllow: /*?p=\n';
    expect(ok(b, 'https://x.eg/shoes?')).toBe(false);
    expect(ok(b, 'https://x.eg/shoes?color=red')).toBe(false);
    expect(ok(b, 'https://x.eg/shoes?p=2')).toBe(true);
    expect(ok(b, 'https://x.eg/shoes')).toBe(true);
  });
  it('$ anchors; * wildcards; Arabic paths match as percent-escapes', () => {
    expect(ok('User-agent: *\nDisallow: /*.pdf$\n', 'https://x.eg/a.pdf')).toBe(false);
    expect(ok('User-agent: *\nDisallow: /*.pdf$\n', 'https://x.eg/a.pdf?x=1')).toBe(true);
    expect(ok('User-agent: *\nDisallow: /ar/عربة_التسوق\n', 'https://x.eg/ar/عربة_التسوق/1')).toBe(false);
    expect(ok('User-agent: *\nDisallow: /ar/%D8%B9\n', 'https://x.eg/ar/ع')).toBe(false);
  });
  it('a group naming SafqaBot beats *; another bot\'s Crawl-delay is not ours', () => {
    const b = 'User-agent: meta-externalads\nCrawl-delay: 10\nUser-agent: *\nDisallow: /private\n\nUser-agent: SafqaBot\nDisallow: /nope\n';
    expect(ok(b, 'https://x.eg/private')).toBe(true); // our own group exists → * rules do not apply
    expect(ok(b, 'https://x.eg/nope')).toBe(false);
    expect(parseRobots('https://x.eg/robots.txt', b).crawlDelaySec).toBe(0);
    expect(parseRobots('https://x.eg/robots.txt', 'User-agent: *\nCrawl-delay: 10\n').crawlDelaySec).toBe(10); // Raneen
  });
  it('stacked User-agent lines share one group; sitemaps are collected; comments ignored', () => {
    const b = 'User-agent: a\nUser-agent: safqabot # us\nDisallow: /x\nSitemap: https://x.eg/s.xml\n';
    const r = new RobotsRules(b);
    expect(r.isAllowed('https://x.eg/x', 'SafqaBot')).toBe(false); expect(r.sitemaps).toEqual(['https://x.eg/s.xml']);
  });
});
