import sys,collections,json; sys.path.insert(0,'v')
from h4b import *
def line(name,R):
    d=summarize(R['D']); h=summarize(R['H'])
    print('%-26s D n%2d S%+.3f %d/%d wo%+.3f | H n%2d S%+.3f %d/%d wo%+.3f halves %s'%(name,d['n'],d['S'],d['b'],d['w'],d['wo'],h['n'],h['S'],h['b'],h['w'],h['wo'],h['halves']))
for v_ in (0.15,0.25,0.4):
    for L in (5,10,15):
        line(f'v{v_} L{L}',run(vth=v_,L=L))
line('no turnover L10',run(vth=1e9,L=10))
line('k3',run(k=3)); line('k1',run(k=1)); line('no dedupe',run(dedupe=False))
line('pnl=snapshot',run(pnl='snap')); line('window adoption',run(win='adopt'))
line('cost x3',run(cost_mult=3))
line('op+bot held',run(owner=None)); line('bot held only',run(owner='bot'))
line('released (whole life)',run(kinds=('released',),win='adopt'))
line('held+released, adopt win',run(kinds=('held','released'),win='adopt'))
R=run()
for per in 'DH':
    F=R[per]; byp=collections.defaultdict(float); byt=collections.defaultdict(float)
    for f in F: byp[f['pool'][:8]+' '+f['pair']]+=f['d']; byt[f['pair']]+=f['d']
    print(per,'distinct pools',len(byp),'tokens',len(byt),{k:round(x,3) for k,x in byp.items()})
    S=sum(f['d'] for f in F)
    print('  leave-one-pool-out:',{k:round(S-x,3) for k,x in byp.items()})
    print('  leave-one-token-out:',{k:round(S-x,3) for k,x in byt.items()})
print('post-close and exit info:')
for per in 'DH':
    for f in sorted(R[per],key=lambda f:f['t']):
        rec=ds['pop'][f['a']]['rec']; pc=rec.get('post_close') or {}
        print(per,'%-14s %s %+.3f fam %-10s reason %s | exit_quality %s probes %s entry_tvl %s'%(f['pair'],f['a'][:8],f['d'],f['fam'],(f['close_reason'] or '')[:70],pc.get('exit_quality'),json.dumps({k:pc.get(k) for k in pc if k.startswith('m') or 'mcap' in k})[:200],rec.get('entry_tvl') and round(rec['entry_tvl'])))
