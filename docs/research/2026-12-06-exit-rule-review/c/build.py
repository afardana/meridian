import sys, pickle, numpy as np, pandas as pd
sys.path.insert(0,'.')
from common import *
P=load_perf(); POS=load_positions()
S=[r for r in P if ts(r['recorded_at'])>=DISC0 and not r.get('rebalance_leg')]
# one record per position (last)
byp={}
for r in S: byp[r['position']]=r
want=set(byp)
print('records',len(S),'positions',len(want))
# ticks
t=pd.read_csv(D+'ticks_poller.csv.gz',header=None,names=['p','t','b','pnl'],dtype={'p':'category','t':'float64','b':'float64','pnl':'float64'})
t=t[t.p.isin(want)]
TK={}
for p,g in t.groupby('p',observed=True):
    g=g.sort_values('t'); TK[p]=(g.t.values,g.b.values,g.pnl.values)
del t
print('with ticks',len(TK))
# snapshots
SN=collections.defaultdict(dict)
for l in gzip.open(D+'pool_snapshots_archive.jsonl.gz','rt'):
    r=json.loads(l); it=r['item']; p=it.get('position')
    if p in want: SN[p][it['ts']]=it
s=gzip.open(D+'pool_memory.json.gz','rt').read()
try: pm=json.loads(s)
except Exception: pm=json.loads(s.replace('\\\\"','\\\\\\"'))
for pool,v in pm.items():
    for it in v.get('snapshots') or []:
        p=it.get('position')
        if p in want: SN[p][it['ts']]=it
SN={p:sorted(v.values(),key=lambda x:x['ts']) for p,v in SN.items()}
print('with snaps',len(SN))
FL=collections.defaultdict(list)
for l in gzip.open(D+'flow_readings.jsonl.gz','rt'):
    r=json.loads(l)
    if r['position_address'] in want: FL[r['position_address']].append((ts(r['ts']),r['kind'],r['conditions'],r['data']))
print('with flow',len(FL))
out={}
for p,r in byp.items():
    pr=POS.get(p); d=pr['data'] if pr else {}
    out[p]=dict(rec=r,pos={k:d.get(k) for k in ['adopted','adopted_at','hold_mode','hold_set_at','ever_held','hold_downside_shadow','profit_grace_until','profit_grace_released_at','deployed_at','active_bin_at_deploy','entry_tvl','base_token_created_at','last_capital_rebase','rebalance_count','straddle_count','in_place_rerange_count','bin_range','amount_sol','hold_thin_limit_exempt','closed_at','strategy']},
                deployed_at=(pr or {}).get('deployed_at'),
                ticks=TK.get(p), snaps=SN.get(p,[]), flows=sorted(FL.get(p,[]),key=lambda x:x[0]))
pickle.dump(out,open(C+'ds.pkl','wb'))
