import json,collections,sys
R=json.load(open(sys.argv[1] if len(sys.argv)>1 else 'b/results.json'))
print(R['excluded'])
U=R['units']
tab=collections.defaultdict(lambda:[0,0])
mis=collections.Counter()
for u in U:
    k=(u['owner'], 'preHold' if u['preHold'] else u['family'])
    tab[k][0]+=1; tab[k][1]+=u['base']['repro']
    if not u['base']['repro'] and not u['preHold']:
        b=u['base']; mis[(u['family'], b.get('rule') if b['fired'] else 'none', 'early' if (b['close_dt_s'] or 0)< -180 else 'late/near')]+=1
for k in sorted(tab): print(k, tab[k][0], tab[k][1], '%.0f%%'%(100*tab[k][1]/tab[k][0]))
print('total', len(U), sum(u['base']['repro'] for u in U))
for k,v in mis.most_common(30): print(v,k)
