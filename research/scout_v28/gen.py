
import json,bisect,pickle,sys
from detectors import Engine,pivots,P
NAMES=['sr','zone','structure','retest','reversal','trendline','fib','consolidation','volume','crt']
def load(c,iv): return [dict(t=int(x['time']),o=float(x['open']),h=float(x['high']),l=float(x['low']),c=float(x['close']),v=float(x.get('volume',0))) for x in json.load(open(f"/home/claude/hist/{c}-USDT_{iv}.json"))]
def ema(v,n):
    a=2/(n+1);o=[v[0]]
    for x in v[1:]: o.append(o[-1]+a*(x-o[-1]))
    return o
BTCD=load("BTC","1d"); bdt=[x['t'] for x in BTCD]
def dret(D,dt,t,n=28):
    j=bisect.bisect_right(dt,t-86400000)-1
    return None if j<n else D[j]['c']/D[j-n]['c']-1
out={}
for coin in sys.argv[1:]:
    b=load(coin,"4h"); D=load(coin,"1d"); dt=[x['t'] for x in D]
    H,L=pivots(b); c=[x['c'] for x in b]; e20,e50=ema(c,20),ema(c,50)
    DH,DL=pivots(D); dstate=[None]*len(D); st=None; lh=ll=None
    for j in range(len(D)):
        k=j-P
        if k>=P and DH[k]: lh=D[k]['h']
        if k>=P and DL[k]: ll=D[k]['l']
        if lh and D[j]['c']>lh: st='L'
        if ll and D[j]['c']<ll: st='S'
        dstate[j]=st
    E=Engine(b); rows=[]; lh4=ph4=ll4=pl4=None
    for i in range(30,len(b)-1):
        E.update(i); k=i-P
        if k>=P and H[k]: ph4,lh4=lh4,b[k]['h']
        if k>=P and L[k]: pl4,ll4=ll4,b[k]['l']
        ok=None not in(lh4,ph4,ll4,pl4)
        tr4='L' if ok and e20[i]>e50[i] and lh4>ph4 and ll4>pl4 else 'S' if ok and e20[i]<e50[i] and lh4<ph4 and ll4<pl4 else None
        sig,trig=E.signals(i,None)
        if not trig: continue
        tc=b[i]['t']+14400000; jd=bisect.bisect_right(dt,tc-86400000)-1
        f=dict(btc28=dret(BTCD,bdt,tc),coin28=dret(D,dt,tc),tr4=tr4,dstruct=dstate[jd] if jd>=0 else None,ema50='L' if c[i]>e50[i] else 'S')
        for d in ('L','S'):
            tg=[t for t in trig if t[1]==d]
            if not tg: continue
            rows.append(dict(i=i,d=d,score=sum(1 for n in NAMES if sig[n]==d),stops=[t[2] for t in tg],trig=[t[0] for t in tg],agree=[n for n in NAMES if sig[n]==d],f=f))
    out[coin]=dict(b=b,H=H,L=L,rows=rows); print(coin,len(rows),flush=True)
pickle.dump(out,open(f"setups_{sys.argv[1]}.pkl","wb"))

