"""Two-sided test (Dec 14 2026). Current Aggro (v27.x) vs + 'structure brake' vs + 'reversal engine'.
Brake: skip a new trade when BOTH the coin's 4H and 1H votes point against it (observer.js votes: structure + EMA20/50 + price vs EMA50).
Reversal engine: observer 1H triggers (sweep/CHoCH/breakout), traded when pattern is earlyReversal (1D against, 4H+1H with)
or pullback (1D with, 4H against, 1H with), both directions, BE at +1R then 2xATR trail, 72h max, separate risk."""
import json, pickle, glob, bisect, math, sys
from datetime import datetime, timezone
H1 = 3600000; H4 = 4 * H1; D1 = 86400000
COST = 0.0012
def load(c, iv): return [dict(t=int(x['time']), o=x['open'], h=x['high'], l=x['low'], c=x['close']) for x in json.load(open(f"/home/claude/hist/{c}-USDT_{iv}.json"))]
def ema(v, n):
    k = 2 / (n + 1); o = [v[0]]
    for x in v[1:]: o.append(o[-1] + k * (x - o[-1]))
    return o
def atr_arr(b, n=14):
    tr = [b[i]['h'] - b[i]['l'] if i == 0 else max(b[i]['h'], b[i-1]['c']) - min(b[i]['l'], b[i-1]['c']) for i in range(len(b))]
    return ema(tr, n)
def structure(b, L=3):
    out = [0] * len(b); sh = sl = None; tr = 0
    for i in range(len(b)):
        j = i - L
        if j >= L:
            isH = all(b[k]['h'] <= b[j]['h'] for k in range(j - L, j + L + 1)); isL = all(b[k]['l'] >= b[j]['l'] for k in range(j - L, j + L + 1))
            if isH: sh = b[j]['h']
            if isL: sl = b[j]['l']
        if sh is not None and b[i]['c'] > sh: tr = 1; sh = None
        if sl is not None and b[i]['c'] < sl: tr = -1; sl = None
        out[i] = tr
    return out
def votes(b):
    c = [x['c'] for x in b]; e20 = ema(c, 20); e50 = ema(c, 50); st = structure(b); out = []
    for i in range(len(b)):
        up = (st[i] == 1) + (e20[i] > e50[i]) + (c[i] > e50[i]); dn = (st[i] == -1) + (e20[i] < e50[i]) + (c[i] < e50[i])
        out.append(1 if up >= 2 else -1 if dn >= 2 else 0)
    return out
class TF:
    def __init__(s, b, ms): s.b = b; s.ms = ms; s.close = [x['t'] + ms for x in b]; s.v = votes(b)
    def at(s, t):  # vote of the last bar closed at or before t
        j = bisect.bisect_right(s.close, t) - 1
        return s.v[j] if j >= 0 else 0

COINS = [f.split("setups_")[1][:-4] for f in glob.glob("setups_*.pkl")]
S = {}
for f in glob.glob("setups_*.pkl"): S.update(pickle.load(open(f, "rb")))
TFS = {}
for c in S:
    h = load(c, "1h"); h4 = load(c, "4h"); d = load(c, "1d")
    TFS[c] = dict(h=h, hv=TF(h, H1), h4=TF(h4, H4), d=TF(d, D1), atr=atr_arr(h))

# ---------- Aggro (live rules) ----------
def aggro_walk(b, H, L, A, i, d, stop):
    e = b[i]['c']; R = abs(e - stop); sg = 1 if d == 'L' else -1; s = stop; trail = False; cost = COST * e / R
    j = i
    for j in range(i + 1, min(i + 121, len(b))):
        y = b[j]
        if (y['l'] <= s) if sg > 0 else (y['h'] >= s): return sg * (s - e) / R - cost, j
        fav = sg * ((y['h'] if sg > 0 else y['l']) - e) / R
        if not trail and fav >= 2: trail = True; s = e + sg * R
        elif not trail and fav >= 1.5 and sg * (e + sg * 0.1 * R - s) > 0: s = e + sg * 0.1 * R
        if trail and j > 15:
            v = y['c'] - sg * 2 * A[j]
            if (v > s) if sg > 0 else (v < s): s = v
        k = j - 3
        if trail and k > i:
            if sg > 0 and L[k] and b[k]['l'] * 0.999 > s: s = b[k]['l'] * 0.999
            if sg < 0 and H[k] and b[k]['h'] * 1.001 < s: s = b[k]['h'] * 1.001
    if j >= len(b) - 1 and j < i + 120: return None, j  # still open at data end
    return sg * (b[j]['c'] - e) / R - cost, j

