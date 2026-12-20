import sys; sys.path.insert(0,'tp')
from run import *
for T_ in (20,30,45,60,80):
    F,R=evaluate(T_,owner=None)
    print('##### T',T_)
    for f in sorted(F,key=lambda f:f['t']):
        print(' FIRE %-6s %-14s %s %s fire %.1f snap %s later %s final %.1f capf %.3f/%.3f rs %s bsh %.2f d %+.3f closeIn %.0fm %s | above %.0fm bins %s->%s val◎%.3f hp %s mfe %s'%(f['owner'][:3],f['pair'],f['a'][:8],U(f['t']),f['p'],f['snap_p'],f['later'] and round(f['later'],1),f['final'],f['capf'],f['caprec'],f['rs'],f['bsh'],f['d'],f['min_close'],f['fam'],f['above_min'],f['bin0'],f['bin'],f['valsol'],f['hold_peak'],f['mfe']))
    for r in R: print(' REJ  %-6s %-14s %s %s raw %.1f why %s | true later %s final %.1f'%(r['owner'][:3],r['pair'],r['a'][:8],U(r['t']),r['p'],r['why'],r['later_true'] and (U(r['later_true'][0]),round(r['later_true'][1],1)),r['final']))
