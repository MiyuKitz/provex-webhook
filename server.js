// ============================================================
// TWO-SPEED BOT (v23.0) — clean build
//
// Only the new strategies live here:
//   🛡️ Core  — trend-following holds (daily, long; shorts optional, never in a bull market)
//   🎰 Aggro — Krysie's 10-strategy confluence, long AND short (v25.5: the setup decides direction,
//            not BTC; AGGRO_BULL_SHORTS=off brings back the old no-shorts-in-bull gate)
// Plus the stop watchdog. The old v19 order-block system, its TradingView
// signal pipeline, Claude explanations, paper resolvers, weekly challenge
// report, signal backups and the funding watch were removed in v23.
// Their research and code history stay in research/ and in git history.
//
// MARKET REGIME: bull market = BTC's 28-day return > 0 (checked daily).
// In a bull market Core never opens a short. Aggro ignores BTC by default (v25.5).
// ============================================================
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");

// v26.5: non-secret settings from settings.json in the repo. The server pulls GitHub every 2 min,
// so strategy settings can be tuned by a commit, without logging into the server. Secrets
// (keys, tokens) are refused here and stay only in the server's private env file.
try {
  const st = JSON.parse(fs.readFileSync(path.join(__dirname, "settings.json"), "utf8"));
  for (const [k, v] of Object.entries(st)) {
    if (k.startsWith("_") || /KEY|SECRET|TOKEN|CHAT_ID|BASE_URL|DATA_DIR|PORT/.test(k)) continue;
    process.env[k] = String(v);
  }
  console.log("settings.json applied:", Object.keys(st).filter(k => !k.startsWith("_")).join(", "));
} catch (e) { if (e.code !== "ENOENT") console.error("settings.json ignored:", e.message); }

const TELEGRAM_TOKEN    = process.env.TELEGRAM_TOKEN;
const TELEGRAM_CHAT_ID  = process.env.TELEGRAM_CHAT_ID;
const PORT = process.env.PORT || 3000;
const BINGX_API_KEY    = process.env.BINGX_API_KEY;
const BINGX_API_SECRET = process.env.BINGX_API_SECRET;
const BINGX_BASE_URL   = process.env.BINGX_BASE_URL || "https://open-api-vst.bingx.com";   // VST demo by default
const IS_LIVE = !BINGX_BASE_URL.includes("vst");
const DATA_DIR = process.env.DATA_DIR || __dirname;
const SERVER_VERSION = "v28.0";

// v25.1 — one codebase, two deployments. The demo service keeps the defaults.
// A second Railway service runs the REAL-money "Aggro only" copy with:
//   BINGX_BASE_URL=https://open-api.bingx.com  (live)   BOT_LABEL=💰 LIVE
//   CORE=off  SHADOW=off  AGGRO_USE_EQUITY=on  AGGRO_COINS=SUI
const BOT_LABEL = process.env.BOT_LABEL || "";
const CORE_ON = (process.env.CORE || "on") === "on";
const SHADOW_ON = (process.env.SHADOW || "on") === "on";
const AGGRO_USE_EQUITY = (process.env.AGGRO_USE_EQUITY || "off") === "on";   // size from the account's real equity

// v24: Aggro can run on its OWN BingX account (sub-account or second account).
// Set AGGRO_BINGX_API_KEY + AGGRO_BINGX_API_SECRET and Aggro trades there, so
// its positions never merge with Core's: both can hold the same coin at their
// own leverage (hold + hunt on the same coin). Without them, Aggro shares the
// main account and skips any coin+side Core already holds.
const AGGRO_KEY = process.env.AGGRO_BINGX_API_KEY, AGGRO_SECRET = process.env.AGGRO_BINGX_API_SECRET;
const BOT_VERSION = "v26.9";
const AGGRO_MAX_SAME = parseInt(process.env.AGGRO_MAX_SAME || "0", 10);   // v26.9: max open Aggro trades in one direction (0 = no cap)
// v27.3 FLIP GUARD: when the market flips, every same-direction trade stops out together. After AGGRO_BREAK_STOPS
// stop-losses on one side within AGGRO_BREAK_WINDOW_H hours, no new trades on that side for AGGRO_BREAK_PAUSE_H hours
// (the other side keeps trading). 3-yr backtest with max 6: worst dip 94R -> 52R, total +239R -> +253R. 0 = off.
const AGGRO_BREAK_STOPS = parseInt(process.env.AGGRO_BREAK_STOPS || "0", 10);
const AGGRO_BREAK_WINDOW_H = +(process.env.AGGRO_BREAK_WINDOW_H || 12);
const AGGRO_BREAK_PAUSE_H = +(process.env.AGGRO_BREAK_PAUSE_H || 24);
function agFlipPause(a, side, now = Date.now()) {
  if (!(AGGRO_BREAK_STOPS > 0)) return 0;
  const stops = (a.history || []).filter(h => h.side === side && h.R <= -0.5 && h.closedAt)
    .map(h => Date.parse(h.closedAt)).filter(x => x > now - (AGGRO_BREAK_WINDOW_H + AGGRO_BREAK_PAUSE_H) * 3600e3).sort((x, y) => x - y);
  let until = 0;
  for (let i = 0; i < stops.length; i++) {
    const n = stops.filter(s => s <= stops[i] && s > stops[i] - AGGRO_BREAK_WINDOW_H * 3600e3).length;
    if (n >= AGGRO_BREAK_STOPS) until = Math.max(until, stops[i] + AGGRO_BREAK_PAUSE_H * 3600e3);
  }
  return until > now ? until : 0;
}
const AGGRO_SEPARATE = !!(AGGRO_KEY && AGGRO_SECRET);
const AG_ACCT = AGGRO_SEPARATE ? "aggro" : "main";
const acctKeys = acct => acct === "aggro" && AGGRO_SEPARATE ? { key: AGGRO_KEY, secret: AGGRO_SECRET } : { key: BINGX_API_KEY, secret: BINGX_API_SECRET };

// ---------------- exchange + telegram helpers ----------------
function parseBingXJson(text) {
  // Walk the raw text once. Outside of string literals, any integer literal
  // of 16+ digits is wrapped in quotes before JSON.parse sees it. Tracking
  // string state (including escapes) means digits inside a string are never
  // touched, and integers anywhere — object values or array elements — are.
  let out = "", i = 0, inStr = false;
  const n = text.length;
  while (i < n) {
    const ch = text[i];
    if (inStr) {
      out += ch;
      if (ch === "\\") { out += text[i + 1] ?? ""; i += 2; continue; }
      if (ch === '"') inStr = false;
      i++; continue;
    }
    if (ch === '"') { inStr = true; out += ch; i++; continue; }
    if (ch === "-" || (ch >= "0" && ch <= "9")) {
      let j = i + (ch === "-" ? 1 : 0);
      while (j < n && text[j] >= "0" && text[j] <= "9") j++;
      const isFloat = j < n && (text[j] === "." || text[j] === "e" || text[j] === "E");
      const digits = j - i - (ch === "-" ? 1 : 0);
      if (!isFloat && digits >= 16) { out += '"' + text.slice(i, j) + '"'; i = j; continue; }
      out += text.slice(i, j); i = j; continue;
    }
    out += ch; i++;
  }
  return JSON.parse(out);
}

function bingxSign(queryString, secret = BINGX_API_SECRET) {
  return require("crypto").createHmac("sha256", secret).update(queryString).digest("hex");
}

async function bingxRequest(method, path, params, acct = "main") {
  const { key, secret } = acctKeys(acct);
  const timestamp = Date.now();
  const allParams = { ...params, timestamp };
  const sortedKeys = Object.keys(allParams).sort();
  const rawParamString = sortedKeys.map(k => `${k}=${allParams[k]}`).join("&");
  const signature = bingxSign(rawParamString, secret);
  const encodedParamString = sortedKeys.map(k => `${k}=${encodeURIComponent(allParams[k])}`).join("&");
  const signedString = `${encodedParamString}&signature=${signature}`;
  const fullPath = `${path}?${signedString}`;

  return new Promise((resolve) => {
    const req = https.request({
      hostname: new URL(BINGX_BASE_URL).hostname,   // v25.2: was hard-coded to the demo (VST) host
      path: fullPath,
      method,
      headers: {
        "X-BX-APIKEY": key,
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": 0,
      },
    }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end", () => {
        console.log(`BingX response [${res.statusCode}]:`, data.slice(0, 500));
        try {
          resolve(parseBingXJson(data));
        } catch {
          resolve({ error: "Failed to parse BingX response", statusCode: res.statusCode, raw: data });
        }
      });
    });
    req.on("error", (err) => resolve({ error: err.message }));
    req.end();
  });
}

const symbolPrecisionCache = new Map(); // bingxSymbol -> quantityPrecision (integer)
async function getQuantityPrecision(symbol) {
  if (symbolPrecisionCache.has(symbol)) return symbolPrecisionCache.get(symbol);
  try {
    const res = await bingxRequest("GET", "/openApi/swap/v2/quote/contracts", {});
    const contracts = Array.isArray(res.data) ? res.data : [];
    const match = contracts.find(c => c.symbol === symbol);
    if (match && match.quantityPrecision !== undefined && match.quantityPrecision !== null) {
      const precision = parseInt(match.quantityPrecision, 10);
      if (!isNaN(precision)) {
        symbolPrecisionCache.set(symbol, precision);
        console.log(`Quantity precision for ${symbol}: ${precision} decimals (fetched from BingX contract specs)`);
        return precision;
      }
    }
    console.error(`Could not find valid contract spec for ${symbol} — falling back to 3-decimal precision (may be incorrect for this specific symbol, watch for rejected orders in logs)`);
    return 3;
  } catch (err) {
    console.error(`Failed to fetch quantity precision for ${symbol} (non-fatal, falling back to 3-decimal default):`, err.message);
    return 3;
  }
}

const FIXED_SL_PCT = 0.05;          // used only to estimate open risk in getOpenPositions
const MAX_MARGIN_FRACTION = 0.5;    // never commit more than half of free margin to one trade
let equityCache = { equity: null, available: null, at: 0 };
const EQUITY_TTL_MS = 60000;
const equityCaches = {};
async function getAccountEquity(acct = "main", fresh = false) {
  const equityCache = equityCaches[acct] || { equity: null, available: null, at: 0 };
  if (!fresh && equityCache.equity && Date.now() - equityCache.at < EQUITY_TTL_MS) return equityCache;
  try {
    const res = await bingxRequest("GET", "/openApi/swap/v2/user/balance", {}, acct);
    const b = res?.data?.balance ?? res?.data;
    const equity = parseFloat(b?.equity ?? b?.balance);
    const available = parseFloat(b?.availableMargin ?? b?.balance ?? equity);
    if (equity > 0) {
      equityCaches[acct] = { equity, available: available >= 0 ? available : equity, at: Date.now() };   // v25.7: 0 free margin means 0, not "all of it"
      return equityCaches[acct];
    }
    console.error("Equity lookup returned no usable figure:", JSON.stringify(res).slice(0, 200));
  } catch (err) {
    console.error("Equity lookup failed (non-fatal):", err.message);
  }
  return { equity: null, available: null, at: 0 };
}

async function getOpenPositions(acct = "main") {
  try {
    const res = await bingxRequest("GET", "/openApi/swap/v2/user/positions", {}, acct);
    if (Array.isArray(res.data)) {
      const live = res.data.filter(p => Math.abs(parseFloat(p.positionAmt ?? 0)) > 0);
      console.log(`BingX positions${acct === "aggro" ? " (Aggro account)" : ""}: ${live.length ? live.map(p => `${p.symbol} ${p.positionSide} ${p.positionAmt} @${p.avgPrice} uPnL ${p.unrealizedProfit}`).join(" | ") : "none"}`);
    } else {
      console.log("BingX position check returned:", JSON.stringify(res).slice(0, 300));
    }
    if (!Array.isArray(res.data)) throw new Error("positions response had no data array");
    const positions = res.data
      .map(p => {
        const amt = Math.abs(parseFloat(p.positionAmt ?? p.positionAmount ?? 0));
        const price = parseFloat(p.avgPrice ?? p.entryPrice ?? p.markPrice ?? 0);
        return {
          symbol: p.symbol,
          direction: p.positionSide === "SHORT" ? "Short" : "Long",
          amt,
          openRiskVST: amt * price * FIXED_SL_PCT,
        };
      })
      .filter(p => p.amt > 0);
    return { checked: true, positions };
  } catch (err) {
    console.error("Position check failed (non-fatal, failing closed):", err.message);
    return { checked: false, positions: [] };
  }
}

// Every message ends with the Melbourne date/time (+ UTC) so signals are easy to track.
function stampNow() {
  const d = new Date();
  const mel = d.toLocaleString("en-AU", { timeZone: "Australia/Melbourne", weekday: "short", day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true, timeZoneName: "short" });
  return `🕒 ${mel} (${d.toISOString().slice(0, 16).replace("T", " ")} UTC)`;
}
async function sendTelegram(message) {
  message = String(message).replace(/NCCOGOLD2USD-?(USDT)?/g, "GOLD").replace(/NCCOXAG2USD-?(USDT)?/g, "SILVER").replace(/NCCOXPT2USD-?(USDT)?/g, "PLATINUM");   // friendly names for BingX TradFi metals
  const url  = `https://api.telegram.org/bot${TELEGRAM_TOKEN}/sendMessage`;
  const body = JSON.stringify({
    chat_id:    TELEGRAM_CHAT_ID,
    // v25.5: the live account trades real USDT, so its cards say LIVE/USDT instead of demo/VST
    text:       `${BOT_LABEL ? BOT_LABEL + " · " : ""}${IS_LIVE ? message.replace(/\(demo\)/g, "(LIVE)").replace(/ VST\b/g, " USDT") : message}\n\n${stampNow()}`,
    parse_mode: "HTML",
  });
  return new Promise((resolve, reject) => {
    const req = https.request(url, {
      method:  "POST",
      headers: { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) },
    }, (res) => {
      let data = "";
      res.on("data", (c) => (data += c));
      res.on("end",  () => resolve(JSON.parse(data)));
    });
    req.on("error", reject);
    req.write(body);
    req.end();
  });
}

async function lastPrice(coin) {
  const r = await fetch(`${new URL(BINGX_BASE_URL).origin}/openApi/swap/v2/quote/price?symbol=${coin}-USDT`);   // v26.7: same venue the orders fill on
  const j = await r.json();
  return +j?.data?.price;
}

// ---------------- market regime ----------------
// Bull market = BTC's 28-day return is positive. Cached for an hour.
let regimeCache = { value: null, at: 0 };
async function marketRegime() {
  if (regimeCache.value && Date.now() - regimeCache.at < 3600000) return regimeCache.value;
  try {
    const d = await fetchDailyCloses("BTC-USDT");
    const n = d.length;
    const value = d[n - 1].c / d[n - 1 - 28].c - 1 > 0 ? "bull" : "bear";
    regimeCache = { value, at: Date.now() };
    return value;
  } catch { return regimeCache.value || "bull"; }   // unknown -> assume bull (blocks shorts, the safe side)
}

// ---------------- stop watchdog ----------------
const stopAlertAt = {};
async function stopWatchdog() {
  await stopWatchdogFor("main");
  if (AGGRO_SEPARATE) await stopWatchdogFor("aggro");
}
async function stopWatchdogFor(acct) {
  if (!BINGX_API_KEY || !BINGX_API_SECRET) return;
  const pos = await getOpenPositions(acct);
  if (!pos.checked || !pos.positions.length) return;
  let orders;
  try {
    const res = await bingxRequest("GET", "/openApi/swap/v2/trade/openOrders", {}, acct);
    orders = res?.data?.orders;
    if (!Array.isArray(orders)) { console.error("Stop watchdog: openOrders returned no list:", JSON.stringify(res).slice(0, 200)); return; }
  } catch (err) { console.error("Stop watchdog failed (non-fatal):", err.message); return; }
  // v26.9 SAFETY: a stop must cover the FULL position size, not just exist (a stop for part of the size
  // after an add, or a leftover partial stop, used to count as "protected").
  const stopsOf = p => orders.filter(o => o.symbol === p.symbol && o.positionSide === (p.direction === "Short" ? "SHORT" : "LONG")
    && /STOP/.test(o.type || "") && !/TAKE_PROFIT/.test(o.type || ""));
  const covered = p => stopsOf(p).reduce((q, o) => q + (parseFloat(o.origQty ?? o.quantity) || 0), 0);
  const unprotected = pos.positions.filter(p => covered(p) < p.amt * 0.999 && !agPending.has(`${p.symbol}|${p.direction === "Short" ? "SHORT" : "LONG"}`));
  console.log(`Stop watchdog${acct === "aggro" ? " (Aggro account)" : ""}: ${pos.positions.length} position(s), ${unprotected.length} without a stop`);
  // v26.8 self-repair: if the unprotected position is an Aggro trade, put its stop back (or close it if price is
  // already past the stop) instead of only alerting. BNB/ZRO/WIF were found without stops on Nov 12.
  let ag = null; try { ag = readAggro(); } catch {}
  let repaired = false;
  for (const p of [...unprotected]) {
    const t = (ag?.open || []).find(x => x.symbol === p.symbol && x.side === p.direction);
    if (!t || !(t.stop > 0)) continue;
    const coin = p.symbol.replace("-USDT", ""), long = p.direction === "Long";
    const px = await lastPrice(coin).catch(() => 0);
    const exitSide = long ? "SELL" : "BUY";
    let o;
    if (px && (long ? px <= t.stop : px >= t.stop)) o = await agOrder({ symbol: p.symbol, side: exitSide, positionSide: t.leg, type: "MARKET", quantity: p.amt });
    else {
      o = await agOrder({ symbol: p.symbol, side: exitSide, positionSide: t.leg, type: "STOP_MARKET", quantity: p.amt, stopPrice: +t.stop.toPrecision(6), workingType: "MARK_PRICE" });
      if (o.ok) for (const old of stopsOf(p)) await agCancel(p.symbol, old.orderId).catch(() => {});   // v26.9: full-size stop placed first, then partial/stale ones removed
    }
    if (o.ok) {
      if (o.id && !(px && (long ? px <= t.stop : px >= t.stop))) t.stopId = o.id; else t.stop = px;
      repaired = true; unprotected.splice(unprotected.indexOf(p), 1);
      await sendTelegram(`🔧 <b>Stop re-placed automatically</b>\n${p.symbol} ${p.direction}: the stop was missing, ${px && (long ? px <= t.stop : px >= t.stop) ? "price was already past it, so the position was closed" : `put back at $${agFmt(t.stop)}`}.`);
    } else console.error(`Stop repair failed ${p.symbol}:`, JSON.stringify(o.r).slice(0, 200));
  }
  if (repaired) writeAggro(ag);
  for (const p of unprotected) {
    const key = `${p.symbol}|${p.direction}`;
    if (stopAlertAt[key] && Date.now() - stopAlertAt[key] < 6 * 3600 * 1000) continue;
    stopAlertAt[key] = Date.now();
    await sendTelegram(`🚨 <b>Position with NO stop-loss</b>${acct === "aggro" ? " (Aggro account)" : ""}\n${p.symbol} ${p.direction}, size ${p.amt}\nNothing is protecting this position. Set a stop in the BingX app or close it.`);
  }
}

