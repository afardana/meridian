import sys,pickle; sys.path.insert(0,'.')
from agg import *
G=groups(res)
FLOOR={'P1':4,'P2':8}
CONTEXT_ONLY={'HX_holders','B0'}
def pick(pop,own,fam,per):
    best=None
    for vn,_ in FAM[fam]:
        s=stats(G.get((pop,own,fam,vn,per),[]))
        if s['n']<FLOOR[pop] or not eligible(s): continue
        if best is None or s['S']>best[1]['S']+1e-12 or (abs(s['S']-best[1]['S'])<1e-12 and s['n']<best[1]['n']): best=(vn,s)
    return best
def maxn(pop,own,fam,per):
    return max((stats(G.get((pop,own,fam,vn,per),[]))['n'] for vn,_ in FAM[fam]),default=0)
PICKS=[]
for pop in ('P1','P2'):
    for own in ('operator','bot'):
        for fam in FAM:
            if fam in CONTEXT_ONLY or (fam[0] in 'BH')!=(pop=='P1'): continue
            if maxn(pop,own,fam,'D')<FLOOR[pop]:
                b=pick(pop,own,fam,'H')
                PICKS.append(dict(pop=pop,own=own,fam=fam,mode='EXPLORATORY (discovery insufficient)',var=b[0] if b else None))
            else:
                b=pick(pop,own,fam,'D')
                PICKS.append(dict(pop=pop,own=own,fam=fam,mode='test',var=b[0] if b else None))
if __name__=='__main__':
    for x in PICKS: print(x)
    pickle.dump(PICKS,open(C+'picks.pkl','wb'))
