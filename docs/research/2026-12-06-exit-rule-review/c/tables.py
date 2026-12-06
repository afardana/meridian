import sys,pickle; sys.path.insert(0,'.')
from picks import *
DS=pickle.load(open(C+"ds.pkl","rb"))
def wib(t): return dt.datetime.utcfromtimestamp(t+7*3600).strftime('%m-%d %H:%M')
L=['# Analysis C — long tables','',
 'All Δ in ◎ on the record capital (gross at fire − modelled exit cost) − (record gross − recorded exit cost). Times WIB.','',
 '## T1. Held-at-close positions (P1) and their HOLD interval','',
 'Hold start = `data.hold_set_at` (the LAST time HOLD was set; an earlier hold/release cycle is not in the export). Life = adoption/deploy → close.','',
 '| period | owner | pair | position | hold start | held h | life h | final % | final ◎ (gross) | exit family | path |','|---|---|---|---|---|---|---|---|---|---|---|']
rows=[i for i in I.values() if i['held_close']]
rows.sort(key=lambda i:i['close'])
for i in rows:
    x=DS[i['p']]; q=x['pos']; st=ts(q.get('adopted_at') or x['deployed_at'] or x['rec']['recorded_at'])
    L.append(f"| {i['per']} | {i['own']} | {i['name']} | {i['p'][:8]} | {wib(i['hold_start'])} | {(i['close']-i['hold_start'])/3600:.1f} | {(i['close']-st)/3600:.1f} | {i['pnl']:+.2f} | {i['sol']:+.3f} | {i['fam']} | {i['recon']}{' ×%.2f'%i['scale'] if i['recon']=='rescaled' else ''} |")
L+=['','## T2. Excluded: hold evidence but not held at close (interval unknown) or path does not reconcile','','| period | owner | pair | position | final % | exit family | reason |','|---|---|---|---|---|---|---|']
for i in sorted(I.values(),key=lambda i:i['close']):
    if i['released']: L.append(f"| {i['per']} | {i['own']} | {i['name']} | {i['p'][:8]} | {i['pnl']:+.2f} | {i['fam']} | released before close |")
    elif i['held_close'] and i['recon']=='mismatch': L.append(f"| {i['per']} | {i['own']} | {i['name']} | {i['p'][:8]} | {i['pnl']:+.2f} | {i['fam']} | last tick {i['last_med']:+.2f} vs record |")
nm=sum(1 for i in I.values() if not i['anyh'] and i['recon']=='mismatch')
L+=['',f'Non-held positions whose last tick differs from the record by > 3 pp (excluded from P2): {nm}.','']
L+=['## T3. Full grid, discovery vs holdout (every variant)','','Columns: n, ΣΔ◎, better/worse, ΣΔ without the largest |Δ|, worst single Δ. `*` = eligible under the pre-stated criterion on discovery (n floor not applied in this flag). The pick is made by code (picks.py) on discovery only; holdout columns are shown for every variant for completeness and were not used to choose.','']
for pop in ('P1','P2'):
    for own in ('operator','bot'):
        for fam in FAM:
            if (fam[0] in 'BH')!=(pop=='P1'): continue
            hdr=False
            for vn,_ in FAM[fam]:
                sd=stats(G.get((pop,own,fam,vn,'D'),[])); sh=stats(G.get((pop,own,fam,vn,'H'),[]))
                if sd['n']==0 and sh['n']==0: continue
                if not hdr:
                    L+=[f'### {pop} {own} {fam}','','| variant | D n | D ΣΔ | D b/w | D w/o largest | D worst | H n | H ΣΔ | H b/w | H w/o largest | H worst |','|---|---|---|---|---|---|---|---|---|---|---|']; hdr=True
                L.append(f"| {'*' if eligible(sd) else ''}{vn} | {sd['n']} | {sd['S']:+.3f} | {sd['b']}/{sd['w']} | {sd['wl']:+.3f} | {sd['worst']:+.3f} | {sh['n']} | {sh['S']:+.3f} | {sh['b']}/{sh['w']} | {sh['wl']:+.3f} | {sh['worst']:+.3f} |")
            if hdr: L.append('')
L+=['## T4. Pick details (both periods)','']
L+=open(C+'detail.md').read().split('\n')[1:]
open(BASE+'/out/C-tables.md','w').write('\n'.join(L))
print(len(L))
