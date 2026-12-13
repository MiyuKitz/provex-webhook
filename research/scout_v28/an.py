from sim import *
OB = obs_candidates()
B = TFS['BTC']
res = []
for c in OB:
    R, j = obs_walk(c)
    if R is None: continue
    d = 1 if c['d']=='L' else -1
    c2 = dict(c); c2['R']=R
    c2['btc'] = (B['h4'].at(c['t'])==d) + (B['hv'].at(c['t'])==d)   # 0..2 BTC confirms
    c2['btcD'] = B['d'].at(c['t'])==d
    # breadth: share of coins whose 4H vote agrees with the trade
    ag = [TFS[k]['h4'].at(c['t'])*d for k in TFS]; c2['breadth'] = sum(1 for v in ag if v==1)/len(ag)
    res.append(c2)
def show(lbl, f):
    v=[r for r in res if f(r)]
    if not v: return
    a=lambda x: sum(r['R'] for r in x)/max(1,len(x))
    h1=[r for r in v if r['t']<SPLIT]; h2=[r for r in v if r['t']>=SPLIT]; rec=[r for r in v if r['t']>=ts(2025,12,13)]
    print(f"{lbl:55} n={len(v):5} avg {a(v):+.3f} | halves {a(h1):+.3f}/{a(h2):+.3f} | last12m {a(rec):+.3f} (n{len(rec)})")
for p in ('earlyReversal','pullback'):
  for s in 'LS':
    base=lambda r,p=p,s=s: r['pat']==p and r['d']==s
    show(f"{p} {s}", base)
    for tg in ('sweep','choch','breakout'): show(f"   trig {tg}", lambda r,b=base,tg=tg: b(r) and r['trig']==tg)
    for k in (0,1,2): show(f"   BTC 4H/1H confirm {k}", lambda r,b=base,k=k: b(r) and r['btc']==k)
    show(f"   breadth >50% coins 4H agree", lambda r,b=base: b(r) and r['breadth']>0.5)
    show(f"   BTC both + breadth>50%", lambda r,b=base: b(r) and r['btc']==2 and r['breadth']>0.5)
