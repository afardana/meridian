"""Build one analysis row per study-period close (A: exit-rule scorecard).
Output: rows.pkl (list of dicts). Run: python3 build.py
"""
import re, pickle, datetime as dt
import numpy as np, pandas as pd
from common import *

def ep(s):
    if not s: return None
    try:
        return dt.datetime.fromisoformat(str(s).replace('Z', '+00:00')).timestamp()
    except Exception:
        return None

perf = load_perf()
P, _ = load_positions()
S = [r for r in perf if r['recorded_at'] >= '2026-09-26' and not r.get('rebalance_leg')]
ticks = pd.read_pickle('ticks.pkl')
sock = pd.read_pickle('sock.pkl')
g = {k: v for k, v in ticks.groupby('pos', observed=True)}
gs = {k: v.sort_values('ts') for k, v in sock.groupby('pool')}

# open intervals per pool (all records + registry) for post-close coverage
intervals = collections.defaultdict(list)  # pool -> (start, end, pos)
for r in perf:
    dd = P.get(r['position'], {}).get('data', {})
    end = ep(r['recorded_at'])
    st = ep(dd.get('adopted_at')) or ep(dd.get('deployed_at')) or (end - 60 * (r.get('minutes_held') or 0) if end else None)
    if st and end: intervals[r['pool']].append((st, end, r['position']))
for a, pr in P.items():
    dd = pr['data']
    if not dd.get('closed'):
        st = ep(dd.get('adopted_at')) or ep(dd.get('deployed_at'))
        if st and dd.get('pool'): intervals[dd['pool']].append((st, 2e9, a))

HOLD_RX = re.compile(r'overrides HOLD|on a held position', re.I)

def held_info(r, dd):
    tc = r['recorded_at']
    if tc >= '2026-10-11':
        h = bool(r.get('was_held'))
        return h, 'was_held'
    ev = []
    if dd.get('hold_mode'): ev.append('hold_mode_at_close')
    if dd.get('ever_held'): ev.append('ever_held')
    if dd.get('hold_downside_shadow'): ev.append('hold_downside_shadow')
    if dd.get('hold_peak_pnl_pct') is not None or dd.get('hold_giveback_alert_at'): ev.append('hold_fields')
    if HOLD_RX.search(r.get('close_reason') or ''): ev.append('reason')
    if ev: return True, 'pre1011:' + '+'.join(ev)
    return False, 'pre1011:no_evidence'

def robust_path(t):
    """t: DataFrame sorted by ts. returns dict with robust max (bin-plausibility + 2-distinct-consecutive), crossings."""
    ts = t['ts'].values; pn = t['pnl'].values; bn = t['bin'].values
    # distinct consecutive values (value,bin) -> keep first occurrence
    keep = np.ones(len(pn), bool)
    keep[1:] = (pn[1:] != pn[:-1]) | (bn[1:] != bn[:-1])
    ts, pn, bn = ts[keep], pn[keep], bn[keep]
    return ts, pn, bn

def crossings(ts, pn, levels=(-5, -10, -15, -20, -25)):
    out = {}
    if len(pn) < 2: return out
    lo2 = np.maximum(pn[:-1], pn[1:])  # both readings at or below L <=> max <= L
    for L in levels:
        idx = np.nonzero(lo2 <= L)[0]
        out[L] = float(ts[idx[0]]) if len(idx) else None
    return out

def accept_series(ts, pn, bn, bin_step):
    """bin-plausibility filter: a move from the last accepted reading larger than the active-bin move explains
    (+5 pp) is held back unless it stands 15 min. Applies to rises and drops."""
    if len(pn) == 0: return ts, pn
    bs = (bin_step or 100) / 1e4
    at, ap = [ts[0]], [pn[0]]
    ref_p, ref_b = pn[0], bn[0]; pend_t = None
    for i in range(1, len(pn)):
        p, b = pn[i], bn[i]; d = p - ref_p; db = b - ref_b
        if abs(d) <= 5: ok = True
        elif d > 0: ok = d <= (100 + ref_p) * ((1 + bs) ** max(db, 0) - 1) + 5
        else: ok = -d <= (100 + ref_p) * (1 - (1 + bs) ** min(db, 0)) + 5
        if not ok:
            if pend_t is None: pend_t = ts[i]
            if ts[i] - pend_t >= 900: ok = True
        if ok:
            pend_t = None; ref_p, ref_b = p, b; at.append(ts[i]); ap.append(p)
    return np.array(at), np.array(ap)

