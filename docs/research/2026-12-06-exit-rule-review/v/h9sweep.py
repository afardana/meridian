import sys,collections; sys.path.insert(0,'v')
import h9
from engine import summarize
def line(name,R):
    h=summarize(R['H']); h2=summarize([dict(f,d=f['d_rec']) for f in R['H']])
    toks=len(set(f['pair'] for f in R['H'])); pools=len(set(f['pool'] for f in R['H']))
    print('%-30s n%2d S%+.3f %2d/%2d wo%+.3f halves %s pools %d tokens %d | rec-cap S%+.3f'%(name,h['n'],h['S'],h['b'],h['w'],h['wo'],h['halves'],pools,toks,h2['S']))
for r in (1.2,1.3,1.5):
    for L in (None,0,5,10):
        for k in (2,3):
            line(f'r{r} L{L} k{k}',h9.run(r=r,L=L,k=k))
line('PLACEBO r0 (PnL<=0 only) k2',h9.run(r=0,L=0))
line('PLACEBO r0 L5',h9.run(r=0,L=5))
line('PLACEBO r0 L10',h9.run(r=0,L=10))
for mv in (5000,20000,50000):
    line(f'r1.3 L0 minvol {mv}',h9.run(L=0,minvol=mv))
line('r1.3 L0 cost x3',h9.run(L=0,cost_mult=3))
line('r1.3 L0 window adoption',h9.run(L=0,win='adopt'))
line('r1.3 L0 no dedupe',h9.run(L=0,dedupe=False))
line('r1.3 L0 5m field',h9.run(L=0,field='5m'))
line('r1.3 L0 bot held',h9.run(owner='bot',L=0))
line('r1.3 L0 released whole life',h9.run(kinds=('released',),win='adopt',L=0))
R=h9.run(L=0)
F=R['H']; S=sum(f['d'] for f in F)
byt=collections.defaultdict(float); byp=collections.defaultdict(float)
for f in F: byt[f['pair']]+=f['d']; byp[f['pool'][:8]+' '+f['pair']]+=f['d']
print('by pool',{k:round(x,3) for k,x in byp.items()}); print('LOO pool',{k:round(S-x,3) for k,x in byp.items()})
print('LOO token',{k:round(S-x,3) for k,x in byt.items()})
