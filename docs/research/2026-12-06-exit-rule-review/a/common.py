import json, gzip, os, math, bisect, collections
BASE='/private/tmp/claude-501/-Users-Angga-Repos-meridian/761265a4-8137-446b-83fe-2f68da13e683/scratchpad/exitreview'
D=BASE+'/data/'
def load_perf():
    d=json.load(open(D+'perf.json'))
    if isinstance(d,dict): d=d['performance']
    return d
def load_positions():
    out={}; bad=0
    for l in gzip.open(D+'positions.jsonl.gz','rt'):
        try: r=json.loads(l)
        except Exception:
            try: r=json.loads(l.replace('\\\\"','\\\\\\"'))
            except Exception:
                bad+=1; continue
        if isinstance(r.get('data'),str):
            try: r['data']=json.loads(r['data'])
            except Exception: r['data']={}
        out[r['position_address']]=r
    return out,bad
def owner(r): return r.get('owner') or ('operator' if r.get('adopted') else 'bot')

import datetime as _dt
def ep(s):
    if not s: return None
    try: return _dt.datetime.fromisoformat(str(s).replace('Z', '+00:00')).timestamp()
    except Exception: return None
