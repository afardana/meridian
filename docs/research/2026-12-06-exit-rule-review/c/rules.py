from engine import *
import itertools
def sc(i): return i['scale']
def P(i,z): return z[2]*i['scale']
# ---- tick rules
def r_level(X):
    def f(i,R,T):
        return confirm2(R, lambda k: P(i,R[k])<=-X, i['close'])
    return f
def r_dwell(L,Tm):
    def f(i,R,T):
        return dwell(R, lambda k: P(i,R[k])<=-L, Tm, i['close'])
    return f
def r_price(X):
    def f(i,R,T):
        eb=i['entry_bin']
        if eb is None: return None
        thr=math.log(1-X/100)/math.log(1+i['bs'])
        return confirm2(R, lambda k: (R[k][1]-eb)<=thr, i['close'])
    return f
def r_roundtrip(Pk,L):
    def f(i,R,T):
        peak=None; pend=[]
        flags=[]
        for k,z in enumerate(R):
            v=P(i,z)
            ref=peak if peak is not None else -1e9
            if v>ref:
                pend.append(v)
                if len(pend)>=2: peak=min(pend[-2:]); pend=[]
            else: pend=[]
            flags.append(peak is not None and peak>=Pk and v<=-L)
        return confirm2(R, lambda k: flags[k], i['close'])
    return f
def r_fast(S,W,L):
    def f(i,R,T):
        flags=[]; dq=[]
        for k,z in enumerate(R):
            v=P(i,z); dq.append((z[0],v))
            while dq and dq[0][0]<z[0]-W*60: dq.pop(0)
            mx=max(x[1] for x in dq)
            flags.append(v<=mx-S and v<=-L)
        return confirm2(R, lambda k: flags[k], i['close'])
    return f
def r_young(A,L):
    def f(i,R,T):
        if i['token_age'] is None or i['token_age']>=A: return None
        return confirm2(R, lambda k: P(i,R[k])<=-L, i['close'])
    return f
def r_below(B,Tm):
    def f(i,R,T):
        def lo_at(t):
            s=snap_before(i,t)
            return s['lo'] if s and s.get('lo') is not None else i['range'][0]
        return dwell(R, lambda k: lo_at(R[k][0]) is not None and lo_at(R[k][0])-R[k][1]>=B, Tm, i['close'])
    return f
# ---- snapshot rules
def r_tvl(Y,L):
    def f(i,R,T):
        et=i['entry_tvl']
        if not et: return None
        pts=[(s['t'],s) for s in i['S'] if i['w0']<=s['t']<i['close'] and s.get('tvl')]
        return series_confirm(pts, lambda t,s,z: s['tvl']<=Y/100*et and P(i,z)<=-L, R, T)
    return f
def r_turn(v,L):
    def f(i,R,T):
        pts=[(s['t'],s) for s in i['S'] if i['w0']<=s['t']<i['close'] and s.get('tvl') and s.get('vol') is not None]
        return series_confirm(pts, lambda t,s,z: s['vol']/s['tvl']<=v and P(i,z)<=-L, R, T)
    return f
# ---- flow rules
def r_sell(rr,L):
    def f(i,R,T):
        pts=[(t,d) for (t,kind,cond,d) in i['F'] if i['w0']<=t<i['close']]
        def c(t,d,z):
            b=d.get('buy_1h') or 0; s=d.get('sell_1h') or 0
            return b>0 and s/b>=rr and P(i,z)<=-L
        return series_confirm(pts, c, R, T)
    return f
def r_liq(q,L):
    def f(i,R,T):
        pts=[(t,d) for (t,kind,cond,d) in i['F'] if i['w0']<=t<i['close']]
        st={'pk':None}
        out=[]
        prev=False
        for t,d in pts:
            z=pnl_at(R,T,t); lq=d.get('liquidity_usd')
            if lq is None or z is None: prev=False; continue
            pk=st['pk']; c= pk is not None and lq<=q*pk and P(i,z)<=-L
            st['pk']=lq if pk is None else max(pk,lq)
            if c and prev: return t,z
            prev=c
        return None
    return f