// ============================================================
// 🛡️ CORE MODE — PAPER TRACKER (virtual 10,000 balance, mirrors the live rules)
//
// Research (2018-2026 daily, research/voltarget_test.py): BTC+ETH held
// only while each one's 28-day return is positive, checked daily, sized by
// volatility targeting (40% annualised, never above 1x). Across 8 years it
// beat buy & hold on risk-adjusted return (Sharpe ~1.04 vs 0.68) with about
// half the max drawdown (-44% vs -84%), and the result held across every
// lookback (21/28/35d) and vol target (30/40/60%) tested.
//
// This block only TRACKS that strategy on a virtual 10,000 balance so we
// get honest forward evidence. It places no orders and is fully separate
// from Aggro.
// ============================================================
// Coins Core trades — Railway variable CORE_COINS, e.g. "BTC,ETH,SUI".
// Researched: BTC, ETH (2018-2026), SUI (2023-2026). Others are untested.
const CORE_ASSETS = (process.env.CORE_COINS || "BTC,ETH").split(",").map(c => c.trim().toUpperCase()).filter(Boolean).map(c => `${c}-USDT`);
const CORE_LOOKBACK = 28;        // days
// v21: CORE_SHORTS=on -> a coin whose 28-day trend is negative is SHORTED
// (instead of sitting in cash). Research (BTC+ETH 2018-2026): about the same
// return overall (+23-25%/yr vs +25%), better in bear years (2022: +13% vs
// -21%), worse in bull years (2023-25: +11% vs +29%), maxDD -50% vs -44%.
const CORE_SHORTS = (process.env.CORE_SHORTS || "off") === "on";
const CORE_VOL_TARGET = 0.40;    // annualised
const CORE_FEE = 0.001;          // per unit of weight traded
const CORE_STATE_FILE = path.join(DATA_DIR, "core_state.json");
let coreFailStreak = 0, coreBadWarned = "";
const coreLevSynced = {};
const coreForeignWarned = {};
const CORE_LOG_FILE = path.join(DATA_DIR, "core_log.jsonl");
const DAY_MS = 86400000;

async function fetchDailyCloses(symbol) {   // v26.3: same cached + retrying downloader as Aggro (closed candles only)
  return (await agKlines(symbol, "1d", 80)).map(k => ({ t: k.t, c: k.c }));
}

// v24.3 KEY-LEVEL TRAIL (CORE_TRAIL=on, default): while long, Core also exits on a
// daily close below the last confirmed daily swing low. After such an exit it only
// re-enters on a fresh breakout (close above the highest close of the prior 10 days)
// while the 28-day trend is still up. Research (BTC+ETH): same return, smaller
// drawdowns: 2018-26 maxDD -44% -> -33%; 2024-26 -34% -> -25%; Sharpe 0.58 -> 0.63 recently.
const CORE_TRAIL = (process.env.CORE_TRAIL || "on") === "on";
function coreTrailDecision(c, wasIn, locked) {   // c = array of daily closes up to today
  const n = c.length - 1;
  let trail = null;
  for (let k = n - 30; k <= n - 4; k++) {
    if (k < 3) continue;
    if ([-3, -2, -1, 1, 2, 3].every(j => c[k] < c[k + j])) trail = c[k];
  }
  if (wasIn && trail !== null && c[n] < trail) return { inMarket: false, locked: true, trail };
  if (!wasIn && locked) {
    const brk = c[n] > Math.max(...c.slice(n - 10, n));
    return { inMarket: brk, locked: !brk, trail };
  }
  return { inMarket: true, locked: false, trail };
}

function coreTargetWeight(closes) {
  const n = closes.length;
  if (n < CORE_LOOKBACK + 21) return null;
  const mom = closes[n - 1].c / closes[n - 1 - CORE_LOOKBACK].c - 1;
  const on = mom > 0;
  let ss = 0;
  for (let k = n - 20; k < n; k++) ss += Math.log(closes[k].c / closes[k - 1].c) ** 2;
  const vol = Math.sqrt(ss / 20) * Math.sqrt(365);
  const size = vol > 0 ? Math.min(1, CORE_VOL_TARGET / vol) : 1;
  return { on, mom, vol, size, ref: closes[n - 1 - CORE_LOOKBACK].c,
           weight: on ? size / CORE_ASSETS.length : (CORE_SHORTS ? -size / CORE_ASSETS.length : 0) };
}

function readCoreState() {
  try { return JSON.parse(fs.readFileSync(CORE_STATE_FILE, "utf8")); }
  catch { return { equity: 10000, startedAt: null, lastDay: null, weights: {}, prices: {} }; }
}

async function runCoreMode() {
  const data = {}, bad = [];
  const failed = [];
  for (const s of CORE_ASSETS) {
    try { const d = await fetchDailyCloses(s); if (d.length >= CORE_LOOKBACK + 21) data[s] = d; else bad.push(`${s} (too new)`); }
    catch (e) {
      // v26.3: a download hiccup is not "coin not found". Don't run Core with a coin missing (it would look like
      // that coin should be sold); skip this run, the next loop in 5 min retries. Only warn if it keeps failing.
      failed.push(s); console.error(`Core: ${s} daily candles failed (${e.message})`);
    }
  }
  if (failed.length) {
    coreFailStreak = (coreFailStreak || 0) + 1;
    if (coreFailStreak === 6) await sendTelegram(`⚠️ <b>Core: can't download candles</b>\n${failed.join(", ")} has failed for 30 min. BingX's data service may be having issues. Core is paused (no trades) until it comes back.`);
    return null;
  }
  coreFailStreak = 0;
  if (bad.length && coreBadWarned !== bad.join()) {
    coreBadWarned = bad.join();
    await sendTelegram(`⚠️ <b>Core mode: coin(s) skipped</b>\n${bad.join(", ")}\nNot found on BingX futures or not enough history. Check the spelling in CORE_COINS (e.g. PEPE is 1000PEPE, SHIB is 1000SHIB, BONK is 1000BONK).`);
  }
  const valid = Object.keys(data);
  if (!valid.length) return null;
  const day = Math.min(...valid.map(s => data[s][data[s].length - 1].t));
  const st = readCoreState();
  // Already processed this day — unless the coin list changed (CORE_COINS edited),
  // then recompute weights right away instead of waiting for the next daily close.
  const sameCoins = JSON.stringify(Object.keys(st.weights || {}).sort()) === JSON.stringify(valid.slice().sort());
  const sameShorts = (st.shortsOn || false) === CORE_SHORTS;   // CORE_SHORTS toggled -> recompute now
  if (st.lastDay !== null && day <= st.lastDay && sameCoins && sameShorts) return null;

  const px = {};
  for (const s of valid) px[s] = data[s].find(k => k.t === day)?.c ?? data[s][data[s].length - 1].c;

  // 1. mark yesterday's weights to today's close
  let dayRet = 0;
  for (const s of Object.keys(st.weights || {})) {
    const w = st.weights[s] || 0, p0 = st.prices[s];
    if (w && p0 && px[s]) dayRet += w * (px[s] / p0 - 1);
  }
  // 2. new target weights
  const detail = {}, newW = {};
  let turnover = 0;
  st.locked = st.locked || {};
  for (const s of valid) {
    const series = data[s].filter(k => k.t <= day);
    const tw = coreTargetWeight(series);
    if (!tw) continue;
    tw.trail = null;
    if (!tw.on) st.locked[s] = false;
    else if (CORE_TRAIL) {
      const td = coreTrailDecision(series.map(k => k.c), (st.weights[s] || 0) > 0, !!st.locked[s]);
      st.locked[s] = td.locked; tw.trail = td.trail;
      if (!td.inMarket) tw.weight = 0;
    }
    detail[s] = tw; newW[s] = tw.weight;
    turnover += Math.abs(tw.weight - (st.weights[s] || 0));
  }
  if ((await marketRegime()) === "bull") {   // no shorts in a bull market
    for (const s of Object.keys(newW)) if (newW[s] < 0) { newW[s] = 0; detail[s].weight = 0; }
    turnover = Object.keys(newW).reduce((acc, s) => acc + Math.abs(newW[s] - (st.weights[s] || 0)), 0);
  }
  const cost = turnover * CORE_FEE;
  const prevEq = st.equity;
  st.equity = prevEq * (1 + dayRet) - prevEq * cost;
  st.peak = Math.max(st.peak || st.equity, st.equity);
  st.startedAt = st.startedAt || new Date(day).toISOString();
  st.lastDay = day; st.weights = newW; st.prices = px; st.shortsOn = CORE_SHORTS;
  fs.writeFileSync(CORE_STATE_FILE, JSON.stringify(st));

  const entry = {
    day: new Date(day).toISOString().slice(0, 10), serverVersion: SERVER_VERSION,
    equity: +st.equity.toFixed(2), dayRetPct: +(dayRet * 100).toFixed(3), costPct: +(cost * 100).toFixed(3),
    drawdownPct: +((st.equity / st.peak - 1) * 100).toFixed(2),
    positions: Object.fromEntries(Object.keys(detail).map(s => [s, {
      inMarket: detail[s].weight !== 0, side: detail[s].weight > 0 ? "LONG" : detail[s].weight < 0 ? "SHORT" : "CASH",
      weightPct: +(detail[s].weight * 100).toFixed(1),
      vol: +(detail[s].vol * 100).toFixed(0), momPct: +(detail[s].mom * 100).toFixed(1), refPrice: detail[s].ref, trailPrice: detail[s].trail, locked: !!st.locked[s], price: px[s] }])),
  };
  fs.appendFileSync(CORE_LOG_FILE, JSON.stringify(entry) + "\n");
  return { entry, changed: turnover > 0.05 };
}

function readCoreLog() {
  try { return fs.readFileSync(CORE_LOG_FILE, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l)); }
  catch { return []; }
}

async function coreModeTick() {
  try {
    const res = await runCoreMode();
    if (!res) return;
    const e = res.entry;
    const pos = Object.entries(e.positions)
      .map(([s, p]) => `${s.replace("-USDT", "")}: ${p.side === "SHORT" ? `SHORT ${Math.abs(p.weightPct)}%` : p.inMarket ? `IN ${p.weightPct}%` : "cash"}`).join(" | ");
    console.log(`🛡️ Core mode ${e.day}: equity ${e.equity} (${e.dayRetPct}%), DD ${e.drawdownPct}% | ${pos}`);
    if (res.changed) {
      await sendTelegram(`🛡️ <b>Core mode (paper)</b> — position change\n${pos}\nVirtual equity: ${e.equity} (DD ${e.drawdownPct}%)`);
    }
  } catch (err) {
    console.error("Core mode tick failed (non-fatal):", err.message);
  }
}


// ============================================================
// 🛡️ CORE MODE — DEMO EXECUTION (v20)
//
// Mirrors the Core mode target weights onto the BingX demo (VST) account:
// BTC and ETH LONG only, 1x leverage, sized as weight x equity x CORE_ALLOC.
// Rebalances only when a position is >10% away from target, so it trades
// a few times a month, not every hour. Every Core position also carries a
// disaster stop 15% below the current price, refreshed on each rebalance:
// the daily trend filter is the normal exit, the stop only covers a crash
// between daily checks (and keeps the stop watchdog happy).
// Switch off with Railway variable CORE_EXECUTE=off.
// ============================================================
const CORE_EXECUTE = (process.env.CORE_EXECUTE || "on") === "on";
const CORE_ALLOC = Number(process.env.CORE_ALLOC || 0.5);
const CORE_DISASTER_STOP = 0.15;
// Leverage applied to Core's weights. Research (2018-2026, incl. funding):
// 1x +22%/yr maxDD -45% | 2x +37%/yr maxDD -71% | 3x +42%/yr maxDD -85% |
// 5x +18%/yr maxDD -97% | 10x wiped. Hard-capped at 2x.
const CORE_LEVERAGE = Math.min(2, Math.max(1, Number(process.env.CORE_LEVERAGE || 1)));
// PROFIT SLEEVE: the starting balance (principal) trades at CORE_LEVERAGE,
// only PROFITS above it trade at CORE_PROFIT_LEV (max 3x). If the profits are
// lost, the sleeve shrinks to zero by itself; principal never runs above 1-2x.
// Research ($500, 2018-2026): profits at 3x -> $6,001, maxDD -74%;
// profits at 5x -> $2,613, maxDD -92% (worse), so 3x is the hard cap.
// Starting balance = equity the first time this runs, or CORE_START_EQUITY.
const CORE_PROFIT_LEV = Math.min(3, Math.max(1, Number(process.env.CORE_PROFIT_LEV || 3)));

// Core keeps its OWN record of what it holds (st.coreQty) and of the stop
// orders it placed (st.coreStopIds), so it never mixes with Aggro
// positions on the same coin and never cancels a stop it didn't create.
async function openOrderIds(symbol) {
  const res = await bingxRequest("GET", "/openApi/swap/v2/trade/openOrders", { symbol });
  const orders = res?.data?.orders;
  return Array.isArray(orders) ? orders : null;
}

// leg = "LONG" | "SHORT". Keys: long leg uses the bare symbol (back-compat),
// short leg uses "SYMBOL|SHORT".
const legKey = (symbol, leg) => leg === "SHORT" ? `${symbol}|SHORT` : symbol;

async function placeCoreStop(st, symbol, qty, price, leg = "LONG") {
  st.coreStopIds = st.coreStopIds || {};
  const key = legKey(symbol, leg);
  const oldId = st.coreStopIds[key];
  if (oldId) await bingxRequest("DELETE", "/openApi/swap/v2/trade/order", { symbol, orderId: oldId });
  delete st.coreStopIds[key];
  if (qty <= 0) return true;
  const stopPrice = +(price * (leg === "SHORT" ? 1 + CORE_DISASTER_STOP : 1 - CORE_DISASTER_STOP)).toPrecision(6);
  const r = await bingxRequest("POST", "/openApi/swap/v2/trade/order", {
    symbol, side: leg === "SHORT" ? "BUY" : "SELL", positionSide: leg, type: "STOP_MARKET", quantity: qty, stopPrice, workingType: "MARK_PRICE",
  });
  if (r.error || r.code !== 0) {
    await sendTelegram(`🚨 <b>Core mode: disaster stop FAILED</b>\n${symbol} ${leg} ${qty}\n${JSON.stringify(r).slice(0, 200)}`);
    return false;
  }
  st.coreStopIds[key] = String(r.data?.order?.orderId ?? r.data?.order?.orderID ?? "");
  return true;
}

function formatCoreTrade({ symbol, side, qty, px, targetQty, curQty, w, equity, stopOk, principal = 0, profit = 0, leg = "LONG" }) {
  const coin = symbol.replace("-USDT", "");
  const info = (readCoreLog().slice(-1)[0]?.positions || {})[symbol] || {};
  const fmt = (v, d) => (v == null || isNaN(v)) ? "?" : d === undefined
    ? Number(v).toLocaleString("en-US", { maximumSignificantDigits: 6 })      // prices: 0.0041, 0.0896, 83,667
    : Number(v).toLocaleString("en-US", { maximumFractionDigits: d });        // amounts: VST sizes
  const isShort = leg === "SHORT";
  const closing = targetQty === 0;
  const removed = !CORE_ASSETS.includes(symbol);   // closed because it was taken out of CORE_COINS
  const growing = isShort ? side === "SELL" : side === "BUY";
  const action = closing ? "CLOSE" : curQty === 0 ? "OPEN" : growing ? "ADD" : "TRIM";
  const trend = info.momPct == null ? "?" : `${info.momPct > 0 ? "Bullish" : "Bearish"} (${info.momPct > 0 ? "+" : ""}${info.momPct}%)`;
  const sizePct = info.vol ? Math.min(100, Math.round(4000 / info.vol)) : null;
  const ref = `$${fmt(info.refPrice)}`;
  const levels = closing
    ? `<b>Exit:</b> $${fmt(px)}\n<b>Reason:</b> ${removed ? "coin removed from CORE_COINS" : info.locked ? `daily close broke the last swing low ($${fmt(info.trailPrice)}), key-level exit` : `the 28-day trend flipped (reference ${ref})`}`
    : `<b>Entry:</b> $${fmt(px)}
<b>Exit trigger:</b> daily close ${isShort ? "above" : "below"} ${ref} (28-day reference, moves daily)${!isShort && info.trailPrice ? `\n<b>Key-level exit:</b> daily close below $${fmt(info.trailPrice)} (last daily swing low, trails up)` : ""}
<b>Disaster stop:</b> $${fmt(px * (isShort ? 1 + CORE_DISASTER_STOP : 1 - CORE_DISASTER_STOP))} (${isShort ? "+" : "−"}15%)
<b>Take profit:</b> none, rides the trend until the exit trigger`;
  const checklist = closing
    ? `${removed ? "🗂️ Removed from Core's coin list" : info.locked ? `🔑 Daily close broke the last swing low (key level)\n✅ 28-day trend still ${info.momPct > 0 ? "up" : "down"} (${info.momPct}%) → re-enters on a fresh breakout` : "🔁 28-day trend flipped"}\n✅ ${isShort ? "Short" : "Long"} closed, its disaster stop cancelled`
    : `✅ 28-day trend ${isShort ? "negative" : "positive"}
${sizePct === 100 ? "✅" : "➖"} Volatility ${info.vol ?? "?"}% → size ${sizePct ?? "?"}% of full (target 40%)
${stopOk ? "✅ Disaster stop placed" : "❌ Disaster stop NOT confirmed, check BingX"}`;
  const reasoning = closing
    ? (removed ? `${coin} was taken out of CORE_COINS, so Core closed its position.`
        : info.locked ? `The big trend is still ${info.momPct > 0 ? "up" : "down"}, but the latest leg broke: the daily close fell below the last swing low (a lower low). Core steps aside early instead of waiting for the slower 28-day exit, and buys back only on a fresh breakout above the last 10 days' highs while the 28-day trend is still up.`
        : `${coin}'s 28-day trend flipped, so Core closes this ${isShort ? "short" : "long"}.`)
    : action === "OPEN"
      ? (isShort ? `${coin} is below where it traded 28 days ago and shorts are switched on, so Core shorts it. Size is scaled by volatility.`
                 : `${coin} is above where it traded 28 days ago, so Core holds it. Size is scaled by volatility so a wild market means a smaller position.`)
      : `Rebalance only: the target size changed (volatility moved, the coin list changed, or the account grew/shrank), so the position was resized. Trend unchanged.`;
  return `🛡️ <b>Core Mode Trade</b> (demo)

<b>${coin}USDT</b> - ${removed ? "removed from Core" : `28d Trend: ${trend}`}
${isShort ? "Short" : "Long"}  │  ${action}  │  principal ${CORE_LEVERAGE}x${profit > 0 ? ` + profits ${CORE_PROFIT_LEV}x` : ""}

${levels}

<b>Size:</b> ${side} ${qty} ${coin} → holding ${targetQty} ${coin} (≈ ${fmt(targetQty * px, 0)} VST)
<b>Weight:</b> ${(Math.abs(w) * 100).toFixed(1)}% of Core budget │ Core gets ${CORE_ALLOC * 100}% of ${fmt(equity, 0)} VST
<b>Profit sleeve:</b> ${profit > 0 ? `${fmt(profit, 0)} VST of profit trading at ${CORE_PROFIT_LEV}x, principal ${fmt(principal, 0)} at ${CORE_LEVERAGE}x` : `no profit above the starting balance yet, all at ${CORE_LEVERAGE}x`}

<b>Checklist:</b>
${checklist}

<b>Reasoning:</b> ${reasoning}`;
}

