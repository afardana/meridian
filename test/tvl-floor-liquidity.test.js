process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

// Liquidity gate on the TVL exit (tvl-floor-liquidity.js, 2026-11-29, operator: "This is
// unacceptable. Please make the ultimate solution to prevent this from happening again.").
// Fortnite2-SOL 3gXtmFW3 was closed at the low of a dump: the pool's USD TVL fell under $10K because
// the token it holds fell — no evidence LPs left. The TVL exit may now close only when the pool's
// liquidity has left, measured as its reserves valued at a FIXED reference price (C = Y + X × P0),
// which trading can only raise. The gate can only REMOVE closes.

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const L = await import("../tvl-floor-liquidity.js");
const {
  tvlFloorLiquidityConfig, isValidTvlLiquidityValue, ownAmountsFromRow, chainReserves, otherLiquidityAt,
  buildTvlLiquidityRef, evaluateTvlFloorLiquidity, sanitizeLiquidityState, advanceTvlFloorLiquidity,
  tvlFloorLiquidityGate, liquidityWithdrawnText, combineTvlExitEvidence, liquidityHeldBackText,
  liquidityHeldBackAlertText, TVL_LIQUIDITY_DEFAULTS, TVL_LIQUIDITY_REFS_PER_CYCLE,
} = L;
const F = await import("../tvl-floor-exit.js");
const { tvlFloorExitConfig, advanceTvlFloorStreak, crossCheckTvlFloor, buildTvlFloorExit, binPriceWhole, parsedTokenAmount, onChainTvlUsd } = F;
const Dmod = await import("../tvl-floor-distress.js");
const { tvlFloorDistressConfig, evaluateTvlFloorDistress, advanceTvlFloorDistress, tvlFloorDistressGate, distressEvidenceText, distressPnlFromReading, distressRefBin } = Dmod;
const { holdOverrideActive } = await import("../hold-override.js");
const { holdThinLimitReading } = await import("../hold-thin-limit.js");
const { sanitizeTelegramHTML } = await import("../telegram.js");

const MIN = 60_000;

// ── A DLMM-like bin pool ──────────────────────────────────────────────────────────────
// Bin i holds x_i base and y_i quote; its price p_i = (1+s)^i × scale (quote per base, whole
// units). Bins under the active one hold quote only, bins over it base only; the active bin a mix.
// Trading moves the active bin; crossing a bin converts all of it at its own price (constant sum),
// the fee (a fraction of the input) stays in the bin. Every operation is linear in the liquidity,
// so a pool scaled by k stays exactly k × the original under the same operations.
class BinPool {
  constructor({ s = 0.01, scale = 1, active = 0, fee = 0 } = {}) { this.s = s; this.scale = scale; this.active = active; this.fee = fee; this.bins = new Map(); }
  price(i) { return Math.pow(1 + this.s, i) * this.scale; }
  bin(i) { if (!this.bins.has(i)) this.bins.set(i, { x: 0, y: 0 }); return this.bins.get(i); }
  /** quote-unit liquidity L per bin over [lo, hi] (the active bin half/half) */
  deposit(lo, hi, perBin) {
    for (let i = lo; i <= hi; i++) {
      const b = this.bin(i), p = this.price(i);
      if (i < this.active) b.y += perBin;
      else if (i > this.active) b.x += perBin / p;
      else { b.y += perBin / 2; b.x += perBin / 2 / p; }
    }
  }
  scaleAll(k) { for (const b of this.bins.values()) { b.x *= k; b.y *= k; } }
  /** Move the price to bin `target`, leaving fraction `phi` (0..1) of that bin's value in quote. */
  moveTo(target, phi = 0.5) {
    while (this.active > target) { // selling base: the active bin's quote is used up
      const b = this.bin(this.active), p = this.price(this.active);
      b.x += (b.y / p) * (1 + this.fee); b.y = 0; this.active--;
    }
    while (this.active < target) { // buying base: the active bin's base is used up
      const b = this.bin(this.active), p = this.price(this.active);
      b.y += b.x * p * (1 + this.fee); b.x = 0; this.active++;
    }
    const b = this.bin(this.active), p = this.price(this.active);
    const Lb = b.y + b.x * p;
    const ny = phi * Lb, nx = ((1 - phi) * Lb) / p;
    if (ny > b.y) b.y = ny + (ny - b.y) * this.fee; else b.y = ny;       // quote came in → fee in quote
    if (nx > b.x) b.x = nx + (nx - b.x) * this.fee; else b.x = nx;       // base came in → fee in base
  }
  reserves() { let x = 0, y = 0; for (const b of this.bins.values()) { x += b.x; y += b.y; } return { x, y }; }
  valueAt(P) { const r = this.reserves(); return r.y + r.x * P; }
}
function rng(seed) { let x = seed >>> 0; return () => { x = (x * 1664525 + 1013904223) >>> 0; return x / 2 ** 32; }; }
const pick = (r, xs) => xs[Math.floor(r() * xs.length)];
/** a random walk of the active bin from `start` down by `depth` bins and back, with partial fills */
function walk(r, start, depth, steps) {
  const out = [];
  for (let k = 0; k < steps; k++) {
    const t = k / (steps - 1);
    const center = start - Math.round(depth * Math.sin(Math.PI * t)); // down then back up
    out.push({ target: center + Math.round((r() - 0.5) * 8), phi: r() });
  }
  return out;
}
const chainOf = (pool, extra = {}) => { const { x, y } = pool.reserves(); return { ok: true, tvl_usd: 1, x, y, price: pool.price(pool.active), active_bin: pool.active, bin_step: pool.s * 1e4, ...extra }; };
const noOwn = { liq_x_amount: 0, liq_y_amount: 0, fee_x_amount_raw: 0, fee_y_amount_raw: 0 };

// ── The theorem ───────────────────────────────────────────────────────────────────────
test("theorem: with no LP exit, trading (and fees) never lowers C = Y + X × P0 under C0", () => {
  let checked = 0;
  for (let seed = 1; seed <= 40; seed++) {
    const r = rng(seed);
    const s = pick(r, [0.0025, 0.008, 0.01, 0.02]);
    const pool = new BinPool({ s, scale: pick(r, [1, 1e-3, 4.7e-6]), active: Math.round((r() - 0.5) * 400), fee: r() < 0.5 ? 0 : r() * 0.05 });
    // liquidity spread over ≥ 60 bins (several LPs, different ranges / weights)
    for (let lp = 0; lp < 4; lp++) {
      const lo = pool.active - 40 - Math.floor(r() * 80), hi = pool.active + 20 + Math.floor(r() * 80);
      pool.deposit(lo, hi, 0.1 + r() * 3);
    }
    pool.moveTo(pool.active, r()); // the active bin at an arbitrary mix
    const P0 = pool.price(pool.active), C0 = pool.valueAt(P0);
    const depth = Math.ceil(Math.log(1 / 0.3) / Math.log(1 + s)); // the price falls 70 % and comes back
    for (const op of walk(r, pool.active, depth, 120)) {
      pool.moveTo(op.target, op.phi);
      const C = pool.valueAt(P0);
      assert.ok(C >= C0 * (1 - 1e-9), `seed ${seed}: C ${C} < C0 ${C0} at bin ${pool.active}`);
      checked++;
    }
  }
  assert.ok(checked >= 4000);
});

test("theorem: an LP withdrawing a fraction f of every bin lowers C to (1 − f) × what it would have been", () => {
  for (let seed = 1; seed <= 20; seed++) {
    const r = rng(1000 + seed);
    const mkPool = () => { const p = new BinPool({ s: 0.01, active: 0, fee: 0.02 }); p.deposit(-60, 60, 1); p.deposit(-20, 5, 2); return p; };
    const A = mkPool(), B = mkPool();
    const P0 = A.price(0), C0 = A.valueAt(P0);
    const ops = walk(r, 0, 70, 80);
    const k = Math.floor(r() * ops.length), f = 0.2 + r() * 0.7;
    ops.forEach((op, i) => {
      if (i === k) B.scaleAll(1 - f);
      A.moveTo(op.target, op.phi); B.moveTo(op.target, op.phi);
      if (i >= k) assert.ok(Math.abs(B.valueAt(P0) - (1 - f) * A.valueAt(P0)) <= 1e-9 * A.valueAt(P0), `seed ${seed} step ${i}`);
    });
    // through the module: the same ratio
    const ref = buildTvlLiquidityRef({ chain: chainOf(mkPool()), row: noOwn }).ref;
    assert.ok(Math.abs(ref.liquidity - C0) < 1e-9 * C0);
    const v = evaluateTvlFloorLiquidity({ ref, chain: chainOf(B), row: noOwn });
    assert.ok(Math.abs(v.ratio - B.valueAt(P0) / C0) < 1e-12);
  }
});

test("theorem: a pure dump of −60 % (and its bounce) never reads `left` at any threshold in range", () => {
  for (let seed = 1; seed <= 20; seed++) {
    const r = rng(2000 + seed);
    const pool = new BinPool({ s: pick(r, [0.008, 0.01, 0.02]), active: 0, fee: r() * 0.03 });
    pool.deposit(-150, 80, 1); pool.deposit(-30, 30, 4);
    const ref = buildTvlLiquidityRef({ chain: chainOf(pool), row: noOwn }).ref;
    const depth = Math.ceil(Math.log(1 / 0.4) / Math.log(1 + pool.s));
    for (const op of walk(r, 0, depth, 60)) {
      pool.moveTo(op.target, op.phi);
      for (const leftPct of [10, 25, 50, 75, 90]) {
        const v = evaluateTvlFloorLiquidity({ ref, chain: chainOf(pool), row: noOwn }, { leftPct });
        assert.equal(v.verdict, "stayed", `seed ${seed} leftPct ${leftPct} ratio ${v.ratio}`);
        assert.ok(v.ratio >= 1 - 1e-9);
      }
    }
  }
});

test("theorem: the position's own top-ups and withdrawals do not move the other-liquidity ratio", () => {
  const r = rng(77);
  const other = new BinPool({ s: 0.01, active: -539, fee: 0.01 }), own = new BinPool({ s: 0.01, active: -539, fee: 0.01 });
  other.deposit(-620, -470, 0.6);
  own.deposit(-574, -505, 0.026);
  const total = () => { const a = other.reserves(), b = own.reserves(); return { ok: true, tvl_usd: 1, x: a.x + b.x, y: a.y + b.y, price: other.price(other.active), active_bin: other.active, bin_step: 100 }; };
  const ownRow = () => { const b = own.reserves(); return { liq_x_amount: b.x, liq_y_amount: b.y, fee_x_amount_raw: 0, fee_y_amount_raw: 0 }; };
  const ref = buildTvlLiquidityRef({ chain: total(), row: ownRow() }).ref;
  const P0 = other.price(-539);
  assert.ok(Math.abs(ref.liquidity - other.valueAt(P0)) < 1e-9 * ref.liquidity, "the reference holds other LPs only");
  for (const op of walk(r, -539, 60, 50)) {
    other.moveTo(op.target, op.phi); own.moveTo(op.target, op.phi);
    const before = evaluateTvlFloorLiquidity({ ref, chain: total(), row: ownRow() }).ratio;
    if (r() < 0.3) own.deposit(own.active - 20, own.active + 20, 0.05);  // top-up
    if (r() < 0.3) own.scaleAll(0.3);                                       // partial withdrawal
    const after = evaluateTvlFloorLiquidity({ ref, chain: total(), row: ownRow() }).ratio;
    assert.ok(Math.abs(after - before) < 1e-9, `own flow moved the ratio ${before} → ${after}`);
    assert.ok(Math.abs(after - other.valueAt(P0) / ref.liquidity) < 1e-9);
  }
  // own unclaimed fees sit in the reserves too: counted as own, so a claim does not read as LPs leaving
  const fees = { ...ownRow(), fee_x_amount_raw: 3, fee_y_amount_raw: 0.2 };
  const withFees = { ...total(), x: total().x + 3, y: total().y + 0.2 };
  assert.ok(Math.abs(evaluateTvlFloorLiquidity({ ref, chain: withFees, row: fees }).ratio - evaluateTvlFloorLiquidity({ ref, chain: total(), row: ownRow() }).ratio) < 1e-9);
});

// ── Pure pieces ───────────────────────────────────────────────────────────────────────
test("config: mode absent / unknown → enforce; leftPct 10 … 90, invalid → 50 with one warning", () => {
  assert.deepEqual(tvlFloorLiquidityConfig({}), { mode: "enforce", leftPct: 50 });
  for (const m of ["off", "shadow", "enforce"]) assert.equal(tvlFloorLiquidityConfig({ tvlFloorExitLiquidityMode: m }).mode, m);
  for (const m of ["bogus", "OFF", "", " off", 0, true, null]) assert.equal(tvlFloorLiquidityConfig({ tvlFloorExitLiquidityMode: m }).mode, "enforce", String(m));
  const w = [];
  for (const [raw, want] of [[10, 10], [90, 90], ["35", 35], [9.99, 50], [90.5, 50], ["x", 50], [null, 50], [NaN, 50], [-50, 50]]) {
    assert.equal(tvlFloorLiquidityConfig({ tvlFloorExitLiquidityLeftPct: raw }, { warn: (m) => w.push(m) }).leftPct, want, String(raw));
  }
  assert.equal(w.length, 5); // null and NaN print alike ("null"): one warning for both
  assert.match(w[0], /tvlFloorExitLiquidityLeftPct 9\.99 is invalid \(10 … 90 expected\) — using the default 50/);
  tvlFloorLiquidityConfig({ tvlFloorExitLiquidityLeftPct: 9.99 }, { warn: (m) => w.push(m) });
  assert.equal(w.length, 5, "once per process per value");
  for (const [k, v, ok] of [["tvlFloorExitLiquidityMode", "shadow", true], ["tvlFloorExitLiquidityMode", "Shadow", false], ["tvlFloorExitLiquidityLeftPct", 10, true],
    ["tvlFloorExitLiquidityLeftPct", "90", true], ["tvlFloorExitLiquidityLeftPct", 9, false], ["tvlFloorExitLiquidityLeftPct", 91, false], ["tvlFloorExitLiquidityLeftPct", "", false], ["nope", 1, false]]) {
    assert.equal(isValidTvlLiquidityValue(k, v), ok, `${k}=${v}`);
  }
});

