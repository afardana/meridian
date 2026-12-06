import sys, pickle, numpy as np
sys.path.insert(0,'.')
from common import *
DS=pickle.load(open(C+'ds.pkl','rb'))
def period(r): return 'D' if ts(r['recorded_at'])<HOLD0 else 'H'
def info(p):
    x=DS[p]; r=x['rec']; q=x['pos']
    close=ts(r['recorded_at'])
    held_close=bool(q.get('hold_mode')) and q.get('hold_set_at') is not None
    hs=ts(q['hold_set_at']) if q.get('hold_set_at') else None
    anyh=bool(r.get('was_held') or q.get('ever_held') or q.get('hold_mode') or q.get('hold_set_at') or q.get('hold_downside_shadow') or r.get('hold_peak_pnl_pct') is not None)
    tk=x['ticks']; last=tk[2][-1] if tk is not None and len(tk[0]) else None
    cap=r.get('amount_sol') or 0
    return dict(p=p,name=r['pool_name'],own=owner(r),per=period(r),close=close,held_close=held_close,hold_start=hs,anyh=anyh,
                pnl=r['pnl_pct'],cap=cap,sol=r['pnl_pct']*cap/100,net=r.get('pnl_sol_net'),fam=r.get('exit_family'),last=last,
                capreb=r.get('capital_rebase'),reb=(q.get('rebalance_count') or 0),strd=(q.get('straddle_count') or 0))
if __name__=='__main__':
    rows=[info(p) for p in DS]
    H=[x for x in rows if x['anyh']]
    H.sort(key=lambda x:x['close'])
    for x in H:
        hs=x['hold_start']; dur=(x['close']-hs)/3600 if hs else None
        print(f"{x['per']} {x['own'][:3]} {x['name'][:14]:14s} {x['p'][:8]} held_close={x['held_close']!s:5} holdh={dur if dur is None else round(dur,1)!s:6} pnl={x['pnl']:8.2f} last={x['last'] if x['last'] is None else round(x['last'],2)!s:8} cap={x['cap']:.2f} sol={x['sol']:+.3f} fam={x['fam']} reb={x['reb']} cr={'Y' if x['capreb'] else ''}")