async function coreExecute() {
  if (!CORE_EXECUTE || !BINGX_API_KEY || !BINGX_API_SECRET) return;
  const st = readCoreState();
  if (!st.lastDay || !st.weights) return;
  const { equity } = await getAccountEquity();
  if (!equity) { console.error("Core exec: equity unavailable, skipping"); return; }
  const pos = await getOpenPositions();
  if (!pos.checked) { console.error("Core exec: positions unavailable, skipping"); return; }
  if (!st.coreStart) st.coreStart = Number(process.env.CORE_START_EQUITY) || equity;
  const coreStart = st.coreStart;

  // one-time migration (v20.4): adopt the BTC/ETH positions + stops v20.0-v20.3 opened
  if (!st.coreQty) {
    st.coreQty = {}; st.coreStopIds = {};
    for (const symbol of ["BTC-USDT", "ETH-USDT"]) {
      const p = pos.positions.find(x => x.symbol === symbol && x.direction === "Long");
      if (!p) continue;
      st.coreQty[symbol] = p.amt;
      const oo = await openOrderIds(symbol);
      const stop = (oo || []).find(o => o.positionSide === "LONG" && /STOP/.test(o.type || "") && !/TAKE_PROFIT/.test(o.type || ""));
      if (stop) st.coreStopIds[symbol] = String(stop.orderId);
    }
  }
  const save = () => fs.writeFileSync(CORE_STATE_FILE, JSON.stringify(st));
  const regime = await marketRegime();
  save();

  // coins to manage: the configured list + anything Core still holds (removed coins get closed)
  const held = Object.keys(st.coreQty).filter(k => st.coreQty[k] > 0).map(k => k.split("|")[0]);
  const symbols = [...new Set([...CORE_ASSETS, ...held])];
  for (const symbol of symbols) {
    try {
      const wRaw = CORE_ASSETS.includes(symbol) ? (st.weights[symbol] || 0) : 0;
      const w = (wRaw < 0 && (!CORE_SHORTS || regime === "bull")) ? 0 : wRaw;   // shorts off, or bull market -> no Core shorts
      const px = await lastPrice(symbol.replace("-USDT", ""));
      if (!px) continue;
      const prec = await getQuantityPrecision(symbol);
      const principal = Math.min(equity, coreStart), profit = Math.max(0, equity - coreStart);
      const exposure = principal * CORE_LEVERAGE + profit * CORE_PROFIT_LEV;
      const effLev = Math.max(1, Math.ceil((exposure / equity) - 0.05));   // 1.001 stays 1x
      const qtyAbs = Number(((Math.abs(w) * exposure * CORE_ALLOC) / px).toFixed(prec));
      const targets = { LONG: w > 0 ? qtyAbs : 0, SHORT: w < 0 ? qtyAbs : 0 };
      // close/shrink the leg going to zero first so margin is freed before opening the other
      const legs = ["LONG", "SHORT"].sort((x, y) => (targets[x] === 0 ? -1 : 0) - (targets[y] === 0 ? -1 : 0));
      for (const leg of legs) {
        const key = legKey(symbol, leg);
        const targetQty = targets[leg];
        const exQty = pos.positions.find(p => p.symbol === symbol && p.direction === (leg === "SHORT" ? "Short" : "Long"))?.amt || 0;
        const curQty = Math.min(st.coreQty[key] || 0, exQty);   // never trade more than really exists
        const diff = Number((targetQty - curQty).toFixed(prec));
        const needTrade = targetQty === 0 ? curQty > 0 : Math.abs(diff) * px > 0.10 * targetQty * px;
        // v21.1: never open/grow a leg that another module (Aggro) already holds on the same
        // coin+side — leverage on BingX is per coin+side, so mixing would drag Aggro's 40x
        // margin onto Core's position (or Core's 1x onto Aggro's).
        const foreign = exQty - (st.coreQty[key] || 0) > 1e-9;
        if (needTrade && diff > 0 && foreign) {
          if (!coreForeignWarned[key]) { coreForeignWarned[key] = true; console.log(`Core: skipping ${symbol} ${leg}, another module holds that side`); }
          continue;
        }
        if (!needTrade) {
          if (curQty > 0 && coreLevSynced[key] !== effLev) {
            await bingxRequest("POST", "/openApi/swap/v2/trade/leverage", { symbol, side: leg, leverage: effLev });
            coreLevSynced[key] = effLev;
          }
          if (curQty > 0) {   // self-heal: Core's own stop must exist
            const oo = await openOrderIds(symbol);
            if (oo && !oo.some(o => String(o.orderId) === st.coreStopIds?.[key])) { await placeCoreStop(st, symbol, curQty, px, leg); save(); }
          }
          continue;
        }
        await bingxRequest("POST", "/openApi/swap/v2/trade/leverage", { symbol, side: leg, leverage: effLev });
        coreLevSynced[key] = effLev;
        const grow = diff > 0;
        const side = leg === "LONG" ? (grow ? "BUY" : "SELL") : (grow ? "SELL" : "BUY");
        const qty = targetQty === 0 ? curQty : Math.abs(diff);
        const r = await bingxRequest("POST", "/openApi/swap/v2/trade/order", { symbol, side, positionSide: leg, type: "MARKET", quantity: qty });
        if (r.error || r.code !== 0) {
          await sendTelegram(`⚠️ <b>Core mode order failed</b>\n${symbol} ${leg} ${side} ${qty}\n${JSON.stringify(r).slice(0, 200)}`);
          continue;
        }
        // use what BingX ACTUALLY filled (e.g. INJ fills whole units)
        const filled = parseFloat(r.data?.order?.executedQty ?? qty) || 0;
        const heldQty = Number(Math.max(0, grow ? curQty + filled : curQty - filled).toFixed(prec));
        st.coreQty[key] = heldQty; save();
        const stopOk = await placeCoreStop(st, symbol, heldQty, px, leg); save();
        const msg = formatCoreTrade({ symbol, side, qty: filled || qty, px, targetQty: heldQty, curQty, w, equity, stopOk, principal, profit, leg });
        console.log(msg.replace(/<[^>]+>/g, ""));
        await sendTelegram(msg);
      }
    } catch (err) {
      console.error(`Core exec ${symbol} failed (non-fatal):`, err.message);
    }
  }
}


// ---------------- Aggro state ----------------
const AGGRO = (process.env.AGGRO || "on") === "on";
const AGGRO_BUDGET = Number(process.env.AGGRO_BUDGET || 20000);
const AGGRO_RISK = Math.min(0.5, Math.max(0.001, Number(process.env.AGGRO_RISK || 0.01)));   // v26.8: floor was 1%, which silently overrode 0.5%
const AGGRO_LEVERAGE = Math.min(50, Math.max(1, Number(process.env.AGGRO_LEVERAGE || 40)));
const AGGRO_FILE = path.join(DATA_DIR, "aggro_state.json");
function readAggro() {
  try { return JSON.parse(fs.readFileSync(AGGRO_FILE, "utf8")); }
  catch { return { start: AGGRO_BUDGET, balance: AGGRO_BUDGET, peak: AGGRO_BUDGET, trades: 0, wins: 0, busted: false, startedAt: new Date().toISOString() }; }
}
function writeAggro(a) { fs.writeFileSync(AGGRO_FILE, JSON.stringify(a)); }

// ============================================================
// 🧠 CONFLUENCE ENGINE (v25) — Krysie's 10 strategies, live
//  1 S/R key level  2 Demand/Supply zone  3 Swing structure (BOS/CHoCH)
//  4 Break & retest  5 Reversal (failed high/low, double top/bottom)
//  6 Trendline bounce/break  7 Fibonacci 50-61.8%  8 Consolidation breakout
//  9 Price + volume (Tim Ord low-volume test, volume climax)  10 CRT (NY 4H purge)
// Each detector sees only closed candles up to the current one. A setup's
// CONFLUENCE SCORE = how many of the 10 agree on its direction.
// Line-for-line port of research/confluence_detectors.py.
// ============================================================
const CF_NAMES = ["sr", "zone", "structure", "retest", "reversal", "trendline", "fib", "consolidation", "volume", "crt"];
const CF_LABEL = { sr: "Key level S/R", zone: "Demand/Supply zone", structure: "Swing structure", retest: "Break & retest", reversal: "Reversal pattern",
  trendline: "Trendline", fib: "Fib 50-61.8%", consolidation: "Consolidation breakout", volume: "Price + volume", crt: "CRT timing" };
const CF_P = 3;
function cfPivots(b) {
  const H = new Array(b.length).fill(false), L = new Array(b.length).fill(false);
  for (let k = CF_P; k < b.length - CF_P; k++) {
    let h = true, l = true;
    for (let d = -CF_P; d <= CF_P; d++) { if (!d) continue; if (!(b[k].h > b[k + d].h)) h = false; if (!(b[k].l < b[k + d].l)) l = false; }
    H[k] = h; L[k] = l;
  }
  return { H, L };
}
function cfAtr(b, i, n = 14) {
  let s = 0;
  for (let k = i - n + 1; k <= i; k++) s += Math.max(b[k].h - b[k].l, Math.abs(b[k].h - b[k - 1].c), Math.abs(b[k].l - b[k - 1].c));
  return s / n;
}
function nyHour(ms) { return Number(new Date(ms).toLocaleString("en-US", { timeZone: "America/New_York", hour: "numeric", hour12: false })) % 24; }
class ConfEngine {
  constructor(b) { this.b = b; const p = cfPivots(b); this.H = p.H; this.L = p.L; this.ph = []; this.pl = []; this.zD = []; this.zS = []; this.armed = null; }
  update(i) {
    const b = this.b, k = i - CF_P;
    if (k >= CF_P && this.H[k]) this.ph.push(k);
    if (k >= CF_P && this.L[k]) this.pl.push(k);
    if (i > 20) {
      const a = cfAtr(b, i);
      const sl = b.slice(i - 4, i - 2);
      if (b[i].c - b[i - 3].o > 2.5 * a) this.zD.push([Math.min(...sl.map(x => x.l)), Math.max(...sl.map(x => x.o)), i]);
      if (b[i - 3].o - b[i].c > 2.5 * a) this.zS.push([Math.min(...sl.map(x => x.o)), Math.max(...sl.map(x => x.h)), i]);
      this.zD = this.zD.filter(z => i - z[2] < 300 && b[i].c > z[0] * 0.995).slice(-8);
      this.zS = this.zS.filter(z => i - z[2] < 300 && b[i].c < z[1] * 1.005).slice(-8);
    }
  }
  signals(i, trend4h) {
    const b = this.b, x = b[i], a = cfAtr(b, i), out = {}, trig = [], ph = this.ph, pl = this.pl;
    const last = arr => arr[arr.length - 1], prev = arr => arr[arr.length - 2];
    // 3 structure
    let st = null;
    if (ph.length >= 2 && pl.length >= 2) {
      if (b[last(ph)].h > b[prev(ph)].h && b[last(pl)].l > b[prev(pl)].l) st = "L";
      if (b[last(ph)].h < b[prev(ph)].h && b[last(pl)].l < b[prev(pl)].l) st = "S";
      if (x.c > b[last(ph)].h && st === "S") st = "L";
      if (x.c < b[last(pl)].l && st === "L") st = "S";
    }
    out.structure = st;
    // 1 S/R
    const lv = [...ph.slice(-12).map(k => b[k].h), ...pl.slice(-12).map(k => b[k].l)];
    let sr = null;
    for (const L_ of lv) {
      if (lv.filter(v => Math.abs(v - L_) / L_ < 0.004).length >= 2) {
        if (x.l <= L_ * 1.002 && x.c > L_ && x.c > x.o) { sr = "L"; trig.push(["sr", "L", x.l]); }
        if (x.h >= L_ * 0.998 && x.c < L_ && x.c < x.o) { sr = "S"; trig.push(["sr", "S", x.h]); }
        if (sr) break;
      }
    }
    out.sr = sr;
    // 2 zones
    let dz = null;
    for (const z of this.zD) if (z[2] < i - 3 && x.l <= z[1] && x.c > z[1] && x.c > x.o) { dz = "L"; trig.push(["zone", "L", Math.min(x.l, z[0])]); break; }
    if (!dz) for (const z of this.zS) if (z[2] < i - 3 && x.h >= z[0] && x.c < z[0] && x.c < x.o) { dz = "S"; trig.push(["zone", "S", Math.max(x.h, z[1])]); break; }
    out.zone = dz;
    // 4 break & retest
    let br = null;
    if (this.armed && i - this.armed[2] > 24) this.armed = null;
    if (ph.length && x.c > b[last(ph)].h && b[i - 1].c <= b[last(ph)].h) this.armed = ["L", b[last(ph)].h, i];
    else if (pl.length && x.c < b[last(pl)].l && b[i - 1].c >= b[last(pl)].l) this.armed = ["S", b[last(pl)].l, i];
    else if (this.armed) {
      const [sd, l2] = this.armed;
      if (sd === "L" && x.l <= l2 * 1.003 && x.c > l2) { br = "L"; trig.push(["retest", "L", x.l]); this.armed = null; }
      else if (sd === "S" && x.h >= l2 * 0.997 && x.c < l2) { br = "S"; trig.push(["retest", "S", x.h]); this.armed = null; }
    }
    out.retest = br;
    // 5 reversal
    let rv = null;
    if (pl.length && i - last(pl) <= 60 && x.l < b[last(pl)].l && x.c > b[last(pl)].l) { rv = "L"; trig.push(["reversal", "L", x.l]); }
    else if (ph.length && i - last(ph) <= 60 && x.h > b[last(ph)].h && x.c < b[last(ph)].h) { rv = "S"; trig.push(["reversal", "S", x.h]); }
    else if (pl.length >= 2 && Math.abs(b[last(pl)].l - b[prev(pl)].l) / b[last(pl)].l < 0.004 && ph.length && last(ph) > prev(pl) && x.c > b[last(ph)].h && b[i - 1].c <= b[last(ph)].h) rv = "L";
    else if (ph.length >= 2 && Math.abs(b[last(ph)].h - b[prev(ph)].h) / b[last(ph)].h < 0.004 && pl.length && last(pl) > prev(ph) && x.c < b[last(pl)].l && b[i - 1].c >= b[last(pl)].l) rv = "S";
    out.reversal = rv;
    // 6 trendline
    let tl = null;
    if (pl.length >= 2 && b[last(pl)].l > b[prev(pl)].l) {
      const k1 = prev(pl), k2 = last(pl), y = b[k2].l + (b[k2].l - b[k1].l) / (k2 - k1) * (i - k2);
      if (x.l <= y * 1.002 && x.c > y) { tl = "L"; trig.push(["trendline", "L", x.l]); }
      else if (x.c < y * 0.997 && b[i - 1].c >= y) tl = "S";
    }
    if (!tl && ph.length >= 2 && b[last(ph)].h < b[prev(ph)].h) {
      const k1 = prev(ph), k2 = last(ph), y = b[k2].h + (b[k2].h - b[k1].h) / (k2 - k1) * (i - k2);
      if (x.h >= y * 0.998 && x.c < y) { tl = "S"; trig.push(["trendline", "S", x.h]); }
      else if (x.c > y * 1.003 && b[i - 1].c <= y) tl = "L";
    }
    out.trendline = tl;
    // 7 fib
    let fb = null;
    if (ph.length && pl.length) {
      const lo = b[last(pl)].l, hi = b[last(ph)].h;
      if (last(ph) > last(pl)) { const f5 = hi - 0.5 * (hi - lo), f6 = hi - 0.618 * (hi - lo); if (x.l <= f5 && x.c >= f6 && x.c > x.o) { fb = "L"; trig.push(["fib", "L", Math.min(x.l, f6)]); } }
      else { const f5 = lo + 0.5 * (hi - lo), f6 = lo + 0.618 * (hi - lo); if (x.h >= f5 && x.c <= f6 && x.c < x.o) { fb = "S"; trig.push(["fib", "S", Math.max(x.h, f6)]); } }
    }
    out.fib = fb;
    // 8 consolidation
    let cb = null;
    const w12 = b.slice(i - 12, i), hi12 = Math.max(...w12.map(z => z.h)), lo12 = Math.min(...w12.map(z => z.l));
    if (hi12 - lo12 < 3 * a) { if (x.c > hi12) { cb = "L"; trig.push(["consolidation", "L", lo12]); } else if (x.c < lo12) { cb = "S"; trig.push(["consolidation", "S", hi12]); } }
    out.consolidation = cb;
    // 9 volume
    let vv = null; const av = b.slice(i - 20, i).reduce((s, z) => s + z.v, 0) / 20;
    if (pl.length && Math.abs(x.l - b[last(pl)].l) / x.l < 0.004 && x.v < 0.92 * b[last(pl)].v && x.c > x.o) vv = "L";
    else if (ph.length && Math.abs(x.h - b[last(ph)].h) / x.h < 0.004 && x.v < 0.92 * b[last(ph)].v && x.c < x.o) vv = "S";
    else if (x.v > 3 * av && (Math.min(x.o, x.c) - x.l) > 0.6 * (x.h - x.l)) vv = "L";
    else if (x.v > 3 * av && (x.h - Math.max(x.o, x.c)) > 0.6 * (x.h - x.l)) vv = "S";
    out.volume = vv;
    // 10 CRT
    let cr = null; const hr = nyHour(x.t + 3600000);
    if (this.tf === "4h") {   // v26: on 4H bars, the NY-morning candle sweeps the prior candle's low (L) / NY-midnight sweeps its high (S)
      const h0 = nyHour(x.t), p = b[i - 1];
      if ((h0 === 8 || h0 === 9) && x.l < p.l && p.l < x.c && x.c < p.h) { cr = "L"; trig.push(["crt", "L", x.l]); }
      if ((h0 === 0 || h0 === 1) && x.h > p.h && p.l < x.c && x.c < p.h) { cr = "S"; trig.push(["crt", "S", x.h]); }
    } else if ((hr === 13 || hr === 5) && i >= 8) {
      const c2 = b.slice(i - 3, i + 1), c1 = b.slice(i - 7, i - 3);
      const h1 = Math.max(...c1.map(z => z.h)), l1 = Math.min(...c1.map(z => z.l)), h2 = Math.max(...c2.map(z => z.h)), l2 = Math.min(...c2.map(z => z.l)), cl = c2[3].c;
      if (hr === 13 && l2 < l1 && l1 < cl && cl < h1) { cr = "L"; trig.push(["crt", "L", l2]); }
      if (hr === 5 && h2 > h1 && l1 < cl && cl < h1) { cr = "S"; trig.push(["crt", "S", h2]); }
    }
    out.crt = cr;
    out.trend4h = trend4h === "up" ? "L" : trend4h === "down" ? "S" : null;
    return { out, trig };
  }
}
// Pick the best setup on bar i: direction with triggers, tightest valid stop, highest score.
function cfBest(eng, i, trend, allow, dMin, dMax, strats = CF_NAMES, floor = 0) {
  if (typeof allow === "boolean") allow = { L: true, S: allow };
  const r = eng.signals(i, trend), out = r.out, trig = r.trig.filter(t => strats.includes(t[0]));
  if (!trig.length) return null;
  const x = eng.b[i]; let best = null;
  for (const d of ["L", "S"]) {
    if (!allow[d]) continue;
    const tg = trig.filter(t => t[1] === d); if (!tg.length) continue;
    const score = strats.filter(n => out[n] === d).length;
    const entry = x.c;
    const stops = tg.map(t => t[2] * (d === "L" ? 0.999 : 1.001)).filter(s => d === "L" ? s < entry : s > entry);
    if (!stops.length) continue;
    let stop = d === "L" ? Math.max(...stops) : Math.min(...stops);
    if (Math.abs(entry - stop) / entry < floor) stop = d === "L" ? entry * (1 - floor) : entry * (1 + floor);   // v26: min stop distance
    const dd = Math.abs(entry - stop) / entry; if (dd < dMin || dd > dMax) continue;
    if (!best || score > best.score) best = { side: d === "L" ? "Long" : "Short", d, score, stop, entry, triggers: [...new Set(tg.map(t => t[0]))], agree: strats.filter(n => out[n] === d), withTrend: out.trend4h === d, t: x.t };
  }
  return best;
}

