"""A: exit-rule scorecard. Reads rows.pkl (build.py), ticks.pkl; writes ../out/A-tables.md and prints headline numbers.
"""
import pickle, re, math, collections, datetime as dt
import numpy as np, pandas as pd

R = pickle.load(open('rows.pkl', 'rb'))
OUT = []
def H(s): OUT.append('\n' + s + '\n')
def T(head, rows):
    OUT.append('| ' + ' | '.join(head) + ' |')
    OUT.append('|' + '---|' * len(head))
    for r in rows: OUT.append('| ' + ' | '.join('' if v is None else (f'{v:.3f}' if isinstance(v, float) and abs(v) < 10 else (f'{v:.1f}' if isinstance(v, float) else str(v))) for v in r) + ' |')
def ts(s): return dt.datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp()
def med(a):
    a = [x for x in a if x is not None and not (isinstance(x, float) and math.isnan(x))]
    return float(np.median(a)) if a else None

EXCL_TICK = {x['pos'] for x in R if (x['scale_suspect'] and not x.get('rescaled')) or x['fam'] == 'phantom_stop' or x['p8'] == '6mafiLyJ'}

def grp(x):
    if x['owner'] == 'bot': return 'bot'
    if x['held']: return 'op-held'
    if x['held_basis'] == 'was_held': return 'op-never'
    return 'op-pre1011-noevid'
for x in R: x['grp'] = grp(x)
GRPS = ['bot', 'op-held', 'op-never', 'op-pre1011-noevid']
FAM_ORDER = [f for f, _ in collections.Counter(x['fam'] for x in R).most_common()]

def card(rows):
    n = len(rows)
    if not n: return None
    net = sum(x['net'] for x in rows)
    pp = [x['pnl_pct'] for x in rows]
    return dict(n=n, net=net, mean=float(np.mean(pp)), med=float(np.median(pp)), le10=sum(1 for v in pp if v <= -10) / n,
                mins=med([x['mins'] for x in rows]), cap=med([x['cap'] for x in rows]),
                net_d=sum(x['net'] for x in rows if x['half'] == 'disc'), net_h=sum(x['net'] for x in rows if x['half'] == 'hold'))

# ---------------- 1. scorecard
for label, sel in (('Study period 2026-09-26 … 12-06', lambda x: True), ('Last 30 days (closes ≥ 2026-11-06)', lambda x: x['last30'])):
    H(f'### 1. Scorecard — {label}')
    rows = []
    for g in GRPS:
        for f in FAM_ORDER:
            c = card([x for x in R if x['grp'] == g and x['fam'] == f and sel(x)])
            if c: rows.append([g, f, c['n'], c['net'], c['mean'], c['med'], f"{100*c['le10']:.0f}%", c['mins'], c['cap'], c['net_d'], c['net_h']])
        c = card([x for x in R if x['grp'] == g and sel(x)])
        if c: rows.append([f'**{g} total**', '', c['n'], c['net'], c['mean'], c['med'], f"{100*c['le10']:.0f}%", c['mins'], c['cap'], c['net_d'], c['net_h']])
    T(['group', 'family', 'n', 'Σ net ◎', 'mean %', 'median %', '≤−10%', 'med min held', 'med cap ◎', 'Σnet disc', 'Σnet hold'], rows)

# ---------------- passive bin model
def vratio(bmin, bmax, a0, a1, bs):
    """value(a1)/value(a0), uniform value per bin at its own price (spot), no fees."""
    if bmin is None or bmax is None or not bs: return None
    bmin, bmax = int(bmin), int(bmax)
    if bmax - bmin > 400: return None
    lnq = math.log(1 + bs)
    def V(a):
        v = 0.0
        for b in range(bmin, bmax + 1):
            if b < a: v += 1.0      # SOL bin
            else: v += math.exp((a - b) * lnq)  # base bin valued at price a
        return v
    return V(a1) / V(a0)

