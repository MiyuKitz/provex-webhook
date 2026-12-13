from sim import *
import sim as S0
B = TFS['BTC']; KEYS=list(TFS)
def mkt(t, d):  # market confirms direction d: BTC 4H & 1H votes with it AND majority of coins' 4H votes with it
    return B['h4'].at(t)==d and B['hv'].at(t)==d and sum(1 for k in KEYS if TFS[k]['h4'].at(t)==d) > len(KEYS)/2
AG = aggro_candidates(); OB = obs_candidates()
def revsel(c, mode):
    d = 1 if c['d']=='L' else -1
    if mode=='erL_mkt': return c['pat']=='earlyReversal' and c['d']=='L' and mkt(c['t'], d)
    if mode=='set3': return (c['pat']=='earlyReversal' and c['d']=='L' and mkt(c['t'], d)) or (c['pat']=='pullback' and c['trig']=='choch')
    if mode=='set3sym': return (c['pat']=='earlyReversal' and mkt(c['t'], d)) or (c['pat']=='pullback' and c['trig']=='choch')
orig = S0.brake_blocks
def mbrake(c): d = 1 if c['d']=='L' else -1; return mkt(c['t'], -d)
def run(name, brake=None, mode=None, rr=0.0025):
    S0.brake_blocks = brake or orig
    obs = [c for c in OB if mode and revsel(c, mode)]
    T = portfolio(AG + obs, brake=brake is not None, rev_risk=rr if mode else 0)
    report(name, T); return T
run("A  live now")
run("B2 market brake (BTC 4H+1H & most coins flipped)", brake=mbrake)
for m in ('erL_mkt','set3','set3sym'):
    run(f"E  live + rev[{m}]", mode=m)
    run(f"F  mbrake + rev[{m}]", brake=mbrake, mode=m)
T = run("F  mbrake + rev[set3] 0.5%", brake=mbrake, mode='set3', rr=0.005)
S0.brake_blocks = orig
obs=[c for c in OB if revsel(c,'set3')]
T=portfolio(AG+obs, rev_risk=0.0025)
import datetime as dt
r=[t for t in T if t['t']>=ts(2026,11,25)]
for t in sorted(r,key=lambda t:t['t']): print(dt.datetime.fromtimestamp(t['t']/1000+11*3600).strftime('%d/%m %H:%M'), t['eng'], t['coin'], t['d'], t['pat'], f"{t['R']:+.2f}R")
rv=[t for t in T if t['eng']=='rev']; print("rev trades/month", len(rv)/41, "avg", sum(t['R'] for t in rv)/len(rv), "win%", sum(t['R']>0 for t in rv)/len(rv))
for p,s in (('earlyReversal','L'),('pullback','L'),('pullback','S')):
    v=[t['R'] for t in rv if t['pat']==p and t['d']==s]; print(p,s,len(v),round(sum(v)/len(v),3))
