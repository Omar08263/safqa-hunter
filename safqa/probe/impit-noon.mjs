// Noon Egypt storefront through WARP SOCKS via impit — EGP cards? (market must stay Egypt via the
// egypt-en storefront path regardless of egress IP). Writes the HTML sample for inspection.
import { Impit } from 'impit';
import { writeFileSync } from 'node:fs';

const port = process.argv[2] ?? '40000';
const impit = new Impit({ browser: 'chrome', proxyUrl: `socks5://127.0.0.1:${port}`, timeout: 30_000 });
const t0 = Date.now();
try {
  const res = await impit.fetch('https://www.noon.com/egypt-en/search/?q=iphone', {
    headers: { 'accept-language': 'en-US,en;q=0.9,ar;q=0.8' },
  });
  const text = await res.text();
  writeFileSync('probe-out/noon-impit.html', text);
  const count = (re) => (text.match(re) ?? []).length;
  console.log(`impit noon egypt-en via WARP: status=${res.status} bytes=${text.length} ms=${Date.now() - t0} cards=${count(/plp-product-box/g)} EGP=${count(/EGP/g)} AED=${count(/AED/g)} challenge=${count(/captcha|cf-chl|challenge-platform/gi)}`);
} catch (e) {
  console.log(`impit noon egypt-en via WARP: ERROR ${String(e).slice(0, 200)}`);
}
