import pickle,statistics as st,datetime as dt,collections
ds=pickle.load(open('v/ds.pkl','rb'))
from util import ts
n=0;nullv=0;zerov=0;nullt=0;turns=[];gaps=[];src=collections.Counter();keys=collections.Counter()
inwin=0
for a,v in ds['pop'].items():
    if v['kind']!='held': continue
    hs=ts(v['d']['hold_set_at']); ce=ts(v['rec']['recorded_at'])
    S=[s for s in ds['snaps'].get(a,[]) if hs<=ts(s['ts'])<=ce]
    prev=None
    for s in S:
        inwin+=1; src[s['_src']]+=1
        for k in ('pool_volume','pool_tvl'): keys[(k, 'present' if k in s else 'absent')]+=1
        pv=s.get('pool_volume'); pt=s.get('pool_tvl')
        if pv is None: nullv+=1
        elif pv==0: zerov+=1
        if pt is None: nullt+=1
        if pv and pt: turns.append(pv/pt)
        t=ts(s['ts'])
        if prev: gaps.append(t-prev)
        prev=t
print('snaps in hold windows',inwin,src,keys)
print('vol null',nullv,'vol zero',zerov,'tvl null',nullt)
turns.sort(); q=lambda p: turns[int(p*(len(turns)-1))]
print('turnover quantiles', [round(q(p),3) for p in (0,.01,.05,.1,.25,.5,.75,.9,.99,1)])
print('turn>20',sum(t>20 for t in turns),'turn<0.01',sum(t<0.01 for t in turns))
gaps.sort(); g=lambda p: gaps[int(p*(len(gaps)-1))]
print('gap s quantiles',[round(g(p)) for p in (0,.05,.25,.5,.75,.9,.95,.99,1)])
# positions with snapshots but missing vol entirely
small=collections.Counter()
ex=[]
for a,v in ds['pop'].items():
    if v['kind']!='held': continue
    S=ds['snaps'].get(a,[])
    for x,y in zip(S,S[1:]):
        d=ts(y['ts'])-ts(x['ts'])
        if d<30:
            small[(x['_src'],y['_src'])]+=1
            if len(ex)<4: ex.append((v['rec']['pool_name'],x['ts'],y['ts'],x.get('pnl_pct'),y.get('pnl_pct'),x.get('pool_volume'),y.get('pool_volume')))
print('near-dup consecutive',small); print(ex)
# flow vs pool volume
fl=[];
for a,v in ds['pop'].items():
    F=ds['flow'].get(a,[]); S=ds['snaps'].get(a,[])
    if not F or not S: continue
    st_=[(ts(s['ts']),s) for s in S]
    for f in F[::20]:
        t=ts(f['ts']); best=min(st_,key=lambda z:abs(z[0]-t))
        if abs(best[0]-t)<200 and best[1].get('pool_volume'):
            jv=f['data'].get('buy_1h',0)+f['data'].get('sell_1h',0)
            if jv>0: fl.append(best[1]['pool_volume']/jv)
fl.sort(); print('meteora pool_volume / jupiter 1h buy+sell (all venues): n',len(fl),[round(fl[int(p*(len(fl)-1))],3) for p in (.1,.25,.5,.75,.9)])
