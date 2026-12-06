import sys; sys.path.insert(0,'tp')
from run import *
def summ(F):
    if not F: return 'n 0'
    S=sum(f['d'] for f in F); b=sum(f['d']>0.0005 for f in F); w=sum(f['d']<-0.0005 for f in F); ti=len(F)-b-w
    big=max(F,key=lambda f:abs(f['d'])); Fs=sorted(F,key=lambda f:f['t']); h=len(F)//2
    pools={f['pool'] for f in F}; lopo=min((S-sum(f['d'] for f in F if f['pool']==p),p) for p in pools)
    lopo_name=next(f['pair'] for f in F if f['pool']==lopo[1])
    return 'n %d Σ %+.3f b/w/t %d/%d/%d largest %s %s %+.3f w/o %+.3f LOPO-min %+.3f (-%s) halves %+.3f/%+.3f'%(len(F),S,b,w,ti,big['pair'],big['a'][:8],big['d'],S-big['d'],lopo[0],lopo_name,sum(f['d'] for f in Fs[:h]),sum(f['d'] for f in Fs[h:]))
variants=[('primary: hold window, grace respected, cost×1',dict()),('cost ×3',dict(cost=3.0)),('grace ignored',dict(use_grace=False)),('window from adoption (held)',dict(win='adopt')),('released positions, whole life',dict(win='adopt',kinds=('released',)))]
for name,kw in variants:
    print('##',name)
    for own in ('operator','bot'):
        for T_ in TGRID:
            F,R=evaluate(T_,owner=own,**kw)
            print('  %-8s T=%-3d D: %s'%(own,T_,summ([f for f in F if f['period']=='D'])))
            print('  %-8s T=%-3d H: %s'%(own,T_,summ([f for f in F if f['period']=='H'])))
# T45 table + rescaled-basis flags
print('\n## T=45 fires (primary)')
F,R=evaluate(45,owner=None)
for f in sorted(F,key=lambda f:f['t']):
    print(f['pair'],f['a'][:8],f['owner'],U(f['t']),'fire %.1f later %.1f final %.1f cap %.3f close in %.0f m %s rs %s bsh %.2f d %+.4f d×3 %+.4f'%(f['p'],f['later'],f['final'],f['capf'],f['min_close'],f['fam'],f['rs'],f['bsh'],f['d'],evaluate(45,owner=None,cost=3.0)[0][[x['a'] for x in evaluate(45,owner=None,cost=3.0)[0]].index(f['a'])]['d']))
print('\n## fires on rescaled/diluted-basis positions (would not fire on the live, diluted reading):')
for T_ in TGRID:
    F,R=evaluate(T_,owner=None)
    print(T_,[(f['pair'],f['a'][:8],round(f['p'],1),round(f['d'],3)) for f in F if any(f['a'].startswith(p) for p in DILUTED)])