# fit check on own ticks: pairs 60 min apart, both readings inside range, no top-up flag
ticks = pd.read_pickle('ticks.pkl')
gt = {k: v.sort_values('ts') for k, v in ticks.groupby('pos', observed=True)}
errs = []
rng = np.random.default_rng(1)
for x in R:
    if x['pos'] in EXCL_TICK or x['bmin'] is None: continue
    t = gt.get(x['pos'])
    if t is None or len(t) < 50: continue
    tv, pv, bv = t['ts'].values, t['pnl'].values, t['bin'].values
    for _ in range(3):
        i = rng.integers(0, len(tv))
        j = np.searchsorted(tv, tv[i] + 3600)
        if j >= len(tv) or tv[j] - tv[i] > 3900: continue
        if bv[i] == bv[j]: continue
        pred = vratio(x['bmin'], x['bmax'], bv[i], bv[j], x['bin_step'] / 1e4)
        if pred is None: continue
        act = (1 + pv[j] / 100) / (1 + pv[i] / 100)
        if abs(act - 1) > 0.6: continue
        errs.append(((pred - 1) * 100, (act - 1) * 100, x['owner']))
E = np.array([[a, b] for a, b, _ in errs])
fit = dict(n=len(E), mae=float(np.median(np.abs(E[:, 0] - E[:, 1]))), bias=float(np.median(E[:, 1] - E[:, 0])),
           corr=float(np.corrcoef(E[:, 0], E[:, 1])[0, 1]))
Eb = np.array([[a, b] for a, b, o in errs if o == 'bot']); Eo = np.array([[a, b] for a, b, o in errs if o != 'bot'])
fit_b = float(np.median(np.abs(Eb[:, 0] - Eb[:, 1]))); fit_o = float(np.median(np.abs(Eo[:, 0] - Eo[:, 1])))

# ---------------- 1a. was it a bottom?
def ratio_for(x, k):
    """price ratio at +k: bin path if available (SOL basis), else mcap probe (USD basis)."""
    if x.get('bp_' + k) is not None: return x['bp_' + k], 'bin'
    if x.get('pc_' + k) is not None: return x['pc_' + k], 'mcap'
    return None, None

def exitval(x): return x['cap'] * (1 + (x['pnl_pct'] or 0) / 100)

def model_value_change(x, k):
    """SOL change of the position if it had stayed open (no fees): below -> one-for-one; above/in -> passive model."""
    rt, src = ratio_for(x, k)
    if rt is None or x.get('last_tick_bin') is None or x['pos'] in EXCL_TICK: return None
    bs = (x['bin_step'] or 0) / 1e4
    if not bs: return None
    st = x['exit_state']
    if st == 'below': vr = rt
    else:
        a0 = x['last_tick_bin']; a1 = a0 + math.log(rt) / math.log(1 + bs)
        vr = vratio(x['bmin'], x['bmax'], a0, a1, bs)
        if vr is None: return None
    return exitval(x) * (vr - 1)

