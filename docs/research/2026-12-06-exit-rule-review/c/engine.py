import sys, pickle, numpy as np, bisect
sys.path.insert(0,'.')
from common import *
I=pickle.load(open(C+'prep.pkl','rb'))
def wreadings(i):
    R=[z for z in i['R'] if i['w0']<=z[0]<i['close']]
    return R
def pnl_at(R,ts_,t):
    k=bisect.bisect_right(ts_,t)-1
    return R[k] if k>=0 else None
def confirm2(R, cond, close):
    """cond(idx)->bool on readings; fire on 2 consecutive distinct true readings or one standing >=45s"""
    n=0
    for k,z in enumerate(R):
        if cond(k):
            n+=1
            if n>=2: return z[0], z
            nxt=R[k+1][0] if k+1<len(R) else close
            if min(nxt,close)-z[0]>=45: return z[0]+45, z
        else: n=0
    return None
def dwell(R, cond, T, close):
    st=None
    for k,z in enumerate(R):
        if cond(k):
            if st is None: st=z[0]
            nxt=R[k+1][0] if k+1<len(R) else close
            fire=st+T*60
            if fire<=min(nxt,close): return max(fire,z[0]), z
        else: st=None
    return None
def series_confirm(points, cond, R, ts_):
    """points: list of (t,obj). cond(t,obj,reading)->bool; 2 consecutive true"""
    prev=False
    for t,o in points:
        z=pnl_at(R,ts_,t)
        if z is None: prev=False; continue
        c=cond(t,o,z)
        if c and prev: return t, z
        prev=c
    return None
def snap_before(i,t):
    S=i['S']; best=None
    for s in S:
        if s['t']<=t: best=s
        else: break
    return best
def share_at(i,t,b):
    s=snap_before(i,t)
    lo,hi=(s['lo'],s['hi']) if s and s.get('lo') is not None else i['range']
    if lo is None or hi is None: return 0.5
    if b<lo: return 1.0
    if b>hi: return 0.0
    return (hi-b)/(hi-lo+1)
def outcome(i, fire_t, z, costmult=1.0):
    C=i['cap']; Cf=C; topup=False; capunc=False
    cr=i['cr']
    if cr and cr.get('last_at') and fire_t<ts(cr['last_at']):
        if (cr.get('count') or 1)==1 and cr.get('from_sol'):
            Cf=cr['from_sol']; topup=cr.get('to_sol',0)>Cf
        else: capunc=True
    pf=z[2]*i['scale']
    sh=share_at(i,fire_t,z[1])
    cost=sh*Cf*max(0,1+pf/100)*i['ratio']*costmult+0.00002
    if i['act_cost'] is not None: ac=i['act_cost']
    else:
        R=i['R']; lb=R[-1][1] if R else z[1]
        ac=share_at(i,i['close'],lb)*C*max(0,1+i['pnl']/100)*i['ratio']+0.00002
    actual=i['pnl']*C/100-ac
    cf=pf/100*Cf-cost
    return dict(p=i['p'],name=i['name'],own=i['own'],per=i['per'],close=i['close'],fire=fire_t,min_before=(i['close']-fire_t)/60,
                pnl_fire=pf,pnl_final=i['pnl'],cap=C,cap_fire=Cf,delta=cf-actual,cf=cf,actual=actual,topup=topup,capunc=capunc,recon=i['recon'],share=sh)