test("config.js load / hot reload with the same reader; update_config validates", async () => {
  const { config, reloadScreeningThresholds } = await import("../config.js");
  assert.equal(config.management.tvlFloorExitLiquidityMode, "enforce");
  assert.equal(config.management.tvlFloorExitLiquidityLeftPct, 50);
  const saved = { ...config.management };
  reloadScreeningThresholds({ tvlFloorExitLiquidityMode: "shadow", tvlFloorExitLiquidityLeftPct: 95 });
  assert.equal(config.management.tvlFloorExitLiquidityMode, "shadow");
  assert.equal(config.management.tvlFloorExitLiquidityLeftPct, 50); // invalid → default
  reloadScreeningThresholds({ tvlFloorExitLiquidityMode: "nonsense", tvlFloorExitLiquidityLeftPct: 60 });
  assert.equal(config.management.tvlFloorExitLiquidityMode, "enforce");
  assert.equal(config.management.tvlFloorExitLiquidityLeftPct, 60);
  Object.assign(config.management, saved);
  const { executeTool } = await import("../tools/executor.js");
  const bad = await executeTool("update_config", { changes: { tvlFloorExitLiquidityMode: "ENFORCE", tvlFloorExitLiquidityLeftPct: 5 }, reason: "test" });
  assert.deepEqual([...(bad.unknown || [])].sort(), ["tvlFloorExitLiquidityLeftPct", "tvlFloorExitLiquidityMode"]);
  assert.equal(config.management.tvlFloorExitLiquidityMode, saved.tvlFloorExitLiquidityMode);
  const good = await executeTool("update_config", { changes: { tvlFloorExitLiquidityMode: "shadow", tvlFloorExitLiquidityLeftPct: "65" }, reason: "test" });
  assert.equal(good.success, true, JSON.stringify(good));
  assert.equal(config.management.tvlFloorExitLiquidityMode, "shadow");
  assert.equal(config.management.tvlFloorExitLiquidityLeftPct, 65);
  await executeTool("update_config", { changes: { tvlFloorExitLiquidityMode: "enforce", tvlFloorExitLiquidityLeftPct: 50 }, reason: "test" });
  assert.equal(config.management.tvlFloorExitLiquidityMode, "enforce");
});

test("own amounts: liquidity + fees from the scan row, never guessed", () => {
  assert.deepEqual(ownAmountsFromRow({ liq_x_amount: 10, liq_y_amount: 1, fee_x_amount_raw: 0.5, fee_y_amount_raw: 0.01, fee_x_amount: 0.4 }), { ok: true, x: 10.5, y: 1.01 });
  assert.deepEqual(ownAmountsFromRow({ liq_x_amount: 10, liq_y_amount: 1, fee_x_amount: 0.4, fee_y_amount: 0 }), { ok: true, x: 10.4, y: 1 });
  for (const bad of [{}, { liq_x_amount: 1 }, { liq_x_amount: 1, liq_y_amount: 1 }, { liq_x_amount: "1", liq_y_amount: 1, fee_x_amount: 0, fee_y_amount: 0 },
    { liq_x_amount: NaN, liq_y_amount: 1, fee_x_amount: 0, fee_y_amount: 0 }, { liq_x_amount: -1, liq_y_amount: 1, fee_x_amount: 0, fee_y_amount: 0 }, null]) {
    assert.equal(ownAmountsFromRow(bad).ok, false, JSON.stringify(bad));
  }
  assert.equal(chainReserves({ ok: false, reason: "rpc" }).ok, false);
  assert.equal(chainReserves({ ok: true, tvl_usd: 8000 }).ok, false, "a cross-check-only answer has no reserves");
  assert.equal(otherLiquidityAt(2, { x: 1, y: 1 }, { x: 5, y: 5 }), 0, "never below 0");
  assert.equal(otherLiquidityAt(0, { x: 1, y: 1 }, { x: 0, y: 0 }), null);
});

test("on-chain reader helpers: whole-unit bin price, jsonParsed token amount", () => {
  assert.ok(Math.abs(binPriceWhole(-539, 100, 6, 9) - 1.01 ** -539 * 1e-3) < 1e-18);
  assert.equal(binPriceWhole(10, 0, 9, 9), null);
  assert.equal(binPriceWhole(null, 100, 9, 9), null);
  const acct = (amount, decimals) => ({ data: { program: "spl-token-2022", parsed: { type: "account", info: { tokenAmount: { amount, decimals, uiAmount: 0 } } } } });
  assert.deepEqual(parsedTokenAmount(acct("123456789", 6)), { ui: 123.456789, decimals: 6, amount: "123456789" });
  for (const bad of [null, {}, { data: Buffer.from([1]) }, acct("1.5", 6), acct("12", -1), acct(12, 6)]) assert.equal(parsedTokenAmount(bad), null);
  // same valuation as before the reader change
  assert.ok(Math.abs(onChainTvlUsd({ xUi: 1000, yUi: 2, activeId: -539, binStep: 100, decX: 6, decY: 9, solUsd: 130 }) - (1000 * 1.01 ** -539 * 1e-3 + 2) * 130) < 1e-9);
  const dlmm = fs.readFileSync(new URL("../tools/dlmm.js", import.meta.url), "utf8");
  assert.match(dlmm, /c\.getMultipleParsedAccounts\(\[pool\.lbPair\.reserveX, pool\.lbPair\.reserveY\], \{ commitment: "confirmed" \}\)/, "both reserves in one call (one slot)");
  assert.match(dlmm, /price: binPriceWhole\(activeId, binStep, ax\.decimals, ay\.decimals\), bin_step: binStep,/);
});

test("reference: degenerate / unreadable → unknown; verdict and ratio", () => {
  const pool = new BinPool({ active: 0 }); pool.deposit(-30, 30, 1);
  const b = buildTvlLiquidityRef({ chain: chainOf(pool), row: noOwn, poolTvlUsd: 11844, nowMs: Date.parse("2026-11-29T00:30:00Z") });
  assert.equal(b.ok, true);
  assert.deepEqual(Object.keys(b.ref).sort(), ["active_bin", "at", "bin_step", "confirmed", "degenerate", "liquidity", "own_x", "own_y", "pool_tvl_usd", "price", "reserve_x", "reserve_y", "retakes", "source"].sort());
  assert.deepEqual([b.ref.confirmed, b.ref.retakes], [false, 0]);
  assert.equal(b.ref.source, "first_cycle");
  assert.equal(b.ref.degenerate, false);
  assert.equal(buildTvlLiquidityRef({ chain: { ok: false, reason: "slow: > 5 s" }, row: noOwn }).ok, false);
  assert.equal(buildTvlLiquidityRef({ chain: chainOf(pool), row: {} }).ok, false);
  assert.equal(buildTvlLiquidityRef({ chain: { ...chainOf(pool), price: null }, row: noOwn }).ok, false);
  // the pool is essentially this position
  const own = pool.reserves();
  const d = buildTvlLiquidityRef({ chain: chainOf(pool), row: { liq_x_amount: own.x, liq_y_amount: own.y - 0.01, fee_x_amount: 0, fee_y_amount: 0 } });
  assert.equal(d.ref.degenerate, true);
  assert.equal(evaluateTvlFloorLiquidity({ ref: d.ref, chain: chainOf(pool), row: noOwn }).verdict, "unknown");
  for (const [ref, chain, row, why] of [[null, chainOf(pool), noOwn, /no liquidity reference/], [{ price: "x" }, chainOf(pool), noOwn, /unreadable/],
    [b.ref, { ok: false, reason: "slow: > 5 s" }, noOwn, /on-chain read unavailable \(slow: > 5 s\)/], [b.ref, chainOf(pool), {}, /token amounts/]]) {
    const v = evaluateTvlFloorLiquidity({ ref, chain, row });
    assert.equal(v.verdict, "unknown"); assert.equal(v.ratio, null); assert.match(v.reason, why);
  }
  const half = new BinPool({ active: 0 }); half.deposit(-30, 30, 1); half.scaleAll(0.5);
  const v = evaluateTvlFloorLiquidity({ ref: b.ref, chain: chainOf(half), row: noOwn });
  assert.equal(v.verdict, "left"); assert.ok(Math.abs(v.ratio - 0.5) < 1e-12); assert.ok(Math.abs(v.withdrawn_pct - 50) < 1e-9);
  assert.equal(evaluateTvlFloorLiquidity({ ref: b.ref, chain: chainOf(half), row: noOwn }, { leftPct: 60 }).verdict, "stayed");
});

test("streak and gate: left +1 (merge < 60 s, gap > 30 min restarts), stayed → 0, unknown neither; corrupt state = none", () => {
  const t0 = Date.parse("2026-11-29T02:00:00Z");
  const left = { verdict: "left", ratio: 0.4, withdrawn_pct: 60 }, stayed = { verdict: "stayed", ratio: 0.9, withdrawn_pct: 10 }, unk = { verdict: "unknown", ratio: null, reason: "rpc" };
  let s = advanceTvlFloorLiquidity(null, left, "started", t0, 1);
  assert.equal(s.count, 1);
  assert.equal(tvlFloorLiquidityGate(s, t0, 1).ok, false, "one reading is not enough");
  s = advanceTvlFloorLiquidity(s, left, "merged", t0 + 30_000, 1);
  assert.equal(s.count, 1, "< 60 s apart: one reading");
  assert.equal(tvlFloorLiquidityGate(s, t0 + 30_000, 1).ok, false);
  s = advanceTvlFloorLiquidity(s, left, "counted", t0 + 3 * MIN, 2);
  assert.equal(s.count, 2);
  assert.equal(tvlFloorLiquidityGate(s, t0 + 3 * MIN, 2).ok, true);
  assert.equal(tvlFloorLiquidityGate(s, t0 + 4 * MIN, 2).ok, false, "the current reading must be this one");
  const u = advanceTvlFloorLiquidity(s, unk, "counted", t0 + 6 * MIN, 3);
  assert.equal(u.count, 2, "unknown neither counts nor resets");
  assert.equal(tvlFloorLiquidityGate(u, t0 + 6 * MIN, 3).ok, false, "…and cannot satisfy the gate");
  assert.equal(u.last.reason, "rpc");
  const st = advanceTvlFloorLiquidity(u, stayed, "counted", t0 + 9 * MIN, 4);
  assert.equal(st.count, 0);
  assert.equal(st.min_ratio, 0.4);
  assert.equal(st.last_ratio, 0.9);
  // gap > 30 min restarts
  let g = advanceTvlFloorLiquidity(null, left, "started", t0, 1);
  g = advanceTvlFloorLiquidity(g, left, "counted", t0 + 31 * MIN, 2);
  assert.equal(g.count, 1);
  // a fresh TVL streak starts the liquidity streak over
  assert.equal(advanceTvlFloorLiquidity({ count: 5, first_at: new Date(t0).toISOString(), last_at: new Date(t0).toISOString() }, left, "restarted", t0 + MIN, 1).count, 1);
  // an event that is not a usable reading changes nothing
  assert.equal(advanceTvlFloorLiquidity(s, left, "ignored", t0 + 10 * MIN, 2), s);
  // corrupt state counts as none — a huge count can never satisfy the gate
  const nowIso = new Date(t0).toISOString();
  for (const bad of [{ count: 1e9, first_at: new Date(t0 - 60 * MIN).toISOString(), last_at: nowIso, last: { at: nowIso, verdict: "left", ratio: 0.1 } },
    { count: 2, first_at: nowIso, last_at: nowIso, last: { at: nowIso, verdict: "left", ratio: 0.1 } },     // two readings, no span
    { count: -3 }, { count: 2.5 }, "garbage", [], 0, null, { count: 2, first_at: "x", last_at: "y", last: { at: nowIso, verdict: "left", ratio: 0.1 } }]) {
    assert.equal(tvlFloorLiquidityGate(bad, t0, 3).ok, false, JSON.stringify(bad));
  }
  assert.equal(sanitizeLiquidityState({ count: 4, first_at: nowIso, last_at: nowIso }, 3), null, "count above the TVL streak's");
  assert.equal(advanceTvlFloorLiquidity({ count: 1e9, first_at: nowIso, last_at: nowIso }, left, "counted", t0 + 3 * MIN, 2).count, 1, "a corrupt prev restarts");
});

