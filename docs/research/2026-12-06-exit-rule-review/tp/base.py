import sys; sys.path.insert(0,'tp')
from run import *
rows=[]
for a,v in ds['pop'].items():
    if a not in T: continue
    rec=v['rec']; S,Dt,Dr=get(a,v)
    for win in (('hold',) if v['kind']=='held' else ())+('adopt',):
        st_,ce=owin(v,win)
        m=confirmed_max(Dt,st_,ce); mr=confirmed_max(Dr,st_,ce)
        rows.append(dict(a=a,pair=rec['pool_name'],owner=v['owner'],kind=v['kind'],win=win,per='D' if ce<SPLIT else 'H',m=m,mr=mr,final=rec['pnl_pct'],hp=rec.get('hold_peak_pnl_pct'),mfe=rec.get('mfe_pnl_pct'),cap=rec['amount_sol'],net=rec.get('pnl_sol_net'),fam=rec.get('exit_family')))
for own in ('operator','bot'):
  for kind,win in (('held','hold'),('held','adopt'),('released','adopt')):
    for per in 'DH':
        R=[r for r in rows if r['owner']==own and r['kind']==kind and r['win']==win and r['per']==per]
        if not R: continue
        ms=[r['m'] for r in R if r['m'] is not None]
        print(own,kind,win,per,'n',len(R),'with max',len(ms),'reached',{t:sum(m>=t for m in ms) for t in (20,30,45,60,80,100)},'raw reached45',sum((r['mr'] or -999)>=45 for r in R))
print()
# distribution of true max (hold window, held, both owners)
for own in ('operator','bot'):
    R=[r for r in rows if r['owner']==own and r['kind']=='held' and r['win']=='hold' and r['m'] is not None]
    ms=sorted(r['m'] for r in R)
    q=lambda p: round(ms[int(p*(len(ms)-1))],1)
    print(own,'held hold-window true max quantiles',[q(p) for p in (0,.25,.5,.75,.9,1)],'n',len(ms),'<=0',sum(m<=0 for m in ms))
print('\npeaked>=30 (hold window, true):')
for r in sorted([r for r in rows if r['kind']=='held' and r['win']=='hold' and (r['m'] or -1)>=30],key=lambda r:-r['m']):
    gb=r['m']-r['final']
    print(' %-8s %-14s %s %s max %.1f final %.1f giveback %.1fpp = ◎%.3f (cap %.3f) hp %s mfe %s fam %s rawmax %.1f'%(r['owner'],r['pair'],r['a'][:8],r['per'],r['m'],r['final'],gb,gb*r['cap']/100,r['cap'],r['hp'],r['mfe'],r['fam'],r['mr'] or 0))
print('\nraw max >= 45 but true < 45 (hold window):')
for r in rows:
    if r['kind']=='held' and r['win']=='hold' and (r['mr'] or -1)>=45 and (r['m'] or -1)<45:
        print(' ',r['owner'],r['pair'],r['a'][:8],'raw',round(r['mr'],1),'true',r['m'] and round(r['m'],1),'hp',r['hp'],'mfe',r['mfe'],'final',r['final'])
print('\ndisagreement true max vs hold_peak (hold window, from 10-11):')
for r in rows:
    if r['kind']=='held' and r['win']=='hold' and r['hp'] is not None and r['m'] is not None and abs(r['m']-r['hp'])>5:
        print(' ',r['owner'],r['pair'],r['a'][:8],'true',round(r['m'],1),'hp',r['hp'],'raw',round(r['mr'],1),'final',r['final'])