// ============================================================
// 🎰 AGGRO v2 ENGINE (v22) — Krysie's style, WITH the trend
//
// The bot finds its own setups from BingX candles (no TradingView needed):
//  1. 4H trend decides direction: EMA20 vs EMA50 + HH/HL (up) or LH/LL (down).
//     Longs only in an uptrend, shorts only in a downtrend.
//  2. 1H breakout: a close through the last confirmed swing high (long) or
//     swing low (short) arms the setup for 24 hours.
//  3. Retest: price comes back to the broken level (±0.3%) and closes back on
//     the breakout side -> entry.
//  4. Stop just beyond the retest wick (0.3-5% away), leverage up to
//     AGGRO_LEVERAGE (auto-lowered so liquidation sits beyond the stop).
//  5. 40% off at 1R, stop -> breakeven, the rest trails under each new 1H
//     swing low (high for shorts) to ride the move.
// Backtest (SUI/ETH/BTC 1H, Apr 2024-Oct 2026, n=512): -0.12R avg (noise band
// includes 0), shorts -0.25R, longs ~0, biggest wins +44R/+24R. Fat-tailed:
// mostly small losses, a few huge winners. Demo experiment.
// ============================================================
// v25: Aggro trades Krysie's 10-strategy CONFLUENCE setups (was: single break & retest).
const AGGRO_TF = (process.env.AGGRO_TF || "4h") === "1h" ? "1h" : "4h";          // timeframe Aggro trades on
// v25.5: Aggro trades both directions on each coin's own setups. BTC's trend no longer blocks shorts
// (shadow log Oct 6-14: the bull-market shorts it blocked were +0.05R avg, the longs it allowed -0.40R).
const AGGRO_BULL_SHORTS = (process.env.AGGRO_BULL_SHORTS || "on") === "on";
// v26 (3-year test on 13 coins, see research/aggro_v26_test.py): score 4+, trade only with the coin's OWN 28-day trend,
// stop at least 1.5% away, no TP1: at +2R the stop locks +1R, then trails under 4H swings (max 20 days).
const AGGRO_DIR = (process.env.AGGRO_DIR || "coin28").toLowerCase();        // coin28 | btc28 | none
const AGGRO_MIN_STOP = Math.max(0, Math.min(0.05, Number(process.env.AGGRO_MIN_STOP ?? 0.015)));
const AGGRO_EXIT = (process.env.AGGRO_EXIT || "trail2").toLowerCase();       // trail2 | tp1 (old: 40% at 1R, then breakeven)
const AGGRO_MAX_DAYS = Number(process.env.AGGRO_MAX_DAYS || 20);
// v26.7 exit upgrades (3-year test, 28 coins: win rate 35% -> 41%, maxDD -34% -> -31%, +0.130R -> +0.143R/trade):
//  at +AGGRO_BE_R (1.5R) the stop moves to entry +0.1R (no more winners turning into full losses, like XRP),
//  and once +2R is locked the stop also trails AGGRO_ATR_MULT (2) x ATR(14) behind the close (keeps more of big moves,
//  SUI/LINK/ZRO gave back ~65% of their best move under the swing-only trail).
const AGGRO_BE_R = Number(process.env.AGGRO_BE_R ?? 1.5);
const AGGRO_ATR_MULT = Number(process.env.AGGRO_ATR_MULT ?? 2);
// v26.8 pyramiding: once a trade has locked +1R (reached +2R), add AGGRO_ADD_SIZE x the original size each time a 4H
// candle closes at another +AGGRO_ADD_AT R (at +2R, then +4R), max AGGRO_ADD_MAX adds. The whole position keeps the
// trailed stop. 3-year test, 28 coins, 1% risk: +0.143R -> +0.239R per trade (0.5x adds), maxDD -55% -> -58%,
// both halves of the data positive. Only winners get bigger, so losers stay the same size.
const AGGRO_ADD_SIZE = Number(process.env.AGGRO_ADD_SIZE ?? 0.5);
const AGGRO_ADD_AT = Number(process.env.AGGRO_ADD_AT ?? 2);
const AGGRO_ADD_MAX = Number(process.env.AGGRO_ADD_MAX ?? 2);
function agAtr(b, i, n = 14) { let s = 0; for (let k = i - n + 1; k <= i; k++) s += Math.max(b[k].h - b[k].l, Math.abs(b[k].h - b[k - 1].c), Math.abs(b[k].l - b[k - 1].c)); return s / n; }
const coinTrendCache = {};
async function coinTrend28(symbol) {   // the coin's own 28-day return from closed daily candles
  const c = coinTrendCache[symbol];
  if (c && Date.now() - c.at < 3600000) return c.v;
  const d = await agKlines(symbol, "1d", 40);
  const v = d.length > 29 ? d[d.length - 1].c / d[d.length - 29].c - 1 : null;
  coinTrendCache[symbol] = { v, at: Date.now() }; return v;
}
async function aggroAllow(symbol) {   // which directions Aggro may trade on this coin right now
  if (AGGRO_DIR === "coin28") { const r = await coinTrend28(symbol); return r == null ? { L: false, S: false, r } : { L: r > 0, S: r < 0, r }; }
  if (AGGRO_DIR === "btc28") { const bull = (await marketRegime()) === "bull"; return { L: true, S: !bull || AGGRO_BULL_SHORTS }; }
  return { L: true, S: true };
}
const AGGRO_MIN_CONF = Math.max(1, Math.min(10, Number(process.env.AGGRO_MIN_CONF || 4)));   // min strategies agreeing to trade
const AGGRO_STRATS = (process.env.AGGRO_STRATS || CF_NAMES.join(",")).split(",").map(x => x.trim()).filter(x => CF_NAMES.includes(x));   // strategy menu
const TF_STOP = { "1h": [0.003, 0.05], "4h": [0.005, 0.10] };
const AGGRO_COINS = (process.env.AGGRO_COINS || "ZRO,XRP,LINK,AVAX,ADA,OP").split(",").map(c => c.trim().toUpperCase()).filter(Boolean);
// v27.5 PAPER-ONLY MARKETS: scanned with the exact live rules (4H, score, direction filter, trail2 exit) but NEVER traded.
// Used to collect forward evidence on new markets (silver, platinum) before they get real orders. Results at /paper.
const AGGRO_PAPER_COINS = (process.env.AGGRO_PAPER_COINS || "").split(",").map(c => c.trim().toUpperCase()).filter(c => c && !AGGRO_COINS.includes(c));
const AG_PIV = 3;
// v28 SCOUT (see scout.js): both-sides 1H engine. Reversal longs only when coin 4H+1H AND the market (BTC 4H+1H, most coins' 4H)
// flipped up; pullbacks with the 1D trend on a 1H CHoCH. Own risk, own cap, BE at +1R then 2xATR trail, max 72h.
const SCOUT = (process.env.SCOUT || "off").toLowerCase() === "on";
const SCOUT_RISK = Math.max(0.0005, Math.min(0.01, Number(process.env.SCOUT_RISK || 0.0025)));
const SCOUT_MAX_SAME = parseInt(process.env.SCOUT_MAX_SAME || "6", 10);
const SCOUT_MAX_HOURS = Number(process.env.SCOUT_MAX_HOURS || 72);
const scoutLib = require("./scout");

// v26.1: candles are cached until the next bar closes (a 4H candle can't change before then) and every
// download retries up to 3 times. Before this, ~40 calls every 5 min hit BingX's limits and scans failed
// right after each 4H close, which is exactly when setups appear.
const klineCache = new Map();
async function agKlines(symbol, interval, limit) {
  const ms = { "1h": 3600000, "4h": 4 * 3600000, "1d": 86400000 }[interval] || 3600000;
  const key = `${symbol}|${interval}|${limit}`, now = Date.now(), lastClose = Math.floor(now / ms) * ms;
  const hit = klineCache.get(key);
  if (hit && hit.lastClose === lastClose && hit.rows.length && hit.rows[hit.rows.length - 1].t + ms >= lastClose) return hit.rows;
  let lastErr = "";
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const r = await fetch(`https://open-api.bingx.com/openApi/swap/v3/quote/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`);
      const j = await r.json();
      if (Array.isArray(j.data) && j.data.length) {
        const rows = j.data.map(k => ({ t: +k.time, o: +k.open, h: +k.high, l: +k.low, c: +k.close, v: +k.volume }))
          .filter(k => k.t + ms <= Date.now()).sort((a, b) => a.t - b.t);   // closed bars only
        // only cache once the bar that just closed is in the data (BingX can lag a few seconds at the close)
        if (rows.length && rows[rows.length - 1].t + ms >= lastClose) klineCache.set(key, { lastClose, rows });
        return rows;
      }
      lastErr = `${r.status} ${JSON.stringify(j).slice(0, 120)}`;
    } catch (e) { lastErr = e.message; }
    await new Promise(res => setTimeout(res, 1000 * (attempt + 1)));
  }
  if (hit) return hit.rows;   // last good copy beats nothing
  throw new Error(`no ${interval} klines for ${symbol} (${lastErr})`);
}
function agEma(v, n) { const a = 2 / (n + 1); const o = [v[0]]; for (let i = 1; i < v.length; i++) o.push(o[i - 1] + a * (v[i] - o[i - 1])); return o; }
function agPivots(b) {
  const H = [], L = [];
  for (let k = 0; k < b.length; k++) {
    let h = k >= AG_PIV && k < b.length - AG_PIV, l = h;
    for (let d = -AG_PIV; d <= AG_PIV && (h || l); d++) { if (!d) continue; if (h && !(b[k].h > b[k + d]?.h)) h = false; if (l && !(b[k].l < b[k + d]?.l)) l = false; }
    H.push(h); L.push(l);
  }
  return { H, L };
}
function agTrend4h(b4) {   // trend known at each 4h bar's close
  const c = b4.map(x => x.c), e20 = agEma(c, 20), e50 = agEma(c, 50), { H, L } = agPivots(b4); const out = new Map();
  let lh = null, ph = null, ll = null, pl = null;
  for (let i = 0; i < b4.length; i++) {
    const k = i - AG_PIV;
    if (k >= AG_PIV && H[k]) { ph = lh; lh = b4[k].h; }
    if (k >= AG_PIV && L[k]) { pl = ll; ll = b4[k].l; }
    const ok = lh !== null && ph !== null && ll !== null && pl !== null;
    out.set(b4[i].t + 4 * 3600000, ok && e20[i] > e50[i] && lh > ph && ll > pl ? "up" : ok && e20[i] < e50[i] && lh < ph && ll < pl ? "down" : "none");
  }
  return out;
}

function agFmt(v) { return (v == null || isNaN(v)) ? "?" : Number(v).toLocaleString("en-US", { maximumSignificantDigits: 6 }); }

async function agOrder(params) {
  const r = await bingxRequest("POST", "/openApi/swap/v2/trade/order", params, AG_ACCT);
  if (r.error || r.code !== 0) return { ok: false, r };
  return { ok: true, id: String(r.data?.order?.orderId ?? ""), filled: parseFloat(r.data?.order?.executedQty ?? params.quantity) || 0, avgPrice: parseFloat(r.data?.order?.avgPrice) || 0 };
}
// v26.2: the trade's REAL result from BingX's position history (actual fills, fees, funding), instead of
// estimating from planned prices. The demo card said +1,692 when BingX showed +2,421 for the same ETH short.
async function agRealPnl(t) {
  try {
    const r = await bingxRequest("GET", "/openApi/swap/v1/trade/positionHistory",
      { symbol: t.symbol, startTs: t.openedAt - 120000, endTs: Date.now(), pageIndex: 1, pageSize: 50 }, AG_ACCT);
    const list = r?.data?.positionHistory ?? r?.data?.list ?? (Array.isArray(r?.data) ? r.data : []);
    const mine = list.filter(p => String(p.positionSide).toUpperCase() === t.leg && Math.abs(Number(p.openTime) - t.openedAt) < 15 * 60000);
    if (!mine.length) { console.log(`Aggro: no position-history match for ${t.symbol} ${t.leg}:`, JSON.stringify(r).slice(0, 300)); return null; }
    const pick = k => mine.reduce((s, p) => s + (parseFloat(p[k]) || 0), 0);
    const net = mine.some(p => p.netProfit != null) ? pick("netProfit") : pick("realisedProfit");
    return { pnl: net, closePx: parseFloat(mine[0].avgClosePrice) || null, entryPx: parseFloat(mine[0].avgPrice) || null };
  } catch (e) { console.error("positionHistory failed (non-fatal):", e.message); return null; }
}
async function agCancel(symbol, id) { if (id) await bingxRequest("DELETE", "/openApi/swap/v2/trade/order", { symbol, orderId: id }, AG_ACCT); }

// v26.9 SAFETY: never leave a position naked while moving a stop. Old code cancelled the stop FIRST and then
// placed the new one; if the new order failed, the position had no stop until someone noticed (BNB/ZRO/WIF, Nov 12).
// Now: place the new stop first, cancel the old one only after the new one is confirmed. If BingX refuses a
// second stop, fall back to cancel-then-place with retries, and as a last resort put the OLD stop back.
const agSleep = ms => new Promise(r => setTimeout(r, ms));

