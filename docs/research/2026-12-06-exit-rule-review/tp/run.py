import sys; sys.path.insert(0,'tp')
from tp import *
import json
def owin(v,win):
    d=v['d']; rec=v['rec']; ce=ts(rec['recorded_at'])
    if win=='hold': return ts(d['hold_set_at']),ce
    s=d.get('adopted_at') or v['posrow'].get('deployed_at') or d.get('deployed_at'); return ts(s),ce
def grace_end(v):
    d=v['d']
    if d.get('adopted') and d.get('adopted_at'): return ts(d['adopted_at'])+GRACE
    return None
CACHE={}
def get(a,v):
    if a not in CACHE:
        S=series(a,v); CACHE[a]=(S,distinct([x for x in S if x[3]]),distinct(S))
    return CACHE[a]
def range_status(a,v,t,b):
    s=snap_before(a,t); lo=s.get('lower_bin'); hi=s.get('upper_bin')
    if lo is None: lo=v['posrow'].get('lower_bin'); hi=v['posrow'].get('upper_bin')
    if b is None or lo is None: return '?',0.5
    if b>hi: return 'above',0.0
    if b<lo: return 'below',base_share(s) if s else 1.0
    return 'in',base_share(s) if s else 0.5
def evaluate(T_,win='hold',kinds=('held',),use_grace=True,cost=1.0,owner=None):
    F=[];REJ=[]
    for a,v in ds['pop'].items():
        if v['kind'] not in kinds or (owner and v['owner']!=owner) or a not in T: continue
        st_,ce=owin(v,win); ge=grace_end(v) if use_grace else None
        S,Dt,Dr=get(a,v); rec=v['rec']
        f=fire(Dt,T_,st_,ce,ge); fr=fire(Dr,T_,st_,ce,ge)
        if fr and (not f or f[1]>fr[1]+60):
            i,t,p=fr; bad=[x for x in S if abs(x[0]-t)<=120 and not x[3]]
            REJ.append(dict(a=a,pair=rec['pool_name'],owner=v['owner'],t=t,p=p,why=(bad[0][4] if bad else 'raw confirm only on untrusted'),later_true=(f[1],f[2]) if f else None,final=rec['pnl_pct']))
        if not f: continue
        i,t,p=f; b=Dt[i][1]
        _,capf=true_state(a,rec,t,Dt[i][2])
        rs,bsh=range_status(a,v,t,b)
        d=delta2(a,rec,p,capf,bsh,cost)
        later=confirmed_max(Dt,t,ce)
        above=sum(max(0,min(y[0],ce)-x[0]) for x,y in zip(Dt,Dt[1:]) if x[0]>=t-60 and x[0]<=ce and x[2]>=T_)/60
        first_above=next((x[0] for x in Dt if x[0]>=st_ and x[2]>=T_),t)
        bin0=next((x[1] for x in Dt if x[0]>=st_),None)
        F.append(dict(a=a,pair=rec['pool_name'],owner=v['owner'],pool=rec['pool'],t=t,p=p,bin=b,bin0=bin0,bs=rec.get('bin_step'),capf=capf,caprec=rec['amount_sol'],
            final=rec['pnl_pct'],later=later,min_close=(ce-t)/60,fam=rec.get('exit_family'),reason=(rec.get('close_reason') or '')[:70],rs=rs,bsh=bsh,d=d,
            period='D' if ce<SPLIT else 'H',above_min=above,valsol=capf*(1+p/100),snap_p=snap_before(a,t).get('pnl_pct'),win_start=st_,ce=ce,
            hold_peak=rec.get('hold_peak_pnl_pct'),mfe=rec.get('mfe_pnl_pct'),netsol=rec.get('pnl_sol_net')))
    return F,REJ
if __name__=='__main__':
    for own in ('operator','bot'):
        print('=== owner',own)
        for T_ in TGRID:
            F,R=evaluate(T_,owner=own)
            for per in 'DH':
                FF=[f for f in F if f['period']==per]
                print(' T=%d %s'%(T_,per),summarize(FF) if FF else 'n=0','rej',sum(1 for r in R if (ts_:=r['t']) and ('D' if r['t']<SPLIT else 'H')==per))
