import sys, pickle, numpy as np
sys.path.insert(0,'.')
from pop import *
DOUBLED={'DsLQcv6k','4eXkXhyo','2rZ62tQj','9gH8jqU9','6f27z4B8','FM34tCS1'}
def usable_readings(t,b,pnl,bs):
    """distinct readings with plausibility filter. returns list of (t,bin,pnl)"""
    out=[]; ref=None; pend=[]
    lastkey=None
    for i in range(len(t)):
        if not np.isfinite(pnl[i]) or not np.isfinite(b[i]): continue
        key=(pnl[i],b[i])
        if key==lastkey:
            # same value continuing: extend last accepted reading's stand time
            if out and out[-1][3]==key: out[-1][4]=t[i]
            continue
        lastkey=key
        if ref is None:
            ref=(pnl[i],b[i]); out.append([t[i],b[i],pnl[i],key,t[i]]); continue
        d=b[i]-ref[1]; r=ref[0]
        up=max(d,0); dn=max(-d,0)
        maxrise=(100+r)*((1+bs)**up-1)+5
        maxdrop=(100+max(r,-100))*(1-(1+bs)**(-dn))+5
        dp=pnl[i]-r
        ok = (-maxdrop<=dp<=maxrise)
        if not ok:
            pend.append((t[i],b[i],pnl[i]))
            # accept if standing >=15min consistent level
            lv=[x for x in pend if abs(x[2]-pnl[i])<=3]
            if lv and t[i]-lv[0][0]>=900 and len(lv)>=2:
                ref=(pnl[i],b[i]); pend=[]; out.append([t[i],b[i],pnl[i],key,t[i]])
            continue
        pend=[]; ref=(pnl[i],b[i]); out.append([t[i],b[i],pnl[i],key,t[i]])
    return out
def prep(p):
    x=DS[p]; r=x['rec']; q=x['pos']; i=info(p)
    bs=(r.get('bin_step') or 100)/1e4
    tk=x['ticks']
    R=usable_readings(*tk,bs) if tk is not None else []
    i['bs']=bs; i['R']=R
    # reconcile
    cands=[z[2] for z in R[-1:]]+([float(tk[2][-1])] if tk is not None and len(tk[2]) and np.isfinite(tk[2][-1]) else [])
    i['last_med']=min(cands,key=lambda v:abs(v-i['pnl'])) if cands else None
    i['scale']=1.0; i['recon']='ok'
    if i['last_med'] is None: i['recon']='noticks'
    elif abs(i['last_med']-i['pnl'])>3:
        if p[:8] in DOUBLED and i['last_med']!=0:
            i['scale']=i['pnl']/i['last_med']; i['recon']='rescaled'
        else: i['recon']='mismatch'
    # windows
    own=i['own']
    if i['held_close']: w0=i['hold_start']
    elif own=='operator':
        a=ts(q.get('adopted_at')) if q.get('adopted_at') else (R[0][0] if R else i['close'])
        w0=a+3600
        if q.get('profit_grace_released_at'): w0=min(w0,ts(q['profit_grace_released_at']))
    else:
        w0=ts(x['deployed_at']) if x['deployed_at'] else (R[0][0] if R else i['close'])
    i['w0']=w0
    i['released']= i['anyh'] and not i['held_close']
    # capital rebase
    cr=r.get('capital_rebase')
    i['cr']=cr
    # slippage ratio
    es=r.get('exit_slippage_sol'); sw=(r.get('exit_swap') or {})
    sr=sw.get('sol_received')
    ratio=None
    if es is not None and sr is not None and (sr+es)>0: ratio=min(max(es/(sr+es),0),0.10)
    i['ratio']=ratio if ratio is not None else 0.003
    i['ratio_src']='record' if ratio is not None else 'default'
    i['act_cost']=es if es is not None else None
    i['entry_bin']=q.get('active_bin_at_deploy')
    rng=r.get('bin_range') or {}
    i['range']=(rng.get('min'),rng.get('max'))
    i['entry_tvl']=r.get('entry_tvl')
    # token age at entry (hours)
    ta=None
    ss=r.get('signal_snapshot') or {}
    if own=='bot' and ss.get('token_age_hours') is not None: ta=ss['token_age_hours']
    btc=r.get('base_token_created_at') or q.get('base_token_created_at')
    if btc:
        e=ts(q.get('adopted_at') or x['deployed_at'] or r['recorded_at'])
        ta=(e-ts(btc))/3600
    i['token_age']=ta
    # snapshots
    S=[]
    for s in x['snaps']:
        S.append(dict(t=ts(s['ts']),tvl=s.get('pool_tvl'),vol=s.get('pool_volume'),lx=s.get('liq_x_usd'),ly=s.get('liq_y_usd'),lo=s.get('lower_bin'),hi=s.get('upper_bin'),ab=s.get('active_bin'),pnl=s.get('pnl_pct')))
    i['S']=S
    i['F']=x['flows']
    return i
if __name__=='__main__':
    I={}
    for p in DS: I[p]=prep(p)
    pickle.dump(I,open(C+'prep.pkl','wb'))
    c=collections.Counter((v['per'],v['own'],'P1' if v['held_close'] else ('REL' if v['released'] else 'P2'),v['recon']) for v in I.values())
    for k in sorted(c): print(k,c[k])
    for v in I.values():
        if v['recon'] in('mismatch','rescaled') and (v['held_close'] or v['released']):
            print(v['per'],v['name'],v['p'][:8],v['recon'],v['pnl'],round(v['last_med'],2),round(v['scale'],2))