H('### 1a. Was it a bottom? Post-close price vs exit (all study closes)')
OUT.append(f'Probe = pool mcap (USD) ratio vs exit mcap; bin = pool active-bin path after the close (SOL basis), from socket ticks or another open position in the same pool. Passive bin model fit on own ticks (pairs 60 min apart, bin moved): n={fit["n"]}, median |error| {fit["mae"]:.2f} pp (bot {fit_b:.2f}, operator {fit_o:.2f}), median actual−model {fit["bias"]:+.2f} pp (fees + shape), corr {fit["corr"]:.2f}.')
rows = []
for g in GRPS:
    for f in FAM_ORDER:
        S = [x for x in R if x['grp'] == g and x['fam'] == f]
        if len(S) < 3: continue
        r = [g, f, len(S)]
        for k in ('m30', 'm60', 'm180'):
            v = [(x['pc_' + k], x['cap']) for x in S if x['pc_' + k] is not None]
            if v:
                up = sum(1 for a, _ in v if a > 1) / len(v)
                md = (np.median([a for a, _ in v]) - 1) * 100
                cw = (sum(a * c for a, c in v) / sum(c for _, c in v) - 1) * 100
                r += [f'{100*up:.0f}%', f'{md:+.1f}', f'{cw:+.1f}']
            else: r += ['', '', '']
        nb = sum(1 for x in S if x['bp_m60'] is not None)
        upb = [x['bp_m60'] for x in S if x['bp_m60'] is not None]
        r += [nb, f'{100*sum(1 for a in upb if a>1)/len(upb):.0f}%' if upb else '']
        rows.append(r)
    S = [x for x in R if x['grp'] == g]
    r = [f'**{g} ALL (baseline)**', '', len(S)]
    for k in ('m30', 'm60', 'm180'):
        v = [(x['pc_' + k], x['cap']) for x in S if x['pc_' + k] is not None]
        r += [f'{100*sum(1 for a_, _ in v if a_ > 1)/len(v):.0f}%', f'{(np.median([a_ for a_, _ in v])-1)*100:+.1f}', f'{(sum(a_*c for a_, c in v)/sum(c for _, c in v)-1)*100:+.1f}']
    upb = [x['bp_m60'] for x in S if x['bp_m60'] is not None]
    r += [len(upb), f'{100*sum(1 for a_ in upb if a_>1)/len(upb):.0f}%' if upb else '']
    rows.append(r)
T(['group', 'family', 'n', 'up +30', 'med +30 %', 'capw +30 %', 'up +60', 'med +60 %', 'capw +60 %', 'up +180', 'med +180 %', 'capw +180 %', 'n bin+60', 'bin up +60'], rows)

H('### 1a-ii. Regret of closing, SOL (positive = closing was right). Below-range exits: one-for-one with price. In/above: passive bin model (estimate, no fees).')
rows = []
for g in GRPS:
    for st in ('below', 'in', 'above'):
        for f in FAM_ORDER:
            S = [x for x in R if x['grp'] == g and x['fam'] == f and x['exit_state'] == st and x['pos'] not in EXCL_TICK]
            if not S: continue
            r = [g, st, f, len(S)]
            for k in ('m60', 'm180'):
                vals = [model_value_change(x, k) for x in S]
                vals = [v for v in vals if v is not None]
                if vals:
                    reg = -sum(vals)
                    srt = sorted(vals, key=abs)
                    r += [len(vals), reg, -(sum(vals) - srt[-1]), sum(1 for v in vals if v < 0), sum(1 for v in vals if v > 0)]
                else: r += [0, None, None, None, None]
            rows.append(r)
T(['group', 'state at exit', 'family', 'n', 'n +60', 'regret +60 ◎', 'w/o largest', 'right', 'wrong', 'n +180', 'regret +180 ◎', 'w/o largest', 'right', 'wrong'], rows)

# halves for below-range regret
H('#### Regret +180 by half (all families pooled, by group × state)')
rows = []
for g in GRPS:
    for st in ('below', 'in', 'above'):
        r = [g, st]
        for h in ('disc', 'hold'):
            vals = [model_value_change(x, 'm180') for x in R if x['grp'] == g and x['exit_state'] == st and x['half'] == h and x['pos'] not in EXCL_TICK]
            vals = [v for v in vals if v is not None]
            r += [len(vals), -sum(vals) if vals else None]
        rows.append(r)
T(['group', 'state', 'n disc', 'regret disc ◎', 'n hold', 'regret hold ◎'], rows)

H('#### Regret +180 by half, per group × family (n ≥ 3 valued)')
rows = []
for g in GRPS:
    for f in FAM_ORDER:
        r = [g, f]; ok = False
        for h in ('disc', 'hold'):
            vals = [model_value_change(x, 'm180') for x in R if x['grp'] == g and x['fam'] == f and x['half'] == h and x['pos'] not in EXCL_TICK]
            vals = [v for v in vals if v is not None]
            if len(vals) >= 3: ok = True
            r += [len(vals), -sum(vals) if vals else None, f"{sum(1 for v in vals if v<0)}/{sum(1 for v in vals if v>0)}" if vals else '']
        if ok: rows.append(r)
