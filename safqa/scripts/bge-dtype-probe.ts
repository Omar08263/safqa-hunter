// Which BGE-M3 ONNX variant keeps quality on our 698 labeled pairs? Usage: tsx scripts/bge-dtype-probe.ts fp32 int8 ...
import { readFileSync } from 'node:fs';
import { cosine } from '../src/match/matcher.ts';
const { pipeline, env } = await import('@huggingface/transformers');
env.cacheDir = process.env.SAFQA_MODEL_CACHE ?? '.model-cache';
const labeled = readFileSync(new URL('../data/pairs.jsonl', import.meta.url), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const texts = [...new Set(labeled.flatMap((p: any) => [p.a.title, p.b.title]))];
for (const dtype of process.argv.slice(2)) {
  try {
    const t0 = Date.now();
    const ex = await pipeline('feature-extraction', 'Xenova/bge-m3', { dtype: dtype as any });
    const vecs: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += 16) { const t = await ex(texts.slice(i, i + 16), { pooling: 'cls', normalize: true }); const [n, d] = t.dims as [number, number]; for (let r = 0; r < n; r++) vecs.push(new Float32Array(t.data.slice(r * d, (r + 1) * d) as Float32Array)); }
    const v = new Map(texts.map((t, i) => [t, vecs[i]!])); const same: number[] = [], diff: number[] = [];
    for (const p of labeled) (p.label === 'same' ? same : diff).push(cosine(v.get(p.a.title)!, v.get(p.b.title)!));
    const mean = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
    let best = { t: 0, acc: 0 }; for (let t = 0.2; t <= 0.95; t += 0.01) { const acc = (same.filter((s) => s >= t).length + diff.filter((s) => s < t).length) / labeled.length; if (acc > best.acc) best = { t, acc }; }
    const at = (t: number) => ({ t, tp: same.filter((x) => x >= t).length, fp: diff.filter((x) => x >= t).length }); const lo = (t: number) => ({ t, sameBelow: same.filter((x) => x < t).length, diffBelow: diff.filter((x) => x < t).length });
    console.log(JSON.stringify({ dtype, hi: [0.75, 0.8, 0.85, 0.9].map(at), lo: [0.5, 0.55, 0.6, 0.65].map(lo), nSame: same.length, nDiff: diff.length }));
    console.log(JSON.stringify({ dtype, sameMean: +mean(same).toFixed(3), diffMean: +mean(diff).toFixed(3), bestT: +best.t.toFixed(2), acc: +best.acc.toFixed(3), ms: Date.now() - t0, msPerTitle: +((Date.now() - t0) / texts.length).toFixed(1) }));
  } catch (e) { console.log(JSON.stringify({ dtype, error: String(e).slice(0, 160) })); }
}