// v27.2 MAKER ENTRY: enter with a post-only LIMIT at the best bid (long) / best ask (short) so the entry pays the
// maker fee (0.02%) instead of taker (0.05%) plus market slippage (demo market orders slipped 0.3-0.85%).
// Backtest on the same 2,407 trades: +239R -> +300R, last 12 months +48R -> +90R, worst dip 94R -> 84R.
// Whatever isn't filled within AGGRO_MAKER_WAIT_SEC is cancelled and the rest is bought at market, so no setup is
// ever missed. Stops stay STOP_MARKET (taker) on purpose: a stop must always fill.
const AGGRO_MAKER = (process.env.AGGRO_MAKER || "on").toLowerCase() !== "off";
const AGGRO_ISOLATED = (process.env.AGGRO_MARGIN || "cross").toLowerCase() === "isolated";   // v27.5
const AGGRO_MAKER_WAIT_SEC = Math.max(10, Math.min(240, +(process.env.AGGRO_MAKER_WAIT_SEC || 60)));
const agPending = new Set();   // "SYMBOL|LEG" while a maker entry is working (watchdog leaves it alone)
async function agBookTop(symbol) {
  try {
    const r = await fetch(`${new URL(BINGX_BASE_URL).origin}/openApi/swap/v2/quote/depth?symbol=${symbol}&limit=5`);
    const j = await r.json();
    const bid = +j?.data?.bids?.[0]?.[0], ask = +j?.data?.asks?.[0]?.[0];
    return bid > 0 && ask > 0 && ask > bid ? { bid, ask } : null;
  } catch { return null; }
}
async function agQueryOrder(symbol, id) {
  try {
    const r = await bingxRequest("GET", "/openApi/swap/v2/trade/order", { symbol, orderId: id }, AG_ACCT);
    const o = r?.data?.order || r?.data;
    if (!o || r.code !== 0) return null;
    return { status: String(o.status || "").toUpperCase(), filled: parseFloat(o.executedQty) || 0, avg: parseFloat(o.avgPrice) || 0 };
  } catch { return null; }
}
// Returns { filled, avg } of the maker part (filled may be 0), or null if the limit order couldn't be placed.
async function agMakerEntry(symbol, side, leg, qty, prec) {
  const top = await agBookTop(symbol); if (!top) return { filled: 0, avg: 0, why: "no order book price" };
  const buy = side === "Long", price = buy ? top.bid : top.ask;
  const o = await agOrder({ symbol, side: buy ? "BUY" : "SELL", positionSide: leg, type: "LIMIT", price, quantity: qty, timeInForce: "PostOnly" });
  if (!o.ok) { console.log(`Aggro maker entry ${symbol}: limit refused (${JSON.stringify(o.r).slice(0, 150)}), using market`); return { filled: 0, avg: 0, why: "limit refused by BingX" }; }
  const key = `${symbol}|${leg}`; agPending.add(key);
  try {
    let filled = 0, avg = 0, rejected = false; const end = Date.now() + AGGRO_MAKER_WAIT_SEC * 1000;
    while (Date.now() < end) {
      await agSleep(5000);
      const q = await agQueryOrder(symbol, o.id);
      if (!q) continue;
      filled = q.filled; avg = q.avg || avg;
      if (q.status === "CANCELLED" || q.status === "FAILED") rejected = q.filled === 0;
      if (q.status === "FILLED" || q.status === "CANCELLED" || q.status === "FAILED") break;   // post-only can be cancelled at once if price jumped
    }
    if (filled < qty) {
      await agCancel(symbol, o.id).catch(() => {});
      await agSleep(1000);
      const q = await agQueryOrder(symbol, o.id);   // re-read after the cancel: it may have filled in between
      if (q) { filled = q.filled; avg = q.avg || avg; }
    }
    filled = Number(Math.min(filled, qty).toFixed(prec));
    console.log(`Aggro maker entry ${symbol} ${side}: ${filled}/${qty} filled as maker @${avg || price}`);
    const why = filled >= qty ? "" : rejected ? "price moved, post-only cancelled" : `limit not filled in ${AGGRO_MAKER_WAIT_SEC}s`;
    return { filled, avg: filled > 0 ? (avg || price) : 0, limit: price, why };
  } finally { agPending.delete(key); }
}
async function agMoveStop(t, exitSide, qty, price) {
  const p = { symbol: t.symbol, side: exitSide, positionSide: t.leg, type: "STOP_MARKET", quantity: qty, stopPrice: +price.toPrecision(6), workingType: "MARK_PRICE" };
  const oldId = t.stopId, oldStop = t.stop;
  let st = await agOrder(p);
  if (st.ok) { if (oldId) await agCancel(t.symbol, oldId).catch(() => {}); t.stopId = st.id; t.stop = price; return st; }
  console.log(`Stop move ${t.symbol}: new-before-cancel refused (${JSON.stringify(st.r).slice(0, 150)}), falling back to cancel-then-place`);
  if (oldId) await agCancel(t.symbol, oldId).catch(() => {});
  for (let k = 0; k < 3 && !st.ok; k++) { await agSleep(1500); st = await agOrder(p); }
  if (st.ok) { t.stopId = st.id; t.stop = price; return st; }
  if (oldStop > 0) {
    const back = await agOrder({ ...p, stopPrice: +oldStop.toPrecision(6) });
    if (back.ok) { t.stopId = back.id; return { ok: false, r: st.r, restored: true }; }
  }
  t.stopId = null; return { ok: false, r: st.r };
}
// v26.9 SAFETY: initial stop after an entry, retried; if it still can't be placed the position is closed.
async function agPlaceEntryStop(symbol, exitSide, leg, qty, price) {
  const p = { symbol, side: exitSide, positionSide: leg, type: "STOP_MARKET", quantity: qty, stopPrice: +price.toPrecision(6), workingType: "MARK_PRICE" };
  let st = await agOrder(p);
  for (let k = 0; k < 3 && !st.ok; k++) { await agSleep(1500); st = await agOrder(p); }
  return st;
}

// Replays the confluence engine over the last closed bars and returns the setup on the LAST bar (if any).
async function cfScan(symbol, tf, strats = CF_NAMES, shadow = false) {
  const b = await agKlines(symbol, tf, 300);
  let trend = null;
  if (tf === "1h") { const b4 = await agKlines(symbol, "4h", 120); const tr = agTrend4h(b4); const key = Math.floor((b[b.length - 1].t + 3600000) / 14400000) * 14400000; trend = tr.get(key) ?? [...tr.values()].pop(); }
  else trend = [...agTrend4h(b).values()].pop();   // v26: the 4H trend was never computed on 4H (box always unticked)
  const eng = new ConfEngine(b); eng.tf = tf;
  for (let i = 30; i < b.length - 1; i++) { eng.update(i); eng.signals(i, trend); }   // warm up state (zones, armed retests)
  const i = b.length - 1; eng.update(i);
  const [dMin, dMax] = TF_STOP[tf];
  const allow = shadow ? { L: true, S: true } : await aggroAllow(symbol);
  const best = cfBest(eng, i, trend, allow, dMin, dMax, strats, tf === "4h" ? AGGRO_MIN_STOP : 0);
  return { best, bars: b };
}

async function agEnter(a, symbol, sig, pos) {
  const coin = symbol.replace("-USDT", ""), side = sig.side, leg = side === "Long" ? "LONG" : "SHORT";
  const scout = sig.eng === "scout";
  const allow = scout ? { L: true, S: true, r: null } : await aggroAllow(symbol);
  if (!allow[sig.d || (side === "Long" ? "L" : "S")]) { console.log(`Aggro: ${symbol} ${side} skipped, against the coin's 28-day trend`); return; }
  const px = await lastPrice(coin); if (!px) return;
  if ((sig.tf || "1h") === "4h" && Math.abs(px - sig.stop) / px < AGGRO_MIN_STOP) sig = { ...sig, stop: side === "Long" ? px * (1 - AGGRO_MIN_STOP) : px * (1 + AGGRO_MIN_STOP) };
  const d = Math.abs(px - sig.stop) / px;
  const [dMin, dMax] = TF_STOP[sig.tf || "1h"];
  if (d < dMin || d > dMax || (side === "Long" ? sig.stop >= px : sig.stop <= px)) { console.log(`Aggro: ${symbol} ${side} skipped, stop distance ${(d * 100).toFixed(2)}%`); return; }
  if (pos.positions.some(p => p.symbol === symbol && p.direction === side)) { console.log(`Aggro v2: ${symbol} ${side} skipped, that side is already held${AGGRO_SEPARATE ? " on the Aggro account" : " (Core or another trade)"}`); return; }
  // v27.3 flip guard
  const flipUntil = scout ? 0 : agFlipPause(a, side);
  if (flipUntil) {
    a.flipNotified = a.flipNotified || {};
    if (a.flipNotified[side] !== flipUntil) {
      a.flipNotified[side] = flipUntil; writeAggro(a);
      await sendTelegram(`🧯 <b>Flip guard on: no new ${side.toLowerCase()}s</b>\n${AGGRO_BREAK_STOPS}+ ${side.toLowerCase()} trades hit their stop within ${AGGRO_BREAK_WINDOW_H}h, so the market may be turning. ${side} entries pause until ${new Date(flipUntil).toLocaleString("en-AU", { timeZone: "Australia/Melbourne", day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })} (Melbourne). ${side === "Long" ? "Shorts" : "Longs"} can still trade.`);
    }
    console.log(`Aggro: ${symbol} ${side} skipped, flip guard until ${new Date(flipUntil).toISOString()}`);
    return "flip";
  }
  // v26.9 position cap: checked only after every other filter passed, so a skip here is a real lost setup
  const same = (a.open || []).filter(t => t.side === side && (t.eng === "scout") === scout).length;
  if (scout && SCOUT_MAX_SAME > 0 && same >= SCOUT_MAX_SAME) { console.log(`Scout: ${symbol} ${side} skipped, already ${same} Scout ${side} trades (cap ${SCOUT_MAX_SAME})`); return "cap"; }
  if (!scout && AGGRO_MAX_SAME > 0 && same >= AGGRO_MAX_SAME) {
    a.capSkips = (a.capSkips || 0) + 1; writeAggro(a);
    console.log(`Aggro: ${symbol} ${side} skipped, already ${same} ${side} trades open (cap ${AGGRO_MAX_SAME})`);
    await sendTelegram(`⏸️ <b>Aggro setup skipped: position cap</b>\n${coin}USDT ${side} │ ${sig.score}/${AGGRO_STRATS.length}\nAlready ${same} ${side.toLowerCase()} trades open (cap ${AGGRO_MAX_SAME}), to limit one-direction market risk.`);
    return "cap";
  }
  const { equity: agEq, available } = await getAccountEquity(AG_ACCT);
  const prec = await getQuantityPrecision(symbol);
  // liquidation distance ~ 1/lev - maintenance margin. Isolated uses 1/(2 x stop) so liquidation sits ~1 full stop-width beyond
  // the stop: survives the 0.3-0.85% stop slippage seen on demo. Dollar risk is unchanged (sized by stop distance, not leverage).
  const lev = Math.max(1, Math.min(AGGRO_LEVERAGE, Math.floor(1 / ((AGGRO_ISOLATED ? 2 : 1.5) * d))));
  const bal = (AGGRO_SEPARATE || AGGRO_USE_EQUITY) && agEq ? agEq : a.balance;   // own/live account -> real equity compounds
  let notional = (bal * (scout ? SCOUT_RISK : AGGRO_RISK)) / d;
  const cap = (available || 0) * MAX_MARGIN_FRACTION * lev;
  if (notional > cap) notional = cap;
  let qty = Number((notional / px).toFixed(prec));
  if (!(qty > 0)) {
    // v25.6: no free margin (e.g. a manual trade on the same account is using it). Tell Krysie once per setup
    // and keep the setup alive, so the bot takes it on a later scan if margin frees up while it's still valid.
    console.log(`Aggro: ${symbol} ${side} skipped, free margin ${available} too small`);
    a.marginAlertT = a.marginAlertT || {};
    if (a.marginAlertT[symbol] !== sig.t) {
      a.marginAlertT[symbol] = sig.t; writeAggro(a);
      await sendTelegram(`⏸️ <b>Aggro setup skipped: no free margin</b>\n${coin}USDT ${side} │ ${sig.tf.toUpperCase()} │ ${sig.score}/${AGGRO_STRATS.length} strategies agree\nFree margin on the account: ${(+available || 0).toFixed(2)} USDT. Other open positions are using it.\nThe bot keeps checking and enters if margin frees up while the setup is still valid.`);
    }
    return "nomargin";
  }
  // v27.5 ISOLATED MARGIN: each trade only risks its own margin, so a stop that fails to fill (gap, outage) can't drain
  // the shared wallet. Leverage is already capped at 1/(1.5 x stop distance), so liquidation sits beyond the stop.
  // v27.6: read the mode back from BingX so the card shows what the trade REALLY uses (Dec 3-4: TIA/UNI/ARB/APT stayed cross).
  let marginMode = "cross", marginWhy = "";
  if (AGGRO_ISOLATED) {
    try {
      const mr = await bingxRequest("POST", "/openApi/swap/v2/trade/marginType", { symbol, marginType: "ISOLATED" }, AG_ACCT);
      if (mr?.code !== 0 && !/same|already|no need|not modified/i.test(mr?.msg || "")) { marginWhy = String(mr?.msg || mr?.code || "refused").slice(0, 90); console.log(`Aggro ${symbol}: could not set isolated margin (${JSON.stringify(mr).slice(0, 150)}), trading with current mode`); }
    } catch (e) { marginWhy = String(e.message).slice(0, 90); console.log(`Aggro ${symbol}: isolated margin call failed (${e.message}), trading with current mode`); }
    try {
      const q = await bingxRequest("GET", "/openApi/swap/v2/trade/marginType", { symbol }, AG_ACCT);
      const m = String(q?.data?.marginType || "").toUpperCase();
      marginMode = m ? (m.startsWith("ISO") ? "isolated" : "cross") : (marginWhy ? "cross" : "isolated");
    } catch { marginMode = marginWhy ? "cross" : "isolated"; }
  }
  await bingxRequest("POST", "/openApi/swap/v2/trade/leverage", { symbol, side: leg, leverage: lev }, AG_ACCT);
  // v27.2: maker (post-only) first, market for whatever is left
  let mk = AGGRO_MAKER ? await agMakerEntry(symbol, side, leg, qty, prec) : null;
  const mkQty = mk?.filled || 0, rest = Number((qty - mkQty).toFixed(prec));
  let e = rest > 0 ? await agOrder({ symbol, side: side === "Long" ? "BUY" : "SELL", positionSide: leg, type: "MARKET", quantity: rest }) : { ok: true, filled: 0, avgPrice: 0 };
  // v25.5: BingX caps position size per leverage tier (e.g. 200k USDT at 40x). The demo's 20k budget at 50% risk
  // asks for more than that on tight stops, so the order was rejected and the trade silently missed.
  // Shrink to just under the tier cap and retry once (risk ends up a bit lower than 50%, the setup is still taken).
  if (!e.ok && e.r?.code === 101209) {
    const capVal = parseFloat(String(e.r.msg || "").replace(/,/g, "").match(/([\d.]+)\s*USDT/)?.[1]);
    if (capVal > 0 && !mkQty) {
      qty = Number(((capVal * 0.95) / px).toFixed(prec));
      console.log(`Aggro: ${symbol} size above BingX's ${capVal} USDT cap at ${lev}x, retrying with ${qty}`);
      if (qty > 0) e = await agOrder({ symbol, side: side === "Long" ? "BUY" : "SELL", positionSide: leg, type: "MARKET", quantity: qty });
    }
  }
  if (!e.ok && !mkQty) { await sendTelegram(`⚠️ <b>Aggro order failed</b>\n${symbol} ${side} ${qty} @${lev}x\n${JSON.stringify(e.r).slice(0, 200)}`); return; }
  if (!e.ok) e = { ok: true, filled: 0, avgPrice: 0 };   // market part failed but the maker part filled: trade what we have
  const mktQty = e.filled || 0, mktPx = e.avgPrice > 0 ? e.avgPrice : px;
  e = { ok: true, filled: mkQty + mktQty, avgPrice: (mkQty * (mk?.avg || px) + mktQty * mktPx) / ((mkQty + mktQty) || 1) };
  const makerPct = e.filled > 0 ? Math.round(100 * mkQty / e.filled) : 0;
  const fillPx = e.avgPrice > 0 ? e.avgPrice : px;   // v26.2: real fill, not the quote before the order
  // v26.7: keep the PLANNED stop distance from the actual fill. Demo market orders slipped 0.3-0.85%, which turned
  // a planned 1R loss into 1.3-1.8R (ETH -351 instead of ~-200). Same % distance from the fill = same planned risk.
  sig = { ...sig, stop: side === "Long" ? fillPx * (1 - d) : fillPx * (1 + d) };
  const filled = Number(e.filled.toFixed(prec)), R = Math.abs(fillPx - sig.stop), sgn = side === "Long" ? 1 : -1;
  const exitSide = side === "Long" ? "SELL" : "BUY";
  const stop = await agPlaceEntryStop(symbol, exitSide, leg, filled, sig.stop);
  if (!stop.ok) {   // v26.9 SAFETY: no stop = no trade. Close it rather than hold an unprotected position.
    const c = await agOrder({ symbol, side: exitSide, positionSide: leg, type: "MARKET", quantity: filled });
    await sendTelegram(`🚨 <b>Aggro: stop could not be placed</b> ${symbol} ${side}\nBingX refused the stop 4 times: ${JSON.stringify(stop.r).slice(0, 150)}\n${c.ok ? "The position was closed at market so it is not left unprotected." : "Closing it ALSO failed. Close it in the BingX app now."}`);
    return;
  }
  if (scout) {
    const t = { symbol, side, leg, entry: fillPx, stop: sig.stop, stop0: sig.stop, R, qty: filled, stopId: stop.id, exit: "scout", eng: "scout", be: false,
                riskVST: +(filled * R).toFixed(2), lev, d, makerPct, marginMode, marginWhy, openedAt: Date.now(), signalT: sig.t, signalBarEnd: sig.t + 3600000,
                tf: "1h", pat: sig.pat, trig: sig.trig, votes: sig.votes };
    a.open = a.open || []; a.open.push(t); writeAggro(a);
    const vv = v => (v > 0 ? "🟢 up" : v < 0 ? "🔴 down" : "⚪ flat");
    const why = sig.pat === "reversal"
      ? `🔄 <b>Reversal long</b>: ${coin}'s daily trend is still down, but its 4H and 1H have both flipped up, and the market agrees (BTC 4H + 1H up, most coins' 4H up). A real bounce, not a lone wick.`
      : `↩️ <b>Pullback ${side.toLowerCase()}</b>: the daily trend is ${side === "Long" ? "up" : "down"}, the 4H pulled back against it, and the 1H just turned back ${side === "Long" ? "up" : "down"} with a change of character. Re-joining the main trend.`;
    const trigTxt = { sweep: "liquidity sweep & reclaim of the 24h " + (side === "Long" ? "low" : "high"), choch: "1H change of character (CHoCH)", breakout: "strong candle breaking the 24h range" }[sig.trig] || sig.trig;
    await sendTelegram(`🧭 <b>Trade Setup · SCOUT</b> (demo, both-sides engine)

<b>${coin}USDT</b> │ ${side} │ 1H │ ${lev}x
${why}

<b>Trigger:</b> ${trigTxt}
<b>Timeframes:</b> 1D ${vv(sig.votes.d1)} │ 4H ${vv(sig.votes.h4)} │ 1H ${vv(sig.votes.h1)}

<b>Entry:</b> $${agFmt(fillPx)} ${makerPct >= 100 ? "(maker ✅ low fee)" : makerPct > 0 ? `(${makerPct}% maker, rest market)` : "(market)"}
<b>Stop loss:</b> $${agFmt(sig.stop)} (${(d * 100).toFixed(2)}% away, beyond the trigger)
<b>Breakeven:</b> at +1R ($${agFmt(fillPx + sgn * R)}) the stop moves to entry
<b>Then:</b> stop trails 2× ATR behind price, no fixed TP, max ${SCOUT_MAX_HOURS}h

<b>Size:</b> ${filled} ${coin} (≈ ${agFmt(+(filled * px).toFixed(0))} VST) │ ${marginMode === "isolated" ? "isolated 🛡️" : "cross"} │ risk ≈ ${agFmt(+(filled * R).toFixed(0))} VST (${+(SCOUT_RISK * 100).toFixed(2)}%)
✅ Stop placed`);
    return;
  }
  const trail2 = AGGRO_EXIT === "trail2";
  const tp1Qty = trail2 ? 0 : Number((filled * 0.4).toFixed(prec)), tp1 = fillPx + sgn * R;
  const tp = tp1Qty > 0 ? await agOrder({ symbol, side: exitSide, positionSide: leg, type: "TAKE_PROFIT_MARKET", quantity: tp1Qty, stopPrice: +tp1.toPrecision(6), workingType: "MARK_PRICE" }) : { ok: false };
  const t = { symbol, side, leg, entry: fillPx, stop: sig.stop, R, qty: filled, tp1, tp1Qty, stopId: stop.ok ? stop.id : null, tp1Id: tp.ok ? tp.id : null,
              part: false, exit: trail2 ? "trail2" : "tp1", trail: false, canAdd: true, riskVST: +(filled * R).toFixed(2), lev, d, makerPct, marginMode, marginWhy, openedAt: Date.now(), signalT: sig.t, tf: sig.tf || "1h", score: sig.score, agree: sig.agree };
  a.open = a.open || []; a.open.push(t); writeAggro(a);
  const tfU = (sig.tf || "1h").toUpperCase();
  await sendTelegram(`📊 <b>Trade Setup 🎰 AGGRO</b> (demo)

<b>${coin}USDT</b> │ ${side} │ ${tfU} │ ${lev}x
<b>Confluence: ${sig.score}/${AGGRO_STRATS.length}</b> strategies agree

<b>Entry:</b> $${agFmt(fillPx)} ${makerPct >= 100 ? "(maker ✅ low fee)" : makerPct > 0 ? `(${makerPct}% maker, rest market: ${mk?.why || "not filled"})` : `(market${mk?.why ? ": " + mk.why : AGGRO_MAKER ? "" : ", maker entries off"})`}
<b>Stop loss:</b> $${agFmt(sig.stop)} (${(d * 100).toFixed(2)}% away, beyond the trigger candle / zone)
${trail2 ? `<b>Breakeven:</b> at +${AGGRO_BE_R}R ($${agFmt(fillPx + sgn * AGGRO_BE_R * R)}) the stop moves to entry, so it can't become a loss
<b>Lock-in:</b> at +2R ($${agFmt(fillPx + sgn * 2 * R)}) the stop jumps to +1R ($${agFmt(fillPx + sgn * R)})
<b>Then:</b> stop trails under each new ${tfU} swing ${side === "Long" ? "low" : "high"}, no fixed TP and ${AGGRO_ATR_MULT}× ATR behind price (max ${AGGRO_MAX_DAYS} days)
<b>Coin's 28-day trend:</b> ${allow.r != null ? (allow.r * 100).toFixed(1) + "%" : "n/a"} → ${side === "Long" ? "longs" : "shorts"} only` : `<b>TP1:</b> $${agFmt(tp1)} (1R, closes 40%, then stop → breakeven)
<b>Runner:</b> 60% trails under each new ${tfU} swing ${side === "Long" ? "low" : "high"}, no fixed TP`}

<b>Checklist:</b>
${AGGRO_STRATS.map(n => `${sig.agree.includes(n) ? "✅" : "▫️"} ${CF_LABEL[n]}${sig.triggers.includes(n) ? " ← trigger" : ""}`).join("\n")}
${sig.withTrend ? "✅" : "▫️"} With the 4H trend

<b>Size:</b> ${filled} ${coin} (≈ ${agFmt(+(filled * px).toFixed(0))} VST) │ <b>Margin:</b> ≈ ${agFmt(+(filled * px / lev).toFixed(0))} VST ${marginMode === "isolated" ? "(isolated 🛡️)" : AGGRO_ISOLATED ? `(⚠️ still cross${marginWhy ? ": " + marginWhy : ""})` : "(cross)"} │ risk ≈ ${agFmt(+(filled * R).toFixed(0))} VST
<b>Aggro balance:</b> ${agFmt(+a.balance.toFixed(0))} VST │ ${+(AGGRO_RISK * 100).toFixed(2)}% at risk per trade
${stop.ok ? "✅ Stop placed" : "❌ Stop NOT placed, check BingX"}${trail2 ? "" : ` │ ${tp.ok ? "✅ TP1 placed" : "❌ TP1 not placed"}`}`);
}


