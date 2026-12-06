import pickle,bisect,statistics as st
from util import ts
ds=pickle.load(open('/private/tmp/claude-501/-Users-Angga-Repos-meridian/761265a4-8137-446b-83fe-2f68da13e683/scratchpad/exitreview/v/ds.pkl','rb'))
SPLIT=ts('2026-11-09T00:00:00Z')
DOUBLED=('FM34tCS1','2rZ62tQj','DsLQcv6k','9gH8jqU9','6f27z4B8')
# tick arrays
T={}
for a,L in ds['ticks'].items():
    L=sorted(L); T[a]=([x[0] for x in L],[x[2] for x in L],[x[1] for x in L])
def tick_pnl(a,t,mode='robust',maxage=600):
    """value at or before t; robust = median of last 3 distinct values within maxage"""
    if a not in T: return None
    tt,pp,_=T[a]; i=bisect.bisect_right(tt,t)-1
    if i<0 or t-tt[i]>maxage: return None
    if mode=='last': return pp[i]
    vals=[];j=i;prev=object()
    while j>=0 and t-tt[j]<=maxage and len(vals)<3:
        if pp[j] is not None and pp[j]!=prev: vals.append(pp[j]); prev=pp[j]
        j-=1
    return st.median(vals) if vals else None
def last_tick(a,before):
    tt,pp,_=T[a]; i=bisect.bisect_right(tt,before)-1
    vals=[];prev=object();j=i
    while j>=0 and len(vals)<3:
        if pp[j]!=prev: vals.append(pp[j]); prev=pp[j]
        j-=1
    return st.median(vals) if vals else None
def scale(a,rec):
    if not any(a.startswith(p) for p in DOUBLED): return 1.0
    lt=last_tick(a,ts(rec['recorded_at'])+60)
    return rec['pnl_pct']/lt if lt else 1.0
def slip_ratio(rec):
    s=rec.get('exit_slippage_sol'); es=rec.get('exit_swap') or {}
    rcv=es.get('sol_received')
    if s is not None and rcv and rcv>0 and s>=0: return s/(rcv+s)
    return 0.003
def delta(a,rec,pnl_fire,base_share,cost_mult=1.0,capital=None):
    cap=capital if capital is not None else rec['amount_sol']
    val=cap*(1+pnl_fire/100)
    cost=(max(0,base_share)*val*slip_ratio(rec))*cost_mult+0.00002
    cf=pnl_fire*cap/100-cost
    real=rec['pnl_pct']*rec['amount_sol']/100-(rec.get('exit_slippage_sol') or 0)
    return cf-real
def base_share(s):
    x=s.get('liq_x_usd') or 0; y=s.get('liq_y_usd') or 0
    return x/(x+y) if x+y>0 else 0.5
def window(v,kind='hold'):
    d=v['d'];rec=v['rec'];ce=ts(rec['recorded_at'])
    if kind=='hold': st_=ts(d['hold_set_at'])
    else: st_=ts(d.get('adopted_at') or v['posrow'].get('deployed_at') or d.get('deployed_at'))
    return st_,ce
def population(owner='operator',kinds=('held',)):
    for a,v in ds['pop'].items():
        if v['kind'] in kinds and (owner is None or v['owner']==owner): yield a,v
def summarize(F):
    import math
    n=len(F); S=sum(f['d'] for f in F); b=sum(f['d']>0 for f in F); w=sum(f['d']<0 for f in F)
    big=max(F,key=lambda f:abs(f['d'])) if F else None
    wo=S-(big['d'] if big else 0)
    Fs=sorted(F,key=lambda f:f['t']); h=n//2
    h1=sum(f['d'] for f in Fs[:h]); h2=sum(f['d'] for f in Fs[h:])
    return dict(n=n,S=round(S,3),b=b,w=w,wo=round(wo,3),big=(big['pair'],big['a'][:8],round(big['d'],3)) if big else None,halves=(round(h1,2),round(h2,2)))
DILUTED=('aUCZtAUG','4fz7zmt7','FNdbkic2')+DOUBLED
_BR={}
def basis_series(a,cap):
    if a in _BR: return _BR[a]
    L=[]
    for s in ds['snaps'].get(a,[]):
        p=s.get('pnl_pct'); u=s.get('pnl_usd')
        if p is not None and u is not None and abs(p)>3: L.append((ts(s['ts']),u/p*100/cap))
    _BR[a]=([x[0] for x in L],[x[1] for x in L]); return _BR[a]
def ratio_at(a,cap,t):
    tt,rr=basis_series(a,cap)
    if not tt: return 1.0
    i=bisect.bisect_right(tt,t)-1
    if i<0: i=0
    # pick nearest of i,i+1
    if i+1<len(tt) and abs(tt[i+1]-t)<abs(tt[i]-t): i+=1
    return rr[i]
def true_state(a,rec,t,pct_tick):
    """returns (pct_true, capital_true_at_t)"""
    cap=rec['amount_sol']
    if any(a.startswith(p) for p in DOUBLED):
        return pct_tick*scale(a,rec), cap
    if any(a.startswith(p) for p in DILUTED):
        r=ratio_at(a,cap,t); return pct_tick*r, cap
    r=ratio_at(a,cap,t)
    if abs(r-1)<0.05: r=1.0
    return pct_tick, cap*r
def delta2(a,rec,pct,capf,bshare,cost_mult=1.0):
    """proportional: capital at fire assumed to end at the record's final %"""
    rc=rec['amount_sol']; slip=(rec.get('exit_slippage_sol') or 0)*capf/rc
    val=capf*(1+pct/100); cost=max(0,bshare)*val*slip_ratio(rec)*cost_mult+0.00002
    return (pct*capf/100-cost)-(rec['pnl_pct']*capf/100-slip)
