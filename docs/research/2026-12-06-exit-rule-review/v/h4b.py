import sys; sys.path.insert(0,'v')
from engine import *
import datetime as dt
def h4(a,v,vth=0.25,L=10,k=2,dedupe=True,pnl='tick',win='hold',cost_mult=1.0,turn_floor=None):
    st_,ce=window(v,win); rec=v['rec']
    S=[s for s in ds['snaps'].get(a,[]) if st_<=ts(s['ts'])<=ce]
    if dedupe:
        D=[]
        for s in S:
            if D and ts(s['ts'])-ts(D[-1]['ts'])<60: D[-1]=s; continue
            D.append(s)
        S=D
    run=0
    for s in S:
        t=ts(s['ts']); pv=s.get('pool_volume'); pt=s.get('pool_tvl')
        p0=tick_pnl(a,t) if pnl=='tick' else s.get('pnl_pct')
        if p0 is None: continue
        p,capf=true_state(a,rec,t,p0)
        if pv is None or not pt: run=0; continue
        ok=(pv/pt<=vth) and (p<=-L)
        run=run+1 if ok else 0
        if run>=k:
            d_rec=delta(a,rec,p,base_share(s),cost_mult)
            d_prop=delta2(a,rec,p,capf,base_share(s),cost_mult)
            return dict(a=a,pair=rec['pool_name'],t=t,p=p,p_raw=p0,snap_p=s.get('pnl_pct'),turn=pv/pt,final=rec['pnl_pct'],capital=rec['amount_sol'],capf=capf,
                        d=d_prop,d_rec=d_rec,early_min=(ce-t)/60,period='D' if ce<SPLIT else 'H',fam=rec.get('exit_family'),pool=rec['pool'],close_reason=rec.get('close_reason'))
    return None
def run(owner='operator',kinds=('held',),**kw):
    out={'D':[],'H':[]}
    for a,v in population(owner,kinds):
        f=h4(a,v,**kw)
        if f: out[f['period']].append(f)
    return out
def show(R,detail=True):
    for per in 'DH':
        s=summarize(R[per]); s2=summarize([dict(f,d=f['d_rec']) for f in R[per]])
        print(per,'proportional',s,' | record-capital method S',s2['S'],s2['b'],'/',s2['w'])
        if detail:
          for f in sorted(R[per],key=lambda f:f['t']):
            print('  %-15s %s %s UTC fire %6.1f%% (tick %6.1f snap %6.1f) turn %.3f final %6.1f cap rec %.3f fire %.3f d_prop %+.3f d_rec %+.3f early %5.0fm %s'%(f['pair'],f['a'][:8],dt.datetime.utcfromtimestamp(f['t']).strftime('%m-%d %H:%M'),f['p'],f['p_raw'],f['snap_p'] or 0,f['turn'],f['final'],f['capital'],f['capf'],f['d'],f['d_rec'],f['early_min'],f['fam']))
if __name__=='__main__': show(run())
