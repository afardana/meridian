import sys; sys.path.insert(0,'v')
from engine import *
bad=[]
for a,v in population(None,('held','released')):
    rec=v['rec']; ce=ts(rec['recorded_at'])
    if a not in T: print('no ticks',rec['pool_name'],a[:8]); continue
    lt=last_tick(a,ce+60); tt=T[a][0]; i=bisect.bisect_right(tt,ce+60)-1
    age=(ce-tt[i])/60 if i>=0 else None
    S=[s for s in ds['snaps'].get(a,[]) if ts(s['ts'])<=ce]
    capsn=None
    for s in reversed(S):
        if s.get('pnl_pct') and abs(s['pnl_pct'])>2 and s.get('pnl_usd') is not None: capsn=s['pnl_usd']/s['pnl_pct']*100; break
    r=rec['pnl_pct']; flag=''
    if lt is None or abs(lt-r)>max(3,0.15*abs(r)): flag='MISMATCH'
    if capsn and abs(capsn/rec['amount_sol']-1)>0.1: flag+=' CAPDIFF'
    if flag: print('%-8s %-6s %-15s %s rec %7.2f last %7.2f (age %s min) ratio %s cap_rec %.3f cap_lastsnap %s cr %s %s'%(v['kind'],v['owner'],rec['pool_name'],a[:8],r,lt or 0,None if age is None else round(age),None if not lt else round(r/lt,2),rec['amount_sol'],None if capsn is None else round(capsn,3),(rec.get('capital_rebase') or {}).get('count'),flag))
