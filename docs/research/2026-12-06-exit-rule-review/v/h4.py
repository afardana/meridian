import sys,collections
sys.path.insert(0,'/private/tmp/claude-501/-Users-Angga-Repos-meridian/761265a4-8137-446b-83fe-2f68da13e683/scratchpad/exitreview/v')
from engine import *
def h4(a,v,vth=0.25,L=10,k=2,dedupe=True,null='reset',pnl='tick',win='hold',cost_mult=1.0,cap='record'):
    st_,ce=window(v,win); rec=v['rec']; sc=scale(a,rec)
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
        if pnl=='tick': p=tick_pnl(a,t)
        else: p=s.get('pnl_pct')
        if p is None: continue           # no usable PnL: neither counts nor resets
        p=p*sc
        if pv is None or not pt:
            if null=='reset': run=0; continue
            elif null=='skip': continue
            else:
                if not pt: run=0; continue
                pv=0.0
        ok=(pv/pt<=vth) and (p<=-L)
        run=run+1 if ok else 0
        if run>=k:
            c=None
            if cap=='fire':
                pu=s.get('pnl_usd'); pp=s.get('pnl_pct')
                if pu is not None and pp and abs(pp)>2: c=pu/pp*100
            return dict(a=a,pair=rec['pool_name'],t=t,p=p,snap_p=(s.get('pnl_pct') or 0)*sc,turn=pv/pt,final=rec['pnl_pct'],capital=rec['amount_sol'],cap_fire=c,
                        d=delta(a,rec,p,base_share(s),cost_mult,c),early_min=(ce-t)/60,period='D' if ce<SPLIT else 'H',fam=rec.get('exit_family'),pool=rec['pool'],src=s['_src'])
    return None
def run(owner='operator',kinds=('held',),**kw):
    out={'D':[],'H':[]}
    for a,v in population(owner,kinds):
        f=h4(a,v,**kw)
        if f: out[f['period']].append(f)
    return out
if __name__=='__main__':
    import datetime as dt
    R=run()
    for per in 'DH':
        print(per,summarize(R[per]))
        for f in sorted(R[per],key=lambda f:f['t']):
            print('  %-16s %s %s fire %6.1f%% (snap %6.1f) turn %.3f final %6.1f cap %.3f capF %s d %+.3f early %6.0f %s'%(f['pair'],f['a'][:8],dt.datetime.utcfromtimestamp(f['t']).strftime('%m-%d %H:%M'),f['p'],f['snap_p'],f['turn'],f['final'],f['capital'],None if f['cap_fire'] is None else round(f['cap_fire'],3),f['d'],f['early_min'],f['fam']))
