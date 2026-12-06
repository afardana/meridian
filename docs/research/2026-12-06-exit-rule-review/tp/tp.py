import sys,collections,bisect,datetime as dt,statistics as st
sys.path.insert(0,'/private/tmp/claude-501/-Users-Angga-Repos-meridian/761265a4-8137-446b-83fe-2f68da13e683/scratchpad/exitreview/v')
from engine import *
TGRID=(20,30,45,60,80)
GRACE=3600
def U(t): return dt.datetime.utcfromtimestamp(t).strftime('%m-%d %H:%M')
SN={a:([ts(s['ts']) for s in L],L) for a,L in ds['snaps'].items()}
def snap_before(a,t):
    tt,L=SN.get(a,([],[])); i=bisect.bisect_right(tt,t)-1
    return L[i] if i>=0 else (L[0] if L else {})
def cap_change_windows(a,v):
    """untrusted intervals around capital changes: from snapshot basis jumps + last_capital_rebase"""
    rec=v['rec']; cap=rec['amount_sol']; W=[]
    tt,rr=basis_series(a,cap)
    for i in range(1,len(tt)):
        if abs(rr[i]/rr[i-1]-1)>0.05: W.append((tt[i-1]-300,tt[i]+120))
    lcr=v['d'].get('last_capital_rebase')
    if lcr and lcr.get('at'): t=ts(lcr['at']); W.append((t-900,t+180))
    return W
def series(a,v):
    """returns list of (t,bin,p_true,trusted,why) for all ticks of the position"""
    rec=v['rec']; bs=rec.get('bin_step') or v['d'].get('bin_step') or 100
    tt,pp,bb=T[a]; W=cap_change_windows(a,v); out=[]; ref=None; pend=None
    for t,p,b in zip(tt,pp,bb):
        if p is None or p<=-99.9: continue
        p,_=true_state(a,rec,t,p)
        if b is None: out.append((t,b,p,False,'nobin')); continue
        if any(x<=t<=y for x,y in W):
            out.append((t,b,p,False,'capchange')); ref=None; pend=None; continue
        if ref is None: ref=(p,b,t); out.append((t,b,p,True,'seed')); continue
        rp,rb,_=ref; up=max(0,b-rb); dn=max(0,rb-b)
        aup=(100+rp)*((1+bs/1e4)**up-1)+5; adn=(100+rp)*(1-(1+bs/1e4)**(-dn))+5
        ok=(p-rp)<=aup and (rp-p)<=adn
        if ok: ref=(p,b,t); pend=None; out.append((t,b,p,True,'ok')); continue
        if pend is None: pend=t
        if t-pend>=900: ref=(p,b,t); pend=None; out.append((t,b,p,True,'stood15')); continue
        out.append((t,b,p,False,'unexplained %s%.1fpp vs ref %.1f, bins %+d'%('+' if p>rp else '-',abs(p-rp),rp,b-rb)))
    return out
def distinct(S):
    D=[]
    for x in S:
        if D and D[-1][2]==x[2] and D[-1][1]==x[1]: D[-1]=(D[-1][0],x[1],x[2],D[-1][3],D[-1][4],x[0]); continue
        D.append((x[0],x[1],x[2],x[3],x[4],x[0]))   # t_first,bin,p,trusted,why,t_last
    return D
def fire(D,T_,st_,ce,grace_end=None):
    """first confirmation of p>=T inside [st_,ce]: two consecutive distinct values >=T, or one standing 30 s"""
    prev=None
    for i,x in enumerate(D):
        t,b,p=x[0],x[1],x[2]
        if t>ce: break
        if grace_end and t<grace_end: prev=x if p>=T_ else None; continue
        if p>=T_ and t>=st_:
            if prev is not None and prev[2]>=T_: return i,t,p
            nxt=D[i+1][0] if i+1<len(D) else ce
            if min(nxt,ce)-t>=30: return i,t+30,p
            prev=x
        else: prev=x if p>=T_ else None
    return None
def confirmed_max(D,t0,t1):
    m=None
    for x,y in zip(D,D[1:]):
        if t0<=y[0]<=t1:
            v=min(x[2],y[2]); m=v if m is None or v>m else m
    for x,nx in zip(D,D[1:]+[None]):
        if t0<=x[0]<=t1 and nx and nx[0]-x[0]>=30: m=x[2] if m is None or x[2]>m else m
    return m
