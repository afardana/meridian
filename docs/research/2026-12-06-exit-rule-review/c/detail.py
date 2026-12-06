import sys,pickle; sys.path.insert(0,'.')
from picks import *
def fmt_stats(L,key='delta'):
    s=stats(L,key)
    if s['n']==0: return 'n=0'
    big=s['big']
    return (f"n={s['n']} ΣΔ={s['S']:+.3f} b/w/t={s['b']}/{s['w']}/{s['t']} largest={big['name']} {big[key]:+.3f} w/o={s['wl']:+.3f} "
            f"halves={s['h1']:+.3f}/{s['h2']:+.3f} worst={s['worst']:+.3f}")
def block(L,title):
    out=[f'**{title}**','']
    if not L: return out+['no fires','']
    import statistics as st
    s3=sum(x['delta3'] for x in L)
    out.append(f"- {fmt_stats(L)}; cost ×3: ΣΔ={s3:+.3f}; median min before close {st.median(x['min_before'] for x in L):.0f}; median PnL at fire {st.median(x['pnl_fire'] for x in L):+.1f} %")
    tu=[x for x in L if x['topup'] or x['capunc']]
    if tu: out.append(f"- capital added after the fire / capital uncertain: {len(tu)} ({', '.join(x['name'] for x in tu)}); without them ΣΔ={sum(x['delta'] for x in L if not (x['topup'] or x['capunc'])):+.3f}")
    rs=[x for x in L if x['recon']=='rescaled']
    if rs: out.append(f"- doubled-deposit rescaled paths: {', '.join(x['name']+' '+x['p'][:8] for x in rs)}; without them ΣΔ={sum(x['delta'] for x in L if x['recon']!='rescaled'):+.3f}")
    w=sorted([x for x in L if x['delta']<-0.001],key=lambda x:x['delta'])[:5]
    b=sorted([x for x in L if x['delta']>0.001],key=lambda x:-x['delta'])[:5]
    out.append('- cut (worst 5): '+('; '.join(f"{x['name']} {x['p'][:6]} fire {x['pnl_fire']:+.1f}% → final {x['pnl_final']:+.1f}% ({x['delta']:+.3f}, {x['min_before']:.0f} min early)" for x in w) or 'none'))
    out.append('- caught (best 5): '+('; '.join(f"{x['name']} {x['p'][:6]} fire {x['pnl_fire']:+.1f}% → final {x['pnl_final']:+.1f}% ({x['delta']:+.3f}, {x['min_before']:.0f} min early)" for x in b) or 'none'))
    out.append('')
    return out
lines=[]
def getL(pop,own,fam,var,per): return G.get((pop,own,fam,var,per),[])
if __name__=='__main__':
    lines.append('# Pick details\n')
    for x in PICKS:
        if not x['var']: continue
        lines.append(f"## {x['pop']} {x['own']} {x['fam']} — {x['var']} [{x['mode']}]\n")
        for per,nm in (('D','discovery'),('H','holdout')):
            lines+=block(getL(x['pop'],x['own'],x['fam'],x['var'],per),nm)
        if x['pop']=='P1':
            for per,nm in (('D','discovery'),('H','holdout')):
                lines+=block(getL('P1','bot',x['fam'],x['var'],per),'bot-deployed held positions (context), '+nm)
    lines.append('# Baseline B0 (held positions, operator)\n')
    for X in (10,15,20,25,35):
        v=f'loss<=-{X}'
        lines.append(f'## first confirmed −{X} %\n')
        for per,nm in (('D','discovery'),('H','holdout')):
            L=getL('P1','operator','B0',v,per); lines+=block(L,nm)
            lo=[z for z in L if (I[z['p']]['entry_tvl'] or 0)<100000]; hi=[z for z in L if (I[z['p']]['entry_tvl'] or 0)>=100000]
            lines.append(f"- by entry TVL: <$100k {fmt_stats(lo)} | ≥$100k {fmt_stats(hi)}\n")
            Lb=getL('P1','bot','B0',v,per); lines.append(f"- bot-deployed held (context): {fmt_stats(Lb)}\n")
    lines.append('# Context only (under forward test): holders ≤ 95 % of running peak (flow)\n')
    for vn,_ in FAM['HX_holders']:
        lines+=block(getL('P1','operator','HX_holders',vn,'H'),'holdout '+vn)
    open(C+'detail.md','w').write('\n'.join(lines))
    print('\n'.join(lines))
