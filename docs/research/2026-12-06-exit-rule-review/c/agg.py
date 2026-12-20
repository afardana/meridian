import sys,pickle; sys.path.insert(0,'.')
from rules import *
res=pickle.load(open(C+'fires.pkl','rb'))
def stats(L,key='delta'):
    if not L: return dict(n=0,S=0,b=0,w=0,t=0,wl=0,worst=0,big=None,h1=0,h2=0)
    d=[x[key] for x in L]
    S=sum(d); b=sum(1 for v in d if v>0.001); w=sum(1 for v in d if v<-0.001)
    big=max(L,key=lambda x:abs(x[key]))
    wl=S-big[key]
    Ls=sorted(L,key=lambda x:x['close']); h=len(Ls)//2
    return dict(n=len(L),S=S,b=b,w=w,t=len(L)-b-w,wl=wl,worst=min(d),big=big,h1=sum(x[key] for x in Ls[:h]),h2=sum(x[key] for x in Ls[h:]))
def eligible(s):
    return s['n']>0 and s['S']>0 and s['b']>=1.5*s['w'] and s['wl']>0 and abs(min(s['worst'],0))<=0.5*s['S']
def groups(res):
    G=collections.defaultdict(list)
    for x in res: G[(x['pop'],x['own'],x['fam'],x['var'],x['per'])].append(x)
    return G
if __name__=='__main__':
    G=groups(res)
    # population sizes
    cnt=collections.Counter()
    for p,i in I.items():
        pop=popof(i)
        if pop and wreadings(i): cnt[(pop,i['own'],i['per'])]+=1
    print('population sizes',sorted(cnt.items()))
    fams=list(FAM.keys())
    for pop in ('P1','P2'):
        for own in ('operator','bot'):
            for fam in fams:
                if (fam[0] in 'BH')!=(pop=='P1'): continue
                rows=[]
                for vn,_ in FAM[fam]:
                    sd=stats(G.get((pop,own,fam,vn,'D'),[])); sh=stats(G.get((pop,own,fam,vn,'H'),[]))
                    if sd['n']==0 and sh['n']==0: continue
                    rows.append((vn,sd,sh))
                if not rows: continue
                print(f'\n== {pop} {own} {fam}')
                for vn,sd,sh in rows:
                    e='*' if eligible(sd) else ' '
                    print(f" {e}{vn:18s} D n={sd['n']:3d} S={sd['S']:+7.3f} b/w={sd['b']}/{sd['w']} wl={sd['wl']:+7.3f} worst={sd['worst']:+.3f} | H n={sh['n']:3d} S={sh['S']:+7.3f} b/w={sh['b']}/{sh['w']} wl={sh['wl']:+7.3f}")
