"""Direction-only evidence after the close (post-close mcap probes) for exit families the grid cannot extend."""
import json, collections, sys
sys.path.insert(0, '/private/tmp/claude-501/-Users-Angga-Repos-meridian/761265a4-8137-446b-83fe-2f68da13e683/scratchpad/exitreview/b')
from common import load_perf
B = '/private/tmp/claude-501/-Users-Angga-Repos-meridian/761265a4-8137-446b-83fe-2f68da13e683/scratchpad/exitreview/b/'
R = json.load(open(B + 'results.json'))
pop = {u['position']: u for u in R['units'] if not u['preHold']}
perf = {r['position']: r for r in load_perf()}
def med(x): x = sorted(x); return x[len(x)//2] if x else None
rows = []
out = ['## Post-close direction (mcap change vs exit mcap; non-held population; `pct` from the record\'s post_close probes)', '',
       '| family | owner | period | n | n probed m60 | median m30 / m60 / m180 % | share m60 > +5 % | share m60 < −5 % | exit_quality counts |', '|---|---|---|---|---|---|---|---|---|']
fams = ['stop_loss', 'young_stop', 'trailing_tp', 'take_profit', 'harvest', 'oor_above_unfilled', 'oor_above', 'oor_below', 'low_yield', 'rug', 'crash']
for fam in fams:
    for owner in ['bot', 'operator']:
        for period in ['discovery', 'holdout']:
            us = [u for u in pop.values() if u['family'] == fam and u['owner'] == owner and u['period'] == period]
            if not us: continue
            m = {k: [] for k in ('m30', 'm60', 'm180')}; q = collections.Counter()
            for u in us:
                pc = perf[u['position']].get('post_close') or {}
                for k in m:
                    v = (pc.get(k) or {}).get('pct')
                    if isinstance(v, (int, float)): m[k].append(v)
                eq = pc.get('exit_quality')
                q[eq.get('verdict') if isinstance(eq, dict) else eq] += 1
            m60 = m['m60']
            up = sum(1 for v in m60 if v > 5) / len(m60) if m60 else 0
            dn = sum(1 for v in m60 if v < -5) / len(m60) if m60 else 0
            out.append(f"| {fam} | {owner} | {period} | {len(us)} | {len(m60)} | {med(m['m30'])} / {med(m60)} / {med(m['m180'])} | {up:.0%} | {dn:.0%} | {dict(q)} |")
open(B + '../out/B-post.md', 'w').write('\n'.join(out) + '\n')
print('\n'.join(out))
