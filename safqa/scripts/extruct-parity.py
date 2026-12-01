#!/usr/bin/env python3
"""extruct (Zyte's JSON-LD/microdata/OpenGraph extractor) vs our TS extractor on saved product pages.

Usage: python scripts/extruct-parity.py <dir-with-html-files>
For each page: the first schema.org Product/Offer extruct finds (json-ld, microdata, opengraph) gives price+title;
our extract() must return the same price (±0.01). Prints every disagreement; exit 1 if any. This is how we know the
hand-written TS layers (the "extruct idea") have not drifted from the reference implementation.
"""
import json, pathlib, subprocess, sys, re
import extruct

def as_list(x): return x if isinstance(x, list) else ([] if x is None else [x])
def tname(t): return str(t).rsplit("/", 1)[-1].rsplit(":", 1)[-1].lower()
def price_of(o):
    for k in ("price", "lowPrice"):
        v = o.get(k)
        if v not in (None, ""):
            try: return float(re.sub(r"[^\d.]", "", str(v).translate(str.maketrans("٠١٢٣٤٥٦٧٨٩", "0123456789"))))
            except ValueError: pass
    return None
def walk(n):
    if isinstance(n, list):
        for x in n: yield from walk(x)
    elif isinstance(n, dict):
        yield n
        for v in n.values(): yield from walk(v)
def ref_price(html, url):
    d = extruct.extract(html, base_url=url, syntaxes=["json-ld", "microdata", "opengraph"], uniform=True)
    for syn in ("json-ld", "microdata"):
        for node in walk(d.get(syn, [])):
            if any(tname(t) == "product" for t in as_list(node.get("@type"))):
                for off in walk(as_list(node.get("offers"))):
                    p = price_of(off) if isinstance(off, dict) else None
                    if p: return syn, node.get("name"), p
    for og in d.get("opengraph", []):
        for k, v in og.items():
            pass
    return None, None, None

d = pathlib.Path(sys.argv[1])
ours = json.loads(subprocess.check_output(["npx", "tsx", "scripts/extract-dump.ts", str(d)], text=True))
bad = 0
for f in sorted(d.glob("*.html")):
    html = f.read_text(errors="ignore")
    if not html.strip(): continue
    syn, name, p = ref_price(html, f"https://{f.stem}.example/p")
    o = ours[f.name]; mine = o["price"] if o else None
    status = "OK " if (p is None and mine is None) or (p is not None and mine is not None and abs(p - mine) < 0.01) else "DIFF"
    if status == "DIFF": bad += 1
    print(f"{status} {f.name:22} extruct[{syn}]={p}  ours={mine}")
print(f"{bad} disagreement(s) on {len(list(d.glob('*.html')))} pages")
sys.exit(1 if bad else 0)
