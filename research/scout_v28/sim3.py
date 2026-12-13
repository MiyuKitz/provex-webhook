from sim2 import *
def portfolio2(cands, rev_risk, scout_cap):
    cands = sorted(cands, key=lambda c: (c['t'], -c.get('score', 0)))
    open_=[]; busy={}; T=[]
    for c in cands:
        key=(c['coin'],c['eng'])
        if busy.get(key,0)>c['t']: continue
        open_=[o for o in open_ if o['tc']>c['t']]
        if any(o['coin']==c['coin'] and o['d']==c['d'] for o in open_): continue
        if c['eng']=='aggro':
            if sum(1 for o in open_ if o['d']==c['d'] and o['eng']=='aggro')>=6: continue
            R,j=aggro_walk(c['b'],c['H'],c['L'],c['A'],c['i'],c['d'],c['stop']); tc=c['b'][j]['t']+H4; rk=0.005
        else:
            if scout_cap and sum(1 for o in open_ if o['d']==c['d'] and o['eng']=='rev')>=scout_cap: continue
            R,j=obs_walk(c); tc=TFS[c['coin']]['h'][j]['t']+H1; rk=rev_risk
        busy[key]=tc
        if R is None: continue
        o=dict(coin=c['coin'],d=c['d'],t=c['t'],tc=tc,R=R,eng=c['eng'],rk=rk,pat=c.get('pat')); open_.append(o); T.append(o)
    return T
obs=[c for c in OB if revsel(c,'set3')]
report("A live (same-coin/side check)", portfolio2(AG,0,0))
for cap in (0,4,6,10):
    report(f"E set3 0.25% scout cap {cap}", portfolio2(AG+obs,0.0025,cap))