T(['group', 'family', 'n disc', 'regret disc ◎', 'right/wrong disc', 'n hold', 'regret hold ◎', 'right/wrong hold'], rows)

# ---------------- 1b. given back
H('### 1b. Given back: peak − exit (pp; SOL = pp × capital)')
rows = []
for g in GRPS:
    for f in FAM_ORDER:
        S = [x for x in R if x['grp'] == g and x['fam'] == f and x['pos'] not in EXCL_TICK]
        if len(S) < 3: continue
        cp = [((x['hold_peak'] if (x['held'] and x['hold_peak'] is not None) else x['peak']), x) for x in S]
        cp = [(p, x) for p, x in cp if p is not None]
        pm = [(x['path_max'], x) for x in S if x.get('path_max') is not None]
        d1 = [max(p, 0) - x['pnl_pct'] for p, x in cp]; d2 = [max(p, 0) - x['pnl_pct'] for p, x in pm]
        s1 = sum((max(p, 0) - x['pnl_pct']) * x['cap'] / 100 for p, x in cp)
        s2 = sum((max(p, 0) - x['pnl_pct']) * x['cap'] / 100 for p, x in pm)
        pk = [p for p, _ in pm]
        rows.append([g, f, len(S), med([p for p, _ in cp]), med(d1), s1, med(pk), med(d2), s2, sum(1 for p in pk if p >= 2), sum(1 for p in pk if p >= 10)])
T(['group', 'family', 'n', 'med confirmed peak %', 'med peak−exit pp', 'Σ ◎ (confirmed)', 'med path max %', 'med pathmax−exit pp', 'Σ ◎ (path)', 'n path≥2%', 'n path≥10%'], rows)

H('#### Trailing TP: threshold − realised, time from path max to exit')
rows = []
rx = re.compile(r'threshold\s+(-?[\d.]+)%')
for g in GRPS:
    S = [x for x in R if x['grp'] == g and x['fam'] == 'trailing_tp']
    th = []
    for x in S:
        m = rx.search(x['reason'])
        if m: th.append((float(m.group(1)) - x['pnl_pct'], x))
    if not th: continue
    a = np.array([v for v, _ in th])
    tp = [(x['tc'] - x['path_max_ts']) / 60 for x in S if x.get('path_max_ts') and x['pos'] not in EXCL_TICK]
    sol = sum(v * x['cap'] / 100 for v, x in th)
    neg = sum(1 for x in S if x['pnl_pct'] < 0)
    rows.append([g, len(S), len(th), float(np.percentile(a, 10)), float(np.median(a)), float(np.percentile(a, 90)), float(np.mean(a)), sol,
                 f'{neg} ({100*neg/len(S):.0f}%)', med(tp), float(np.percentile(tp, 90)) if tp else None])
T(['group', 'n', 'n parsed', 'p10 thr−real pp', 'median', 'p90', 'mean', 'Σ ◎ below threshold', 'closed < 0 %', 'med min peak→exit', 'p90 min'], rows)
# halves for trailing
rows = []
for g in ('bot', 'op-held', 'op-never', 'op-pre1011-noevid'):
    for h in ('disc', 'hold'):
        th = []
        for x in R:
            if x['grp'] == g and x['fam'] == 'trailing_tp' and x['half'] == h:
                m = rx.search(x['reason'])
                if m: th.append(float(m.group(1)) - x['pnl_pct'])
        if th: rows.append([g, h, len(th), float(np.median(th)), float(np.mean(th))])
T(['group', 'half', 'n', 'median thr−real', 'mean'], rows)

