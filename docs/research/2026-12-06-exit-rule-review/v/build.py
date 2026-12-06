import json,gzip,collections,pickle,csv,datetime as dt
exec(open('v/pop.py').read().split("print('perf in period'")[0])
def ts(s): return dt.datetime.fromisoformat(s.replace('Z','+00:00')).timestamp()
popset={}
for r in rows:
    p=pos.get(r['position']); d=(p or {}).get('data',{})
    hm=d.get('hold_mode'); hs=d.get('hold_set_at')
    kind=None
    if hm is True and hs: kind='held'
    elif d.get('ever_held') or r.get('was_held') or hs: kind='released'
    popset[r['position']]=dict(rec=r,d=d,kind=kind,owner=owner(r),posrow={k:v for k,v in (p or {}).items() if k!='data'})
# snapshots for ALL period positions (for base rates we only need held, but cheap)
snaps=collections.defaultdict(dict)
for line in gzip.open(D+'pool_snapshots_archive.jsonl.gz','rt'):
    o=jl(line); it=o['item']; a=it.get('position')
    if a in popset and popset[a]['kind']: snaps[a][it['ts']]=dict(it,_src='archive')
pm=jl(gzip.open(D+'pool_memory.json.gz','rt').read())
for pool,v in pm.items():
    for it in v.get('snapshots',[]):
        a=it.get('position')
        if a in popset and popset[a]['kind']:
            if it['ts'] not in snaps[a]: snaps[a][it['ts']]=dict(it,_src='pm')
ticks=collections.defaultdict(list)
with gzip.open(D+'ticks_poller.csv.gz','rt') as f:
    rd=csv.reader(f)
    for row in rd:
        a=row[0]
        if a in popset and popset[a]['kind']:
            ticks[a].append((float(row[1]), int(row[2]) if row[2] not in ('','\\N') else None, float(row[3]) if row[3] not in ('','\\N') else None))
flow=collections.defaultdict(list)
for line in gzip.open(D+'flow_readings.jsonl.gz','rt'):
    o=jl(line); a=o['position_address']
    if a in popset and popset[a]['kind']: flow[a].append(o)
out=dict(pop={a:v for a,v in popset.items() if v['kind']},snaps={a:sorted(v.values(),key=lambda x:x['ts']) for a,v in snaps.items()},ticks=dict(ticks),flow={a:sorted(v,key=lambda x:x['ts']) for a,v in flow.items()})
pickle.dump(out,open('v/ds.pkl','wb'))
print(len(out['pop']),len(out['snaps']),len(out['ticks']),len(out['flow']))
