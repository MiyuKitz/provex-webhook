// v27.7 MULTI-TIMEFRAME OBSERVER — paper only, NEVER places orders.
// Every closed 1H candle, on every Aggro coin and BOTH directions, it looks for three triggers
// (liquidity sweep & reclaim, 1H CHoCH, strong range breakout) and logs the vote of 1D / 4H / 1H
// (structure + EMA20/50), the room to the opposite 3-day liquidity, and how the setup played out
// over the next 72h with three exits: fixed 1R, fixed 2R, and breakeven at +1R then 2xATR trail.
// Historical study (28 coins, Apr 2024 -> Dec 2026, fees in) found two patterns positive in BOTH halves:
//   pullback       = 1D with, 4H against, 1H with  (trail exit: +0.22R / +0.04R)
//   earlyReversal  = 1D against, 4H with, 1H with (trail exit: +0.04R / +0.03R)
// This collects forward proof before any of it is allowed to trade. Read it at /observer.
const fs = require("fs"), path = require("path");
const COST = 0.0012, H = 3600000;

function ema(v, n) { const k = 2 / (n + 1), o = [v[0]]; for (let i = 1; i < v.length; i++) o.push(o[i - 1] + k * (v[i] - o[i - 1])); return o; }
function atrArr(b, n = 14) { const tr = b.map((x, i) => i ? Math.max(x.h, b[i - 1].c) - Math.min(x.l, b[i - 1].c) : x.h - x.l); return ema(tr, n); }
function structure(b, L = 3) {
  const out = new Array(b.length).fill(0); let sh = null, sl = null, tr = 0;
  for (let i = 0; i < b.length; i++) {
    const j = i - L;
    if (j >= L) {
      let isH = true, isL = true;
      for (let k = j - L; k <= j + L; k++) { if (b[k].h > b[j].h) isH = false; if (b[k].l < b[j].l) isL = false; }
      if (isH) sh = b[j].h; if (isL) sl = b[j].l;
    }
    if (sh != null && b[i].c > sh) { tr = 1; sh = null; }
    if (sl != null && b[i].c < sl) { tr = -1; sl = null; }
    out[i] = tr;
  }
  return out;
}
function votes(b) {
  const c = b.map(x => x.c), e20 = ema(c, 20), e50 = ema(c, 50), st = structure(b);
  return b.map((_, i) => { const up = (st[i] === 1) + (e20[i] > e50[i]) + (c[i] > e50[i]), dn = (st[i] === -1) + (e20[i] < e50[i]) + (c[i] < e50[i]); return up >= 2 ? 1 : dn >= 2 ? -1 : 0; });
}
const patternOf = (vd, v4, vh) => vd === 1 && v4 === -1 && vh === 1 ? "pullback" : vd === -1 && v4 === 1 && vh === 1 ? "earlyReversal" : vd === 1 && v4 === 1 && vh === 1 ? "allAligned" : "other";

// walk a setup forward on 1H bars; returns { r1, r2, rt, done }
function resolve(s, b, atr) {
  const i0 = b.findIndex(x => x.t === s.t); if (i0 < 0) return null;
  const d = s.d, e = s.e, R = Math.abs(e - s.stop), end = Math.min(i0 + 73, b.length), full = i0 + 72 < b.length;
  const cost = COST * e / R, out = {};
  for (const tp of [1, 2]) {
    let r = null;
    for (let j = i0 + 1; j < end; j++) { const y = b[j];
      if (d === 1 ? y.l <= s.stop : y.h >= s.stop) { r = -1; break; }
      if (d === 1 ? y.h >= e + tp * R : y.l <= e - tp * R) { r = tp; break; } }
    if (r == null && full) r = d * (b[end - 1].c - e) / R;
    out["r" + tp] = r == null ? null : +(r - cost).toFixed(3);
  }
  let st = s.stop, be = false, rt = null;
  for (let j = i0 + 1; j < end; j++) { const y = b[j];
    if (d === 1 ? y.l <= st : y.h >= st) { rt = d * (st - e) / R; break; }
    const fav = d * ((d === 1 ? y.h : y.l) - e) / R;
    if (fav >= 1 && !be) { be = true; st = e; }
    if (be) { const ns = y.c - d * 2 * atr[j]; if (d === 1 ? ns > st : ns < st) st = ns; } }
  if (rt == null && full) rt = d * (b[end - 1].c - e) / R;
  out.rt = rt == null ? null : +(rt - cost).toFixed(3);
  out.done = out.r1 != null && out.r2 != null && out.rt != null;
  return out;
}

