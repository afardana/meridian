import sys; sys.path.insert(0,'v')
from engine import *
import datetime as dt
for a,v in population(None,('held',)):
    rec=v['rec']; st_,ce=window(v,'hold')
    S=[s for s in ds['snaps'].get(a,[]) if st_<=ts(s['ts'])<=ce]
    segs=[]; 
    for s in S:
        if s.get('pnl_pct') and abs(s['pnl_pct'])>3 and s.get('pnl_usd') is not None:
            b=s['pnl_usd']/s['pnl_pct']*100; r=b/rec['amount_sol']
            key=round(r,1)
            if not segs or abs(segs[-1][1]-r)>0.08: segs.append([s['ts'][:16],r,1])
            else: segs[-1][2]+=1
    if any(abs(x[1]-1)>0.1 for x in segs):
        print(v['owner'],rec['pool_name'],a[:8],'rec cap %.3f'%rec['amount_sol'],'rebal',v['d'].get('rebalance_count'),'cr',(rec.get('capital_rebase') or {}).get('count'),[(x[0],round(x[1],2),x[2]) for x in segs][:8])
