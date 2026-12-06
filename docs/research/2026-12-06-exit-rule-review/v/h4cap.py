import sys,json; sys.path.insert(0,'v')
from h4 import *
import datetime as dt
for kw in ({},{'win':'adopt'}):
  R=run(cap='fire',**kw)
  for per in 'DH':
    for f in sorted(R[per],key=lambda f:f['t']):
        v=ds['pop'][f['a']]; rec=v['rec']; lcr=v['d'].get('last_capital_rebase') or {}
        cr=rec.get('capital_rebase')
        print(kw,per,'%-14s %s rec_cap %.3f cap_fire %s d %+.3f  capital_rebase %s last %s->%s at %s'%(f['pair'],f['a'][:8],f['capital'],None if f['cap_fire'] is None else round(f['cap_fire'],3),f['d'],(cr or {}).get('count'),lcr.get('from_sol'),lcr.get('to_sol'),lcr.get('at','')[:16]), 'FIRE',dt.datetime.utcfromtimestamp(f['t']).strftime('%m-%d %H:%M'))
