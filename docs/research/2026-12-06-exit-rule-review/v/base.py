import sys,collections; sys.path.insert(0,'v')
from engine import *
from util import ts
FSTART=ts('2026-11-27T00:00:00Z')
for per in 'DH':
    c=collections.Counter(); finals=collections.defaultdict(list)
    for a,v in population('operator',('held',)):
        rec=v['rec']; st_,ce=window(v,'hold')
        if ('D' if ce<SPLIT else 'H')!=per: continue
        c['n']+=1
        S=[s for s in ds['snaps'].get(a,[]) if st_<=ts(s['ts'])<=ce]
        if S: c['with_snaps']+=1
        lowturn=any(s.get('pool_volume') and s.get('pool_tvl') and s['pool_volume']/s['pool_tvl']<=0.25 for s in S)
        frac=[s['pool_volume']/s['pool_tvl']<=0.25 for s in S if s.get('pool_volume') and s.get('pool_tvl')]
        loss=False
        for s in S:
            p0=tick_pnl(a,ts(s['ts']))
            if p0 is None: continue
            p,_=true_state(a,rec,ts(s['ts']),p0)
            if p<=-10: loss=True;break
        c['turn<=0.25 ever']+=lowturn; c['pnl<=-10 ever']+=loss; c['both ever (not nec. same time)']+=lowturn and loss
        if frac: c['share_lowturn_snaps_sum']+=sum(frac)/len(frac)
        c['final<=-20']+=rec['pnl_pct']<=-20
        # flow
        if ce>FSTART:
            F=[f for f in ds['flow'].get(a,[]) if st_<=ts(f['ts'])<=ce]
            if F:
                c['flow covered']+=1
                sb=[f['data']['sell_1h']/f['data']['buy_1h'] for f in F if f['data'].get('buy_1h')]
                c['sb>=1.3 ever']+=any(x>=1.3 for x in sb)
                c['flow readings']+=len(F); c['readings sb>=1.3']+=sum(x>=1.3 for x in sb)
                c['buy_1h==0 readings']+=sum(1 for f in F if not f['data'].get('buy_1h'))
    c['share_lowturn_snaps_sum']=round(c['share_lowturn_snaps_sum']/max(1,c['with_snaps']),2)
    print(per,dict(c))