# ---------------- 1c. tail paths
H('### 1c. Path before the exit — stop-class / tail families and manual/external ≤ −10 %')
TAIL = ['stop_loss', 'young_stop', 'rug', 'crash', 'tvl_floor', 'hold_limit', 'oor_below', 'low_yield', 'flow_guard']
def tailsel(x): return x['fam'] in TAIL or (x['fam'] in ('manual', 'external') and x['pnl_pct'] <= -10)
rows = []
for g in GRPS:
    for f in TAIL + ['manual≤−10', 'external≤−10']:
        S = [x for x in R if x['grp'] == g and x['pos'] not in EXCL_TICK and ((x['fam'] == f) or (f.endswith('≤−10') and x['fam'] == f[:-4] and x['pnl_pct'] <= -10))]
        if not S: continue
        r = [g, f, len(S), med([x['pnl_pct'] for x in S])]
        for L in (-5, -10, -15, -20, -25):
            c = [x for x in S if x['cross'].get(L)]
            dts = [(x['tc'] - x['cross'][L]) / 60 for x in c]
            r += [f"{len(c)} / {med(dts):.0f}m" if c else '0']
        rows.append(r)
T(['group', 'family', 'n', 'med pnl at close %', '−5%: n / med min to close', '−10%', '−15%', '−20%', '−25%'], rows)

# ---------------- state at -15 crossing & loss decomposition
THIN_ON = [(ts('2026-10-11T00:00:00Z'), ts('2026-10-17T15:28:48Z')), (ts('2026-11-24T13:33:00Z'), ts('2026-12-02T01:50:03Z'))]
GRACE_STOP_PAUSE = ts('2026-10-17T00:00:00Z')
def in_any(t, ivs): return any(a <= t <= b for a, b in ivs)

def state_at(x, t):
    """HOLD / grace / neither / held-unknown at time t."""
    held = None
    if x['hds_first'] and x['hds_first'] <= t + 300: held = True
    elif x['hold_mode_close'] and x['hold_set_at']:
        held = x['hold_set_at'] <= t + 60
    elif x['held'] and x['owner'] == 'operator':
        held = None  # held at some time; interval unknown
    elif x['held']:
        held = None
    else:
        held = False
    if any(a <= t <= (b or a + 3600) for a, b, _ in x['graces']): gr = True
    else: gr = False
    if held: return 'hold'
    if held is None: return 'held?unknown-interval' + ('+grace' if gr else '')
    return 'grace' if gr else 'neither'

def coverage(x, t, st):
    """which price rule could close the position (as configured then). For held thin-pool positions the
    thin-pool limit acts at -25 %, so its on/off state is read at the robust -25 % crossing."""
    if x.get('first_tick_ts') and abs(t - x['first_tick_ts']) < 1:
        pre = ' [already ≤ −15 % when tick data starts 09-25]'
    else: pre = ''
    if st.startswith('hold'):
        if t < ts('2026-10-11T00:00:00Z'): return 'held: none (before 10-11 no rule acted on HOLD)' + pre
        if not x['entry_tvl']: return 'held: none (entry TVL unknown → not thin; only TVL exit)'
        if x['entry_tvl'] >= 100000: return 'held: none (entry TVL ≥ $100k; only TVL exit)'
        t25 = x['cross'].get(-25)
        if not t25: return 'held, thin: −25 % never reached (nothing acts between −15 and −25 on HOLD)'
        young = x['token_age_h'] is not None and x['token_age_h'] < 72 and t25 >= ts('2026-11-28T00:00:00Z')
        if not in_any(t25, THIN_ON): return 'held, thin: limit OFF when −25 % reached (only TVL exit)'
        if young: return 'held, thin: young-token exempt at −25 % (only TVL exit)'
        return 'held, thin: thin-pool limit −25 % able to act'
    if st.startswith('grace'):
        return 'grace: stop paused' if t >= GRACE_STOP_PAUSE else 'grace: stop active (pre-10-17)'
    if st.startswith('held?'): return 'held at some time: interval unknown' + pre
    return 'stop loss −15 % active' + pre

