import json,gzip,collections,sys,statistics as st
sys.path.insert(0,'v'); from util import ts
exec(open('v/pop.py').read().split("print('perf in period'")[0])
allperf=perf
byaddr={r['position']:r for r in allperf}
starts=collections.defaultdict(list)  # pool -> (start_t, addr, owner)
for a,p in pos.items():
    d=p.get('data',{}); pool=d.get('pool')
    s=d.get('adopted_at') or p.get('deployed_at') or d.get('deployed_at')
    if pool and s: starts[pool].append((ts(s),a,'operator' if d.get('adopted') else 'bot'))
def heldkind(r):
    p=pos.get(r['position']); d=(p or {}).get('data',{})
    if d.get('hold_mode') is True and d.get('hold_set_at'): return 'held'
    if d.get('ever_held') or r.get('was_held') or d.get('hold_set_at'): return 'released'
    return 'never/unknown'
for scope in ('held at close','all operator'):
    out=[]
    for r in rows:
        if owner(r)!='operator' or r.get('exit_family')!='manual' or r['pnl_pct']<=0: continue
        if scope=='held at close' and heldkind(r)!='held': continue
        ce=ts(r['recorded_at'])
        re=[(t,a) for t,a,o in starts.get(r['pool'],[]) if a!=r['position'] and ce<t<=ce+3600]
        out.append((r,re))
    n=len(out); k=sum(1 for r,re in out if re)
    print('\n##',scope,': manual profit closes',n,'re-opened same pool within 60 min:',k,'(D %d/%d, H %d/%d)'%(sum(1 for r,re in out if re and r['recorded_at']<'2026-11-09'),sum(1 for r,re in out if r['recorded_at']<'2026-11-09'),sum(1 for r,re in out if re and r['recorded_at']>='2026-11-09'),sum(1 for r,re in out if r['recorded_at']>='2026-11-09')))
    gaps=[];res=[];big=[]
    for r,re in out:
        if not re: continue
        t,a=min(re); gaps.append((t-ts(r['recorded_at']))/60)
        rr=byaddr.get(a)
        res.append((rr['pnl_sol_net'] if rr and rr.get('pnl_sol_net') is not None else None, rr['pnl_pct'] if rr else None))
        if r['pnl_pct']>=20: big.append((r['pool_name'],r['position'][:8],round(r['pnl_pct'],1),round((t-ts(r['recorded_at']))/60,1),a[:8],rr and round(rr['pnl_pct'],1),rr and rr.get('exit_family')))
    if gaps: print(' gap min median %.1f p75 %.1f'%(st.median(gaps),sorted(gaps)[int(.75*(len(gaps)-1))]))
    cl=[x for x in res if x[0] is not None]
    print(' re-opened closed',len(cl),'Σ net ◎%.3f'%sum(x[0] for x in cl),'median pct',cl and round(st.median(x[1] for x in cl),2),'wins',sum(x[0]>0 for x in cl),'open/unrecorded',len(res)-len(cl))
    # closes >= 20%
    o20=[(r,re) for r,re in out if r['pnl_pct']>=20]
    print(' of which closes >= 20%%: %d, re-opened %d'%(len(o20),sum(1 for r,re in o20 if re)), big)