def r_holder(h,L):
    def f(i,R,T):
        pts=[(t,d) for (t,kind,cond,d) in i['F'] if i['w0']<=t<i['close']]
        pk=None; prev=False
        for t,d in pts:
            z=pnl_at(R,T,t); hv=d.get('holders')
            if hv is None or z is None: prev=False; continue
            c= pk is not None and hv<=(1-h/100)*pk and P(i,z)<=-L
            pk=hv if pk is None else max(pk,hv)
            if c and prev: return t,z
            prev=c
        return None
    return f
FAM={}
FAM['B0']=[(f'loss<=-{X}',r_level(X)) for X in (10,15,20,25,35)]
FAM['H1']=[(f'L{L} T{Tm}',r_dwell(L,Tm)) for L in (10,15,20,25) for Tm in (30,60,120,240)]
FAM['H2']=[(f'price<=-{X}%',r_price(X)) for X in (30,40,50,60)]
FAM['H3']=[(f'tvl<={Y}% L{L}',r_tvl(Y,L)) for Y in (25,40,60) for L in (0,10,20)]
FAM['H4']=[(f'turn<={v} L{L}',r_turn(v,L)) for v in (0.05,0.1,0.25) for L in (0,10,20)]
FAM['H5']=[(f'peak>={Pk} L{L}',r_roundtrip(Pk,L)) for Pk in (10,20) for L in (0,10,20)]
FAM['H6']=[(f'S{S} W{W} L{L}',r_fast(S,W,L)) for S in (10,20) for W in (10,30) for L in (10,20)]
FAM['H7']=[(f'age<{A}h L{L}',r_young(A,L)) for A in (24,72) for L in (15,20,25,35)]
FAM['H8']=[(f'below>={B} T{Tm}',r_below(B,Tm)) for B in (10,30) for Tm in (30,120,360)]
FAM['H9']=[(f'sb1h>={rr} L{L}',r_sell(rr,L)) for rr in (1.3,1.6,2.0) for L in (0,10,20)]
FAM['H10']=[(f'liq<={q}pk L{L}',r_liq(q,L)) for q in (0.5,0.7) for L in (10,20)]
FAM['HX_holders']=[(f'holders<=-{h}% L{L}',r_holder(h,L)) for h in (5,) for L in (0,10)]
FAM['N1']=[(f'L{L} T{Tm}',r_dwell(L,Tm)) for L in (5,8,10) for Tm in (60,120,240)]
FAM['N3']=[(f'tvl<={Y}% L{L}',r_tvl(Y,L)) for Y in (40,60,80) for L in (0,5)]
FAM['N4']=[(f'turn<={v} L{L}',r_turn(v,L)) for v in (0.05,0.1,0.25) for L in (0,5)]
FAM['N5']=[(f'peak>={Pk} L{L}',r_roundtrip(Pk,L)) for Pk in (3,5) for L in (3,5)]
FAM['N6']=[(f'S{S} W{W} L5',r_fast(S,W,5)) for S in (5,10) for W in (5,15)]
FAM['N7']=[(f'age<24h L{L}',r_young(24,L)) for L in (8,10,12)]
FAM['N9']=[(f'sb1h>={rr} L{L}',r_sell(rr,L)) for rr in (1.3,1.6,2.0) for L in (3,5,8)]
def popof(i):
    if i['recon'] not in ('ok','rescaled'): return None
    if i['held_close']: return 'P1'
    if i['released']: return None
    return 'P2'
if __name__=='__main__':
    res=[]
    for p,i in I.items():
        pop=popof(i)
        if pop is None: continue
        R=wreadings(i); T=[z[0] for z in R]
        if not R: continue
        for fam,vars_ in FAM.items():
            if (fam[0] in 'BH')!=(pop=='P1'): continue
            for vn,fn in vars_:
                r=fn(i,R,T)
                if r is None: continue
                ft,z=r
                if ft>=i['close']: continue
                o=outcome(i,ft,z); o3=outcome(i,ft,z,3.0)
                o.update(fam=fam,var=vn,pop=pop,delta3=o3['delta'])
                res.append(o)
    pickle.dump(res,open(C+'fires.pkl','wb'))
    print(len(res))