for x in R:
    c15 = x['cross'].get(-15) if x['pos'] not in EXCL_TICK else None
    x['c15'] = c15
    if c15:
        x['st15'] = state_at(x, c15); x['cov15'] = coverage(x, c15, x['st15'])
    else:
        x['st15'] = None; x['cov15'] = None

H('### 2. Loss decomposition')
tot = sum(x['net'] for x in R); losses = [x for x in R if x['net'] < 0]; L = sum(x['net'] for x in losses)
OUT.append(f'Total net of study period: {tot:+.3f} ◎ over {len(R)} closes; Σ of losing closes {L:+.3f} ◎ (n={len(losses)}); Σ winners {sum(x["net"] for x in R if x["net"]>0):+.3f} ◎.')
rows = []
for g in GRPS:
    S = [x for x in R if x['grp'] == g]; Ls = [x for x in S if x['net'] < 0]
    rows.append([g, len(S), sum(x['net'] for x in S), len(Ls), sum(x['net'] for x in Ls), f"{100*sum(x['net'] for x in Ls)/L:.0f}%",
                 sum(x['net'] for x in S if x['half'] == 'disc'), sum(x['net'] for x in S if x['half'] == 'hold'), sum(x['net'] for x in S if x['last30'])])
T(['group', 'n', 'Σ net ◎', 'n losers', 'Σ losers ◎', 'share of all losses', 'Σ disc', 'Σ hold', 'Σ last30'], rows)

H('#### Losses by state at the first robust −15 % crossing (losers only; tick-excluded positions shown as "no ticks used")')
rows = []
cat = collections.defaultdict(lambda: [0, 0.0])
for x in losses:
    if x['pos'] in EXCL_TICK: k = (x['grp'], 'n/a (tick basis excluded)', '')
    elif not x['c15']: k = (x['grp'], 'never crossed −15 %', '')
    else: k = (x['grp'], x['st15'], x['cov15'])
    cat[k][0] += 1; cat[k][1] += x['net']
for k, v in sorted(cat.items(), key=lambda kv: kv[1][1]):
    rows.append([k[0], k[1], k[2], v[0], v[1], f'{100*v[1]/L:.0f}%'])
T(['group', 'state at −15 %', 'rule that could act', 'n', 'Σ net ◎', 'share of all losses'], rows)

H('#### 30 largest losses (net)')
rows = []
for x in sorted(R, key=lambda x: x['net'])[:30]:
    cr = x['cross'] if x['pos'] not in EXCL_TICK else {}
    def cm(Lv):
        t = cr.get(Lv)
        return f"{(x['tc']-t)/60:.0f}" if t else '–'
    rows.append([x['date'], x['pair'], x['p8'], x['owner'], 'Y' if x['held'] else ('?' if x['grp'] == 'op-pre1011-noevid' else 'N'), round(x['cap'], 2), round(x['pnl_pct'], 1), round(x['net'], 3), x['fam'],
                 round(x['mins'] or 0), f"{(x['entry_tvl'] or 0)/1000:.0f}k", f"{x['token_age_h']:.0f}" if x['token_age_h'] is not None else '?',
                 cm(-5), cm(-10), cm(-15), cm(-20), cm(-25), (x['st15'] or ('excl' if x['pos'] in EXCL_TICK else '–')), x['cov15'] or ''])
T(['date', 'pair', 'pos', 'owner', 'held', 'cap ◎', 'pnl %', 'net ◎', 'family', 'min held', 'entry TVL', 'token age h', 'min −5→close', '−10', '−15', '−20', '−25', 'state at −15', 'rule able to act'], rows)

# shares
def share(pred):
    s = sum(x['net'] for x in losses if pred(x)); return s, 100 * s / L, sum(1 for x in losses if pred(x))