def atr4(b, i, n=14): return sum(max(b[k]['h']-b[k]['l'], abs(b[k]['h']-b[k-1]['c']), abs(b[k]['l']-b[k-1]['c'])) for k in range(i-n+1, i+1)) / n
def aggro_candidates():
    out = []
    for coin, X in S.items():
        b, H, L = X['b'], X['H'], X['L']; A = [0]*15 + [atr4(b, i) for i in range(15, len(b))]
        byi = {}
        for r in X['rows']: byi.setdefault(r['i'], []).append(r)
        for i in sorted(byi):
            best = None
            for r in byi[i]:
                f = r['f']
                if r['score'] < 4 or f['coin28'] is None or ((f['coin28'] > 0) != (r['d'] == 'L')): continue
                e = b[i]['c']; d = r['d']
                st = [x * (0.999 if d == 'L' else 1.001) for x in r['stops']]; st = [x for x in st if (x < e if d == 'L' else x > e)]
                if not st: continue
                s_ = max(st) if d == 'L' else min(st)
                if abs(e - s_) / e < 0.015: s_ = e * (0.985 if d == 'L' else 1.015)
                dd = abs(e - s_) / e
                if dd < 0.005 or dd > 0.10: continue
                if not best or r['score'] > best[0]: best = (r['score'], d, s_)
            if not best: continue
            out.append(dict(coin=coin, i=i, t=b[i]['t'] + H4, d=best[1], stop=best[2], score=best[0], b=b, H=H, L=L, A=A, eng='aggro'))
    return out

# ---------- Reversal engine (observer triggers) ----------
def obs_candidates():
    out = []
    for coin, T in TFS.items():
        h = T['h']; A = T['atr']; s1 = structure(h); last = -10**18
        for i in range(100, len(h)):
            x = h[i]; t = x['t'] + H1
            if t - last < H4: continue
            if not A[i] > 0: continue
            vh = T['hv'].v[i]; v4 = T['h4'].at(t); vD = T['d'].at(t)
            w24 = h[i-24:i]; lo24 = min(y['l'] for y in w24); hi24 = max(y['h'] for y in w24)
            for d in (1, -1):
                trig = None
                if d == 1 and x['l'] < lo24 and x['c'] > lo24: trig, stop = 'sweep', x['l'] - 0.2 * A[i]
                if d == -1 and x['h'] > hi24 and x['c'] < hi24: trig, stop = 'sweep', x['h'] + 0.2 * A[i]
                if not trig and s1[i] == d and s1[i-1] == -d:
                    w = h[i-6:i+1]; trig = 'choch'; stop = (min(y['l'] for y in w) - 0.2 * A[i]) if d == 1 else (max(y['h'] for y in w) + 0.2 * A[i])
                if not trig and (x['c'] > hi24 if d == 1 else x['c'] < lo24) and abs(x['c']-x['o']) > 0.6*(x['h']-x['l']) and abs(x['c']-x['o']) > A[i]:
                    trig = 'breakout'; stop = x['c'] - d * 1.5 * A[i]
                if not trig: continue
                e = x['c']; R = abs(e - stop)
                if R < 0.3 * A[i] or R > 4 * A[i]: continue
                last = t
                al = lambda v: v * d
                pat = 'pullback' if (al(vD), al(v4), al(vh)) == (1, -1, 1) else 'earlyReversal' if (al(vD), al(v4), al(vh)) == (-1, 1, 1) else 'other'
                if pat != 'other': out.append(dict(coin=coin, i=i, t=t, d='L' if d == 1 else 'S', stop=stop, pat=pat, trig=trig, eng='rev'))
                break
    return out
def obs_walk(c):
    h = TFS[c['coin']]['h']; A = TFS[c['coin']]['atr']; i = c['i']; e = h[i]['c']; d = 1 if c['d'] == 'L' else -1
    R = abs(e - c['stop']); st = c['stop']; be = False; cost = COST * e / R; end = min(i + 73, len(h))
    for j in range(i + 1, end):
        y = h[j]
        if (y['l'] <= st) if d == 1 else (y['h'] >= st): return d * (st - e) / R - cost, j
        fav = d * ((y['h'] if d == 1 else y['l']) - e) / R
        if fav >= 1 and not be: be = True; st = e
        if be:
            ns = y['c'] - d * 2 * A[j]
            if (ns > st) if d == 1 else (ns < st): st = ns
    if i + 72 >= len(h): return None, end - 1
    return d * (h[end-1]['c'] - e) / R - cost, end - 1

