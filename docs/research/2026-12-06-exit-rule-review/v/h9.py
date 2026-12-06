import sys,collections,json,bisect,statistics as st; sys.path.insert(0,'v')
from engine import *
import datetime as dt
SN={a:([ts(s['ts']) for s in L],L) for a,L in ds['snaps'].items()}
def snap_before(a,t):
    tt,L=SN.get(a,([],[])); i=bisect.bisect_right(tt,t)-1
    return L[i] if i>=0 else (L[0] if L else {})
def h9(a,v,r=1.3,L=None,k=2,win='hold',cost_mult=1.0,minvol=0,dedupe=True,field='1h'):
    st_,ce=window(v,win); rec=v['rec']
    F=[f for f in ds['flow'].get(a,[]) if st_<=ts(f['ts'])<=ce]
    if dedupe:
        D=[]
        for f in F:
            if D and ts(f['ts'])-ts(D[-1]['ts'])<60: D[-1]=f; continue
            D.append(f)
        F=D
    run=0
    for f in F:
        d=f['data']; t=ts(f['ts'])
        b=d.get('buy_'+field); s=d.get('sell_'+field)
        if b is None or s is None: continue
        if b+s<minvol: run=0; continue
        ratio=s/b if b>0 else float('inf')
        p0=tick_pnl(a,t)
        if p0 is None: continue
        p,capf=true_state(a,rec,t,p0)
        ok=ratio>=r and (L is None or p<=-L)
        run=run+1 if ok else 0
        if run>=k:
            sn=snap_before(a,t)
            return dict(a=a,pair=rec['pool_name'],t=t,p=p,ratio=ratio,vol=b+s,final=rec['pnl_pct'],capital=rec['amount_sol'],capf=capf,
                        d=delta2(a,rec,p,capf,base_share(sn),cost_mult),d_rec=delta(a,rec,p,base_share(sn),cost_mult),
                        early_min=(ce-t)/60,period='D' if ce<SPLIT else 'H',fam=rec.get('exit_family'),pool=rec['pool'],reason=rec.get('close_reason'),pc=(rec.get('post_close') or {}).get('exit_quality'))
    return None
def run(owner='operator',kinds=('held',),**kw):
    out={'D':[],'H':[]}
    for a,v in population(owner,kinds):
        f=h9(a,v,**kw)
        if f: out[f['period']].append(f)
    return out
def covered(owner='operator',win='hold'):
    n=0
    for a,v in population(owner,('held',)):
        st_,ce=window(v,win)
        if any(st_<=ts(f['ts'])<=ce for f in ds['flow'].get(a,[])): n+=1
    return n
if __name__=='__main__':
    print('covered held operator positions',covered())
    R=run()
    for per in 'DH':
        s=summarize(R[per]); s2=summarize([dict(f,d=f['d_rec']) for f in R[per]])
        print(per,s,'| record-cap S',s2['S'],s2['b'],s2['w'],s2['wo'])
        for f in sorted(R[per],key=lambda f:f['t']):
            pcq=f['pc'] or {}
            print('  %-15s %s %s UTC fire %6.1f%% sb %.2f vol1h $%.0f final %6.1f cap rec %.3f fire %.3f d %+.3f d_rec %+.3f early %5.0fm %-10s %s m60 %s'%(f['pair'],f['a'][:8],dt.datetime.utcfromtimestamp(f['t']).strftime('%m-%d %H:%M'),f['p'],f['ratio'],f['vol'],f['final'],f['capital'],f['capf'],f['d'],f['d_rec'],f['early_min'],f['fam'],pcq.get('verdict'),pcq.get('move_pct')))
        if R[per]:
            print('  median fire pnl',st.median(f['p'] for f in R[per]),'median early h',round(st.median(f['early_min'] for f in R[per])/60,1))