async function agManage(a, pos) {
  const still = [];
  for (const t of a.open || []) {
    try {
      const now = pos.positions.find(p => p.symbol === t.symbol && p.direction === t.side)?.amt || 0;
      const sgn = t.side === "Long" ? 1 : -1;
      if (now <= 0) {   // closed
        await agCancel(t.symbol, t.tp1Id); await agCancel(t.symbol, t.stopId);
        const runnerR = sgn * (t.stop - t.entry) / t.R;
        let R = +((t.part ? 0.4 * 1 + 0.6 * runnerR : runnerR) - 0.001 / t.d).toFixed(3);
        let pnl = t.riskVST * R, real = false;
        const rp = await agRealPnl(t);
        if (rp && Number.isFinite(rp.pnl) && rp.pnl !== 0) { pnl = rp.pnl; R = +(pnl / t.riskVST).toFixed(3); real = true; }
        // v25.7: on a real/own account the balance IS the account equity, which already includes this loss/profit.
        // Adding pnl on top double-counted it (live card said 27 USDT when the account had 33.78).
        if (AGGRO_SEPARATE || AGGRO_USE_EQUITY) { const { equity } = await getAccountEquity(AG_ACCT, true); if (equity) a.balance = +equity.toFixed(2); }
        else a.balance = +(a.balance + pnl).toFixed(2);
        a.trades += 1; if (R > 0) a.wins += 1;
        a.peak = Math.max(a.peak, a.balance); if (a.balance < a.start * 0.1) a.busted = true;
        // ♻️ RECYCLE: each time Aggro doubles, half its profit is banked for Core.
        if (a.balance >= a.start * 2) {
          const bank = +((a.balance - a.start) / 2).toFixed(2);
          if (AGGRO_SEPARATE || AGGRO_USE_EQUITY) {
            const lvl = Math.floor(a.balance / a.start);
            if (lvl > (a.recycleNudged || 1)) {
              a.recycleNudged = lvl;
              await sendTelegram(`♻️ <b>Recycle time</b>\nAggro is at ${lvl}x its start (${a.balance.toFixed(0)} VST). Move about ${bank.toFixed(0)} VST to the main account so Core holds it at low leverage.`);
            }
          } else {
            // Shared account: the money is already in the same wallet Core sizes from,
            // so banking = Aggro stops betting that half. Core's next rebalance uses it.
            a.balance = +(a.balance - bank).toFixed(2); a.banked = +((a.banked || 0) + bank).toFixed(2);
            await sendTelegram(`♻️ <b>Profit banked for Core</b>\nAggro doubled, so ${bank.toFixed(0)} VST of its profit is locked away from 40x and handed to Core (same account, Core sizes from total equity).\nAggro now trades from ${a.balance.toFixed(0)} VST │ banked so far: ${a.banked.toFixed(0)} VST`);
          }
        }
        (a.history = a.history || []).push({ symbol: t.symbol, side: t.side, R, pnl: +pnl.toFixed(2), exit: t.exit || "tp1", real, eng: t.eng || "aggro", pat: t.pat, closedAt: new Date().toISOString() });
        await sendTelegram(`${t.eng === "scout" ? `🧭 <b>Scout trade closed</b> (${t.pat})` : "🎰 <b>Aggro v2 trade closed</b>"} (demo)\n${t.symbol} ${t.side} ${t.lev}x: ≈ ${R > 0 ? "+" : ""}${R}R = ${pnl > 0 ? "+" : ""}${pnl.toFixed(0)} VST${t.part ? " (TP1 hit, runner stopped)" : t.trail ? " (locked +1R, then trailed)" : ""}\nAggro balance: ${a.balance.toFixed(0)} VST (${((a.balance / a.start - 1) * 100).toFixed(0)}% from start) │ ${a.wins}W / ${a.trades - a.wins}L${a.busted ? "\n💀 Below 10% of the starting budget, Aggro has stopped." : ""}`);
        continue;
      }
      if (t.exit === "scout") {   // v28: breakeven at +1R, then 2x ATR(1H) trail, time exit after SCOUT_MAX_HOURS
        const exitSide = t.side === "Long" ? "SELL" : "BUY", coin = t.symbol.replace("-USDT", "");
        const h = await agKlines(t.symbol, "1h", 300);
        const { stop: best, be } = scoutLib.trailStop(t, h);
        const tighter = sgn > 0 ? best > t.stop : best < t.stop;
        const px = await lastPrice(coin);
        const timeUp = Date.now() - t.openedAt > SCOUT_MAX_HOURS * 3600000;
        if (px && (timeUp || (tighter && (sgn > 0 ? px <= best : px >= best)))) {
          await agCancel(t.symbol, t.stopId);
          const c = await agOrder({ symbol: t.symbol, side: exitSide, positionSide: t.leg, type: "MARKET", quantity: now });
          if (c.ok) { t.stop = px; t.stopId = null; console.log(`Scout: ${t.symbol} ${t.side} closed at market (${timeUp ? "time exit" : "trail level already passed"})`); }
        } else if (tighter) {
          const st = await agMoveStop(t, exitSide, now, best);
          if (!st.ok) {
            await sendTelegram(`🚨 <b>Scout stop move failed</b> ${t.symbol} ${t.side}: ${JSON.stringify(st.r).slice(0, 150)}\n${st.restored ? `The previous stop ($${agFmt(t.stop)}) is still in place. Retrying next check.` : "NO stop could be placed. The watchdog retries every 5 min; check BingX."}`);
          } else if (be && !t.be) { t.be = true; await sendTelegram(`🛡️ <b>Scout +1R reached</b> ${t.symbol} ${t.side}: stop moved to breakeven ($${agFmt(best)}), now trailing 2× ATR.`); }
        }
        still.push(t); continue;
      }
      if (t.exit === "trail2") {   // v26 exit: at +2R lock +1R, then trail under 4H swings; time exit after AGGRO_MAX_DAYS
        const tfms = (t.tf || "4h") === "4h" ? 14400000 : 3600000, coin = t.symbol.replace("-USDT", "");
        const exitSide = t.side === "Long" ? "SELL" : "BUY";
        const b = await agKlines(t.symbol, t.tf || "4h", 60), { H, L } = agPivots(b);
        const after = b.filter(x => x.t + tfms > t.openedAt);
        let best = t.stop, lock = false, beMove = false;
        const tighter = v => (sgn > 0 ? v > best : v < best);
        if (!t.trail && after.length) {
          const fav = sgn > 0 ? Math.max(...after.map(x => x.h)) : Math.min(...after.map(x => x.l));
          const favR = sgn * (fav - t.entry) / t.R;
          if (favR >= 2) { t.trail = true; t.be = true; lock = true; const v = t.entry + sgn * t.R; if (tighter(v)) best = v; }
          else if (!t.be && AGGRO_BE_R > 0 && favR >= AGGRO_BE_R) { t.be = true; beMove = true; const v = t.entry + sgn * 0.1 * t.R; if (tighter(v)) best = v; }
        }
        if (t.trail) {
          for (let k = 0; k < b.length; k++) {
            if (b[k].t + tfms <= t.openedAt) continue;
            if (sgn > 0 && L[k] && b[k].l * 0.999 > best) best = b[k].l * 0.999;
            if (sgn < 0 && H[k] && b[k].h * 1.001 < best) best = b[k].h * 1.001;
          }
          const li = b.length - 1;
          if (AGGRO_ATR_MULT > 0 && li > 15) { const v = b[li].c - sgn * AGGRO_ATR_MULT * agAtr(b, li); if (tighter(v)) best = v; }
        }
        let qtyNow = now;
        // ➕ v26.8: add to the winner (pyramiding), only after profit is locked and on a 4H close at the next +R level
        t.adds = t.adds || [];
        if (AGGRO_ADD_SIZE > 0 && t.canAdd && t.trail && t.adds.length < AGGRO_ADD_MAX && b.length) {   // canAdd: only trades opened from v26.8 on
          const li = b.length - 1, closeR = sgn * (b[li].c - t.entry) / t.R, lvl = AGGRO_ADD_AT * (t.adds.length + 1);
          if (b[li].t + tfms > t.openedAt && closeR >= lvl && t.lastAddBar !== b[li].t) {
            t.lastAddBar = b[li].t;
            const prec = await getQuantityPrecision(t.symbol);
            const addQty = Number((t.qty * AGGRO_ADD_SIZE).toFixed(prec));
            if (addQty > 0) {
              const o = await agOrder({ symbol: t.symbol, side: t.side === "Long" ? "BUY" : "SELL", positionSide: t.leg, type: "MARKET", quantity: addQty });
              if (o.ok) {
                const addPx = o.avgPrice > 0 ? o.avgPrice : b[li].c;
                t.adds.push({ px: addPx, qty: Number(o.filled.toFixed(prec)) || addQty, at: Date.now() });
                qtyNow = +(now + (Number(o.filled.toFixed(prec)) || addQty)).toFixed(prec);
                t.forceStop = true;   // re-place the stop for the bigger size
                await sendTelegram(`➕ <b>Aggro added to a winner</b> ${t.symbol} ${t.side}\nAdd #${t.adds.length}: +${agFmt(addQty)} at $${agFmt(addPx)} (trade is +${closeR.toFixed(1)}R)\nWhole position now ${agFmt(qtyNow)}, protected by the trailed stop at $${agFmt(best)} (profit already locked).`);
              } else console.log(`Aggro add failed ${t.symbol}:`, JSON.stringify(o.r).slice(0, 150));
            }
          }
        }
        const px = await lastPrice(coin);
        const timeUp = Date.now() - t.openedAt > AGGRO_MAX_DAYS * 86400000;
        if (px && (timeUp || (best !== t.stop && (sgn > 0 ? px <= best : px >= best)))) {   // time's up, or price already through the new stop
          await agCancel(t.symbol, t.stopId);
          const c = await agOrder({ symbol: t.symbol, side: exitSide, positionSide: t.leg, type: "MARKET", quantity: qtyNow });
          if (c.ok) { t.stop = px; t.stopId = null; console.log(`Aggro v26: ${t.symbol} ${t.side} closed at market (${timeUp ? "time exit" : "locked level already passed"})`); }
        } else if (best !== t.stop || t.forceStop) {
          const st = await agMoveStop(t, exitSide, qtyNow, best);
          if (!st.ok) {   // v26.9: t.stop is NOT advanced, so the next tick tries again
            await sendTelegram(`🚨 <b>Aggro stop move failed</b> ${t.symbol} ${t.side}: ${JSON.stringify(st.r).slice(0, 150)}\n${st.restored ? `The previous stop ($${agFmt(t.stop)}) is still in place. Retrying next check.` : "NO stop could be placed. The watchdog retries every 5 min; check BingX."}`);
            still.push(t); continue;
          }
          t.forceStop = false;
          if (beMove) await sendTelegram(`🛡️ <b>Aggro +${AGGRO_BE_R}R reached</b> ${t.symbol} ${t.side}: stop moved to breakeven +0.1R ($${agFmt(best)}). This trade can't turn into a loss now.`);
          if (lock) await sendTelegram(`🔒 <b>Aggro +2R reached</b> ${t.symbol} ${t.side}: stop moved to +1R ($${agFmt(best)}). Profit locked, now trailing under each 4H swing.`);
          else console.log(`Aggro v26: ${t.symbol} ${t.side} stop trailed to ${best}`);
        }
        still.push(t); continue;
      }
      if (!t.part && now <= t.qty * 0.65) {   // TP1 filled -> stop to breakeven on the runner
        t.part = true;
        await agMoveStop(t, t.side === "Long" ? "SELL" : "BUY", now, t.entry);
        await sendTelegram(`🎯 <b>Aggro TP1 hit</b> ${t.symbol} ${t.side}: 40% closed at +1R, runner stop moved to breakeven ($${agFmt(t.entry)}). Now trailing.`);
      } else if (t.part) {   // trail under new confirmed 1H swing lows / above swing highs
        const b = await agKlines(t.symbol, t.tf || "1h", 60), { H, L } = agPivots(b);
        let best = t.stop;
        for (let k = 0; k < b.length; k++) {
          if (b[k].t <= t.openedAt) continue;
          if (t.side === "Long" && L[k] && b[k].l * 0.999 > best) best = b[k].l * 0.999;
          if (t.side === "Short" && H[k] && b[k].h * 1.001 < best) best = b[k].h * 1.001;
        }
        if (best !== t.stop) {
          await agMoveStop(t, t.side === "Long" ? "SELL" : "BUY", now, best);
          console.log(`Aggro v2: ${t.symbol} ${t.side} runner stop trailed to ${best}`);
        }
      }
      still.push(t);
    } catch (err) { console.error(`Aggro manage ${t.symbol} failed (non-fatal):`, err.message); still.push(t); }
  }
  a.open = still;
}