function makeObserver({ dataDir, getKlines }) {
  const FILE = path.join(dataDir, "observer_mtf.json");
  const read = () => { try { return JSON.parse(fs.readFileSync(FILE, "utf8")); } catch { return { since: new Date().toISOString(), lastT: {}, setups: [] }; } };
  const write = o => fs.writeFileSync(FILE, JSON.stringify(o));

  async function tick(coins) {
    const o = read();
    for (const coin of coins) {
      const symbol = `${coin}-USDT`;
      try {
        const [h, h4, d1] = await Promise.all([getKlines(symbol, "1h", 300), getKlines(symbol, "4h", 300), getKlines(symbol, "1d", 120)]);
        if (!h?.length || h.length < 100 || !h4?.length || h4.length < 60 || !d1?.length || d1.length < 55) continue;
        const atr = atrArr(h);
        // resolve open setups for this coin
        for (const s of o.setups.filter(x => x.coin === coin && !x.done)) { const r = resolve(s, h, atr); if (r) Object.assign(s, r); else s.done = true; }
        const i = h.length - 1, x = h[i], A = atr[i];
        if (o.lastT[coin] === x.t) continue;          // this 1H candle already scanned
        o.lastT[coin] = x.t;
        if (!(A > 0)) continue;
        const prev = o.setups.filter(z => z.coin === coin).slice(-1)[0];
        if (prev && x.t - prev.t < 4 * H) continue;      // one setup per coin per 4h (like the study)
        const vh = votes(h)[i], v4 = votes(h4)[h4.length - 1], vD = votes(d1)[d1.length - 1], s1 = structure(h);
        const w24 = h.slice(i - 24, i), w72 = h.slice(i - 72, i);
        const lo24 = Math.min(...w24.map(y => y.l)), hi24 = Math.max(...w24.map(y => y.h));
        const lo72 = Math.min(...w72.map(y => y.l)), hi72 = Math.max(...w72.map(y => y.h));
        for (const d of [1, -1]) {
          let trig = null, stop = null;
          if (d === 1 && x.l < lo24 && x.c > lo24) { trig = "sweep"; stop = x.l - 0.2 * A; }
          if (d === -1 && x.h > hi24 && x.c < hi24) { trig = "sweep"; stop = x.h + 0.2 * A; }
          if (!trig && s1[i] === d && s1[i - 1] === -d) { const w = h.slice(i - 6, i + 1); trig = "choch"; stop = d === 1 ? Math.min(...w.map(y => y.l)) - 0.2 * A : Math.max(...w.map(y => y.h)) + 0.2 * A; }
          if (!trig && (d === 1 ? x.c > hi24 : x.c < lo24) && Math.abs(x.c - x.o) > 0.6 * (x.h - x.l) && Math.abs(x.c - x.o) > A) { trig = "breakout"; stop = x.c - d * 1.5 * A; }
          if (!trig) continue;
          const e = x.c, R = Math.abs(e - stop);
          if (R < 0.3 * A || R > 4 * A) continue;
          const al = v => v * d;   // +1 = timeframe agrees with this trade
          o.setups.push({ coin, t: x.t, d, side: d === 1 ? "Long" : "Short", trig, e, stop, vd: al(vD), v4: al(v4), vh: al(vh),
            pattern: patternOf(al(vD), al(v4), al(vh)), room: +(((d === 1 ? hi72 - e : e - lo72)) / R).toFixed(2), r1: null, r2: null, rt: null, done: false });
          break;   // one direction per candle
        }
      } catch (err) { console.error(`observer ${symbol} (non-fatal):`, err.message); }
      if (!process.env.OBS_FAST) await new Promise(r => setTimeout(r, 120));
    }
    o.setups = o.setups.slice(-6000);
    write(o);
  }

  function summary() {
    const o = read(), S = o.setups, C = S.filter(s => s.done);
    const stat = v => { const n = v.length; if (!n) return { closed: 0 };
      const f = k => +(v.reduce((a, s) => a + s[k], 0) / n).toFixed(3);
      return { closed: n, avgR_fixed1R: f("r1"), avgR_fixed2R: f("r2"), avgR_trail: f("rt"), totalR_trail: +v.reduce((a, s) => a + s.rt, 0).toFixed(1), winRateTrailPct: Math.round(v.filter(s => s.rt > 0).length / n * 100) }; };
    const by = k => { const g = {}; for (const s of C) (g[s[k]] = g[s[k]] || []).push(s); return Object.fromEntries(Object.entries(g).map(([a, v]) => [a, stat(v)])); };
    return { note: "PAPER ONLY, no orders. Every 1H trigger on both sides with the 1D/4H/1H votes. Watch 'pullback' and 'earlyReversal': the two patterns that were positive in both historical halves. Decide after 100+ closed each.",
      since: o.since, setupsSeen: S.length, open: S.length - C.length, all: stat(C), byPattern: by("pattern"), byTrigger: by("trig"),
      bySide: by("side"), last15: S.slice(-15).map(s => ({ coin: s.coin, side: s.side, at: new Date(s.t + H).toISOString(), trig: s.trig, pattern: s.pattern, votes: `1D ${s.vd} 4H ${s.v4} 1H ${s.vh}`, room: s.room, trailR: s.rt ?? "open" })) };
  }
  return { tick, summary };
}
module.exports = { makeObserver, votes, structure, resolve, patternOf };