H('#### Share of all losses')
rows = []
for name, pred in [
    ('held operator positions (any time)', lambda x: x['grp'] == 'op-held'),
    ('operator, never held (≥10-11)', lambda x: x['grp'] == 'op-never'),
    ('operator pre-10-11, no hold evidence', lambda x: x['grp'] == 'op-pre1011-noevid'),
    ('bot deploys', lambda x: x['owner'] == 'bot'),
    ('crossed −15 % while in a profit grace', lambda x: (x['st15'] or '').startswith('grace') or (x['st15'] or '').endswith('+grace')),
    ('grace_stop_paused stamp on record', lambda x: x['grace_stop_paused']),
    ('crossed −15 % on HOLD, no price rule able to act (incl. limit off/exempt/never at −25)', lambda x: (x['cov15'] or '').startswith('held') and 'able to act' not in (x['cov15'] or '') and 'unknown' not in (x['cov15'] or '')),
    ('crossed −15 % on HOLD, thin-pool limit able to act at −25', lambda x: 'limit −25 % able to act' in (x['cov15'] or '')),
    ('crossed −15 % with the stop loss active', lambda x: x['cov15'] == 'stop loss −15 % active'),
    ('never crossed −15 % (robust)', lambda x: x['pos'] not in EXCL_TICK and not x['c15']),
]:
    s, p, n = share(pred); rows.append([name, n, s, f'{p:.0f}%'])
T(['slice of losing closes', 'n', 'Σ net ◎', 'share of all losses'], rows)

# ---------------- 3. winners
H('### 3. Winners side — upside after the exit (probe = mcap; value = passive model / one-for-one)')
WIN = [('trailing_tp', lambda x: x['fam'] == 'trailing_tp'), ('take_profit', lambda x: x['fam'] == 'take_profit'),
       ('harvest', lambda x: x['fam'] == 'harvest'), ('manual in profit', lambda x: x['fam'] in ('manual', 'external') and x['pnl_pct'] > 0)]
rows = []
for g in ('bot', 'operator'):
    for name, pred in WIN:
        S = [x for x in R if (x['owner'] == g) and pred(x)]
        if not S: continue
        for k in ('m60', 'm180'):
            v = [(x['pc_' + k], x['cap']) for x in S if x['pc_' + k] is not None]
            up = sum(1 for a, _ in v if a > 1) / len(v) if v else 0
            cw = (sum(a * c for a, c in v) / sum(c for _, c in v) - 1) * 100 if v else 0
            vals = [model_value_change(x, k) for x in S]; vals = [z for z in vals if z is not None]
            left = sum(z for z in vals if z > 0); saved = -sum(z for z in vals if z < 0)
            st = collections.Counter(x['exit_state'] for x in S)
            rows.append([g, name, k, len(S), f'{100*up:.0f}%', f'{cw:+.1f}', len(vals), left, saved, saved - left, dict(st)])
T(['owner', 'exit', 'horizon', 'n', 'mcap up', 'capw mcap %', 'n valued', 'left on table ◎', 'saved from reversal ◎', 'net (saved−left) ◎', 'state at exit'], rows)
rows = []
for g in ('bot', 'operator'):
    for name, pred in WIN:
        for h in ('disc', 'hold'):
            S = [x for x in R if x['owner'] == g and pred(x) and x['half'] == h]
            vals = [model_value_change(x, 'm180') for x in S]; vals = [z for z in vals if z is not None]
            if vals: rows.append([g, name, h, len(vals), -sum(vals)])
T(['owner', 'exit', 'half', 'n valued +180', 'saved−left ◎'], rows)

# ---------------- 4. rare rules + shadows
H('### 4. Rare families (n ≤ 3 in the study period) and shadow fields')
fc = collections.Counter(x['fam'] for x in R)
rows = [[f, n, '; '.join(sorted({x['owner'] for x in R if x['fam'] == f})), ', '.join(sorted({x['date'] for x in R if x['fam'] == f}))] for f, n in fc.items() if n <= 3]
for f in ['max_hold', 'probation_stop', 'toxic_conversion', 'surge_decay', 'pumped_above', 'llm']:
    if f not in fc: rows.append([f, 0, '', ''])
