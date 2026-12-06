"""Analysis B — summarise the variant grid from results.json (discovery / holdout, bot / operator)."""
import json, random, collections, sys, datetime
B = '/private/tmp/claude-501/-Users-Angga-Repos-meridian/761265a4-8137-446b-83fe-2f68da13e683/scratchpad/exitreview/b/'
R = json.load(open(B + 'results.json'))
U = [u for u in R['units'] if u['base']['repro'] and not u['preHold']]
UH = [u for u in R['units'] if u['base']['repro'] and u['preHold']]
TIE = 0.0001
RULES = collections.OrderedDict([
    ('stop', [v for v in R['variants'] if v.startswith('SL_')]),
    ('trailing', [v for v in R['variants'] if v.startswith('TR')]),
    ('oor_below', [v for v in R['variants'] if v.startswith('OORB_')]),
    ('grace', [v for v in R['variants'] if v.startswith('G')]),
    ('tp', [v for v in R['variants'] if v.startswith('TP_')]),
])

def boot(xs, n=2000, seed=7):
    if not xs: return (0, 0)
    rnd = random.Random(seed); s = []
    for _ in range(n):
        s.append(sum(xs[rnd.randrange(len(xs))] for _ in range(len(xs))))
    s.sort(); return (s[int(0.05 * n)], s[int(0.95 * n)])

def stats(units, vid):
    us = sorted(units, key=lambda u: u['close_ms'])
    d = [u['v'][vid]['delta'] for u in us]
    aff = [(u, x) for u, x in zip(us, d) if abs(x) > TIE]
    S = sum(d)
    better = sum(1 for _, x in aff if x > 0); worse = sum(1 for _, x in aff if x < 0)
    if aff:
        big = max(aff, key=lambda t: abs(t[1]))
        wo = S - big[1]; bigname = f"{big[0]['pair']} {big[1]:+.3f}"
    else:
        wo = S; bigname = '-'
    half = len(us) // 2
    h1 = sum(d[:half]); h2 = sum(d[half:])
    lo, hi = boot(d)
    kinds = collections.Counter(u['v'][vid]['kind'] for u, _ in aff)
    ext = sum(1 for u in us if u['v'][vid]['kind'] in ('ext', 'ext_censored'))
    cens = sum(1 for u in us if u['v'][vid]['kind'].startswith('censored') or u['v'][vid]['kind'] == 'ext_censored')
    return dict(n=len(us), aff=len(aff), S=S, better=better, worse=worse, wo=wo, big=bigname, h1=h1, h2=h2, lo=lo, hi=hi, ext=ext, cens=cens, kinds=dict(kinds))

def seg(owner, period):
    return [u for u in U if (owner == 'all' or u['owner'] == owner) and u['period'] == period]

out = {}
lines = ['# Analysis B — variant tables', '',
         f"Units simulated {len(R['units'])}; baseline reproduced (used) {len(U)}. Δ = variant − live setting, SOL, gross at the exit reading minus modelled exit cost. "
         "'ext' = Δ uses the post-close extension (passive bin model on the pool's continuing bin path, fees after the close = 0) — an ESTIMATE; 'cens' = variant still open where the path ends (marked there / at the close).", '']
for owner in ['bot', 'operator', 'all']:
    for period in ['discovery', 'holdout']:
        us = seg(owner, period)
        lines.append(f"## {owner} — {period} (n units {len(us)})")
        lines.append('| variant | n aff | Σ Δ ◎ | 90 % CI | better / worse | Σ w/o largest | largest | half 1 / half 2 | ext / cens |')
        lines.append('|---|---|---|---|---|---|---|---|---|')
        for rule, vids in RULES.items():
            for vid in vids:
                s = stats(us, vid); out[(owner, period, vid)] = s
                lines.append(f"| {vid} | {s['aff']} | {s['S']:+.4f} | {s['lo']:+.3f} … {s['hi']:+.3f} | {s['better']} / {s['worse']} | {s['wo']:+.4f} | {s['big']} | {s['h1']:+.4f} / {s['h2']:+.4f} | {s['ext']} / {s['cens']} |")
        lines.append('')

# selection on discovery (per owner), evaluated once on holdout
lines.append('## Best-on-discovery per rule (criterion: largest discovery Σ Δ among variants whose Σ without the largest contributor is also > 0; else "live")')
lines.append('| owner | rule | chosen | disc Σ Δ (CI) | disc w/o largest | disc b/w | holdout n aff | holdout Σ Δ (CI) | holdout w/o largest | holdout b/w |')
lines.append('|---|---|---|---|---|---|---|---|---|---|')
sel = {}
for owner in ['bot', 'operator']:
    for rule, vids in RULES.items():
        best = None
        for vid in vids:
            s = out[(owner, 'discovery', vid)]
            if s['aff'] == 0 or s['S'] <= 0 or s['wo'] <= 0: continue
            if best is None or s['S'] > out[(owner, 'discovery', best)]['S']: best = vid
        if best is None:
            lines.append(f"| {owner} | {rule} | live | – | – | – | – | – | – | – |"); sel[(owner, rule)] = None; continue
        d = out[(owner, 'discovery', best)]; h = out[(owner, 'holdout', best)]
        sel[(owner, rule)] = best
        lines.append(f"| {owner} | {rule} | {best} | {d['S']:+.4f} ({d['lo']:+.3f} … {d['hi']:+.3f}) | {d['wo']:+.4f} | {d['better']}/{d['worse']} | {h['aff']} | {h['S']:+.4f} ({h['lo']:+.3f} … {h['hi']:+.3f}) | {h['wo']:+.4f} | {h['better']}/{h['worse']} |")
lines.append('')
open(B + '../out/B-tables.md', 'w').write('\n'.join(lines) + '\n')
json.dump({f'{k[0]}|{k[1]}|{k[2]}': v for k, v in out.items()}, open(B + 'summary.json', 'w'))
print('\n'.join(lines[-14:]))
