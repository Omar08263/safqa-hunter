#!/usr/bin/env python3
"""Probabilistic cross-store record linkage with Splink (Fellegi–Sunter, DuckDB backend, no GPU, no network).

Role in the matching pipeline (cheapest-first):  1) GTIN / MPN / rare model code (exact)  →  2) Splink here
(probabilistic, explainable weights, trains unsupervised by EM)  →  3) e5-small cosine  →  4) BGE-M3 on grey pairs.
Splink is the *candidate generator + calibrated scorer* for the long tail with no GTIN (our real data has ~0 GTINs).

Usage:
  python scripts/splink_link.py --in out                  # reads out/<store>.jsonl, writes out/splink-pairs.jsonl
  python scripts/splink_link.py --eval data/pairs.jsonl   # trains + scores the 698 labeled pairs, prints P/R by threshold
"""
import argparse, json, re, sys, pathlib
import pandas as pd
import splink.comparison_library as cl
from splink import DuckDBAPI, Linker, SettingsCreator, block_on

CODE = re.compile(r"\b(?=[A-Z0-9-]*[A-Z])(?=[A-Z0-9-]*\d)[A-Z0-9][A-Z0-9-]{3,}\b")
GENERIC = re.compile(r"^(\d+(GB|TB|MB|HZ|W|MM|CM|KG|L|INCH)|HDR\d*|\d+K)$", re.I)
AR_DIGITS = str.maketrans("٠١٢٣٤٥٦٧٨٩", "0123456789")

def norm_title(t: str) -> str:
    t = (t or "").translate(AR_DIGITS).lower()
    return re.sub(r"[^\w\u0600-\u06ff]+", " ", t).strip()

def model_codes(title: str, mpn):
    out = []
    if mpn: out.append(re.sub(r"[^A-Z0-9]", "", str(mpn).upper()))
    out += [re.sub(r"[^A-Z0-9]", "", c) for c in CODE.findall((title or "").translate(AR_DIGITS).upper()) if not GENERIC.match(c)]
    seen = []
    for c in out:
        if len(c) >= 4 and c not in seen: seen.append(c)
        for part in re.split(r"[-.]", c):  # ZJM01.A0BK → also ZJM01 / A0BK are split by CODE already; keep whole + parts >=4
            pass
    return seen[:4]

def frame(rows):
    df = pd.DataFrame(rows)
    df["unique_id"] = df["url"]
    df["title_n"] = df["title"].map(norm_title)
    df["brand_n"] = df["brand"].fillna("").str.lower().str.replace(r"[^\w\u0600-\u06ff]+", "", regex=True).replace("", None)
    df["codes"] = [model_codes(t, m) for t, m in zip(df["title"], df.get("mpn", [None] * len(df)))]
    df["code1"] = df["codes"].map(lambda c: c[0] if c else None)
    df["code2"] = df["codes"].map(lambda c: c[1] if len(c) > 1 else None)
    df["gtin"] = df.get("gtin", None)
    df["price"] = pd.to_numeric(df.get("price"), errors="coerce")
    return df[["unique_id", "store", "title_n", "brand_n", "codes", "code1", "code2", "gtin", "price"]]

def link(df: pd.DataFrame):
    settings = SettingsCreator(
        link_type="dedupe_only",  # one combined frame; same-store pairs are dropped after scoring
        retain_intermediate_calculation_columns=False,
        blocking_rules_to_generate_predictions=[block_on("gtin"), block_on("code1"), "l.code1 = r.code2", "l.code2 = r.code1", block_on("brand_n", "substr(title_n, 1, 6)")],
        comparisons=[
            cl.ExactMatch("gtin").configure(term_frequency_adjustments=False),
            cl.ArrayIntersectAtSizes("codes", [2, 1]),
            cl.ExactMatch("brand_n"),
            cl.JaroWinklerAtThresholds("title_n", [0.95, 0.88, 0.8]),
            cl.CustomComparison(output_column_name="price", comparison_levels=[
                {"sql_condition": "price_l IS NULL OR price_r IS NULL", "label_for_charts": "null", "is_null_level": True},
                {"sql_condition": "abs(price_l - price_r) / greatest(price_l, price_r) <= 0.05", "label_for_charts": "within 5%"},
                {"sql_condition": "abs(price_l - price_r) / greatest(price_l, price_r) <= 0.25", "label_for_charts": "within 25%"},
                {"sql_condition": "ELSE", "label_for_charts": "far"}]),
        ],
    )
    db_api = DuckDBAPI()
    linker = Linker(db_api.register(df), settings)
    linker.training.estimate_probability_two_random_records_match([block_on("code1")], recall=0.7)
    linker.training.estimate_u_using_random_sampling(max_pairs=2e6)
    for br in (block_on("code1"), block_on("brand_n")):
        try: linker.training.estimate_parameters_using_expectation_maximisation(br)
        except Exception as e: print("EM skipped:", br, str(e)[:100], file=sys.stderr)
    pred = linker.inference.predict(threshold_match_probability=0.01).as_pandas_dataframe()
    store = df.set_index("unique_id")["store"]
    pred = pred[pred["unique_id_l"].map(store) != pred["unique_id_r"].map(store)]  # cross-store only
    return pred[["unique_id_l", "unique_id_r", "match_probability"]].sort_values("match_probability", ascending=False)

def main():
    ap = argparse.ArgumentParser(); ap.add_argument("--in", dest="indir"); ap.add_argument("--eval"); a = ap.parse_args()
    if a.eval:
        gold = [json.loads(l) for l in open(a.eval)]
        recs = {}
        for g in gold:
            for side in ("a", "b"): r = g[side]; recs[r["url"]] = {**r, "price": r.get("price")}
        pred = link(frame(list(recs.values())))
        pm = {tuple(sorted((r.unique_id_l, r.unique_id_r))): r.match_probability for r in pred.itertuples()}
        print(f"records={len(recs)} candidate pairs={len(pred)}")
        for t in (0.5, 0.8, 0.9, 0.95, 0.99):
            tp = fp = fn = 0
            for g in gold:
                p = pm.get(tuple(sorted((g["a"]["url"], g["b"]["url"]))), 0) >= t
                if g["label"] == "same": tp += p; fn += (not p)
                else: fp += p
            print(f"threshold {t}: P={tp / max(tp + fp, 1):.3f} R={tp / max(tp + fn, 1):.3f} (tp={tp} fp={fp} fn={fn})")
        return
    d = pathlib.Path(a.indir or "out"); rows = []
    for f in sorted(d.glob("*.jsonl")):
        if f.name in ("matches.jsonl", "splink-pairs.jsonl"): continue
        for l in open(f):
            try: r = json.loads(l)
            except Exception: continue
            if r.get("title") and r.get("url"): r["store"] = f.stem; rows.append(r)
    if len(rows) < 2: print("nothing to link"); return
    pred = link(frame(rows))
    pred.to_json(d / "splink-pairs.jsonl", orient="records", lines=True)
    print(f"{len(rows)} records → {len(pred)} candidate cross-store pairs → {d/'splink-pairs.jsonl'}")

if __name__ == "__main__": main()