// v28 Scout scan: once per closed 1H candle. Loads 1H/4H/1D for every crypto coin (same cache the observer uses),
// works out the whole-market vote (BTC 4H + 1H, share of coins whose 4H is up/down), then checks each coin's last candle.
async function scoutScan(a, pos) {
  if (!pos.checked) return;
  const coins = AGGRO_COINS.filter(c => !c.startsWith("NCCO"));   // gold/metals untested for Scout
  const X = {};
  for (const c of coins) {
    try {
      const sym = `${c}-USDT`;
      const [h, h4, d1] = await Promise.all([agKlines(sym, "1h", 300), agKlines(sym, "4h", 300), agKlines(sym, "1d", 120)]);
      if (h.length >= 100 && h4.length >= 60 && d1.length >= 55) X[c] = { h, v4: scoutVotes(h4).at(-1), vD: scoutVotes(d1).at(-1) };
    } catch (e) { console.error(`Scout klines ${c} (non-fatal):`, e.message); }
  }
  const n = Object.keys(X).length; if (!X.BTC || n < 10) return;
  const btcH = scoutVotes(X.BTC.h).at(-1), btc4 = X.BTC.v4;
  const share = d => Object.values(X).filter(x => x.v4 === d).length > n / 2;
  const mkt = { L: btcH === 1 && btc4 === 1 && share(1), S: btcH === -1 && btc4 === -1 && share(-1) };
  a.scoutBar = a.scoutBar || {}; a.scoutFire = a.scoutFire || {};
  a.scoutMkt = { at: new Date().toISOString(), ...mkt, btc1h: btcH, btc4h: btc4, up4h: Object.values(X).filter(x => x.v4 === 1).length, down4h: Object.values(X).filter(x => x.v4 === -1).length, n };
  for (const [c, x] of Object.entries(X)) {
    const i = x.h.length - 1, bar = x.h[i];
    if (a.scoutBar[c] === bar.t) continue;
    a.scoutBar[c] = bar.t;
    if (Date.now() - (bar.t + 3600000) > 50 * 60000) continue;          // stale candle (e.g. after a restart): don't act late
    if (a.scoutFire[c] && bar.t + 3600000 - a.scoutFire[c] < 4 * 3600000) continue;   // one setup per coin per 4h (as tested)
    const r = scoutLib.detect(x.h, i, x.v4, x.vD, mkt);
    if (!r.fired) continue;
    a.scoutFire[c] = bar.t + 3600000; writeAggro(a);
    if (!r.setup) continue;
    const s = r.setup, symbol = `${c}-USDT`;
    if ((a.open || []).some(t => t.symbol === symbol && t.eng === "scout")) continue;   // one Scout trade per coin
    console.log(`Scout: ${symbol} ${s.side} ${s.pat} (${s.trig})`);
    try { await agEnter(a, symbol, { ...s, d: s.d === 1 ? "L" : "S", eng: "scout", tf: "1h", score: 0, agree: [], triggers: [] }, pos); }
    catch (err) { console.error(`Scout enter ${symbol} failed (non-fatal):`, err.message); }
  }
  writeAggro(a);
}
const scoutVoteCache = new WeakMap();
function scoutVotes(b) { let v = scoutVoteCache.get(b); if (!v) { v = require("./observer").votes(b); scoutVoteCache.set(b, v); } return v; }

let aggroRunning = false;
async function aggroTick() {
  if (!AGGRO || !BINGX_API_KEY || !BINGX_API_SECRET) return;
  if (aggroRunning) { console.log("Aggro: previous tick still running, skipping this one"); return; }
  aggroRunning = true;
  try {
    const a = readAggro(); a.lastEntryT = a.lastEntryT || {};
    const RESET = process.env.AGGRO_RESET || "";   // v26: new tag = fresh scoreboard (old one archived, open trades kept)
    if (RESET && a.resetTag !== RESET && !AGGRO_USE_EQUITY) {
      (a.archive = a.archive || []).push({ tag: a.resetTag || "v25", start: a.start, balance: a.balance, trades: a.trades, wins: a.wins, history: a.history, until: new Date().toISOString() });
      Object.assign(a, { resetTag: RESET, start: AGGRO_BUDGET, balance: AGGRO_BUDGET, peak: AGGRO_BUDGET, trades: 0, wins: 0, history: [], busted: false, lastEntryT: {}, startedAt: new Date().toISOString() });
      writeAggro(a);
      await sendTelegram(`🆕 <b>Aggro ${RESET} started</b> (demo)\nFresh ${AGGRO_BUDGET} VST scoreboard. Rules: score ${AGGRO_MIN_CONF}+, only with each coin's own 28-day trend, stop ≥ ${(AGGRO_MIN_STOP * 100).toFixed(1)}%, lock +1R at +2R then trail, ${+(AGGRO_RISK * 100).toFixed(2)}% risk per trade.\nCoins: ${AGGRO_COINS.join(", ")}`);
    }
    if (AGGRO_USE_EQUITY) {   // live: the scoreboard follows the real account
      const { equity } = await getAccountEquity(AG_ACCT);
      if (equity) { if (!a.equityStart) { a.equityStart = true; a.start = equity; a.peak = equity; } a.balance = equity; a.peak = Math.max(a.peak, equity); }
    }
    let pos = await getOpenPositions(AG_ACCT); if (!pos.checked) return;
    await agManage(a, pos); writeAggro(a);
    if (a.busted || a.balance < a.start * 0.1) return;
    pos = await getOpenPositions(AG_ACCT); if (!pos.checked) return;
    // v26.9: scan every coin first, then enter the strongest setups first (same order the portfolio backtest used),
    // and skip a setup when AGGRO_MAX_SAME open Aggro trades already point the same way (0 = no cap).
    const found = [];
    for (const coin of AGGRO_COINS) {
      const symbol = `${coin}-USDT`;
      if ((a.open || []).some(t => t.symbol === symbol)) continue;
      try {
        const { best } = await cfScan(symbol, AGGRO_TF, AGGRO_STRATS);
        if (best && best.score >= AGGRO_MIN_CONF && a.lastEntryT[symbol] !== best.t) found.push({ symbol, best });
      } catch (err) { console.error(`Aggro scan ${symbol} failed (non-fatal):`, err.message); }
      await new Promise(r => setTimeout(r, 200));
    }
    found.sort((x, y) => y.best.score - x.best.score);
    for (const { symbol, best } of found) {
      try {
        a.lastEntryT[symbol] = best.t; writeAggro(a);
        const res = await agEnter(a, symbol, { ...best, tf: AGGRO_TF }, pos);
        if (res === "nomargin") { delete a.lastEntryT[symbol]; writeAggro(a); }   // v25.6: retry this setup next scan
      } catch (err) { console.error(`Aggro enter ${symbol} failed (non-fatal):`, err.message); }
    }
    if (SCOUT) { try { await scoutScan(a, await getOpenPositions(AG_ACCT)); } catch (err) { console.error("Scout scan failed (non-fatal):", err.message); } }
  } catch (err) { console.error("aggroTick failed (non-fatal):", err.message); } finally { aggroRunning = false; }
}



// ============================================================
// 👁️ SHADOW LOG (v25) — records EVERY setup the 10 strategies find, on 1H and
// 4H, score 1 and up, traded or not, and tracks how each would have played out
// with Aggro's exits (40% at 1R -> breakeven -> trail the runner under swings).
// Silent: no Telegram. Read it at /shadow. Used at each review to tune the
// minimum score and which strategies stay on.
// ============================================================
const SHADOW_FILE = path.join(DATA_DIR, "shadow.json");
const SHADOW_COINS = (process.env.SHADOW_COINS || [...new Set([...AGGRO_COINS, ...CORE_ASSETS.map(s => s.replace("-USDT", ""))])].join(","))
  .split(",").map(c => c.trim().toUpperCase()).filter(Boolean);
const SHADOW_MAX_BARS = { "1h": 240, "4h": 120 };   // v26: 4H = 20 days, same as the live time exit
function readShadow() { try { return JSON.parse(fs.readFileSync(SHADOW_FILE, "utf8")); } catch { return { open: [], closed: [], since: new Date().toISOString() }; } }
function writeShadow(sh) { fs.writeFileSync(SHADOW_FILE, JSON.stringify(sh)); }

// Walks the bars after the setup with Aggro's exit rules. Returns null while still open.
function shadowWalk(t, b) {
  const i0 = b.findIndex(x => x.t === t.t);
  if (i0 < 0) return { R: null, note: "entry bar no longer in the window" };
  const { H, L } = agPivots(b), long = t.side === "Long", sg = long ? 1 : -1, R = Math.abs(t.entry - t.stop);
  let s = t.stop, part = false, got = 0, j = i0;
  if (t.exit === "trail2") {   // v26 exit
    let trail = false;
    for (j = i0 + 1; j < b.length && j <= i0 + SHADOW_MAX_BARS[t.tf]; j++) {
      const y = b[j], hit = long ? y.l <= s : y.h >= s;
      if (hit) return { R: +(sg * (s - t.entry) / R - 0.0015 / t.d).toFixed(3) };
      const favR = sg * ((long ? y.h : y.l) - t.entry) / R;
      if (!trail && favR >= 2) { trail = true; s = t.entry + sg * R; }
      else if (!trail && AGGRO_BE_R > 0 && favR >= AGGRO_BE_R && sg * (t.entry + sg * 0.1 * R - s) > 0) s = t.entry + sg * 0.1 * R;
      if (trail && AGGRO_ATR_MULT > 0 && j > 15) { const v = y.c - sg * AGGRO_ATR_MULT * agAtr(b, j); if (long ? v > s : v < s) s = v; }
      const kk = j - AG_PIV;
      if (trail && kk > i0) {
        if (long && L[kk] && b[kk].l * 0.999 > s) s = b[kk].l * 0.999;
        if (!long && H[kk] && b[kk].h * 1.001 < s) s = b[kk].h * 1.001;
      }
    }
    if (j > i0 + SHADOW_MAX_BARS[t.tf]) return { R: +(sg * (b[i0 + SHADOW_MAX_BARS[t.tf]].c - t.entry) / R - 0.0015 / t.d).toFixed(3), note: "time exit" };
    return null;
  }
  for (j = i0 + 1; j < b.length && j <= i0 + SHADOW_MAX_BARS[t.tf]; j++) {
    const y = b[j], hit = long ? y.l <= s : y.h >= s, tp1 = t.entry + sg * R;
    if (!part && !hit && (long ? y.h >= tp1 : y.l <= tp1)) { part = true; got += 0.4; s = t.entry; }
    if (hit) return { R: +(got + (1 - (part ? 0.4 : 0)) * sg * (s - t.entry) / R - 0.001 / t.d).toFixed(3) };
    const kk = j - AG_PIV;
    if (part && kk > i0) {
      if (long && L[kk] && b[kk].l * 0.999 > s) s = b[kk].l * 0.999;
      if (!long && H[kk] && b[kk].h * 1.001 < s) s = b[kk].h * 1.001;
    }
  }
  if (j > i0 + SHADOW_MAX_BARS[t.tf]) { const lc = b[i0 + SHADOW_MAX_BARS[t.tf]].c; return { R: +(got + (1 - (part ? 0.4 : 0)) * sg * (lc - t.entry) / R - 0.001 / t.d).toFixed(3), note: "time exit" }; }
  return null;   // still running
}

async function shadowTick() {
  try {
    const sh = readShadow(), regime = await marketRegime(), have = new Set(sh.open.map(t => `${t.symbol}|${t.tf}|${t.t}|${t.side}`));
    for (const coin of SHADOW_COINS) {
      const symbol = `${coin}-USDT`;
      for (const tf of ["1h", "4h"]) {
        try {
          const { best, bars } = await cfScan(symbol, tf, CF_NAMES, true);
          if (best && !have.has(`${symbol}|${tf}|${best.t}|${best.side}`)) {
            const d = Math.abs(best.entry - best.stop) / best.entry;
            sh.open.push({ symbol, tf, t: best.t, side: best.side, score: best.score, agree: best.agree, triggers: best.triggers, withTrend: best.withTrend,
              entry: best.entry, stop: best.stop, d: +d.toFixed(5), regime, bullShortBlocked: best.side === "Short" && regime === "bull",
              exit: tf === "4h" ? "trail2" : undefined, coin28: (await coinTrend28(symbol).catch(() => null)),
              aggroWouldTrade: tf === AGGRO_TF && best.score >= AGGRO_MIN_CONF && AGGRO_COINS.includes(coin) && !!(await aggroAllow(symbol).catch(() => ({})))[best.d],
              logged: new Date().toISOString() });
          }
          // resolve this coin/timeframe's open shadow setups with the bars we already have
          for (const t of sh.open.filter(x => x.symbol === symbol && x.tf === tf && !x.done)) {
            const r = shadowWalk(t, bars);
            if (r) { t.done = true; t.R = r.R; t.note = r.note; t.closedAt = new Date().toISOString(); }
          }
        } catch (err) { console.error(`Shadow ${symbol} ${tf} failed (non-fatal):`, err.message); }
        await new Promise(r => setTimeout(r, 150));
      }
    }
    sh.closed = [...sh.closed, ...sh.open.filter(t => t.done && t.R !== null)].slice(-5000);
    sh.open = sh.open.filter(t => !t.done);
    writeShadow(sh);
  } catch (err) { console.error("shadowTick failed (non-fatal):", err.message); }
}

function shadowSummary() {
  const sh = readShadow(), c = sh.closed;
  const stat = arr => { const n = arr.length; if (!n) return { n: 0 }; const m = arr.reduce((a, t) => a + t.R, 0) / n;
    return { n, winRatePct: +(arr.filter(t => t.R > 0).length / n * 100).toFixed(0), avgR: +m.toFixed(3), totalR: +(m * n).toFixed(1) }; };
  const byScore = {}, byStrategy = {}, byTrigger = {};
  for (const tf of ["1h", "4h"]) {
    for (let k = 1; k <= 6; k++) byScore[`${tf} score ${k}${k === 6 ? "+" : ""}`] = stat(c.filter(t => t.tf === tf && (k < 6 ? t.score === k : t.score >= 6)));
  }
  for (const n of CF_NAMES) { byStrategy[CF_LABEL[n]] = stat(c.filter(t => t.agree.includes(n))); byTrigger[CF_LABEL[n]] = stat(c.filter(t => t.triggers.includes(n))); }
  return { since: sh.since, openNow: sh.open.length, closed: c.length,
    aggroRuleTrades: stat(c.filter(t => t.aggroWouldTrade)), allExceptBullShorts: stat(c.filter(t => !t.bullShortBlocked)),
    byScore, byStrategyAgreeing: byStrategy, byTriggerStrategy: byTrigger, last20: c.slice(-20) };
}

// ============================================================
// 🧪 PAPER TEST E1b (v26.9) — NO ORDERS. For every setup the live Aggro rules would take on 4H, track two versions:
//   base = enter at the signal close (what live does)
//   e1b  = wait up to 3 candles for a 4H CLOSE past the signal candle (below its low for a short, above its high for a
//          long); cancelled if price hits the stop first. Same stop price (1.5% floor re-applied), same v26.7 exit.
// Offline test (3 yrs, 28 coins): e1b +0.217R/trade vs +0.099R, max DD -31% vs -39%. Read it at /paper.
// ============================================================
const PAPER_FILE = path.join(DATA_DIR, "paper_e1b.json");
function readPaper() { try { return JSON.parse(fs.readFileSync(PAPER_FILE, "utf8")); } catch { return { since: new Date().toISOString(), setups: [] }; } }
function writePaper(p) { fs.writeFileSync(PAPER_FILE, JSON.stringify(p)); }
// v27.0 COMBO PAPER TEST: Two-Speed Flow as the bot's analyst (no orders). For each setup the live rules would take,
// record what TS Flow says: its 1H trade direction (skip-if-opposite idea) and its 4H opinion (AVOID = strong momentum idea).
const { runPhoenix } = require("./tsflow");
async function flowTag(symbol, t, side) {
  try {
    const d = side === "Long" ? 1 : -1;
    const [b4, h1, d1] = await Promise.all([agKlines(symbol, "4h", 500), agKlines(symbol, "1h", 1000), agKlines(symbol, "1d", 120)]);
    if (!b4?.length || !h1?.length || !d1?.length) return { err: "klines" };
    const tr4 = [], tr1 = [];
    // Auto HTF like the TradingView indicator: 4H chart trend from 1D, 1H chart trend from 4H
    runPhoenix(b4, h1, d1, { trace: tr4, trendBars: d1 });
    runPhoenix(h1, h1, d1, { trace: tr1, trendBars: b4 });
    const s4 = tr4.find(s => s.t === t), s1 = tr1.find(s => s.t === t + 3 * 3600000);
    if (!s4 || !s1) return { err: "no flow state" };
    const op4 = d === 1 ? s4.evLb : s4.evSb;
    return { flow1h: s1.act, flow4h: s4.act, op4h: op4, oppose1h: s1.act === -d, momentum: op4 === "AVOID" };
  } catch (e) { return { err: e.message }; }
}