test("texts: reason clause, combined evidence, held-back line and Telegram text; no legacy-scan words", () => {
  const cur = { verdict: "left", ratio: 0.38, withdrawn_pct: 62 };
  assert.equal(liquidityWithdrawnText(cur), "62% of the pool's liquidity withdrawn since entry");
  assert.equal(liquidityWithdrawnText(cur, "29 Nov 07:12 WIB"), "62% of the pool's liquidity withdrawn since 29 Nov 07:12 WIB");
  assert.equal(liquidityWithdrawnText({ verdict: "unknown" }), "");
  const dist = "with heavy selling (1h turnover 6.1× pool TVL, price 52% under entry) and the position at -34.0% (limit -20%)";
  assert.equal(combineTvlExitEvidence(dist, liquidityWithdrawnText(cur)), `${dist} and 62% of the pool's liquidity withdrawn since entry`);
  assert.equal(combineTvlExitEvidence("", liquidityWithdrawnText(cur)), "with 62% of the pool's liquidity withdrawn since entry");
  assert.equal(combineTvlExitEvidence(dist, ""), dist);
  assert.equal(combineTvlExitEvidence("", ""), "");
  const streak = { count: 3, last_tvl_usd: 8424, first_at: "2026-11-29T02:03:02Z", last_at: "2026-11-29T02:09:02Z" };
  const cfg = tvlFloorExitConfig({});
  for (const d of ["", dist, "with the price 40% under entry (limit 30%, no usable PnL)"]) {
    for (const l of ["", liquidityWithdrawnText(cur), liquidityWithdrawnText({ withdrawn_pct: 99.6 }, "29 Nov 07:12 WIB")]) {
      for (const held of [true, false]) {
        const reason = buildTvlFloorExit({ streak, chainTvlUsd: 8580, cfg, held, evidence: combineTvlExitEvidence(d, l) }).reason;
        assert.match(reason, /^TVL exit: pool TVL \$8,424 under the \$10,000 minimum for 3 readings in 6m \(on-chain reserves \$8,580\)/);
        assert.equal(/oor|below|above|floor|volume|out of range|yield|stop loss|[<>&]/i.test(reason), false, reason);
      }
    }
  }
  assert.equal(buildTvlFloorExit({ streak, chainTvlUsd: 8580, cfg, held: true, evidence: combineTvlExitEvidence(dist, liquidityWithdrawnText(cur)) }).reason,
    "TVL exit: pool TVL $8,424 under the $10,000 minimum for 3 readings in 6m (on-chain reserves $8,580), with heavy selling (1h turnover 6.1× pool TVL, price 52% under entry) and the position at -34.0% (limit -20%) and 62% of the pool's liquidity withdrawn since entry — hard exit (overrides HOLD)");
  const g = (last, count = 1, isLeft = false) => ({ current: last, count, current_is_left: isLeft });
  assert.equal(liquidityHeldBackText(g({ verdict: "stayed", ratio: 1.31 })), "less than 50% of the entry liquidity is shown to have been withdrawn (131% of the entry liquidity still there at the entry price) (closes when ≤ 50% on 2 readings)");
  assert.equal(liquidityHeldBackText(g({ verdict: "unknown", reason: "no liquidity reference yet" })), "liquidity reading unavailable (no liquidity reference yet) (closes when ≤ 50% on 2 readings)");
  assert.match(liquidityHeldBackText(g({ verdict: "left", ratio: 0.4 }, 1, true)), /^a withdrawal of at least 50% of the entry liquidity shown on 1\/2 readings so far \(40% /);
  for (const gate of [g({ verdict: "stayed", ratio: 1.31 }), g({ verdict: "unknown", reason: "on-chain read unavailable (<b>x</b>)" }), g({ verdict: "left", ratio: 0.4 }, 1, true)]) {
    const html = liquidityHeldBackAlertText({ pairHtml: "🧑 Fortnite2-SOL", poolTvlUsd: 8424, chainTvlUsd: 8580, floorUsd: 10000, gate, distressShown: true });
    assert.equal(sanitizeTelegramHTML(html), html, html);
    assert.match(html, /^ℹ️ <b>Pool under the TVL minimum — not closing/);
    assert.match(html, /🧑 Fortnite2-SOL: pool TVL \$8,424 \(on-chain \$8,580\) is under the \$10,000 minimum and the pool shows distress/);
    assert.match(html, /tvlFloorExitLiquidityMode=off restores the rule without this check/);
  }
  assert.match(liquidityHeldBackAlertText({ pairHtml: "P", poolTvlUsd: 1, chainTvlUsd: 1, floorUsd: 10000, gate: g({ verdict: "stayed", ratio: 1.31 }) }),
    /not closing: no liquidity withdrawal shown<\/b>\nP: pool TVL \$1 \(on-chain \$1\) is under the \$10,000 minimum, but less than 50% of its liquidity at entry is shown to have been withdrawn \(131% still there, valued at the entry price\)\./);
  for (const gate of [g({ verdict: "stayed", ratio: 1.31 }), g({ verdict: "left", ratio: 0.4 }, 1, true), g({ verdict: "unknown", reason: "x" })]) {
    const t = liquidityHeldBackAlertText({ pairHtml: "P", poolTvlUsd: 1, chainTvlUsd: 1, floorUsd: 10000, gate }) + liquidityHeldBackText(gate);
    assert.doesNotMatch(t, /because the price fell|not because LPs left|has not left/, "never claims why the TVL fell");
  }
});

// ── End to end through checkTvlFloorExit (state, injected chain reader, simulated clock) ──
const S = await import("../state.js");
await S.ensureStateInitialized();
const I = await import("../index.js");
const { config } = await import("../config.js");
let seq = 0;
const pos = (a) => S.getTrackedPosition(a);
function withMgmt(patch, fn) {
  const keys = ["tvlFloorExitMode", "tvlFloorExitDistressMode", "tvlFloorExitLiquidityMode", "tvlFloorExitLiquidityLeftPct", "tvlFloorExitLossPct", ...Object.keys(patch)];
  const saved = {}, savedTf = config.screening.timeframe;
  for (const k of keys) saved[k] = config.management[k];
  Object.assign(config.management, patch);
  config.screening.timeframe = "1h";
  return Promise.resolve().then(fn).finally(() => { Object.assign(config.management, saved); config.screening.timeframe = savedTf; });
}
async function captureLogs(fn) {
  const lines = [], orig = console.error;
  console.error = (...a) => { lines.push(a.join(" ")); };
  try { await fn(); } finally { console.error = orig; }
  return lines;
}

// Fortnite2-SOL 3gXtmFW3 (operator, HOLD, ◎1.79, bin step 100, entry bin −539, range −574..−505,
// pool TVL at entry $11,844). Pump-style decimals (6 / 9): whole-unit price = 1.01^bin × 1e-3.
// Other LPs spread over −590..−490 (a 101-bin band around entry); the position two-sided over its
// range. SOL $130. (How wider bands hide a withdrawal after a dump: the "masking" test below.)
const SOL_USD = 130;
function fortnitePools({ withdrawn = 0 } = {}) {
  const other = new BinPool({ s: 0.01, scale: 1e-3, active: -539 }), own = new BinPool({ s: 0.01, scale: 1e-3, active: -539 });
  other.deposit(-590, -490, (11_844 / SOL_USD - 1.79) / 101);
  own.deposit(-574, -505, 1.79 / 70);
  return { other, own, withdrawn };
}
const fortChain = (P, tvlUsd) => {
  const a = P.other.reserves(), b = P.own.reserves();
  return { ok: true, tvl_usd: tvlUsd, x: a.x + b.x, y: a.y + b.y, price: P.other.price(P.other.active), active_bin: P.other.active, bin_step: 100, sol_usd: SOL_USD };
};
const fortRow = (a, P, { tvl, pnl, bin }) => {
  const b = P.own.reserves();
  return {
    position: a, pool: pos(a).pool, pair: pos(a).pool_name, pnl_pct: pnl, active_bin: bin, bin_step: 100,
    liq_x_amount: b.x, liq_y_amount: b.y, fee_x_amount_raw: 0, fee_y_amount_raw: 0,
    tvl_floor_reading: { ok: true, tvl_usd: tvl }, tvl_floor_volume_usd: 6.1 * tvl,
  };
};
const FORT = [ // WIB 09:03 / 09:06 / 09:09 (02:03Z …): pool readings, bin, PnL
  { at: "2026-11-29T02:03:02Z", tvl: 9853, bin: -599, pnl: -27.5 },
  { at: "2026-11-29T02:06:02Z", tvl: 8962, bin: -594, pnl: -30.1 },
  { at: "2026-11-29T02:09:02Z", tvl: 8424, bin: -611, pnl: -34.0, chainTvl: 8580 },
];
function mkFort(tag) {
  const addr = `TEST_TVL_LIQ_${tag}_${Date.now()}_${seq++}`;
  S.trackPosition({ position: addr, pool: "POOL_TL_" + tag, pool_name: "Fortnite2-SOL", amount_sol: 1.79, strategy: "spot", active_bin: -539, bin_step: 100 });
  const p = S.getTrackedPosition(addr);
  p.adopted = true; p.adopted_at = "2026-11-29T00:30:00Z"; // operator position
  S.setPositionHold(addr, true);
  return addr;
}

test("e2e Fortnite2 replay: no LP exit → held back on every reading; one log line, one alert latch, no stamp", () => withMgmt({ tvlFloorExitMode: "enforce", tvlFloorExitDistressMode: "enforce", tvlFloorExitLiquidityMode: "enforce", tvlFloorExitLossPct: -20 }, async () => {
  const cfg = tvlFloorExitConfig(config.management);
  const a = mkFort("HELD");
  const P = fortnitePools();
  // the reference at entry (first management cycle after adoption)
  const refRow = fortRow(a, P, { tvl: 11_844, pnl: 0, bin: -539 });
  const [res] = I.startTvlLiquidityRefCaptures([refRow], { chainTvl: async () => fortChain(P, 11_844), nowMs: Date.parse("2026-11-29T00:33:00Z") });
  assert.deepEqual(await res, { ok: true, kind: "new" });
  const ref = pos(a).tvl_floor_liquidity_ref;
  assert.equal(ref.active_bin, -539);
  assert.ok(Math.abs(ref.liquidity - P.other.valueAt(P.other.price(-539))) < 1e-9 * ref.liquidity);
  assert.equal(ref.pool_tvl_usd, 11_844);
  let exits = [];
  const logs = await captureLogs(async () => {
    for (const r of FORT) {
      P.other.moveTo(r.bin, 0.3); P.own.moveTo(r.bin, 0.3);
      exits.push(await I.checkTvlFloorExit(fortRow(a, P, r), cfg, true, { chainTvl: async () => fortChain(P, r.chainTvl ?? r.tvl - 100), nowMs: Date.parse(r.at) }));
    }
    // two more readings while the price keeps sliding: still held back, no second line
    for (const [k, bin] of [[12, -620], [15, -615]]) {
      P.other.moveTo(bin, 0.5); P.own.moveTo(bin, 0.5);
      exits.push(await I.checkTvlFloorExit(fortRow(a, P, { tvl: 8000, pnl: -38, bin }), cfg, true, { chainTvl: async () => fortChain(P, 8100), nowMs: Date.parse("2026-11-29T02:00:02Z") + k * MIN }));
    }
  });
  assert.deepEqual(exits, [null, null, null, null, null]);
  const p = pos(a);
  assert.equal(p.tvl_floor_exit.count, 5);
  assert.ok(p.tvl_floor_exit.distress.count >= 3, "the distress gate is satisfied: only the liquidity gate holds it back");
  assert.equal(tvlFloorDistressGate(p.tvl_floor_exit.distress, cfg, Date.parse("2026-11-29T02:15:02Z"), p.tvl_floor_exit.count).ok, true);
  assert.equal(p.tvl_floor_exit.liquidity.count, 0);
  assert.equal(p.tvl_floor_exit.liquidity.last.verdict, "stayed");
  assert.ok(p.tvl_floor_exit.liquidity.min_ratio > 1, `a dump raises C (min ratio ${p.tvl_floor_exit.liquidity.min_ratio})`);
  assert.equal(p.tvl_floor_exit.confirmed_at ?? null, null);
  assert.equal(p.tvl_floor_exit.liquidity.held_back, true);
  const held = logs.filter((l) => /\[TVL_FLOOR_EXIT\] Fortnite2-SOL: under the minimum .* and distress shown, but less than 50% of the entry liquidity is shown to have been withdrawn \(\d+% of the entry liquidity still there at the entry price\) \(closes when ≤ 50% on 2 readings\) — not closing \(tvlFloorExitLiquidityMode=enforce\)/.test(l));
  assert.equal(held.length, 1, logs.join("\n"));
  const rec = p.tvl_floor_liquidity;
  assert.equal(rec.held_back_count, 1);
  assert.ok(rec.alerted_at, "one Telegram alert (latched)");
  assert.ok(rec.ratio_at_first > 1);
  assert.equal(rec.pnl_pct_at_first, -34);
  assert.equal(rec.pool_tvl_at_first, 8424);
  assert.equal(rec.worst_pnl_pct, -38);
  // a stale stamp from anywhere cannot open the HOLD guards for a held-back streak
  p.tvl_floor_exit.confirmed_at = new Date().toISOString();
  assert.equal(holdOverrideActive(p, config.management, "tvl_floor"), false);
  const { executeTool } = await import("../tools/executor.js");
  assert.equal((await executeTool("close_position", { position_address: a, reason: "test", hold_override: "tvl_floor" })).blocked, true);
  p.tvl_floor_exit.confirmed_at = null;
  // the same proof with the liquidity gate off closes (the pre-change rule) — the gate removed exactly this close
  await withMgmt({ tvlFloorExitLiquidityMode: "off" }, async () => {
    const ex = await I.checkTvlFloorExit(fortRow(a, P, { tvl: 8000, pnl: -38, bin: -615 }), cfg, true, { chainTvl: async () => fortChain(P, 8100), nowMs: Date.parse("2026-11-29T02:18:02Z") });
    assert.equal(ex?.action, "TVL_FLOOR");
    assert.doesNotMatch(ex.reason, /liquidity/);
  });
  // record + reference survive the close (perf record), the streak does not
  S.recordClose(a, "test cleanup");
  assert.equal(pos(a).tvl_floor_exit, null);
  assert.ok(pos(a).tvl_floor_liquidity_ref && pos(a).tvl_floor_liquidity.held_back_count === 1);
  const { buildPerfRecord } = await import("../perf-record.js");
  const rec2 = buildPerfRecord({ source: "closed_api", tracked: pos(a), close: { close_reason: "test", minutes_held: 10 } });
  assert.equal(rec2.tvl_floor_liquidity.held_back_count, 1);
  assert.deepEqual(Object.keys(rec2.tvl_floor_liquidity_ref).sort(), ["at", "liquidity", "pool_tvl_usd", "price"]);
}));

test("e2e Fortnite2 with 60 % of the other LPs' liquidity withdrawn before the dump → closes once both gates hold", () => withMgmt({ tvlFloorExitMode: "enforce", tvlFloorExitDistressMode: "enforce", tvlFloorExitLiquidityMode: "enforce", tvlFloorExitLossPct: -20 }, async () => {
  const cfg = tvlFloorExitConfig(config.management);
  const a = mkFort("PULLED");
  const P = fortnitePools();
  await Promise.all(I.startTvlLiquidityRefCaptures([fortRow(a, P, { tvl: 11_844, pnl: 0, bin: -539 })], { chainTvl: async () => fortChain(P, 11_844), nowMs: Date.parse("2026-11-29T00:33:00Z") }));
  P.other.scaleAll(0.4); // the market makers leave
  const exits = [];
  for (const r of FORT) {
    P.other.moveTo(r.bin, 0.3); P.own.moveTo(r.bin, 0.3);
    exits.push(await I.checkTvlFloorExit(fortRow(a, P, r), cfg, true, { chainTvl: async () => fortChain(P, r.chainTvl ?? r.tvl - 100), nowMs: Date.parse(r.at) }));
  }
  assert.deepEqual(exits.slice(0, 2), [null, null]);
  const ex = exits[2];
  assert.equal(ex?.action, "TVL_FLOOR", JSON.stringify(pos(a).tvl_floor_exit?.liquidity));
  assert.equal(ex.hold_override, "tvl_floor");
  const liq = pos(a).tvl_floor_exit.liquidity;
  assert.equal(liq.count, 3);
  assert.ok(liq.last.ratio <= 0.5, `ratio ${liq.last.ratio}`);
  const w = Math.round(liq.last.withdrawn_pct);
  const price = Math.round((1 - 1.01 ** (-611 + 539)) * 100); // 51 % in the model (52 % live)
  assert.equal(ex.reason, `TVL exit: pool TVL $8,424 under the $10,000 minimum for 3 readings in 6m (on-chain reserves $8,580), with heavy selling (1h turnover 6.1× pool TVL, price ${price}% under entry) and the position at -34.0% (limit -20%) and ${w}% of the pool's liquidity withdrawn since entry — hard exit (overrides HOLD)`);
  assert.ok(pos(a).tvl_floor_exit.confirmed_at);
  assert.notEqual(liq.held_back, true);
  assert.equal(holdOverrideActive(pos(a), config.management, "tvl_floor"), true);
  assert.equal(pos(a).tvl_floor_liquidity.fired_mode, "enforce");
  assert.equal(pos(a).tvl_floor_liquidity.would_hold_back, false);
  assert.ok(Math.abs(pos(a).tvl_floor_liquidity.fired_ratio - liq.last.ratio) < 1e-9);
  // the close alert carries the line
  const html = I.tvlFloorExitAlertText({ pairHtml: "🧑 Fortnite2-SOL", held: true, streak: pos(a).tvl_floor_exit, spanMin: 6, chainTvlUsd: 8580, floorUsd: 10000, pnlPct: -34,
    evidence: "with heavy selling (1h turnover 6.1× pool TVL, price 52% under entry)", liquidity: `${w}% of the pool's liquidity withdrawn since entry` });
  assert.match(html, new RegExp(`\\nPool distress: heavy selling \\(1h turnover 6\\.1× pool TVL, price 52% under entry\\)\\.\\nLiquidity: ${w}% of the pool's liquidity withdrawn since entry \\(valued at the entry price\\)\\.\\n`));
  assert.equal(sanitizeTelegramHTML(html), html);
  S.recordClose(a, "test cleanup");
}));

test("masking (a known limit, documented): after a dump, converted liquidity is worth more at P0 — a withdrawal can hide under it", () => {
  // R after a withdrawal f and a fall to price ratio p is at most (1 − f) / p (all of it converted),
  // and the inflation grows with the share of liquidity the dump converted.
  const rows = [];
  for (const [lo, hi] of [[-574, -505], [-590, -490], [-640, -470], [-700, -470], [-611, -540]]) {
    const pool = new BinPool({ s: 0.01, active: -539 }); pool.deposit(lo, hi, 1);
    const ref = buildTvlLiquidityRef({ chain: chainOf(pool), row: noOwn }).ref;
    pool.scaleAll(0.4); pool.moveTo(-611, 0.3); // 60 % withdrawn, then −51 %
    const v = evaluateTvlFloorLiquidity({ ref, chain: chainOf(pool), row: noOwn });
    const p = 1.01 ** (-611 + 539);
    assert.ok(v.ratio >= 0.4 - 1e-9 && v.ratio <= 0.4 / p + 1e-9, `${lo}..${hi}: ${v.ratio}`);
    rows.push([`${lo}..${hi}`, v.ratio, v.verdict]);
  }
  assert.equal(rows[0][2], "left");   // everyone in a 69-bin range around entry: 0.45
  assert.equal(rows[1][2], "left");   // 101 bins: 0.47
  assert.equal(rows[4][2], "stayed"); // all liquidity on the bid side down to the low: the withdrawal reads as > 50 % still there
  if (process.env.TVL_LIQUIDITY_TABLE) console.log(JSON.stringify(rows));
});

test("alert text: with no liquidity clause the 🚨 message equals the pre-change text", () => {
  const streak = { count: 3, last_tvl_usd: 8218.4, first_at: "2026-11-26T00:33:01Z", last_at: "2026-11-26T00:39:01Z" };
  for (const held of [true, false]) {
    for (const evidence of ["", "with heavy selling (1h turnover 5.6× pool TVL, price 36% under entry)"]) {
      const base = { pairHtml: "🧑 PVE-SOL", held, streak, spanMin: 6, chainTvlUsd: 8100.2, floorUsd: 10000, pnlPct: -5.734, evidence };
      assert.equal(I.tvlFloorExitAlertText({ ...base, liquidity: "" }), I.tvlFloorExitAlertText(base));
      // the HEAD template (index.js at fac7136), evaluated on the same inputs
      const head = `🚨 <b>TVL floor exit${held ? " — HOLD overridden" : ""}</b>\n🧑 PVE-SOL: pool TVL $8,218 is below the $10,000 floor ` +
        "(3 readings over 6m; on-chain reserves $8,100). PnL -5.73%.\n" +
        (evidence ? `Pool distress: ${evidence.replace(/^with /, "")}.\n` : "") +
        (held ? "This position was On Hold. The TVL floor is the one rule that closes a held position; closing now and selling the remainder to SOL." : "Closing now and selling the remainder to SOL.") +
        "\n<i>Switch off with tvlFloorExitMode=off (or shadow).</i>";
      assert.equal(I.tvlFloorExitAlertText(base), head);
    }
  }
});

const STD = { tvl: 8218, vol: 46376, pnl: -12, bin: -602 };   // TVL proof + distress (dump and loss)
const mkStd = (tag, { hold = true } = {}) => {
  const addr = `TEST_TVL_LIQ_${tag}_${Date.now()}_${seq++}`;
  S.trackPosition({ position: addr, pool: "POOL_TLS_" + tag, pool_name: tag + "-SOL", amount_sol: 1.2, strategy: "spot", active_bin: -557, bin_step: 100 });
  if (hold) S.setPositionHold(addr, true);
  return addr;
};
const stdRow = (a, extra = {}) => ({ position: a, pool: pos(a).pool, pair: pos(a).pool_name, pnl_pct: STD.pnl, active_bin: STD.bin, bin_step: 100,
  liq_x_amount: 0, liq_y_amount: 0, fee_x_amount_raw: 0, fee_y_amount_raw: 0, tvl_floor_reading: { ok: true, tvl_usd: STD.tvl }, tvl_floor_volume_usd: STD.vol, ...extra });
const resv = (x, y, extra = {}) => async () => ({ ok: true, tvl_usd: 8100, x, y, price: 1, active_bin: -602, bin_step: 100, ...extra });

test("e2e unknown paths: no reference, degenerate reference, slow / throwing read, own amounts missing → no close, nothing throws", async () => {
  const late = [];
  const onUnhandled = (e) => late.push(e);
  process.on("unhandledRejection", onUnhandled);
  try {
    await withMgmt({ tvlFloorExitMode: "enforce", tvlFloorExitDistressMode: "enforce", tvlFloorExitLiquidityMode: "enforce" }, async () => {
      const cfg = tvlFloorExitConfig(config.management);
      const t0 = Date.now() - 60 * MIN;
      // (a) no reference, readings that cannot take one (own amounts missing) → unknown every time
      const a = mkStd("NOREF");
      for (const k of [0, 3, 6, 9]) assert.equal(await I.checkTvlFloorExit(stdRow(a, { liq_x_amount: undefined }), cfg, true, { chainTvl: resv(10, 1), nowMs: t0 + k * MIN }), null);
      assert.equal(pos(a).tvl_floor_liquidity_ref ?? null, null);
      assert.equal(pos(a).tvl_floor_exit.liquidity.last.verdict, "unknown");
      assert.match(pos(a).tvl_floor_exit.liquidity.last.reason, /no liquidity reference yet/);
      assert.equal(pos(a).tvl_floor_exit.confirmed_at ?? null, null);
      S.recordClose(a, "test cleanup");
      // (b) degenerate reference
      const b = mkStd("DEGEN");
      S.noteTvlLiquidityRef(b, { at: new Date(t0).toISOString(), price: 1, liquidity: 0.01, degenerate: true, source: "first_cycle" });
      for (const k of [0, 3, 6, 9]) assert.equal(await I.checkTvlFloorExit(stdRow(b), cfg, true, { chainTvl: resv(0, 0), nowMs: t0 + k * MIN }), null);
      assert.match(pos(b).tvl_floor_exit.liquidity.last.reason, /essentially this wallet's positions/);
      S.recordClose(b, "test cleanup");
      // (c) a reference, then the chain is slow / throws / rejects late / answers without reserves
      const c = mkStd("SLOWLIQ");
      S.noteTvlLiquidityRef(c, { at: new Date(t0).toISOString(), price: 1, liquidity: 100, degenerate: false, source: "first_cycle" });
      // two `left` readings first (count 2) …
      for (const k of [0, 3]) assert.equal(await I.checkTvlFloorExit(stdRow(c), cfg, true, { chainTvl: resv(10, 20), nowMs: t0 + k * MIN }), null);
      assert.equal(pos(c).tvl_floor_exit.liquidity.count, 2);
      const slow = () => new Promise((r) => setTimeout(() => r({ ok: true, tvl_usd: 8100, x: 1, y: 1, price: 1 }), 200));
      const slowReject = () => new Promise((_, rej) => setTimeout(() => rej(new Error("late boom")), 120));
      for (const [k, reader] of [[6, slow], [9, slowReject], [12, async () => { throw new Error("boom"); }], [15, async () => ({ ok: true, tvl_usd: 8100 })]]) {
        assert.equal(await I.checkTvlFloorExit(stdRow(c), cfg, true, { chainTvl: reader, nowMs: t0 + k * MIN, chainTimeoutMs: 50 }), null, `k=${k}`);
        assert.equal(pos(c).tvl_floor_exit.liquidity.count, 2, `k=${k}: unknown neither counts nor resets`);
        assert.equal(pos(c).tvl_floor_exit.confirmed_at ?? null, null);
      }
      // own amounts missing on the reading → unknown too
      assert.equal(await I.checkTvlFloorExit(stdRow(c, { fee_y_amount_raw: undefined, fee_y_amount: undefined }), cfg, true, { chainTvl: resv(10, 20), nowMs: t0 + 18 * MIN }), null);
      assert.equal(pos(c).tvl_floor_exit.liquidity.count, 2);
      // a usable `left` reading after them closes (count 3, current left)
      const ex = await I.checkTvlFloorExit(stdRow(c), cfg, true, { chainTvl: resv(10, 20), nowMs: t0 + 21 * MIN });
      assert.equal(ex?.action, "TVL_FLOOR");
      assert.match(ex.reason, /and 70% of the pool's liquidity withdrawn since/);
      S.recordClose(c, "test cleanup");
      // (d) a throw inside the liquidity input closes nothing
      const d = mkStd("THROWLIQ");
      S.noteTvlLiquidityRef(d, { at: new Date(t0).toISOString(), price: 1, liquidity: 100, degenerate: false, source: "first_cycle" });
      for (const k of [0, 3, 6, 9]) {
        const r = stdRow(d);
        Object.defineProperty(r, "liq_x_amount", { get() { throw new Error("boom"); } });
        assert.equal(await I.checkTvlFloorExit(r, cfg, true, { chainTvl: resv(10, 20), nowMs: t0 + k * MIN }), null);
      }
      assert.equal(pos(d).tvl_floor_exit?.confirmed_at ?? null, null);
      S.recordClose(d, "test cleanup");
    });
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(late, [], "no unhandled rejection");
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("e2e modes: shadow closes without the proof and records would_hold_back; master shadow logs the held-back line; hands-off wins", async () => {
  const t0 = Date.now() - 60 * MIN;
  await withMgmt({ tvlFloorExitMode: "enforce", tvlFloorExitDistressMode: "enforce", tvlFloorExitLiquidityMode: "shadow" }, async () => {
    const cfg = tvlFloorExitConfig(config.management);
    const a = mkStd("LSHADOW");
    S.noteTvlLiquidityRef(a, { at: new Date(t0).toISOString(), price: 1, liquidity: 30, degenerate: false, source: "first_cycle" });
    let ex = null;
    const logs = await captureLogs(async () => { for (const k of [0, 3, 6]) ex = await I.checkTvlFloorExit(stdRow(a), cfg, true, { chainTvl: resv(10, 20), nowMs: t0 + k * MIN }); });
    assert.equal(ex?.action, "TVL_FLOOR");
    assert.doesNotMatch(ex.reason, /liquidity/);                      // closes on TVL + distress, as before
    assert.equal(pos(a).tvl_floor_liquidity.would_hold_back, true);
    assert.equal(pos(a).tvl_floor_liquidity.fired_mode, "shadow");
    assert.ok(logs.some((l) => /the liquidity gate would have held this close back — less than 50% of the entry liquidity is shown to have been withdrawn \(100% .* closing anyway \(tvlFloorExitLiquidityMode=shadow\)/.test(l)), logs.join("\n"));
    S.recordClose(a, "test cleanup");
  });
  await withMgmt({ tvlFloorExitMode: "shadow", tvlFloorExitDistressMode: "enforce", tvlFloorExitLiquidityMode: "enforce" }, async () => {
    const cfg = tvlFloorExitConfig(config.management);
    const a = mkStd("MSHADOW");
    S.noteTvlLiquidityRef(a, { at: new Date(t0).toISOString(), price: 1, liquidity: 30, degenerate: false, source: "first_cycle" });
    const logs = await captureLogs(async () => { for (const k of [0, 3, 6]) assert.equal(await I.checkTvlFloorExit(stdRow(a), cfg, true, { chainTvl: resv(10, 20), nowMs: t0 + k * MIN }), null); });
    assert.ok(logs.some((l) => /not closing \(tvlFloorExitLiquidityMode=enforce, tvlFloorExitMode=shadow\)/.test(l)));
    assert.equal(pos(a).tvl_floor_exit.shadow_logged_at ?? null, null);
    assert.equal(pos(a).tvl_floor_liquidity ?? null, null, "records only for the live rule");
    // liquidity leaves → the would-close line
    for (const k of [9, 12]) await I.checkTvlFloorExit(stdRow(a), cfg, true, { chainTvl: resv(5, 5), nowMs: t0 + k * MIN });
    assert.ok(pos(a).tvl_floor_exit.shadow_logged_at);
    assert.equal(pos(a).tvl_floor_exit.confirmed_at ?? null, null);
    S.recordClose(a, "test cleanup");
  });
  await withMgmt({ tvlFloorExitMode: "enforce", tvlFloorExitDistressMode: "enforce", tvlFloorExitLiquidityMode: "enforce" }, async () => {
    const cfg = tvlFloorExitConfig(config.management);
    const a = mkStd("HANDSOFF");
    S.setPositionHandsOff(a, new Date(Date.now() + 3 * 3600_000).toISOString());
    S.noteTvlLiquidityRef(a, { at: new Date(t0).toISOString(), price: 1, liquidity: 30, degenerate: false, source: "first_cycle" });
    for (const k of [0, 3, 6]) assert.equal(await I.checkTvlFloorExit(stdRow(a), cfg, true, { chainTvl: resv(10, 20), nowMs: t0 + k * MIN }), null);
    assert.ok(pos(a).tvl_floor_exit.hands_off_logged_at);
    assert.equal(pos(a).tvl_floor_liquidity ?? null, null, "hands-off: no held-back record, no alert");
    S.recordClose(a, "test cleanup");
  });
});

test("e2e mode off: nothing tracked, no extra chain read, decisions and reasons as before", () => withMgmt({ tvlFloorExitMode: "enforce", tvlFloorExitDistressMode: "enforce", tvlFloorExitLiquidityMode: "off" }, async () => {
  const cfg = tvlFloorExitConfig(config.management);
  const t0 = Date.now() - 60 * MIN;
  const a = mkStd("LOFF");
  let calls = 0;
  const chain = async () => { calls++; return { ok: true, tvl_usd: 8100, x: 1, y: 1, price: 1 }; };
  assert.equal(await I.checkTvlFloorExit(stdRow(a), cfg, true, { chainTvl: chain, nowMs: t0 }), null);
  assert.equal(await I.checkTvlFloorExit(stdRow(a), cfg, true, { chainTvl: chain, nowMs: t0 + 3 * MIN }), null);
  assert.equal(calls, 0, "no chain read before the TVL proof is ready");
  const ex = await I.checkTvlFloorExit(stdRow(a), cfg, true, { chainTvl: chain, nowMs: t0 + 6 * MIN });
  assert.equal(calls, 1);
  assert.equal(ex.reason, "TVL exit: pool TVL $8,218 under the $10,000 minimum for 3 readings in 6m (on-chain reserves $8,100), with heavy selling (1h turnover 5.6× pool TVL, price 36% under entry) and the position at -12.0% (limit -10%) — hard exit (overrides HOLD)");
  assert.equal(pos(a).tvl_floor_exit.liquidity, undefined);
  assert.equal(pos(a).tvl_floor_liquidity ?? null, null);
  // the reference capture reads nothing
  let refCalls = 0;
  assert.deepEqual(I.startTvlLiquidityRefCaptures([stdRow(a)], { chainTvl: async () => { refCalls++; return {}; } }), []);
  assert.equal(refCalls, 0);
  assert.equal(pos(a).tvl_floor_liquidity_ref ?? null, null);
  S.recordClose(a, "test cleanup");
}));

test("reference capture: ≤ 2 per cycle, least recently tried first, written once, kept on close, cleared on resurrection", () => withMgmt({ tvlFloorExitMode: "enforce", tvlFloorExitLiquidityMode: "enforce" }, async () => {
  assert.equal(TVL_LIQUIDITY_REFS_PER_CYCLE, 2);
  const ids = [0, 1, 2, 3, 4].map((i) => mkStd(`REF${i}`, { hold: false }));
  const rows = ids.map((a) => stdRow(a));
  let calls = 0;
  const chain = async () => { calls++; return { ok: true, tvl_usd: 12000, x: 10, y: 50, price: 2, active_bin: -557, bin_step: 100 }; };
  const now = Date.now();
  let started = I.startTvlLiquidityRefCaptures(rows, { chainTvl: chain, nowMs: now });
  assert.equal(started.length, 2);
  await Promise.all(started);
  assert.equal(calls, 2);
  const withRef = () => ids.filter((a) => pos(a).tvl_floor_liquidity_ref);
  assert.equal(withRef().length, 2);
  started = I.startTvlLiquidityRefCaptures(rows, { chainTvl: chain, nowMs: now + 3 * MIN });
  await Promise.all(started);
  assert.equal(withRef().length, 4, "never-tried positions go first (new references before re-takes)");
  // failures are retried next cycle (a transient one: no back-off); the least recently tried goes first
  started = I.startTvlLiquidityRefCaptures(rows, { chainTvl: async () => ({ ok: false, reason: "rpc" }), nowMs: now + 6 * MIN });
  assert.equal(started.length, 2);
  for (const r of await Promise.all(started)) assert.deepEqual(r, { ok: false, reason: "on-chain read unavailable (rpc)" });
  // keep cycling: every position ends with ONE reference, re-taken once (confirmed), ≤ 2 reads per call
  for (let k = 3; k < 12 && !ids.every((a) => pos(a).tvl_floor_liquidity_ref?.confirmed === true); k++) {
    const st = I.startTvlLiquidityRefCaptures(rows, { chainTvl: chain, nowMs: now + k * 3 * MIN });
    assert.ok(st.length <= 2);
    await Promise.all(st);
  }
  assert.equal(withRef().length, 5);
  for (const a of ids) assert.deepEqual([pos(a).tvl_floor_liquidity_ref.confirmed, pos(a).tvl_floor_liquidity_ref.retakes], [true, 1]);
  // written once / re-taken once: nothing more is read, a later write does not move it
  const before = JSON.stringify(pos(ids[0]).tvl_floor_liquidity_ref);
  assert.equal(S.noteTvlLiquidityRef(ids[0], { at: "x", price: 99, liquidity: 1 }), false);
  assert.equal(S.noteTvlLiquidityRefReplace(ids[0], "not-its-at", { at: "x", price: 99, liquidity: 1 }), false);
  assert.deepEqual(I.startTvlLiquidityRefCaptures(rows, { chainTvl: chain, nowMs: now + 60 * MIN }), []);
  assert.equal(JSON.stringify(pos(ids[0]).tvl_floor_liquidity_ref), before);
  assert.equal(pos(ids[0]).tvl_floor_liquidity_ref.liquidity, 50 + 10 * 2);
  // a row without own amounts never takes one
  const z = mkStd("REFNOOWN", { hold: false });
  assert.deepEqual(I.startTvlLiquidityRefCaptures([stdRow(z, { liq_y_amount: null })], { chainTvl: chain }), []);
  // a slow read is capped and never rejects
  const slowStart = I.startTvlLiquidityRefCaptures([stdRow(z)], { chainTvl: () => new Promise(() => {}), chainTimeoutMs: 30 });
  assert.deepEqual(await slowStart[0], { ok: false, reason: "on-chain read unavailable (slow: > 0 s)" });
  // kept on close; cleared when the row is reopened by adoptOrphanPosition
  S.recordClose(ids[0], "test cleanup");
  assert.ok(pos(ids[0]).tvl_floor_liquidity_ref);
  pos(ids[0]).tvl_floor_liquidity = { held_back_count: 1 };
  S.adoptOrphanPosition({ position: ids[0], pool: pos(ids[0]).pool, pair: "REF0-SOL" });
  assert.equal(pos(ids[0]).closed, false);
  assert.equal(pos(ids[0]).tvl_floor_liquidity_ref, null);
  assert.equal(pos(ids[0]).tvl_floor_liquidity, null);
  for (const a of [...ids, z]) S.recordClose(a, "test cleanup");
}));

// ── Review 2026-11-29: siblings, re-take, dominance, prefetch, back-off ───────────────
// Three LPs in one pool: third parties T, this position A and its sibling B (same wallet). Every
// operation moves all three bin sets alike (DLMM bins convert pro rata across LPs).
function threeWay() {
  const mk = () => new BinPool({ s: 0.01, active: -540, fee: 0.01 });
  return { T: mk(), A: mk(), B: mk(), C: mk() };
}
const move = (P, bin, phi) => { for (const k of Object.keys(P)) P[k].moveTo(bin, phi); };
const reservesOf = (P, keys) => keys.reduce((acc, k) => { const r = P[k].reserves(); return { x: acc.x + r.x, y: acc.y + r.y }; }, { x: 0, y: 0 });
const chainFor = (P, keys, tvlUsd = 8000) => { const r = reservesOf(P, keys); return { ok: true, tvl_usd: tvlUsd, x: r.x, y: r.y, price: P.T.price(P.T.active), active_bin: P.T.active, bin_step: 100 }; };
const ownRowOf = (addr, P, k, extra = {}) => { const r = P[k].reserves(); return { position: addr, pool: pos(addr).pool, pair: pos(addr).pool_name, pnl_pct: -5, active_bin: P.T.active, bin_step: 100,
  liq_x_amount: r.x, liq_y_amount: r.y, fee_x_amount_raw: 0, fee_y_amount_raw: 0, tvl_floor_reading: { ok: true, tvl_usd: 8000 }, tvl_floor_volume_usd: 100, ...extra }; };
const mkIn = (pool, tag) => {
  const addr = `TEST_TVL_LIQ_SIB_${tag}_${Date.now()}_${seq++}`;
  S.trackPosition({ position: addr, pool, pool_name: "FIONA-SOL", amount_sol: 1, strategy: "spot", active_bin: -540, bin_step: 100 });
  return addr;
};

test("siblings: the own share sums every position of this wallet in the pool — sibling closed, opened, topped up: R unchanged", () => withMgmt({ tvlFloorExitMode: "enforce", tvlFloorExitDistressMode: "off", tvlFloorExitLiquidityMode: "enforce" }, async () => {
  const cfg = tvlFloorExitConfig(config.management);
  const pool = `POOL_SIB_${Date.now()}`;
  const P = threeWay();
  P.T.deposit(-600, -480, 0.5);          // third parties
  P.A.deposit(-574, -505, 0.4);          // this position
  P.B.deposit(-600, -480, 1.0);          // the sibling: 2× the third-party liquidity
  const a = mkIn(pool, "A"), b = mkIn(pool, "B");
  const rows = () => [ownRowOf(a, P, "A"), ownRowOf(b, P, "B")];
  await Promise.all(I.startTvlLiquidityRefCaptures(rows(), { chainTvl: async () => chainFor(P, ["T", "A", "B"], 12000), nowMs: Date.now() - 50 * MIN }));
  const ref = pos(a).tvl_floor_liquidity_ref;
  const P0 = P.T.price(-540), L0T = P.T.valueAt(P0);
  assert.ok(Math.abs(ref.liquidity - L0T) < 1e-9 * L0T, "the reference holds third parties only");
  const t0 = Date.now() - 40 * MIN;
  const ratioAfter = async (k, cycleRows, keys) => {
    await I.checkTvlFloorExit(cycleRows[0], cfg, false, { chainTvl: async () => chainFor(P, keys), nowMs: t0 + k * MIN, cycleRows });
    return pos(a).tvl_floor_exit.liquidity.last;
  };
  move(P, -580, 0.4);
  let last = await ratioAfter(0, rows(), ["T", "A", "B"]);
  assert.equal(last.verdict, "stayed");
  const r0 = last.ratio;
  assert.ok(r0 >= 1 - 1e-4);
  // the sibling is closed: its liquidity leaves the reserves and its row the scan
  S.recordClose(b, "operator close");
  last = await ratioAfter(3, [ownRowOf(a, P, "A")], ["T", "A"]);
  assert.equal(last.verdict, "stayed");
  assert.ok(Math.abs(last.ratio - r0) < 1e-4, `sibling closed: ${r0} → ${last.ratio}`);
  // a new sibling opens in the pool
  const c = mkIn(pool, "C");
  P.C.deposit(-600, -560, 0.8);
  last = await ratioAfter(6, [ownRowOf(a, P, "A"), ownRowOf(c, P, "C")], ["T", "A", "C"]);
  assert.ok(Math.abs(last.ratio - r0) < 1e-4, `sibling opened: ${last.ratio}`);
  // the sibling is topped up
  P.C.deposit(-600, -560, 0.5);
  last = await ratioAfter(9, [ownRowOf(a, P, "A"), ownRowOf(c, P, "C")], ["T", "A", "C"]);
  assert.ok(Math.abs(last.ratio - r0) < 1e-4, `sibling topped up: ${last.ratio}`);
  // a tracked sibling missing from this cycle's scan, or a sibling row without amounts → unknown
  last = await ratioAfter(12, [ownRowOf(a, P, "A")], ["T", "A", "C"]);
  assert.equal(last.verdict, "unknown");
  assert.match(last.reason, /sibling position .* is not in this cycle's scan/);
  last = await ratioAfter(15, [ownRowOf(a, P, "A"), ownRowOf(c, P, "C", { liq_x_amount: undefined })], ["T", "A", "C"]);
  assert.equal(last.verdict, "unknown");
  assert.match(last.reason, /token amounts .*\(position /);
  // rows of OTHER pools in the cycle change nothing; a duplicated row of this pool counts once
  const other = mkIn(`POOL_OTHER_${Date.now()}`, "OTHER");
  const otherRow = { ...ownRowOf(other, P, "B"), pool: pos(other).pool, liq_x_amount: 999, liq_y_amount: 999 };
  const base = await ratioAfter(18, [ownRowOf(a, P, "A"), ownRowOf(c, P, "C")], ["T", "A", "C"]);
  last = await ratioAfter(21, [ownRowOf(a, P, "A"), ownRowOf(c, P, "C"), otherRow, { ...otherRow, liq_x_amount: undefined }], ["T", "A", "C"]);
  assert.equal(last.verdict, base.verdict);
  assert.ok(Math.abs(last.ratio - base.ratio) < 1e-12, `other-pool rows moved the ratio ${base.ratio} → ${last.ratio}`);
  last = await ratioAfter(24, [ownRowOf(a, P, "A"), ownRowOf(c, P, "C"), ownRowOf(c, P, "C")], ["T", "A", "C"]);
  assert.ok(Math.abs(last.ratio - base.ratio) < 1e-12, `a duplicated sibling row moved the ratio ${base.ratio} → ${last.ratio}`);
  for (const x of [a, c, other]) S.recordClose(x, "test cleanup");
}));

test("siblings: the reviewer's probe — sibling 2× third parties, sibling closed — read 0.34 before, ≈ 1 now", () => {
  const P = threeWay();
  P.T.deposit(-600, -480, 0.5); P.A.deposit(-574, -505, 0.4); P.B.deposit(-600, -480, 1.0);
  const own2 = (keys) => { const r = reservesOf(P, keys); return { ok: true, x: r.x, y: r.y }; };
  const refOld = buildTvlLiquidityRef({ chain: chainFor(P, ["T", "A", "B"]), own: own2(["A"]) }).ref;      // this position only
  const refNew = buildTvlLiquidityRef({ chain: chainFor(P, ["T", "A", "B"]), own: own2(["A", "B"]) }).ref; // the wallet's share
  const old = evaluateTvlFloorLiquidity({ ref: refOld, chain: chainFor(P, ["T", "A"]), own: own2(["A"]) });
  const now = evaluateTvlFloorLiquidity({ ref: refNew, chain: chainFor(P, ["T", "A"]), own: own2(["A"]) });
  assert.ok(old.ratio < 0.4 && old.verdict === "left", `old ${old.ratio}`);
  assert.ok(Math.abs(now.ratio - 1) < 1e-9 && now.verdict === "stayed", `new ${now.ratio}`);
  assert.deepEqual(L.ownAmountsFromRows([{ liq_x_amount: 1, liq_y_amount: 2, fee_x_amount: 0, fee_y_amount: 0 }, { liq_x_amount: 3, liq_y_amount: 4, fee_x_amount_raw: 1, fee_y_amount_raw: 0 }]), { ok: true, x: 5, y: 6, positions: 2 });
  // a row listed twice counts once
  const r1 = { position: "A1", liq_x_amount: 1, liq_y_amount: 2, fee_x_amount: 0, fee_y_amount: 0 };
  assert.deepEqual(L.ownAmountsFromRows([r1, { ...r1 }, { position: "B1", liq_x_amount: 3, liq_y_amount: 4, fee_x_amount: 0, fee_y_amount: 0 }]), { ok: true, x: 4, y: 6, positions: 2 });
});

test("re-take: a top-up between the scan row and the reserve read inflates the first L0; the re-take ≥ 60 s later keeps the lower one at the first P0", () => withMgmt({ tvlFloorExitMode: "enforce", tvlFloorExitLiquidityMode: "enforce" }, async () => {
  const pool = `POOL_RETAKE_${Date.now()}`;
  const P = threeWay();
  P.T.deposit(-600, -480, 0.5); P.A.deposit(-574, -505, 0.2);
  const a = mkIn(pool, "RT");
  const staleRow = ownRowOf(a, P, "A");   // the scan row, read before the top-up
  P.A.deposit(-574, -505, 0.3);          // the operator's top-up lands …
  const t0 = Date.now() - 30 * MIN;
  await Promise.all(I.startTvlLiquidityRefCaptures([staleRow], { chainTvl: async () => chainFor(P, ["T", "A"]), nowMs: t0 }));   // … before the reserve read
  const first = pos(a).tvl_floor_liquidity_ref;
  const P0 = P.T.price(-540), trueL0 = P.T.valueAt(P0);
  assert.ok(first.liquidity > trueL0 * 1.3, "the first reference counts the top-up as third-party liquidity");
  assert.deepEqual([first.confirmed, first.retakes], [false, 0]);
  // usable before the re-take (the gate is not delayed)
  assert.equal(evaluateTvlFloorLiquidity({ ref: first, chain: chainFor(P, ["T", "A"]), row: ownRowOf(a, P, "A") }).verdict, "stayed");
  // < 60 s later: not re-taken yet
  assert.deepEqual(I.startTvlLiquidityRefCaptures([ownRowOf(a, P, "A")], { chainTvl: async () => chainFor(P, ["T", "A"]), nowMs: t0 + 30_000 }), []);
  move(P, -548, 0.6); // the price moved a little meanwhile: the re-take values at the FIRST P0
  const [r] = I.startTvlLiquidityRefCaptures([ownRowOf(a, P, "A")], { chainTvl: async () => chainFor(P, ["T", "A"]), nowMs: t0 + 3 * MIN });
  assert.deepEqual(await r, { ok: true, kind: "confirm" });
  const ref = pos(a).tvl_floor_liquidity_ref;
  assert.deepEqual([ref.confirmed, ref.retakes, ref.price, ref.at], [true, 1, first.price, first.at]);
  assert.ok(Math.abs(ref.liquidity - P.T.valueAt(P0)) < 1e-9 * ref.liquidity, "the bias is gone (third parties at the first P0)");
  assert.ok(ref.liquidity < first.liquidity && ref.first_liquidity === first.liquidity);
  // re-taken once only
  assert.deepEqual(I.startTvlLiquidityRefCaptures([ownRowOf(a, P, "A")], { chainTvl: async () => chainFor(P, ["T", "A"]), nowMs: t0 + 9 * MIN }), []);
  // a re-take never raises L0 (trading since the first take raised it: the first one is kept)
  const kept = L.retakeTvlLiquidityRef({ ...first, at: new Date(t0).toISOString() }, { chain: { ...chainFor(P, ["T", "A"]), y: chainFor(P, ["T", "A"]).y + 100 }, row: ownRowOf(a, P, "A"), nowMs: t0 + 2 * MIN });
  assert.equal(kept.ref.liquidity, first.liquidity);
  assert.equal(kept.lowered, false);
  S.recordClose(a, "test cleanup");
}));

test("dominance: other liquidity under 25 % of the wallet's value at P0 → unknown; a degenerate reference is replaced once the bound clears (logged once)", () => withMgmt({ tvlFloorExitMode: "enforce", tvlFloorExitLiquidityMode: "enforce" }, async () => {
  assert.equal(L.TVL_LIQUIDITY_DOMINANCE_FRAC, 0.25);
  const pool = `POOL_DOM_${Date.now()}`;
  const P = threeWay();
  P.T.deposit(-560, -520, 0.1); P.A.deposit(-574, -505, 1.0); // own ≈ 70, third parties ≈ 4.1
  const a = mkIn(pool, "DOM");
  const t0 = Date.now() - 30 * MIN;
  let logs = await captureLogs(async () => { await Promise.all(I.startTvlLiquidityRefCaptures([ownRowOf(a, P, "A")], { chainTvl: async () => chainFor(P, ["T", "A"]), nowMs: t0 })); });
  let ref = pos(a).tvl_floor_liquidity_ref;
  assert.equal(ref.degenerate, true, "L0 is well above ◎0.05 but under 25 % of the own value");
  assert.ok(ref.liquidity > 1);
  assert.equal(logs.filter((l) => /liquidity reference taken .* this wallet's positions dominate the pool/.test(l)).length, 1);
  assert.equal(evaluateTvlFloorLiquidity({ ref, chain: chainFor(P, ["T", "A"]), row: ownRowOf(a, P, "A") }).verdict, "unknown");
  // still dominated: re-tried, not replaced, not logged again
  logs = await captureLogs(async () => { await Promise.all(I.startTvlLiquidityRefCaptures([ownRowOf(a, P, "A")], { chainTvl: async () => chainFor(P, ["T", "A"]), nowMs: t0 + 3 * MIN })); });
  assert.equal(pos(a).tvl_floor_liquidity_ref.at, ref.at);
  assert.equal(logs.filter((l) => /TVL_FLOOR_EXIT/.test(l)).length, 0);
  // third parties arrive: replaced by a fresh reference (new P0), logged once
  P.T.deposit(-620, -460, 1.0);
  move(P, -545, 0.5);
  logs = await captureLogs(async () => { await Promise.all(I.startTvlLiquidityRefCaptures([ownRowOf(a, P, "A")], { chainTvl: async () => chainFor(P, ["T", "A"]), nowMs: t0 + 6 * MIN })); });
  ref = pos(a).tvl_floor_liquidity_ref;
  assert.equal(ref.degenerate, false);
  assert.equal(ref.active_bin, -545);
  assert.ok(ref.replaced_degenerate_at && ref.replaced_from.liquidity > 0);
  assert.deepEqual([ref.confirmed, ref.retakes], [false, 0], "the replacement gets its own re-take");
  assert.equal(logs.filter((l) => /liquidity reference replaced \(the earlier one was degenerate\)/.test(l)).length, 1);
  // a READING where the wallet dominates is unknown even with a sound reference
  const dom = evaluateTvlFloorLiquidity({ ref: { ...ref, liquidity: 1 }, chain: chainFor(P, ["T", "A"]), row: ownRowOf(a, P, "A") });
  assert.equal(dom.verdict, "unknown");
  assert.match(dom.reason, /dominate the pool/);
  S.recordClose(a, "test cleanup");
}));

test("prefetch: one read per pool under the minimum, all in parallel under one cap; none when nothing is under it or the gate is off; checkTvlFloorExit consumes it", () => withMgmt({ tvlFloorExitMode: "enforce", tvlFloorExitDistressMode: "off", tvlFloorExitLiquidityMode: "enforce" }, async () => {
  const row = (pool, tvl) => ({ position: `X_${pool}_${tvl}`, pool, tvl_floor_reading: { ok: true, tvl_usd: tvl } });
  const calls = [];
  const slowOk = (pool) => new Promise((r) => { calls.push(pool); setTimeout(() => r({ ok: true, tvl_usd: 8000, x: 1, y: 1, price: 1 }), 120); });
  let t = Date.now();
  const m = await I.prefetchTvlLiquidityReads([row("P1", 8000), row("P1", 8000), row("P2", 9000), row("P3", 12000), { pool: "P4", tvl_floor_reading: { ok: false } }], { chainTvl: slowOk, clock: () => 1_000 });
  assert.deepEqual(m.get("P1"), { chain: { ok: true, tvl_usd: 8000, x: 1, y: 1, price: 1 }, read_at: 1_000 }, "stamped with its read time");
  const took = Date.now() - t;
  assert.deepEqual([...m.keys()].sort(), ["P1", "P2"]);
  assert.deepEqual(calls.sort(), ["P1", "P2"], "one read per pool, only under the minimum");
  assert.ok(took < 220, `parallel, not one after another (${took} ms)`);
  t = Date.now();
  const hang = await I.prefetchTvlLiquidityReads([row("Q1", 1), row("Q2", 1), row("Q3", 1)], { chainTvl: () => new Promise(() => {}), chainTimeoutMs: 60 });
  assert.ok(Date.now() - t < 200, "one cap in all");
  assert.deepEqual([...hang.values()].map((v) => v.chain.ok), [false, false, false]);
  let n = 0;
  assert.equal((await I.prefetchTvlLiquidityReads([row("R", 12000)], { chainTvl: async () => { n++; return {}; } })).size, 0);
  await withMgmt({ tvlFloorExitLiquidityMode: "off" }, async () => {
    assert.equal((await I.prefetchTvlLiquidityReads([row("R", 100)], { chainTvl: async () => { n++; return {}; } })).size, 0);
  });
  assert.equal(n, 0, "no read when nothing is under the minimum or the gate is off");
  // checkTvlFloorExit uses the prefetched answer and does not read again
  const cfg = tvlFloorExitConfig(config.management);
  const a = mkStd("PREFETCH");
  S.noteTvlLiquidityRef(a, { at: new Date().toISOString(), price: 1, liquidity: 100, degenerate: false, confirmed: true, retakes: 1, source: "first_cycle" });
  const pre = new Map([[pos(a).pool, { chain: { ok: true, tvl_usd: 8100, x: 10, y: 20, price: 1 }, read_at: 5_000 }]]);
  const never = async () => { throw new Error("must not read"); };
  const t0 = Date.now() - 30 * MIN;
  let ex = null;
  for (const k of [0, 3, 6]) ex = await I.checkTvlFloorExit(stdRow(a), cfg, true, { chainTvl: never, nowMs: t0 + k * MIN, prefetched: pre, clock: () => 5_000 + 9_000 });
  assert.equal(ex?.action, "TVL_FLOOR", JSON.stringify(pos(a).tvl_floor_exit));
  assert.match(ex.reason, /70% of the pool's liquidity withdrawn since/);
  assert.equal(ex.reason.includes("on-chain reserves $8,100"), true, "the ready reading's cross-check used the prefetched answer too");
  S.recordClose(a, "test cleanup");
  // older than 10 s at the ready reading: the cross-check re-reads (capped); the liquidity verdict keeps the prefetched answer
  const b = mkStd("PREFETCHOLD");
  S.noteTvlLiquidityRef(b, { at: new Date().toISOString(), price: 1, liquidity: 100, degenerate: false, confirmed: true, retakes: 1, source: "first_cycle" });
  let reads = 0;
  const fresh = async () => { reads++; return { ok: true, tvl_usd: 7300, x: 10, y: 20, price: 1 }; };
  const preFor = (addr) => new Map([[pos(addr).pool, pre.get(pos(a).pool)]]);
  for (const k of [0, 3]) assert.equal(await I.checkTvlFloorExit(stdRow(b), cfg, true, { chainTvl: fresh, nowMs: t0 + k * MIN, prefetched: preFor(b), clock: () => 5_000 + 11_000 }), null);
  assert.equal(reads, 0, "no re-read before the proof is ready");
  ex = await I.checkTvlFloorExit(stdRow(b), cfg, true, { chainTvl: fresh, nowMs: t0 + 6 * MIN, prefetched: preFor(b), clock: () => 5_000 + 11_000 });
  assert.equal(reads, 1, "stale prefetch → one re-read for the cross-check");
  assert.equal(ex?.action, "TVL_FLOOR");
  assert.equal(ex.reason.includes("on-chain reserves $7,300"), true, "the cross-check used the fresh read");
  // a re-read that now disagrees clears the streak and closes nothing
  const c = mkStd("PREFETCHDIS");
  S.noteTvlLiquidityRef(c, { at: new Date().toISOString(), price: 1, liquidity: 100, degenerate: false, confirmed: true, retakes: 1, source: "first_cycle" });
  for (const k of [0, 3]) await I.checkTvlFloorExit(stdRow(c), cfg, true, { chainTvl: fresh, nowMs: t0 + k * MIN, prefetched: preFor(c), clock: () => 5_000 + 60_000 });
  assert.equal(await I.checkTvlFloorExit(stdRow(c), cfg, true, { chainTvl: async () => ({ ok: true, tvl_usd: 15_000 }), nowMs: t0 + 6 * MIN, prefetched: preFor(c), clock: () => 5_000 + 60_000 }), null);
  assert.equal(pos(c).tvl_floor_exit, null);
  for (const x of [b, c]) S.recordClose(x, "test cleanup");
}));

test("reference change resets the liquidity streak: a replaced (new P0) or re-taken reference never continues a streak counted against the old one", () => withMgmt({ tvlFloorExitMode: "enforce", tvlFloorExitDistressMode: "off", tvlFloorExitLiquidityMode: "enforce" }, async () => {
  const cfg = tvlFloorExitConfig(config.management);
  const t0 = Date.now() - 60 * MIN;
  const chainL = (L) => async () => ({ ok: true, tvl_usd: 8100, x: 0, y: L, price: 1 });
  // the reviewer's probe: L0 20, one "left" reading (L 9), reference replaced by L0 30 at a new P0, one "left" reading (L 12)
  const a = mkStd("REFRESET");
  S.noteTvlLiquidityRef(a, { at: new Date(t0).toISOString(), price: 1, liquidity: 20, degenerate: false, confirmed: true, retakes: 1, source: "first_cycle" });
  assert.equal(await I.checkTvlFloorExit(stdRow(a), cfg, true, { chainTvl: chainL(9), nowMs: t0 }), null);
  assert.equal(await I.checkTvlFloorExit(stdRow(a), cfg, true, { chainTvl: chainL(9), nowMs: t0 + 3 * MIN }), null);
  assert.equal(pos(a).tvl_floor_exit.liquidity.count, 2);
  const oldRef = pos(a).tvl_floor_liquidity_ref;
  assert.equal(S.noteTvlLiquidityRefReplace(a, oldRef.at, { at: new Date(t0 + 4 * MIN).toISOString(), price: 2, liquidity: 30, degenerate: false, confirmed: false, retakes: 0, source: "first_cycle" }), true);
  assert.equal(pos(a).tvl_floor_exit.liquidity, null, "the replace cleared the streak");
  const ex = await I.checkTvlFloorExit(stdRow(a), cfg, true, { chainTvl: chainL(12), nowMs: t0 + 6 * MIN });
  assert.equal(ex, null, "count 1 against the new reference — not 2 across both");
  assert.equal(pos(a).tvl_floor_exit.liquidity.count, 1);
  // …and the sanitiser refuses a streak whose reference identity is not the current one, whoever wrote it
  const st = { ...pos(a).tvl_floor_exit.liquidity, count: 2, first_at: new Date(t0).toISOString() };
  assert.equal(L.sanitizeLiquidityState(st, 4, L.refIdentity(oldRef)), null);
  assert.ok(L.sanitizeLiquidityState(st, 4, L.refIdentity(pos(a).tvl_floor_liquidity_ref)));
  assert.equal(tvlFloorLiquidityGate({ ...st, last: { at: new Date(t0 + 6 * MIN).toISOString(), verdict: "left", ratio: 0.4 } }, t0 + 6 * MIN, 4, L.refIdentity(oldRef)).ok, false);
  S.recordClose(a, "test cleanup");
  // the confirm re-take (same P0, lower L0) resets it too
  const b = mkStd("REFRESET2");
  const pool = pos(b).pool;
  S.noteTvlLiquidityRef(b, { at: new Date(t0).toISOString(), price: 1, liquidity: 40, degenerate: false, confirmed: false, retakes: 0, source: "first_cycle" });
  for (const k of [0, 3]) await I.checkTvlFloorExit(stdRow(b), cfg, true, { chainTvl: chainL(15), nowMs: t0 + k * MIN });
  assert.equal(pos(b).tvl_floor_exit.liquidity.count, 2);
  await Promise.all(I.startTvlLiquidityRefCaptures([stdRow(b)], { chainTvl: async () => ({ ok: true, tvl_usd: 8100, x: 0, y: 30, price: 1 }), nowMs: Date.now() }));
  assert.deepEqual([pos(b).tvl_floor_liquidity_ref.confirmed, pos(b).tvl_floor_liquidity_ref.liquidity], [true, 30]);
  assert.equal(pos(b).tvl_floor_exit.liquidity, null, "the re-take cleared the streak");
  assert.equal(await I.checkTvlFloorExit(stdRow(b), cfg, true, { chainTvl: chainL(12), nowMs: t0 + 6 * MIN }), null, "a single reading against the re-taken reference");
  assert.equal(pos(b).tvl_floor_exit.liquidity.count, 1);
  assert.equal(pool, pos(b).pool);
  S.recordClose(b, "test cleanup");
}));

test("back-off and pruning: a lasting failure retries at most every 10 min; closed positions are forgotten", () => withMgmt({ tvlFloorExitMode: "enforce", tvlFloorExitLiquidityMode: "enforce" }, async () => {
  assert.equal(I.TVL_LIQUIDITY_REF_BACKOFF_MS, 10 * MIN);
  const a = mkStd("BACKOFF", { hold: false });
  const t0 = Date.now();
  let n = 0;
  const notSol = async () => { n++; return { ok: false, reason: "quote token is not SOL" }; };
  await Promise.all(I.startTvlLiquidityRefCaptures([stdRow(a)], { chainTvl: notSol, nowMs: t0 }));
  assert.equal(n, 1);
  for (const k of [3, 6, 9]) assert.deepEqual(I.startTvlLiquidityRefCaptures([stdRow(a)], { chainTvl: notSol, nowMs: t0 + k * MIN }), [], `k=${k}`);
  await Promise.all(I.startTvlLiquidityRefCaptures([stdRow(a)], { chainTvl: notSol, nowMs: t0 + 10 * MIN + 1000 }));
  assert.equal(n, 2);
  // a transient failure is retried next cycle
  const b = mkStd("TRANSIENT", { hold: false });
  let m = 0;
  for (const k of [0, 3]) await Promise.all(I.startTvlLiquidityRefCaptures([stdRow(b)], { chainTvl: async () => { m++; return { ok: false, reason: "rpc" }; }, nowMs: t0 + k * MIN }));
  assert.equal(m, 2);
  assert.equal(I.tvlLiquidityRefMemoryHas(a), true);
  S.recordClose(a, "test cleanup"); S.recordClose(b, "test cleanup");
  I.startTvlLiquidityRefCaptures([], { chainTvl: notSol, nowMs: t0 + 20 * MIN });
  assert.equal(I.tvlLiquidityRefMemoryHas(a), false, "pruned once closed");
  assert.equal(I.tvlLiquidityRefMemoryHas(b), false);
}));

// ── Property: the gate can only remove closes ─────────────────────────────────────────
// `oldDecision` RE-IMPLEMENTS the HEAD (fac7136…1684920) decision of index.js checkTvlFloorExit from
// that code: the TVL streak, the distress gate (input from the same helper functions HEAD calls),
// a fresh below-minimum reading completing the proof, the on-chain verdict (unavailable → nothing,
// disagree → streak cleared), hands-off, the distress gate in its mode, master enforce, and the
// reason string. It runs on a snapshot of the position's TVL streak taken BEFORE each step, so
// legacy / corrupt stored state is shared by both sides.
function oldDecision(snap, { p, tracked, chain, handsOff, held }, nowMs) {
  const mgmt = config.management;
  const cfg = tvlFloorExitConfig(mgmt);
  const dcfg = tvlFloorDistressConfig(mgmt);
  if (cfg.mode === "off") return { tvl: null, fire: false };
  let distressIn;
  if (dcfg.mode !== "off" && p.tvl_floor_reading?.ok === true) {
    try {
      const pnl = distressPnlFromReading(holdThinLimitReading(p, tracked, mgmt), tracked);
      const binStep = Number.isFinite(p.bin_step) && p.bin_step > 0 ? p.bin_step : null;
      const activeBin = Number.isInteger(p.active_bin) ? p.active_bin : null;
      const ref = distressRefBin(tracked, activeBin);
      distressIn = { verdict: evaluateTvlFloorDistress({ pnlPct: pnl.pnl_pct, rawPnlPct: pnl.raw_pnl_pct, pnlReason: pnl.reason, activeBin, entryBin: ref.bin, binStep, refSource: ref.source,
        priceUnavailable: null, volumeUsd: p.tvl_floor_volume_usd ?? null, tvlUsd: p.tvl_floor_reading.tvl_usd, timeframeMinutes: 60 }, dcfg) };
    } catch { distressIn = undefined; }
  }
  const prev = snap || null;
  const res = advanceTvlFloorStreak(prev, p.tvl_floor_reading, cfg, nowMs);
  if (res.event === "ignored" && res.streak === prev) return { tvl: prev, fire: false };
  let tvl = res.streak ? (res.event === "started" || res.event === "restarted" ? res.streak : { ...res.streak, confirmed_at: null }) : null;
  if (distressIn !== undefined && tvl && dcfg.mode !== "off") {
    const fresh = res.event === "started" || res.event === "restarted";
    tvl = { ...tvl, distress: advanceTvlFloorDistress(fresh ? null : (tvl.distress ?? null), distressIn.verdict, res.event, nowMs, tvl.count) };
  }
  if (!res.ready || (res.event !== "counted" && res.event !== "merged")) return { tvl, fire: false };
  const check = crossCheckTvlFloor(chain, cfg);
  if (check.verdict === "unavailable") return { tvl, fire: false };
  if (check.verdict === "disagree") return { tvl: null, fire: false };
  if (handsOff) return { tvl, fire: false };
  const gateOn = dcfg.mode !== "off";
  const gate = gateOn ? tvlFloorDistressGate(tvl.distress, cfg, nowMs, tvl.count) : null;
  if (gateOn && !gate.ok && dcfg.mode === "enforce") return { tvl, fire: false };
  if (cfg.mode !== "enforce") return { tvl, fire: false };
  const evidence = gateOn && gate.ok ? distressEvidenceText(gate.current, dcfg) : "";
  return { tvl, fire: true, reason: buildTvlFloorExit({ streak: tvl, chainTvlUsd: check.chain_tvl_usd, cfg, held, evidence }).reason };
}

test("property: new fires ⊆ old fires under flips of all three mode keys, HOLD / hands-off, unknown readings and corrupt state; liquidity off = the old rule, reasons included", async () => {
  const { handsOffActive } = await import("../hands-off.js");
  const MASTER = ["enforce", "enforce", "enforce", "shadow", "off", "ENFORCE", "bogus", undefined, null];
  const DIST = ["enforce", "shadow", "off", "off", "OFF", "nonsense", undefined, null, 7];
  const LIQ = ["enforce", "enforce", "shadow", "off", "off", "off", "OFF", "bogus", undefined, null, 3];
  let oldFires = 0, newFires = 0, removed = 0, steps = 0, offSteps = 0, offFires = 0;
  for (let run = 0; run < 110; run++) {
    const r = rng(31_000 + run);
    await withMgmt({ tvlFloorExitMode: "enforce", tvlFloorExitDistressMode: "enforce", tvlFloorExitLiquidityMode: "enforce" }, async () => {
      const a = mkStd(`PROP${run}`, { hold: r() < 0.5 });
      if (r() < 0.7) S.noteTvlLiquidityRef(a, { at: new Date().toISOString(), price: 1, liquidity: r() < 0.1 ? 0.01 : 50, degenerate: false, source: "first_cycle" });
      let t = Date.now() - 6 * 3600_000;
      let mode = "enforce", dmode = pick(r, ["enforce", "shadow", "off"]), lmode = pick(r, ["enforce", "shadow", "off"]);
      for (let i = 0; i < 30; i++) {
        t += Math.round((r() < 0.1 ? 0.5 : 1 + r() * (r() < 0.05 ? 40 : 4)) * MIN);
        if (r() < 0.12) mode = pick(r, MASTER);
        if (r() < 0.12) dmode = pick(r, DIST);
        if (r() < 0.15) lmode = pick(r, LIQ);
        config.management.tvlFloorExitMode = mode;
        config.management.tvlFloorExitDistressMode = dmode;
        config.management.tvlFloorExitLiquidityMode = lmode;
        const cfg = tvlFloorExitConfig(config.management);
        if (r() < 0.08) S.setPositionHold(a, !(pos(a).hold_mode === true));
        if (pos(a).hold_mode === true && r() < 0.1) S.setPositionHandsOff(a, new Date(Date.now() + 3600_000).toISOString());
        else if (pos(a).hands_off_until && r() < 0.3) S.setPositionHandsOff(a, null);
        // legacy / corrupt stored state (shared: the oracle reads the same snapshot)
        const c = r();
        if (c < 0.04 && pos(a).tvl_floor_exit) {
          pos(a).tvl_floor_exit = { count: Math.max(1, Math.floor(r() * 4)), first_at: new Date(t - 8 * MIN).toISOString(), last_at: new Date(t - 2 * MIN).toISOString(), first_tvl_usd: 9000, last_tvl_usd: 9000, max_tvl_usd: 9000 };
        } else if (c < 0.12 && pos(a).tvl_floor_exit) {
          pos(a).tvl_floor_exit.liquidity = pick(r, [
            { count: 1e9, first_at: new Date(t - 60 * MIN).toISOString(), last_at: new Date(t - 2 * MIN).toISOString(), last: { at: new Date(t).toISOString(), verdict: "left", ratio: 0.1 } },
            { count: -3, first_at: "x", last_at: "y" }, { count: NaN }, "garbage", 0, [], { count: 2, held_back: false },
            { count: 50, first_at: new Date(t - 90 * MIN).toISOString(), last_at: new Date(t - MIN).toISOString(), last: { at: new Date(t).toISOString(), verdict: "left", ratio: 0.2 } },
          ]);
        } else if (c < 0.15 && pos(a).tvl_floor_exit) {
          pos(a).tvl_floor_exit.distress = pick(r, [{ count: 1e9, first_at: new Date(t - 60 * MIN).toISOString(), last_at: new Date(t).toISOString() }, "garbage", { count: 2.5 }]);
        }
        const reading = r() < 0.08 ? { ok: false, reason: "fetch failed" } : { ok: true, tvl_usd: r() < 0.15 ? 10000 + r() * 5000 : 2000 + r() * 8000 };
        const ck = r();
        const reserves = r() < 0.15 ? {} : { x: r() * 30, y: r() * 60, price: 1, active_bin: -600, bin_step: 100 };
        const chain = ck < 0.08 ? { ok: false, reason: "rpc" } : { ok: true, tvl_usd: ck < 0.16 ? 12000 : 8000, ...reserves };
        const reader = ck > 0.97 ? async () => { throw new Error("boom"); } : async () => chain;
        const handsOff = handsOffActive(pos(a));
        const p = {
          position: a, pool: pos(a).pool, pair: pos(a).pool_name, bin_step: 100,
          pnl_pct: r() < 0.15 ? NaN : -30 + r() * 45, active_bin: r() < 0.1 ? null : -560 - Math.round(r() * 60),
          pnl_management_ready: r() < 0.1 ? false : undefined,
          tvl_floor_reading: reading, tvl_floor_volume_usd: r() < 0.15 ? null : r() * 60000,
          ...(r() < 0.12 ? {} : { liq_x_amount: r() * 2, liq_y_amount: r() * 2, fee_x_amount_raw: 0, fee_y_amount_raw: 0 }),
        };
        const snap = pos(a).tvl_floor_exit ? JSON.parse(JSON.stringify(pos(a).tvl_floor_exit)) : null;
        const held = pos(a).hold_mode === true;
        const o = oldDecision(snap, { p, tracked: pos(a), chain: ck > 0.97 ? { ok: false, reason: "read failed" } : chain, handsOff, held }, t);
        const ex = await I.checkTvlFloorExit(p, cfg, held, { chainTvl: reader, nowMs: t });
        const fired = !!ex;
        steps++;
        if (o.fire) oldFires++;
        if (fired) newFires++;
        if (o.fire && !fired) removed++;
        assert.ok(!fired || o.fire, `run ${run} step ${i}: the new code fired where the old one did not`);
        if (tvlFloorLiquidityConfig(config.management).mode === "off") {
          offSteps++;
          if (fired) offFires++;
          assert.equal(fired, o.fire, `run ${run} step ${i}: liquidity off must equal the old rule`);
          if (fired) assert.equal(ex.reason, o.reason, `run ${run} step ${i}: reason`);
        } else if (fired && tvlFloorLiquidityConfig(config.management).mode === "enforce") {
          assert.match(ex.reason, /of the pool's liquidity withdrawn since/, "an enforce fire carries the liquidity evidence");
        }
        if (o.fire && !fired) assert.equal(holdOverrideActive(pos(a), config.management, "tvl_floor"), false, `run ${run} step ${i}: held back but the stamp opens`);
        assert.equal(pos(a).tvl_floor_exit?.count ?? null, o.tvl?.count ?? null, `run ${run} step ${i}: the TVL streak is unchanged by the gate`);
      }
      S.recordClose(a, "test cleanup");
    });
  }
  console.log(`property: ${steps} steps, ${oldFires} old fires, ${newFires} new fires, ${removed} removed, ${offSteps} steps with the gate off (${offFires} fires)`);
  assert.ok(steps >= 3000);
  assert.ok(oldFires > 20, `the sequences exercise the rule (${oldFires} old fires)`);
  assert.ok(removed > 0, "the gate removed some closes");
  assert.ok(newFires > 0, "the gate let some closes through");
  assert.ok(offSteps > 300 && offFires > 0, "the gate-off branch is exercised");
});

// ── Historical bounds (exact reserves unknown): U ≤ R ≤ U / p ──────────────────────────
// U = pool USD TVL ÷ TVL at entry (first snapshot), p = price ratio since entry. Valued at the entry
// price, C(t) lies between the pool's value at the current price and that ÷ p (SOL/USD drift and
// the own share ignored). certain_hold: U > 0.5 on every reading of the TVL streak; certain_close:
// the replay of TVL + distress + liquidity fires even with R = the upper bound.
const BOUNDS = JSON.parse(fs.readFileSync(new URL("./fixtures/tvl-floor-liquidity-bounds.json", import.meta.url), "utf8"));
const CASES = JSON.parse(fs.readFileSync(new URL("./fixtures/tvl-floor-distress-cases.json", import.meta.url), "utf8")).cases;
function replayBound(c, entryTvl, entryBin, which) {
  const cfg = tvlFloorExitConfig({});
  let tvl = null, dist = null, liq = null;
  for (const r of c.readings) {
    const t = Date.parse(r.at);
    const res = advanceTvlFloorStreak(tvl, { ok: true, tvl_usd: r.tvl_usd }, cfg, t);
    tvl = res.streak;
    if (!tvl) { dist = null; liq = null; continue; }
    const fresh = res.event === "started" || res.event === "restarted";
    const v = evaluateTvlFloorDistress({ pnlPct: r.pnl_pct, activeBin: r.active_bin, entryBin, binStep: c.bin_step, volumeUsd: r.volume_usd, tvlUsd: r.tvl_usd, timeframeMinutes: 60 });
    dist = advanceTvlFloorDistress(fresh ? null : dist, v, res.event, t, tvl.count);
    const U = r.tvl_usd / entryTvl, p = (1 + c.bin_step / 1e4) ** (r.active_bin - entryBin);
    const ratio = which === "hi" ? (p <= 1 ? U / p : U) : which === "lo" ? (p <= 1 ? U : U / p) : 0;
    liq = advanceTvlFloorLiquidity(fresh ? null : liq, { verdict: ratio <= leftRatio ? "left" : "stayed", ratio, withdrawn_pct: (1 - ratio) * 100 }, res.event, t, tvl.count);
    const live = res.ready && (res.event === "counted" || res.event === "merged");
    if (live && tvlFloorDistressGate(dist, cfg, t, tvl.count).ok && tvlFloorLiquidityGate(liq, t, tvl.count).ok) return r.at;
  }
  return null;
}
const leftRatio = L.leftRatioOf(TVL_LIQUIDITY_DEFAULTS);
test("historical bounds: which known cases the gate certainly holds back / certainly lets close", () => {
  const byId = Object.fromEntries(CASES.map((c) => [c.id, c]));
  const got = {};
  for (const b of BOUNDS.cases) {
    const c = byId[b.id] || { readings: b.readings, bin_step: b.bin_step };
    const worst = replayBound(c, b.entry_tvl, b.entry_bin, "hi"), best = replayBound(c, b.entry_tvl, b.entry_bin, "lo"), old = replayBound(c, b.entry_tvl, b.entry_bin, "none");
    got[b.id] = worst ? "certain_close" : best ? "undetermined" : "certain_hold";
    assert.equal(got[b.id], b.expect, `${b.id} ${b.pair}`);
    if (b.expect === "certain_close") assert.ok(old, `${b.id}: the distress rule fired too`);
  }
  assert.deepEqual(Object.keys(got).sort(), BOUNDS.cases.map((b) => b.id).sort());
});

// ── Wiring ────────────────────────────────────────────────────────────────────────────
test("wiring: leaf module, order of the gates, one call site, reference capture before the exit loop", () => {
  const src = fs.readFileSync(new URL("../tvl-floor-liquidity.js", import.meta.url), "utf8");
  assert.deepEqual([...src.matchAll(/^import .* from "(.*)";$/gm)].map((m) => m[1]), ["./rule-mode.js"]);
  assert.doesNotMatch(src, /fetch\(|await /);
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  // after the distress gate's held-back return, before the exit is built
  assert.match(idx, /\/\/ Distress gate: the TVL proof stands[\s\S]{0,2200}return null;\s*\}\s*\/\/ Liquidity gate \(tvl-floor-liquidity\.js, 2026-11-29\): the TVL proof and the distress gate stand;[\s\S]{0,2600}const exit = buildTvlFloorExit\(/);
  // the relative shadow's record-only hook stays on the TVL-only proof, before hands-off and both gates
  assert.match(idx, /noteTvlFloorReadyForShadow\(p\); \/\/ record only[^\n]*\n\s*\/\/ Operator hands-off/);
  assert.match(idx, /startTvlLiquidityRefCaptures\(positionData\);\s*const tvlLiqReads = await prefetchTvlLiquidityReads\(positionData\);\s*for \(const p of positionData\) \{/);
  assert.match(idx, /const tvlFloorExit = await checkTvlFloorExit\(p, tvlFloorCfg, operatorHold, \{ prefetched: tvlLiqReads, cycleRows: positionData \}\);/);
  assert.equal((idx.match(/startTvlLiquidityRefCaptures\(/g) || []).length, 2); // definition + the cycle call
  const ho = fs.readFileSync(new URL("../hold-override.js", import.meta.url), "utf8");
  assert.match(ho, /tvlFloorLiquidityConfig\(mgmt, \{ warn: null \}\)\.mode === "enforce" && tracked\?\.tvl_floor_exit\?\.liquidity\?\.held_back === true/);
});