T(['family', 'n', 'owners', 'dates'], rows)

H('#### Shadow / record-only fields on study-period records')
import json as _j
from common import load_perf
perf = {r['position']: r for r in load_perf()}
def nz(v): return v not in (None, {}, [], False)
SH = [('grace_shadow', 'log only', lambda v: v.get('no_grace_fire_pct') is not None),
      ('grace_lock_shadow', 'log only', lambda v: v.get('fired_at') is not None and not v.get('voided_fire')),
      ('grace_release_shadow', 'log only', lambda v: True),
      ('trail_straddle_shadow', 'log only', lambda v: v.get('verdict') == 'would_hold'),
      ('reading_guard_shadow', 'log only', lambda v: (v.get('episodes') or 0) > 0),
      ('trail_reread_shadow', 'log only', lambda v: (v.get('episodes') or 0) > 0),
      ('adoption_pnl_shadow', 'log only', lambda v: v.get('first_divergence_at') is not None),
      ('hold_limit_bounce_shadow', 'log only', lambda v: v.get('fired_at') is not None),
      ('tvl_relative_exit', 'log only', lambda v: v.get('would_fire') is not None),
      ('flow_guard_shadow', 'log only (armed guard is separate)', lambda v: v.get('first_would_fire_at') is not None),
      ('max_hold_shadow', 'enforce built, mode shadow', lambda v: v.get('would_fire_at') is not None),
      ('first_entry_probation', 'enforce built, mode shadow', lambda v: v.get('would_fire_at') is not None),
      ('grace_stop_paused', 'record of a paused live rule', lambda v: True),
      ('grace_rug_paused', 'record of a paused live rule', lambda v: True),
      ('hold_thin_limit_young', 'record of an exempted live rule', lambda v: v.get('first_would_fire_at') is not None),
      ('rug_binstep_held', 'record of a held-back live rule', lambda v: True),
      ('low_yield_unverified', 'record of a held-back live rule', lambda v: True)]
rows = []
for k, mode, fire in SH:
    vs = [(perf[x['pos']].get(k), x) for x in R if nz(perf[x['pos']].get(k))]
    nf = [x for v, x in vs if isinstance(v, dict) and fire(v)]
    rows.append([k, mode, len(vs), len(nf), ', '.join(f"{g}:{sum(1 for x in nf if x['grp']==g)}" for g in GRPS if any(x['grp']==g for x in nf))])
T(['field', 'enforce path', 'records with field', 'would-fire / event', 'by group'], rows)
OUT.append(f"Tick filter: readings rejected by the bin-plausibility filter, total {sum(x.get('n_rejected',0) or 0 for x in R)}; positions affected {sum(1 for x in R if (x.get('n_rejected') or 0)>0)}. Rescaled (doubled-deposit live basis): {[(x['p8'], round(x['rescaled'],2)) for x in R if x.get('rescaled')]}. Excluded from tick metrics: {sorted(x['p8'] for x in R if x['pos'] in EXCL_TICK)}.")

open('rows2.pkl', 'wb').write(pickle.dumps(R))
open('../out/A-tables.md', 'w').write('# A — exit-rule scorecard: tables\n\nGenerated by `a/analyze.py`. Groups: bot; op-held = operator position on HOLD at some time (`was_held` from 10-11; before that only holds still on at the close or with a hold-downside stamp); op-never = operator, `was_held` false (closes ≥ 10-11); op-pre1011-noevid = operator closes before 10-11 without any hold evidence (released holds undetectable). Net = `pnl_sol_net`. Rebalance legs excluded (none in period).\n' + '\n'.join(OUT) + '\n')
print('tick-excluded', len(EXCL_TICK)); print('fit', fit, fit_b, fit_o)
