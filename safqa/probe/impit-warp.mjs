// Desktop /s through WARP SOCKS via impit (real TLS fingerprint) — does fingerprint+WARP pass
// where plain curl /s gets 503? Writes the HTML sample for parser comparison.
import { Impit } from 'impit';
import { writeFileSync } from 'node:fs';

const port = process.argv[2] ?? '40000';
const impit = new Impit({ browser: 'chrome', proxyUrl: `socks5://127.0.0.1:${port}`, timeout: 30_000 });
const t0 = Date.now();
try {
  const res = await impit.fetch('https://www.amazon.eg/s?k=iphone', {
    headers: { 'accept-language': 'en-US,en;q=0.9,ar;q=0.8' },
  });
  const text = await res.text();
  writeFileSync('probe-out/desktop-impit.html', text);
  const count = (re) => (text.match(re) ?? []).length;
  console.log(`impit desktop /s via WARP: status=${res.status} bytes=${text.length} ms=${Date.now() - t0} cards=${count(/s-search-result/g)} priceWhole=${count(/a-price-whole/g)} EGP=${count(/EGP/g)} captcha=${count(/captcha|Robot Check|Enter the characters/gi)}`);
} catch (e) {
  console.log(`impit desktop /s via WARP: ERROR ${String(e).slice(0, 200)}`);
}
