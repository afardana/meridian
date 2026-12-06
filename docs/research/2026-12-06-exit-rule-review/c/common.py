import re, json, gzip, os, math, bisect, collections, datetime as dt
BASE='/private/tmp/claude-501/-Users-Angga-Repos-meridian/761265a4-8137-446b-83fe-2f68da13e683/scratchpad/exitreview'
D=BASE+'/data/'
C=BASE+'/c/'
def load_perf():
    d=json.load(open(D+'perf.json'))
    if isinstance(d,dict): d=d['performance']
    return d
def load_positions():
    out={}
    for l in gzip.open(D+'positions.jsonl.gz','rt'):
        try: r=json.loads(l)
        except Exception:
            try: r=json.loads(l.replace('\\\\"','\\\\\\"'))
            except Exception: continue
        if isinstance(r.get('data'),str):
            try: r['data']=json.loads(r['data'])
            except Exception: r['data']={}
        out[r['position_address']]=r
    return out
def owner(r): return r.get('owner') or ('operator' if r.get('adopted') else 'bot')
def ts(s):
    if s is None: return None
    if isinstance(s,(int,float)): return s/1000 if s>1e12 else s
    s=s.replace('Z','+00:00')
    m=re.match(r'^(.*T\d\d:\d\d:\d\d)(\.\d+)?(.*)$',s)
    if m:
        frac=(m.group(2) or '.0')[1:]; frac=(frac+'000000')[:6]
        s=m.group(1)+'.'+frac+(m.group(3) or '')
    return dt.datetime.fromisoformat(s).timestamp()
DISC0=ts('2026-09-26T00:00:00Z'); HOLD0=ts('2026-11-09T00:00:00Z'); END=ts('2026-12-07T00:00:00Z')