def plaus_max(ats, apn):
    if len(apn) == 0: return None, None
    if len(apn) < 2: return float(apn[0]), float(ats[0])
    m = np.minimum(apn[:-1], apn[1:]); i = int(np.argmax(m))
    return float(m[i]), float(ats[i])

def bin_at(pool, t, exclude_pos, tclose):
    """active bin of pool at time t from socket (if pool covered) or another position's poller ticks."""
    cov = [iv for iv in intervals.get(pool, []) if iv[0] <= t <= iv[1] + 600 and iv[2] != exclude_pos]
    if not cov: return None, None
    s = gs.get(pool)
    if s is not None:
        i = np.searchsorted(s['ts'].values, t, side='right') - 1
        if i >= 0 and s['ts'].values[i] >= min(iv[0] for iv in cov) - 600:
            return float(s['bin'].values[i]), 'socket'
    for st, en, a in cov:
        tt = g.get(a)
        if tt is None: continue
        tv = tt['ts'].values
        i = np.searchsorted(tv, t, side='right') - 1
        if i >= 0 and t - tv[i] <= 180:
            return float(tt['bin'].values[i]), 'poller_other'
    return None, None

rows = []
for r in S:
    pos = r['position']; dd = P.get(pos, {}).get('data', {})
    tc = ep(r['recorded_at'])
    o = owner(r)
    held, held_basis = held_info(r, dd)
    cap = r.get('amount_sol') or 0
    br = r.get('bin_range') or {}
    row = dict(pos=pos, p8=pos[:8], pool=r['pool'], pair=r.get('pool_name'), owner=o, fam=r['exit_family'],
               reason=(r.get('close_reason') or ''), tc=tc, date=r['recorded_at'][:10],
               half='disc' if r['recorded_at'] < '2026-11-09' else 'hold', last30=r['recorded_at'] >= '2026-11-06',
               held=held, held_basis=held_basis, cap=cap, pnl_pct=r.get('pnl_pct'), net=r.get('pnl_sol_net'),
               gross=(r.get('pnl_pct') or 0) * cap / 100, mins=r.get('minutes_held'), entry_tvl=r.get('entry_tvl'),
               peak=r.get('peak_pnl_pct'), hold_peak=r.get('hold_peak_pnl_pct'), mfe=r.get('mfe_pnl_pct'),
               bin_step=r.get('bin_step'), bmin=br.get('min'), bmax=br.get('max'),
               was_held_raw=r.get('was_held'))
    # token age at entry
    age = dd.get('token_age_hours_at_deploy')
    if age is None:
        bt = ep(r.get('base_token_created_at') or dd.get('base_token_created_at'))
        ent = ep(dd.get('adopted_at')) or ep(dd.get('deployed_at'))
        if bt and ent: age = (ent - bt) / 3600
    row['token_age_h'] = age
    # grace windows
    graces = []
    ad = ep(dd.get('adopted_at') or r.get('adopted_at'))
    rel = ep(dd.get('profit_grace_released_at'))
    if o == 'operator' and ad:
        graces.append((ad, min(ad + 3600, rel or 9e9), 'adoption'))
    pgu = ep(dd.get('profit_grace_until'))
    gsh = r.get('grace_shadow') or dd.get('grace_shadow')
    if isinstance(gsh, dict) and gsh.get('kind') == 'straddle':
        st = ep(gsh.get('started_at')); en = ep(gsh.get('ended_at')) or (st + 60 * (gsh.get('planned_min') or 60) if st else None)
        if st: graces.append((st, en, 'straddle'))
    if pgu: graces.append((pgu - 3600, min(pgu, rel or 9e9), 'straddle'))
    row['graces'] = graces
    row['grace_stop_paused'] = bool(r.get('grace_stop_paused') or dd.get('grace_stop_paused'))
    hds = dd.get('hold_downside_shadow')
    row['hds_first'] = ep(hds.get('first_at')) if isinstance(hds, dict) else None
    row['hold_set_at'] = ep(dd.get('hold_set_at')); row['hold_mode_close'] = bool(dd.get('hold_mode'))
    # ticks
    t = g.get(pos)
    row['nticks'] = 0 if t is None else len(t)
    if t is not None and len(t):
        t = t.sort_values('ts')
        ts, pn, bn = robust_path(t)
        row['last_tick_pnl'] = float(pn[-1]); row['last_tick_bin'] = float(bn[-1]); row['last_tick_ts'] = float(ts[-1])
        row['first_tick_ts'] = float(ts[0])
        lp = row['pnl_pct'] or 0
        ratio = None
        if abs(pn[-1]) >= 2 and lp * pn[-1] > 0:
            ratio = lp / pn[-1]
        row['scale_ratio'] = ratio
        row['scale_suspect'] = (pos[:8] in ('DsLQcv6k', '4eXkXhyo', '2rZ62tQj', '9gH8jqU9', '6f27z4B8', 'FM34tCS1')) or (ratio is not None and ratio >= 1.5)
        KNOWN = ('DsLQcv6k', '4eXkXhyo', '2rZ62tQj', '9gH8jqU9', '6f27z4B8', 'FM34tCS1')
        row['rescaled'] = None
        if pos[:8] in KNOWN and ratio:
            pn = pn * ratio; row['rescaled'] = ratio
        ats, apn = accept_series(ts, pn, bn, r.get('bin_step'))
        row['n_rejected'] = len(pn) - len(apn)
        pm, pmt = plaus_max(ats, apn)
        row['path_max'] = pm; row['path_max_ts'] = pmt
        row['cross'] = crossings(ats, apn)
        row['path_min'] = float(np.min(np.maximum(apn[:-1], apn[1:]))) if len(apn) > 1 else None
        # range state at exit
        b = bn[-1]
        if row['bmin'] is not None and row['bmax'] is not None:
            row['exit_state'] = 'below' if b < row['bmin'] else ('above' if b > row['bmax'] else 'in')
        else:
            row['exit_state'] = None
    else:
        row['cross'] = {}; row['exit_state'] = None; row['scale_suspect'] = False
    # post close probes
    pc = r.get('post_close') or {}
    row['exit_quality'] = pc.get('exit_quality')
    em = pc.get('exit_mcap')
    for k in ('m30', 'm60', 'm180'):
        v = pc.get(k)
        row['pc_' + k] = (v['mcap'] / em) if (isinstance(v, dict) and v.get('mcap') and em) else None
    # bin path continuation
    eb = row.get('last_tick_bin'); bs = (r.get('bin_step') or 0) / 1e4
    for k, sec in (('m30', 1800), ('m60', 3600), ('m180', 10800)):
        row['bp_' + k] = None; row['bp_src_' + k] = None
        if eb is None or not bs or tc is None: continue
        b, src = bin_at(r['pool'], tc + sec, pos, tc)
        if b is not None:
            row['bp_' + k] = (1 + bs) ** (b - eb); row['bp_src_' + k] = src
    rows.append(row)

pickle.dump(rows, open('rows.pkl', 'wb'))
print(len(rows), 'rows')
print('with ticks', sum(1 for x in rows if x['nticks']))
print('bp coverage', {k: sum(1 for x in rows if x['bp_' + k] is not None) for k in ('m30', 'm60', 'm180')})
print('pc coverage', {k: sum(1 for x in rows if x['pc_' + k] is not None) for k in ('m30', 'm60', 'm180')})
print('scale suspects', [(x['p8'], x['pnl_pct'], x.get('last_tick_pnl'), x.get('scale_ratio')) for x in rows if x['scale_suspect']])
