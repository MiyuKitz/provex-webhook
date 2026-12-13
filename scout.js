// v28 SCOUT: the both-sides engine (live, demo). Krysie: "trade both sides when it's real potential, not blind;
// combine several things that support each other, no fixed timeframe or number".
// Every closed 1H candle, on every Aggro crypto coin, it looks for a trigger (liquidity sweep & reclaim of the 24h
// low/high, 1H CHoCH, or a strong breakout of the 24h range) and only trades it when the timeframes line up:
//   🔄 Reversal LONG  = the coin's 1D is still down, but its 4H AND 1H have flipped up, AND the whole market agrees
//                       (BTC's 4H and 1H flipped up too, and most coins' 4H point up). A real bounce, not a dead-cat.
//   ↩️ Pullback (both sides) = 1D with the trade, 4H pulled back against it, 1H turned back with it on a CHoCH.
// Not traded (lost money in the test): reversal SHORTS against an uptrend, sweeps against the trend, fixed TPs.
// Exit: stop beyond the trigger, at +1R the stop goes to breakeven, then trails 2x ATR(1H) behind the close, max 72h.
// Portfolio replay, 28 coins, Jul 2023 -> Dec 12 2026, costs in, same-coin/same-side blocking, max 6 Scout trades
// per direction, 0.25% risk: Aggro alone +213R (maxDD -66R, all in 0.5%-risk units) -> Aggro + Scout +360R (maxDD -67R),
// longs 1,054 -> 2,855, both halves positive. Last 12 months: Scout ~breakeven (+77R vs +95R), so it's on demo to prove it.
const { votes, structure } = require("./observer");
const H = 3600000;
function ema(v, n) { const k = 2 / (n + 1), o = [v[0]]; for (let i = 1; i < v.length; i++) o.push(o[i - 1] + k * (v[i] - o[i - 1])); return o; }
function atrArr(b, n = 14) { const tr = b.map((x, i) => i ? Math.max(x.h, b[i - 1].c) - Math.min(x.l, b[i - 1].c) : x.h - x.l); return ema(tr, n); }

// h = 1H bars (closed, oldest first), i = bar to check, v4/vD = last closed 4H/1D votes at that bar's close,
// mkt = { L: bool, S: bool } whole-market confirmation. Returns { fired, setup } (fired = a trigger passed the size check,
// used for the one-setup-per-coin-per-4h cooldown, same as the study).
function detect(h, i, v4, vD, mkt, cache = {}) {
  const A = cache.A || atrArr(h), s1 = cache.s1 || structure(h), vhA = cache.vh || votes(h);
  const x = h[i], a = A[i];
  if (!(a > 0) || i < 30) return { fired: false };
  const w24 = h.slice(i - 24, i), lo24 = Math.min(...w24.map(y => y.l)), hi24 = Math.max(...w24.map(y => y.h));
  for (const d of [1, -1]) {
    let trig = null, stop = null;
    if (d === 1 && x.l < lo24 && x.c > lo24) { trig = "sweep"; stop = x.l - 0.2 * a; }
    if (d === -1 && x.h > hi24 && x.c < hi24) { trig = "sweep"; stop = x.h + 0.2 * a; }
    if (!trig && s1[i] === d && s1[i - 1] === -d) { const w = h.slice(i - 6, i + 1); trig = "choch"; stop = d === 1 ? Math.min(...w.map(y => y.l)) - 0.2 * a : Math.max(...w.map(y => y.h)) + 0.2 * a; }
    if (!trig && (d === 1 ? x.c > hi24 : x.c < lo24) && Math.abs(x.c - x.o) > 0.6 * (x.h - x.l) && Math.abs(x.c - x.o) > a) { trig = "breakout"; stop = x.c - d * 1.5 * a; }
    if (!trig) continue;
    const e = x.c, R = Math.abs(e - stop);
    if (R < 0.3 * a || R > 4 * a) continue;
    const vd = vD * d, w4 = v4 * d, wh = vhA[i] * d;
    let pat = null;
    if (d === 1 && vd === -1 && w4 === 1 && wh === 1 && mkt.L) pat = "reversal";
    else if (vd === 1 && w4 === -1 && wh === 1 && trig === "choch") pat = "pullback";
    return { fired: true, setup: pat ? { d, side: d === 1 ? "Long" : "Short", trig, pat, entry: e, stop, t: x.t, atr: a, votes: { d1: vD, h4: v4, h1: vhA[i] } } : null };
  }
  return { fired: false };
}

// stop the exchange should hold now: breakeven once +1R was touched, then 2x ATR(1H) behind each close. Same walk as the test.
function trailStop(t, h) {
  const A = atrArr(h), d = t.side === "Long" ? 1 : -1, R = t.R;
  let st = t.stop0 ?? t.stop, be = false;
  for (let j = 0; j < h.length; j++) {
    if (h[j].t < t.signalBarEnd) continue;            // only bars after the signal candle
    const y = h[j], fav = d * ((d === 1 ? y.h : y.l) - t.entry) / R;
    if (fav >= 1 && !be) { be = true; if (d * (t.entry - st) > 0) st = t.entry; }
    if (be) { const ns = y.c - d * 2 * A[j]; if (d === 1 ? ns > st : ns < st) st = ns; }
  }
  return { stop: st, be };
}
module.exports = { detect, trailStop, atrArr };
