# Exploratory sanity check for the flip-strategy assessment (2026-12-06).
# Read-only on the frozen export in ../exitreview/data. Not a simulation of the strategy.
# Per closed position since 2026-09-26 (no rebalance legs): fee income and price/IL residual
# as % of capital, per day of capital, by population; entry vs exit price from own poller ticks.
import json, gzip, csv, statistics as st, sys, math
from collections import defaultdict

D = "/private/tmp/claude-501/-Users-Angga-Repos-meridian/761265a4-8137-446b-83fe-2f68da13e683/scratchpad/exitreview/data/"
perf = json.load(open(D + "perf.json"))
perf = perf["performance"] if isinstance(perf, dict) else perf

pos = {}
for l in gzip.open(D + "positions.jsonl.gz", "rt"):
    try:
        o = json.loads(l)
    except Exception:
        continue
    pos[o["position_address"]] = o

recs = []
for r in perf:
    if r.get("recorded_at", "") < "2026-09-26": continue
    if r.get("rebalance_leg"): continue
    cap = r.get("amount_sol"); mh = r.get("minutes_held"); fee = r.get("fees_sol_true"); g = r.get("pnl_sol")
    if not cap or cap <= 0 or mh is None or mh < 10 or fee is None or g is None: continue
    recs.append(r)
want = {r["position"] for r in recs}

# first / last tick (active bin, pnl) per position
first, last = {}, {}
with gzip.open(D + "ticks_poller.csv.gz", "rt") as f:
    for row in csv.reader(f):
        p = row[0]
        if p not in want: continue
        try:
            ts = float(row[1]); b = int(row[2])
        except Exception:
            continue
        if p not in first: first[p] = (ts, b)
        last[p] = (ts, b)

def owner(r):
    if r.get("owner"): return "operator" if r["owner"] == "operator" else "bot"
    return "operator" if r.get("adopted") else "bot"

def shape(r):
    o = owner(r)
    if o == "bot":
        return "bot two-sided (straddled)" if (r.get("straddle_count") or 0) > 0 else "bot SOL ladder"
    # operator: two-sided if range extends >= 5 bins above the first observed bin
    br = r.get("bin_range") or {}
    fb = first.get(r["position"], (None, None))[1]
    if fb is None or br.get("max") is None: return "operator (range unknown)"
    return "operator two-sided" if br["max"] - fb >= 5 else "operator one-sided"

rows = []
for r in recs:
    cap = r["amount_sol"]; days = r["minutes_held"] / 1440
    fee = r["fees_sol_true"]; gross = r["pnl_sol"]
    price = gross - fee
    br = r.get("bin_range") or {}
    width = (br.get("max") - br.get("min") + 1) if br.get("max") is not None and br.get("min") is not None else r.get("range_width_bins")
    bs = r.get("bin_step")
    fp, lp = first.get(r["position"]), last.get(r["position"])
    lower = None
    if fp and lp and bs:
        lower = lp[1] < fp[1]
    rows.append(dict(o=owner(r), s=shape(r), cap=cap, days=days, fee=fee, price=price, gross=gross,
                     net=r.get("pnl_sol_net"), width=width, bs=bs, lower=lower,
                     held=r.get("was_held"), t=r["recorded_at"], name=r.get("pool_name")))

def summ(label, xs):
    if not xs: return
    n = len(xs); capdays = sum(x["cap"] * x["days"] for x in xs)
    F = sum(x["fee"] for x in xs); P = sum(x["price"] for x in xs); G = sum(x["gross"] for x in xs)
    Nn = sum(x["net"] for x in xs if x["net"] is not None)
    feepct = [100 * x["fee"] / x["cap"] for x in xs]
    feeday = [100 * x["fee"] / x["cap"] / x["days"] for x in xs]
    lw = [x["lower"] for x in xs if x["lower"] is not None]
    hold = st.median([x["days"] * 24 for x in xs])
    print(f"| {label} | {n} | {hold:.1f} | {st.median([x['cap'] for x in xs]):.2f} | {F:+.2f} | {P:+.2f} | "
          f"{(-P / F * 100 if F > 0 else float('nan')):.0f}% | {G:+.2f} | {Nn:+.2f} | {st.median(feepct):.1f}% | "
          f"{100 * F / capdays:.1f}% | {st.median(feeday):.1f}% | {(100 * sum(lw) / len(lw)) if lw else float('nan'):.0f}% ({len(lw)}) |")

hdr = "| group | n | median hold h | median cap ◎ | Σ fees ◎ | Σ price/IL ◎ | price loss ÷ fees | Σ gross ◎ | Σ net ◎ | median fees % cap | fees %/day (Σfees ÷ Σcap·days) | median fees %/day | exit bin below entry bin (n) |"
sep = "|" + "---|" * 13
print("### A. by population (closes 2026-09-26 → 2026-12-06, no rebalance legs, held ≥ 10 min)\n")
print(hdr); print(sep)
for lab in ["bot SOL ladder", "bot two-sided (straddled)", "operator one-sided", "operator two-sided", "operator (range unknown)"]:
    summ(lab, [x for x in rows if x["s"] == lab])
summ("all", rows)

print("\n### B. by hold time (all owners)\n")
print(hdr); print(sep)
for lo, hi, lab in [(0, 1, "< 1 h"), (1, 6, "1–6 h"), (6, 24, "6–24 h"), (24, 1e9, "≥ 24 h")]:
    summ(lab, [x for x in rows if lo <= x["days"] * 24 < hi])

print("\n### C. range width in % of price (bin_step, bins), all owners\n")
def wpct(x):
    if not x["width"] or not x["bs"]: return None
    return ((1 + x["bs"] / 1e4) ** x["width"] - 1) * 100
print(hdr); print(sep)
for lo, hi, lab in [(0, 60, "< 60 % wide"), (60, 90, "60–90 % wide"), (90, 1e9, "≥ 90 % wide")]:
    summ(lab, [x for x in rows if wpct(x) is not None and lo <= wpct(x) < hi])

print("\n### D. operator two-sided, held ≥ 6 h (closest to the described holds)\n")
print(hdr); print(sep)
summ("operator two-sided ≥ 6 h", [x for x in rows if x["s"] == "operator two-sided" and x["days"] * 24 >= 6])
summ("operator two-sided ≥ 6 h, discovery (≤ 11-08)", [x for x in rows if x["s"] == "operator two-sided" and x["days"] * 24 >= 6 and x["t"] < "2026-11-09"])
summ("operator two-sided ≥ 6 h, holdout (≥ 11-09)", [x for x in rows if x["s"] == "operator two-sided" and x["days"] * 24 >= 6 and x["t"] >= "2026-11-09"])

# bin-step distribution & widths
from collections import Counter
print("\nbin_step counts:", Counter(x["bs"] for x in rows).most_common(6))
ws = [wpct(x) for x in rows if wpct(x) is not None]
print("width % median / p10 / p90:", round(st.median(ws)), round(sorted(ws)[len(ws)//10]), round(sorted(ws)[9*len(ws)//10]))
print("positions with ticks for entry/exit bin:", sum(1 for x in rows if x["lower"] is not None), "of", len(rows))
