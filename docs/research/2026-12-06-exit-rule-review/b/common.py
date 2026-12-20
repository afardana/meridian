import gzip, json
D='/private/tmp/claude-501/-Users-Angga-Repos-meridian/761265a4-8137-446b-83fe-2f68da13e683/scratchpad/exitreview/data/'
def load_positions():
    out={}
    for l in gzip.open(D+'positions.jsonl.gz','rt'):
        try: r=json.loads(l)
        except Exception:
            try: r=json.loads(l.replace('\\\\"','\\"'))
            except Exception:
                r=None
        if r is None: continue
        if isinstance(r.get('data'),str):
            try: r['data']=json.loads(r['data'])
            except Exception: r['data']={}
        out[r['position_address']]=r
    return out
def load_perf():
    d=json.load(open(D+'perf.json'))
    if isinstance(d,dict): d=d['performance']
    return d