def brake_blocks(c):  # both 4H and 1H votes against the trade
    T = TFS[c['coin']]; d = 1 if c['d'] == 'L' else -1
    return T['h4'].at(c['t']) == -d and T['hv'].at(c['t']) == -d

def portfolio(cands, brake=False, rev_risk=0.0, risk=0.005, max_same=6):
    cands = sorted(cands, key=lambda c: (c['t'], -c.get('score', 0)))
    open_ = []; busy = {}; T = []
    for c in cands:
        if c['eng'] == 'rev' and rev_risk == 0: continue
        key = (c['coin'], c['eng'])
        if busy.get(key, 0) > c['t']: continue
        open_ = [o for o in open_ if o['tc'] > c['t']]
        if c['eng'] == 'aggro':
            if brake and brake_blocks(c): continue
            if sum(1 for o in open_ if o['d'] == c['d'] and o['eng'] == 'aggro') >= max_same: continue
            R, j = aggro_walk(c['b'], c['H'], c['L'], c['A'], c['i'], c['d'], c['stop']); tc = c['b'][j]['t'] + H4; rk = risk
        else:
            if any(o['coin'] == c['coin'] and o['d'] == c['d'] for o in open_): continue
            R, j = obs_walk(c); tc = TFS[c['coin']]['h'][j]['t'] + H1; rk = rev_risk
        busy[key] = tc
        if R is None: continue
        o = dict(coin=c['coin'], d=c['d'], t=c['t'], tc=tc, R=R, eng=c['eng'], rk=rk, pat=c.get('pat')); open_.append(o); T.append(o)
    return T

SPLIT = datetime(2025, 3, 1, tzinfo=timezone.utc).timestamp() * 1000
def ts(y, m, d=1): return datetime(y, m, d, tzinfo=timezone.utc).timestamp() * 1000
def report(name, T, base_risk=0.005):
    # P&L in "R of 0.5% risk" so engines with different risk add up: R * rk / 0.005
    pts = sorted(T, key=lambda t: t['tc']); eq = 0; pk = 0; mdd = 0
    for t in pts: eq += t['R'] * t['rk'] / base_risk; pk = max(pk, eq); mdd = min(mdd, eq - pk)
    u = lambda f: sum(t['R'] * t['rk'] / base_risk for t in T if f(t))
    nL = sum(1 for t in T if t['d'] == 'L'); nS = len(T) - nL
    rec = lambda a, b_: u(lambda t: a <= t['tc'] < b_)
    print(f"{name:42} n={len(T):5} L/S {nL:4}/{nS:4} | total {eq:+7.1f}R  maxDD {mdd:6.1f}R | 1st half {u(lambda t: t['t'] < SPLIT):+6.1f} 2nd half {u(lambda t: t['t'] >= SPLIT):+6.1f} | last 12m {rec(ts(2025,12,13), ts(2027,1)):+6.1f} | Oct-Dec26 {rec(ts(2026,10), ts(2027,1)):+5.1f} | Dec26 {rec(ts(2026,12), ts(2027,1)):+5.1f}")
    return eq, mdd

if __name__ == "__main__":
    AG = aggro_candidates(); OB = obs_candidates()
    print("candidates", len(AG), len(OB))
    pickle.dump((AG and None, OB), open("obs.pkl", "wb"))
    report("A  live now (coin28, max6)", portfolio(AG))
    report("B  + brake (4H&1H both against = skip)", portfolio(AG, brake=True))
    for rr in (0.0025, 0.005):
        report(f"C  live + reversal engine {rr*100:.2f}%", portfolio(AG + OB, rev_risk=rr))
        report(f"D  brake + reversal engine {rr*100:.2f}%", portfolio(AG + OB, brake=True, rev_risk=rr))
    Tr = [t for t in portfolio(AG + OB, rev_risk=0.0025) if t['eng'] == 'rev']
    for p in ('pullback', 'earlyReversal'):
        for side in 'LS':
            v = [t['R'] for t in Tr if t['pat'] == p and t['d'] == side]
            v1 = [t['R'] for t in Tr if t['pat'] == p and t['d'] == side and t['t'] < SPLIT]; v2 = [t['R'] for t in Tr if t['pat'] == p and t['d'] == side and t['t'] >= SPLIT]
            if v: print(f"   rev {p:13} {side}: n={len(v):4} avg {sum(v)/len(v):+.3f}R  halves {sum(v1)/max(1,len(v1)):+.3f} / {sum(v2)/max(1,len(v2)):+.3f}")