async function paperTick() {
  try {
    const p = readPaper(), have = new Set(p.setups.map(x => `${x.symbol}|${x.t}|${x.side}`));
    const [dMin, dMax] = TF_STOP["4h"];
    for (const coin of [...AGGRO_COINS, ...AGGRO_PAPER_COINS]) {
      const symbol = `${coin}-USDT`, paperOnly = AGGRO_PAPER_COINS.includes(coin);
      try {
        const { best, bars } = await cfScan(symbol, "4h", AGGRO_STRATS);
        let dirOk = true;
        if (paperOnly && best) { const al = await aggroAllow(symbol); dirOk = best.side === "Long" ? al.L : al.S; }   // same direction filter as live
        if (best && dirOk && best.score >= AGGRO_MIN_CONF && !have.has(`${symbol}|${best.t}|${best.side}`)) {
          const sb = bars.find(x => x.t === best.t);
          if (sb) p.setups.push({ symbol, paperOnly, t: best.t, side: best.side, score: best.score, stop: best.stop, lvl: best.side === "Short" ? sb.l : sb.h,
            flow: await flowTag(symbol, best.t, best.side),
            logged: new Date().toISOString(), base: { t: best.t, side: best.side, entry: best.entry, stop: best.stop, d: Math.abs(best.entry - best.stop) / best.entry, exit: "trail2", tf: "4h" }, e1b: null, e1bStatus: "waiting" });
        }
        for (const x of p.setups.filter(x => x.symbol === symbol)) {
          if (x.base && x.baseR == null) { const r = shadowWalk(x.base, bars); if (r && r.R != null) { x.baseR = r.R; x.baseNote = r.note; } }
          if (x.e1bStatus === "waiting") {
            const i0 = bars.findIndex(b => b.t === x.t);
            if (i0 < 0) { x.e1bStatus = "lost bars"; continue; }
            const short = x.side === "Short";
            for (let k = i0 + 1; k <= i0 + 3 && k < bars.length; k++) {
              const y = bars[k];
              if (short ? y.h >= x.stop : y.l <= x.stop) { x.e1bStatus = "stop hit before confirmation"; break; }
              if (short ? y.c < x.lvl : y.c > x.lvl) {
                let st = x.stop; const e = y.c;
                if (Math.abs(e - st) / e < AGGRO_MIN_STOP) st = short ? e * (1 + AGGRO_MIN_STOP) : e * (1 - AGGRO_MIN_STOP);
                const d = Math.abs(e - st) / e;
                if (d < dMin || d > dMax) { x.e1bStatus = "stop distance out of range"; break; }
                x.e1b = { t: y.t, side: x.side, entry: e, stop: st, d, exit: "trail2", tf: "4h" }; x.e1bStatus = "entered"; break;
              }
              if (k === i0 + 3) x.e1bStatus = "no confirmation in 3 candles";
            }
          }
          if (x.e1b && x.e1bR == null) { const r = shadowWalk(x.e1b, bars); if (r && r.R != null) { x.e1bR = r.R; x.e1bNote = r.note; } }
        }
      } catch (err) { console.error(`Paper E1b ${symbol} failed (non-fatal):`, err.message); }
      await new Promise(r => setTimeout(r, 150));
    }
    p.setups = p.setups.slice(-3000);
    writePaper(p);
  } catch (err) { console.error("paperTick failed (non-fatal):", err.message); }
}
function paperSummary() {
  const p = readPaper(), S = p.setups.filter(x => !x.paperOnly), M = p.setups.filter(x => x.paperOnly);   // E1b/combo stay crypto-only, separate from the new-market paper test
  const stat = v => { const n = v.length; if (!n) return { closed: 0 }; const tot = v.reduce((a, b) => a + b, 0);
    return { closed: n, winRatePct: Math.round(v.filter(r => r > 0).length / n * 100), avgR: +(tot / n).toFixed(3), totalR: +tot.toFixed(2) }; };
  const both = S.filter(x => x.baseR != null && (x.e1bR != null || (x.e1bStatus !== "waiting" && x.e1bStatus !== "entered")));
  const count = st => S.filter(x => x.e1bStatus === st).length;
  return { since: p.since, setupsSeen: S.length, note: "base = live rule (enter at signal). e1b = wait for a 4H close past the signal candle. Paper only, no orders. Review after 30+ closed.",
    base: stat(S.filter(x => x.baseR != null).map(x => x.baseR)), e1b: stat(S.filter(x => x.e1bR != null).map(x => x.e1bR)),
    combo: (() => { const C = S.filter(x => x.baseR != null && x.flow && !x.flow.err); const sum = v => +v.reduce((a, x) => a + x.baseR, 0).toFixed(2);
      const g = f => { const v = C.filter(f); return { n: v.length, totalR: sum(v), avgR: v.length ? +(sum(v) / v.length).toFixed(3) : 0 }; };
      return { note: "Same live-rule trades, judged by what Two-Speed Flow said at entry. No orders.", allTrades: g(() => true),
        skipIf1hOpposite: g(x => !x.flow.oppose1h), wouldBeSkipped: g(x => x.flow.oppose1h), strongMomentum4hAvoid: g(x => x.flow.momentum), otherTrades: g(x => !x.flow.momentum) }; })(),
    sameSetupsCompared: { n: both.length, baseTotalR: +both.reduce((a, x) => a + x.baseR, 0).toFixed(2), e1bTotalR: +both.reduce((a, x) => a + (x.e1bR || 0), 0).toFixed(2) },
    e1bOutcomes: { entered: count("entered"), waiting: count("waiting"), skippedStopHitFirst: count("stop hit before confirmation"), skippedNoConfirmation: count("no confirmation in 3 candles"), skippedOther: count("stop distance out of range") + count("lost bars") },
    newMarketsPaper: (() => { const bySym = {}; for (const x of M.filter(x => x.baseR != null)) (bySym[x.symbol.replace("-USDT", "")] = bySym[x.symbol.replace("-USDT", "")] || []).push(x.baseR);
      return { note: "Silver/platinum etc: exact live rules, NO orders. Decide after enough closed trades.", markets: AGGRO_PAPER_COINS, setupsSeen: M.length, all: stat(M.filter(x => x.baseR != null).map(x => x.baseR)),
        bySymbol: Object.fromEntries(Object.entries(bySym).map(([k, v]) => [k, stat(v)])), open: M.filter(x => x.baseR == null).map(x => ({ symbol: x.symbol, side: x.side, signal: new Date(x.t + 14400000).toISOString() })) }; })(),
    last20: S.slice(-20).map(x => ({ symbol: x.symbol, side: x.side, signal: new Date(x.t + 14400000).toISOString(), baseR: x.baseR ?? "open", e1b: x.e1bStatus, e1bR: x.e1bR ?? (x.e1b ? "open" : "-") })) };
}

// ---------------- HTTP ----------------
const server = http.createServer(async (req, res) => {
  const urlObj = new URL(req.url, `http://${req.headers.host}`);
  const pathname = urlObj.pathname;
  const json = (obj, code = 200) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj, null, 2)); };
  if (req.method === "GET" && pathname === "/") {
    return json({ bot: "Two-Speed", label: BOT_LABEL || "demo", exchange: BINGX_BASE_URL.includes("vst") ? "BingX DEMO (VST)" : "BingX LIVE", coreOn: CORE_ON, shadowOn: SHADOW_ON, version: SERVER_VERSION, regime: regimeCache.value, core: { execute: CORE_EXECUTE, coins: CORE_ASSETS, shorts: CORE_SHORTS },
      aggro: { on: AGGRO, account: AGGRO_SEPARATE ? "own sub-account" : "shared main account", coins: AGGRO_COINS, timeframe: AGGRO_TF, minConfluence: AGGRO_MIN_CONF, strategies: AGGRO_STRATS, maxLeverage: AGGRO_LEVERAGE },
      shadow: { coins: SHADOW_COINS, timeframes: ["1h", "4h"] } });
  }
  if (req.method === "GET" && pathname === "/shadow") return json(shadowSummary());
  if (req.method === "GET" && pathname === "/paper") return json(paperSummary());   // v26.9 paper test E1b
  if (req.method === "GET" && pathname === "/observer") return json(observer.summary());   // v27.7 multi-timeframe observer (paper)
  if (req.method === "GET" && pathname === "/checkin") { const msg = await buildCheckin(); if (urlObj.searchParams.get("send") === "1") await sendTelegram(msg); return json({ preview: msg.replace(/<[^>]+>/g, "") }); }   // v26.4
  if (req.method === "GET" && pathname === "/safety") {   // v26.9: every open position and the stop(s) covering it
    const out = [];
    for (const acct of AGGRO_SEPARATE ? ["main", "aggro"] : ["main"]) {
      const pos = await getOpenPositions(acct);
      const r = await bingxRequest("GET", "/openApi/swap/v2/trade/openOrders", {}, acct).catch(() => null);
      const orders = r?.data?.orders;
      if (!pos.checked || !Array.isArray(orders)) { out.push({ acct, error: "could not read positions or orders" }); continue; }
      for (const p of pos.positions) {
        const st = orders.filter(o => o.symbol === p.symbol && o.positionSide === (p.direction === "Short" ? "SHORT" : "LONG") && /STOP/.test(o.type || "") && !/TAKE_PROFIT/.test(o.type || ""));
        const q = st.reduce((x, o) => x + (parseFloat(o.origQty ?? o.quantity) || 0), 0);
        out.push({ acct, symbol: p.symbol, side: p.direction, size: p.amt, stopQty: +q.toFixed(6), stopPrices: st.map(o => +o.stopPrice), status: q >= p.amt * 0.999 ? "PROTECTED" : q > 0 ? "PARTIAL" : "NO STOP" });
      }
    }
    return json({ checkedAt: new Date().toISOString(), allProtected: out.every(x => x.status === "PROTECTED"), positions: out });
  }
  if (req.method === "GET" && pathname === "/shadow/all") { const sh = readShadow(); return json({ since: sh.since, closed: sh.closed, open: sh.open }); }   // v25.8: full list for reviews
  if (req.method === "GET" && pathname === "/core") {
    const log = readCoreLog();
    return json({ strategy: "28d trend filter, 40% vol target, daily", state: readCoreState(), days: log.length, log: log.slice(-60) });
  }
  if (req.method === "GET" && pathname === "/aggro") {
    const a = readAggro();
    const acctEq = AGGRO_SEPARATE ? (await getAccountEquity("aggro")).equity : null;
    return json({ on: AGGRO, account: AGGRO_SEPARATE ? "own sub-account" : "shared main account", accountEquity: acctEq, coins: AGGRO_COINS, riskPerTrade: AGGRO_RISK, maxLeverage: AGGRO_LEVERAGE, ...a, returnPct: +((a.balance / a.start - 1) * 100).toFixed(1) });
  }
  if (req.method === "POST" && pathname === "/webhook") {
    req.resume();   // old TradingView alerts: accepted and ignored (v19 retired in v23)
    return json({ ignored: true, reason: "v19 TradingView signals were retired in v23 — delete the alerts in TradingView" });
  }
  json({ error: "not found" }, 404);
});

server.listen(PORT, () => console.log(`Server ${SERVER_VERSION} running on port ${PORT}`));

// v25.4: exit cleanly when Railway stops the old container during a redeploy.
// Without this, npm reports "signal SIGTERM" and Railway emails "Deployment crashed" on every update.
for (const sig of ["SIGTERM", "SIGINT"]) {
  process.on(sig, () => { console.log(`${sig} received, shutting down cleanly`); server.close(() => process.exit(0)); setTimeout(() => process.exit(0), 3000).unref(); });
}

if (CORE_ON) {
  setInterval(() => coreModeTick().then(coreExecute).catch(e => console.error("core loop:", e.message)), 60 * 60 * 1000);
  setTimeout(() => coreModeTick().then(coreExecute).catch(e => console.error("core loop:", e.message)), 2 * 60 * 1000);
}
setInterval(aggroTick, 5 * 60 * 1000);
setTimeout(aggroTick, 4 * 60 * 1000);
setInterval(paperTick, 5 * 60 * 1000);   // v26.9 paper test, no orders
// v27.7 multi-timeframe observer: paper only, both sides, no orders (see observer.js)
const observer = require("./observer").makeObserver({ dataDir: DATA_DIR, getKlines: agKlines });
setInterval(() => observer.tick(AGGRO_COINS).catch(e => console.error("observer tick (non-fatal):", e.message)), 5 * 60 * 1000);
setTimeout(paperTick, 7 * 60 * 1000);
if (SHADOW_ON) {
  setInterval(shadowTick, 5 * 60 * 1000);
  setTimeout(shadowTick, 6 * 60 * 1000);
}
// ============================================================
// 📋 DAILY CHECK-IN (v26.4) — one Telegram message every morning (9am Melbourne) so a quiet bot
// never looks like a broken bot: what it holds, what it's allowed to trade, and what it saw.
// ============================================================
const CHECKIN_FILE = path.join(DATA_DIR, "checkin.json");
function melNow() {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-AU", { timeZone: "Australia/Melbourne", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false }).formatToParts(new Date()).map(x => [x.type, x.value]));
  return { day: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) % 24 };
}
async function buildCheckin() {
  const pct = v => (v == null ? "?" : `${v > 0 ? "+" : ""}${(v * 100).toFixed(1)}%`);
  const coins = [...new Set([...CORE_ASSETS.map(s => s.replace("-USDT", "")), ...AGGRO_COINS])];
  const tr = {};
  for (const c of coins) { try { tr[c] = await coinTrend28(`${c}-USDT`); } catch { tr[c] = null; } }
  const up = coins.filter(c => tr[c] > 0), down = coins.filter(c => tr[c] < 0);
  const regime = await marketRegime().catch(() => "?");
  // Core
  const cs = readCoreState() || {};
  const held = Object.entries(cs.weights || {}).filter(([, w]) => w > 0).map(([k, w]) => `${k.replace("-USDT", "")} ${(w * 100).toFixed(1)}%`);
  const coreLine = CORE_ON
    ? `🛡️ <b>Core</b> (paper ${agFmt(+(cs.equity || 0).toFixed(0))}${cs.peak ? `, DD ${pct(cs.equity / cs.peak - 1)}` : ""}): ${held.length ? "holding " + held.join(", ") : "all cash"}\n   Core coins trending up: ${CORE_ASSETS.map(s => s.replace("-USDT", "")).filter(c => tr[c] > 0).join(", ") || "none, so it waits"}`
    : "🛡️ Core: off";
  // Aggro
  const a = readAggro();
  const openL = (a.open || []).map(t => `${t.symbol.replace("-USDT", "")} ${t.side}${t.trail ? " 🔒" : ""}`);
  const aggroLine = AGGRO
    ? `🎰 <b>Aggro</b>: ${agFmt(+(a.balance || 0).toFixed(0))} (${pct((a.balance || 0) / (a.start || 1) - 1)} since start) │ ${a.wins || 0}W / ${(a.trades || 0) - (a.wins || 0)}L\n   Open: ${openL.length ? openL.join(", ") : "none"}\n   Allowed now: shorts on ${down.filter(c => AGGRO_COINS.includes(c)).length} coins, longs on ${up.filter(c => AGGRO_COINS.includes(c)).length} (${up.filter(c => AGGRO_COINS.includes(c)).join(", ") || "-"})`
    : "🎰 Aggro: off";
  // What the strategies saw on 4H in the last 24h
  const sh = readShadow(), since = Date.now() - 86400000;
  const seen = [...(sh.open || []), ...(sh.closed || [])].filter(t => t.tf === "4h" && Date.parse(t.logged) >= since);
  const best = seen.reduce((m, t) => (!m || t.score > m.score ? t : m), null);
  const near = seen.filter(t => t.score === AGGRO_MIN_CONF - 1).map(t => `${t.symbol.replace("-USDT", "")} ${t.side}`);
  const taken = seen.filter(t => t.aggroWouldTrade).length;
  const seenLine = `👁️ <b>Last 24h on 4H</b>: ${seen.length} setups found, ${taken} passed all rules${best ? `, best: ${best.symbol.replace("-USDT", "")} ${best.side} ${best.score}/10` : ""}${near.length ? `\n   Close calls (${AGGRO_MIN_CONF - 1}/10): ${[...new Set(near)].slice(0, 8).join(", ")}` : ""}`;
  return `📋 <b>Daily check-in</b> · ${SERVER_VERSION} · ${BINGX_BASE_URL.includes("vst") ? "DEMO" : "LIVE"}
✅ Bot running

📉📈 <b>Market</b>: BTC 28d ${pct(tr.BTC ?? null)} (${regime}) │ coins up ${up.length} / down ${down.length}
${coins.map(c => `${c} ${pct(tr[c])}`).join(" · ")}

${coreLine}

${aggroLine}

${seenLine}

${SCOUT ? (() => { const sc = (a.history || []).filter(h => h.eng === "scout"), w = sc.filter(h => h.R > 0).length, tot = sc.reduce((s, h) => s + (h.R || 0), 0);
  const op = (a.open || []).filter(t => t.eng === "scout").map(t => `${t.symbol.replace("-USDT", "")} ${t.side}${t.be ? " 🛡️" : ""}`), m = a.scoutMkt;
  return `🧭 <b>Scout (both sides, live demo)</b>: ${sc.length ? `${w}W / ${sc.length - w}L, ${tot >= 0 ? "+" : ""}${tot.toFixed(1)}R` : "no closed trades yet"} │ open: ${op.length ? op.join(", ") : "none"}${m ? `\n   Market now: BTC 4H ${m.btc4h > 0 ? "up" : m.btc4h < 0 ? "down" : "flat"} / 1H ${m.btc1h > 0 ? "up" : m.btc1h < 0 ? "down" : "flat"} │ coins 4H up ${m.up4h} / down ${m.down4h} → reversal longs ${m.L ? "✅ allowed" : "⏸️ waiting for a market-wide flip"}` : ""}\n\n`; })() : ""}${(() => { try { const ob = observer.summary(), p = ob.byPattern || {}, f = k => p[k]?.closed ? `${p[k].totalR_trail}R/${p[k].closed}` : "0 closed";
  return `👁️ <b>Observer (both sides, no orders)</b>: ${ob.setupsSeen} setups │ pullback ${f("pullback")} │ early reversal ${f("earlyReversal")}\n`; } catch { return ""; } })()}${(() => { const nm = paperSummary().newMarketsPaper; return AGGRO_PAPER_COINS.length ? `🥈 <b>Metals paper (no orders)</b>: ${nm.setupsSeen} setups │ ${nm.all.closed ? `${nm.all.totalR}R over ${nm.all.closed} closed (${nm.all.winRatePct}% win)` : "0 closed yet"}\n` : ""; })()}${(() => { const ps = paperSummary(); return `🧪 <b>Paper test (wait for confirmation)</b>: ${ps.setupsSeen} setups │ live rule ${ps.base.closed ? `${ps.base.totalR}R over ${ps.base.closed}` : "0 closed"} vs wait-to-confirm ${ps.e1b.closed ? `${ps.e1b.totalR}R over ${ps.e1b.closed}` : "0 closed"}`; })()}

${(a.open || []).length || held.length ? "" : "Quiet = no setup passed the rules yet. Not broken, just waiting."}`.trim();
}
async function dailyCheckin(force = false) {
  try {
    const { day, hour } = melNow();
    let st = {}; try { st = JSON.parse(fs.readFileSync(CHECKIN_FILE, "utf8")); } catch {}
    if (!force && (hour !== 9 || st.day === day)) return;
    await sendTelegram(await buildCheckin());
    fs.writeFileSync(CHECKIN_FILE, JSON.stringify({ day, at: new Date().toISOString() }));
  } catch (e) { console.error("daily check-in failed (non-fatal):", e.message); }
}
setInterval(() => dailyCheckin(), 10 * 60 * 1000);
setTimeout(() => { if (!fs.existsSync(CHECKIN_FILE)) dailyCheckin(true); }, 8 * 60 * 1000);   // first one right after install

setInterval(() => stopWatchdog().catch(e => console.error("stopWatchdog failed (non-fatal):", e.message)), 5 * 60 * 1000);   // v26.9: every 5 min (was 15)
setTimeout(() => stopWatchdog().catch(() => {}), 90 * 1000);
