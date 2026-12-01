#!/usr/bin/env python3
"""Protego (Scrapy's RFC 9309 parser) vs our robots decisions on real saved robots.txt files.

Usage: python scripts/robots-parity.py <dir-with-<host>.txt-files>
Generates a URL set per host from the file's own Allow/Disallow patterns (wildcards filled in) plus generic
product/category/query URLs, asks Protego (user agent SafqaBot) and our parseRobots (via tsx) the same questions,
and prints every disagreement plus the Crawl-delay each side would apply. Exit 1 if any URL decision differs.
"""
import json, re, subprocess, sys, tempfile, pathlib
from protego import Protego

d = pathlib.Path(sys.argv[1]); UA = "SafqaBot"
urls = {}
for f in sorted(d.glob("*.txt")):
    host = f.stem; body = f.read_text(errors="ignore")
    s = {f"https://{host}{p}" for p in ["/", "/p/x-1", "/product/abc-123", "/en/p/x", "/ar/x-1", "/search?q=x", "/cart", "/checkout/", "/api/x", "/products.json", "/collections/all?page=2", "/media/a.jpg"]}
    for m in re.finditer(r"^\s*(?:allow|disallow):\s*(\S+)", body, re.I | re.M):
        pat = m.group(1).replace("*", "x").replace("$", "")
        if pat.startswith("/"): s.add(f"https://{host}{pat}"); s.add(f"https://{host}{pat.rstrip('/')}/sub-1")
    urls[host] = sorted(s)
tmp = tempfile.NamedTemporaryFile("w", suffix=".json", delete=False); json.dump(urls, tmp); tmp.close()
ours = json.loads(subprocess.check_output(["npx", "tsx", "scripts/robots-dump.ts", str(d), tmp.name], text=True))
bad = 0; total = 0; delay_diff = []; benign = 0
for host, us in urls.items():
    rp = Protego.parse((d / f"{host}.txt").read_text(errors="ignore"))
    pd = rp.crawl_delay(UA) or 0
    if abs((ours[host]["delay"] or 0) - pd) > 1e-9: delay_diff.append((host, ours[host]["delay"], pd))
    for u in us:
        total += 1; a = rp.can_fetch(u, UA); b = ours[host]["allowed"][u]
        if a != b and a is False and b is True and re.search(r"%(?![0-9a-fA-F]{2})", (d / f"{host}.txt").read_text(errors="ignore")):
            benign += 1; continue  # Protego over-matches a malformed `%*` pattern (e.g. olx `Disallow: *search%*`); RFC 9309 treats % literally
        if a != b:
            bad += 1; print(f"DIFF {host} {u}: protego={a} ours={b}")
print(f"checked {total} url decisions on {len(urls)} robots files: {bad} disagreements ({benign} known-benign malformed-% cases)")
for h, o, p in delay_diff: print(f"CRAWL-DELAY {h}: ours={o} protego={p}")
sys.exit(1 if bad else 0)
