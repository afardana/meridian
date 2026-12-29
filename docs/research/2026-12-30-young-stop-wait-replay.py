import json,subprocess,collections,datetime as D
def q(sql): return subprocess.run(['sudo','-u','postgres','psql','-d','meridian','-At','-F','|','-c',sql],capture_output=True,text=True,check=True).stdout.splitlines()
rows=[json.loads(l) for l in q("select jsonb_build_object('p',position_address,'pair',pair,'d',data->>'deployed_at','age',data->'token_age_hours_at_deploy','amt',data->'amount_sol','ad',data->'adopted','held',data->'ever_held','sc',data->'straddle_count','sa',data->>'straddled_at','pg',data->>'profit_grace_until','c',data->>'closed_at') from positions where (data->>'deployed_at')>'2026-09-26' and coalesce(data->>'adopted','')<>'true'")]
allb=len(rows); rows=[r for r in rows if not r['ad'] and not r['held'] and r['c']]
rec={}
for l in q("select e from kv_store, jsonb_array_elements(doc->'performance') e where key='lessons' and e->>'recorded_at'>'2026-09-26'"):
    e=json.loads(l)
    if not e.get('rebalance_leg'): rec[e['position']]=e
rows=[r for r in rows if r['p'] in rec]
arr="'{"+','.join(r['p'] for r in rows)+"}'"
T=collections.defaultdict(list)
for l in q(f"select position_address, extract(epoch from ts), pnl_pct, active_bin from price_ticks where source='poller' and pnl_pct is not null and position_address = any({arr}) and position_address in (select position_address from price_ticks where pnl_pct<=-10 and position_address = any({arr}) group by 1) order by ts"):
    p,t,x,b=l.split('|'); T[p].append((float(t),float(x),b))
def ts(s): return D.datetime.fromisoformat(s.replace('Z','+00:00')).timestamp() if s else None
def sim(tk,mode,skip):
    since=None;n=0;last=None;lt=None
    for i,(t,x,b) in enumerate(tk):
        if x>-10 or skip(t): since=None;n=0;last=None;continue
        if since is None: since=t
        if mode=='A' and t-since<15: continue
        k=(x,b)
        if last is None or k!=last or t-lt>=30: n+=1;last=k;lt=t
        if n>=(1 if mode=='C' else 2): return i
    return None
def fill(tk,i):
    t=tk[i][0]
    for u in tk[i+1:]:
        if u[0]>=t+6: return u[1]
    return None
out=[]
for r in rows:
    tk=T.get(r['p'])
    if not tk: continue
    a,b=ts(r['sa']),ts(r['pg'])
    skip=lambda t:bool(a and b and a-60<=t<b)
    if not any(x<=-10 and not skip(t) for t,x,_ in tk): continue
    e=rec[r['p']]; base=float(e.get('pnl_pct') or 0); amt=float(e.get('amount_sol') or r['amt'])
    res={}
    for m in 'ABC':
        i=sim(tk,m,skip); res[m]=(None if i is None else (tk[i][0],tk[i][1],fill(tk,i)))
    lo={m:(base if res[m] is None or res[m][2] is None else res[m][2]) for m in 'ABC'}
    hi={m:(base if res[m] is None else (max(base,res[m][1]) if res[m][2] is None else res[m][2])) for m in 'ABC'}
    # the wait's own close with no later reading IS the booked one
    hi['A']=lo['A']
    v=lo
    young=r['age'] is not None and float(r['age'])<12
    out.append(dict(p=r['p'][:8],pair=r['pair'],d=r['d'][:16],amt=amt,base=base,res=res,young=young,lo={m:(lo[m]-lo['A'])/100*amt for m in 'BC'},hi={m:(hi[m]-lo['A'])/100*amt for m in 'BC'},A=lo['A'],l=lo,h=hi))
out.sort(key=lambda o:o['d'])
print('closed bot positions',len(rows),'| touched -10 %:',len(out),'| young',sum(o['young'] for o in out))
for o in out:
    if o['young']: print(o['d'],o['pair'][:13].ljust(13),f"{o['amt']:.2f} booked {o['base']:.1f} A {o['A']:.1f} | B {o['l']['B']:.1f}..{o['h']['B']:.1f} C {o['l']['C']:.1f}..{o['h']['C']:.1f} | B-A {o['lo']['B']:+.4f}..{o['hi']['B']:+.4f} C-A {o['lo']['C']:+.4f}..{o['hi']['C']:+.4f}")
for name,O in (('YOUNG',[o for o in out if o['young']]),('ANY AGE',out)):
    for m in 'BC':
        for w in ('lo','hi'):
            x=[o[w][m] for o in O]; af=[z for z in x if abs(z)>5e-4]; big=max(af,key=abs) if af else 0; h=len(O)//2
            print(name,m+'-A','worst' if w=='lo' else 'best','affected',len(af),'sum %+.4f'%sum(x),'w/o largest %+.4f'%(sum(x)-big),'better',sum(z>0 for z in af),'worse',sum(z<0 for z in af),'halves %+.4f %+.4f'%(sum(x[:h]),sum(x[h:])))
import statistics as st
rc=[o for o in out if o['res']['B'] is not None and o['res']['A'] is None]
print('B fires, A never:',len(rc),[ (o['pair'][:8],round(o['l']['B'],1),round(o['base'],1)) for o in rc][:25])
