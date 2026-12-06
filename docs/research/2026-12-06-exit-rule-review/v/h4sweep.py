import sys; sys.path.insert(0,'v')
from h4 import *
def line(name,R):
    d=summarize(R['D']); h=summarize(R['H'])
    print('%-34s D n%2d S%+.3f %d/%d wo%+.3f | H n%2d S%+.3f %d/%d wo%+.3f halves %s'%(name,d['n'],d['S'],d['b'],d['w'],d['wo'],h['n'],h['S'],h['b'],h['w'],h['wo'],h['halves']))







line('null->0',run(null='zero'))
line('null skip',run(null='skip'))
line('pnl=snapshot',run(pnl='snap'))
line('window adoption',run(win='adopt'))
line('cost x3',run(cost_mult=3))
line('capital at fire',run(cap='fire'))
line('bot held',run(owner='bot'))
line('op+bot held',run(owner=None))
