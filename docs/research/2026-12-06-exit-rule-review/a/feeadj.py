# fee-adjusted regret for in-range closes: subtract the model's median fee/shape bias (+0.69 pp per 60 min, measured on own ticks)
import pickle, analyze as A  # re-runs analyze (writes tables again) to reuse model_value_change
R=A.R; EX=A.EXCL_TICK
for name,sel in [('bot trailing',lambda x:x['owner']=='bot' and x['fam']=='trailing_tp'),('op trailing',lambda x:x['owner']=='operator' and x['fam']=='trailing_tp'),
                 ('bot stop_loss',lambda x:x['owner']=='bot' and x['fam']=='stop_loss'),('op-held manual',lambda x:x['grp']=='op-held' and x['fam']=='manual'),
                 ('bot rug',lambda x:x['owner']=='bot' and x['fam']=='rug'),('op rug',lambda x:x['owner']=='operator' and x['fam']=='rug'),('op-held tvl_floor',lambda x:x['grp']=='op-held' and x['fam']=='tvl_floor')]:
    for k,h in (('m60',1),('m180',3)):
        v=[(A.model_value_change(x,k),x) for x in R if sel(x) and x['exit_state']=='in' and x['pos'] not in EX]
        v=[(a,x) for a,x in v if a is not None]
        raw=-sum(a for a,_ in v); adj=-sum(a + 0.0069*h*A.exitval(x) for a,x in v)
        print(name,k,'n',len(v),'regret raw',round(raw,3),'fee-adj',round(adj,3),'right/wrong adj',sum(1 for a,x in v if a+0.0069*h*A.exitval(x)<0),sum(1 for a,x in v if a+0.0069*h*A.exitval(x)>0))
