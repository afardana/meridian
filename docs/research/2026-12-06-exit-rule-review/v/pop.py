import json,gzip,collections
D='data/'
def jl(line):
    try: return json.loads(line)
    except Exception: return json.loads(line.replace('\\\\','\\'))
perf=json.load(open(D+'perf.json'))
if isinstance(perf,dict): perf=perf['performance']
pos={}
for line in gzip.open(D+'positions.jsonl.gz','rt'):
    r=jl(line); pos[r['position_address']]=r
def owner(r):
    if r.get('owner'): return r['owner']
    return 'operator' if r.get('adopted') is True else 'bot'
rows=[]
for r in perf:
    t=r['recorded_at']
    if t<'2026-09-26' or r.get('rebalance_leg'): continue
    rows.append(r)
print('perf in period',len(rows))
bypos=collections.defaultdict(list)
for r in rows: bypos[r['position']].append(r)
print('dup positions',sum(1 for v in bypos.values() if len(v)>1))
held=[];relased=[]
for r in rows:
    p=pos.get(r['position']); d=(p or {}).get('data',{})
    hm=d.get('hold_mode'); hs=d.get('hold_set_at')
    if hm is True and hs: held.append((r,d))
    elif d.get('ever_held') or r.get('was_held') or hs: relased.append((r,d))
c=collections.Counter((owner(r), 'D' if r['recorded_at']<'2026-11-09' else 'H') for r,d in held)
print('held at close',len(held),c)
c2=collections.Counter((owner(r), 'D' if r['recorded_at']<'2026-11-09' else 'H') for r,d in relased)
print('held earlier, released',len(relased),c2)
for r,d in relased: print(' rel',owner(r),r['pool_name'],r['position'][:8],r['recorded_at'][:16],d.get('hold_mode'),d.get('hold_set_at'),d.get('ever_held'),r.get('was_held'),[k for k in d if 'hold' in k])
