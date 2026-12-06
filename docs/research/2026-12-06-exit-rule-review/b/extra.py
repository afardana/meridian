import json, collections, datetime
B='/private/tmp/claude-501/-Users-Angga-Repos-meridian/761265a4-8137-446b-83fe-2f68da13e683/scratchpad/exitreview/b/'
R=json.load(open(B+'results.json'))
L=[]
# validation table
L.append('## Simulator validation (baseline = live parameters of each date)')
L.append('Reproduced = modelled family: sim fires the same family within 3 min of the recorded close (or the same family is signalling at the close — management-cycle phase unknown); non-modelled family: sim fires nothing earlier than 3 min before the close. Held-at-close positions: sim fires nothing before HOLD was set.')
L.append('')
L.append('| family | owner | n | reproduced | % | of which pending-at-close | median |Δt| s (fired) | median / p90 |Δ pnl| pp vs record |')
L.append('|---|---|---|---|---|---|---|---|')
g=collections.defaultdict(list)
for u in R['units']:
    k=('held stretch (pre-HOLD)' if u['preHold'] else u['family'], u['owner']); g[k].append(u)
for k in sorted(g, key=lambda k:(-len(g[k]))):
    us=g[k]; rp=[u for u in us if u['base']['repro']]
    pend=sum(1 for u in rp if not u['base']['fired'] and u.get('pending'))
    f=[u for u in rp if u['base']['fired']]
    dts=sorted(abs(u['base']['close_dt_s']) for u in f); dps=sorted(abs(u['base']['p']-u['recP']) for u in f)
    md=lambda x:x[len(x)//2] if x else None
    p90=lambda x:x[int(.9*len(x))] if x else None
    fm=lambda x:('%.2f'%x) if x is not None else '-'
    L.append(f"| {k[0]} | {k[1]} | {len(us)} | {len(rp)} | {100*len(rp)/len(us):.0f} | {pend} | {md(dts)} | {fm(md(dps))} / {fm(p90(dps))} |")
L.append('')
c=collections.defaultdict(lambda:[0,0])
for u in R['units']:
    wk=datetime.datetime.utcfromtimestamp(u['close_ms']/1000).strftime('%m-%d')
    era='09-26…10-04 (market-price valuation, no 30 s reconfirm)' if wk<'10-05' else ('10-05…11-08' if u['period']=='discovery' else 'holdout 11-09…12-06')
    k=(era,u['owner']); c[k][0]+=1; c[k][1]+=u['base']['repro']
L.append('| era | owner | n | reproduced | % |'); L.append('|---|---|---|---|---|')
for k in sorted(c): L.append(f"| {k[0]} | {k[1]} | {c[k][0]} | {c[k][1]} | {100*c[k][1]/c[k][0]:.0f} |")
L.append('')
# preHold stretches
L.append('## Held positions — the stretch before HOLD was set (not in the primary tables; Δ compares an exit before the hold with the held outcome, so it mixes in the operator\'s hold decision)')
L.append('| variant | period | n units | n aff | Σ Δ ◎ | better / worse |'); L.append('|---|---|---|---|---|---|')
UH=[u for u in R['units'] if u['preHold'] and u['base']['repro'] and u['mism']<=5]  # known doubled-deposit cases and other tick/record gaps > 5 pp out
for vid in R['variants']:
    for per in ['discovery','holdout']:
        us=[u for u in UH if u['period']==per]
        d=[u['v'][vid]['delta'] for u in us]; aff=[x for x in d if abs(x)>1e-4]
        if aff: L.append(f"| {vid} | {per} | {len(us)} | {len(aff)} | {sum(d):+.3f} | {sum(1 for x in aff if x>0)} / {sum(1 for x in aff if x<0)} |")
open(B+'../out/B-validation.md','w').write('\n'.join(L)+'\n')
print('\n'.join(L[:45]))
