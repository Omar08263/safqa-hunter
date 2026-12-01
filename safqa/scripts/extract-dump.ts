// Differential-test helper: our extractor's title/price/currency/availability per saved HTML file (see extruct-parity.py).
import { readdirSync, readFileSync } from 'node:fs';
import { extract } from '../src/extract/jsonld.ts';
const dir = process.argv[2]!;
const out: Record<string, unknown> = {};
for (const f of readdirSync(dir).filter((x) => x.endsWith('.html'))) {
  const { item } = extract(readFileSync(`${dir}/${f}`, 'utf8'), `https://${f.replace(/\d*\.html$/, '')}.example/p`);
  out[f] = item ? { title: item.title, price: item.price, currency: item.currency, inStock: item.inStock, brand: item.brand } : null;
}
console.log(JSON.stringify(out));
