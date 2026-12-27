// Driver for test/redeposit-basis.test.js (not a test file itself): runs one deterministic
// scenario — random Meteora totals (top-ups, withdrawals, round trips, split index, claims,
// garbage, failed /pnl refreshes, failed signature reads, pending bot flows, price moves) —
// through the REAL valuation (tools/pnl.js buildPositionsFromMapForTests) and the real exit
// evaluator (state.updatePnlAndCheckExits; the hold sync functions on HOLD) of the tree at
// `cfg.root`, and writes every step to `cfg.out` as JSON. Run in its own process so a whole other
// tree (the base commit) can be loaded with its own module instances and its own data dir.
//   node test/redeposit-driver.js <cfg.json>
//   cfg = { root, out, mode, seeds: [..], steps, sentinels, script? }
//   script = { capital, held, active, x, y, steps: [{ at, dep, wd, fees }] } — a fixed sequence
//   (the EET-SOL fixture) run before the random seeds, reported as seed 0.
//   cfg.adopted = [{ name, held, solMode?, steps: [{ min, y, dep, wd, fees, topUp? }] }] — positions
//   valued while untracked on step 0 and adopted from that row (state.adoptOrphanPosition), then
//   read on every later step (test/pre-adoption-basis.test.js); reported as seed = name.
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { mock } from "node:test";

const cfg = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

const NOW0 = Date.parse("2026-12-05T23:35:13Z");
mock.timers.enable({ apis: ["Date"], now: NOW0 });
const imp = (f) => import(pathToFileURL(path.join(cfg.root, f)).href);
const pnl = await imp("tools/pnl.js");
const state = await imp("state.js");
const { config } = await imp("config.js");
config.screening.degenLaneMode = "off"; // degen lane (2026-12-27) postdates the base tree: off = byte-identical (proves it)
await state.ensureStateInitialized?.();
config.management.redepositBasisMode = cfg.mode;
config.management.marketPnlDisplayEnabled = false;
// The tx-unindexed guard (2026-12-21) did not exist in the base tree and this driver changes the
// signature of a fake position (no account stamp): off, so the differential stays about the
// re-deposit module — and pins that the guard off leaves rows, exits and state as the base's.
config.management.txUnindexedGuardMode = "off";
config.pnl.signatureCheckIntervalSec = 1;

const SOL = config.tokens.SOL;
const XMINT = "7KJsCRb37c3KagUw9tvRydXcKTXKpkQvPYgZEG51pump";
const WALLET = "HMBFSUujee6zrvBmSKVDh6LqnYfjzUzHqCeU4YzhDRgp";
const SOL_USD = 59.04;
const BIN_STEP = 100;
const perBaseAt = (bin) => Math.pow(1 + BIN_STEP / 1e4, bin) * 1e-3;
const json = (v) => (v === undefined ? null : JSON.parse(JSON.stringify(v)));
function mulberry32(a) { return function () { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }

let cur = null; // { pos, pool, x, y, active, dep, wd, fees, sig, fail, sigFail }
const jsonRes = (body, status = 200) => ({ ok: status >= 200 && status < 300, status, statusText: "x", headers: new Headers(), json: async () => body, text: async () => JSON.stringify(body) });
globalThis.fetch = (url) => {
  const u = String(url);
  if (u.includes("datapi.jup.ag")) {
    const nowIso = new Date(Date.now() - 3000).toISOString();
    return Promise.resolve(jsonRes([
      { id: SOL, usdPrice: SOL_USD, updatedAt: nowIso, symbol: "SOL" },
      { id: XMINT, usdPrice: perBaseAt(cur.active) * SOL_USD, updatedAt: nowIso, symbol: "EET" },
    ]));
  }
  if (u.includes("/pnl?")) {
    if (cur.fail) return Promise.resolve(jsonRes({ error: "x" }, 500));
    return Promise.resolve(jsonRes({ positions: [{
      positionAddress: cur.pos, poolAddress: cur.pool, owner: WALLET,
      allTimeDeposits: { total: { sol: cur.dep, usd: Number(cur.dep) * SOL_USD } },
      allTimeWithdrawals: { total: { sol: cur.wd, usd: Number(cur.wd) * SOL_USD } },
      allTimeFees: { total: { sol: cur.fees, usd: cur.fees * SOL_USD } },
      createdAt: 1_796_512_428, tokenX: "EET", tokenY: "SOL", feePerTvl24h: 4, isOutOfRange: false,
    }] }));
  }
  return Promise.reject(new Error("no pool detail in this test"));
};
pnl.setLatestSigReaderForTests(() => (cur.sigFail ? undefined : cur.sig));

function decodedMap() {
  const lower = -653, upper = -584;
  return new Map([[cur.pool, {
    lbPair: { tokenXMint: { toString: () => XMINT }, tokenYMint: { toString: () => SOL }, activeId: cur.active, binStep: BIN_STEP },
    tokenX: { mint: { decimals: 6 } }, tokenY: { mint: { decimals: 9 } },
    lbPairPositionsData: [{
      publicKey: { toString: () => cur.pos },
      positionData: {
        lowerBinId: lower, upperBinId: upper,
        totalXAmount: String(Math.round(cur.x * 1e6)), totalYAmount: String(Math.round(cur.y * 1e9)),
        feeX: "0", feeY: "0",
        positionBinData: [{ binId: lower, positionXAmount: "0", positionYAmount: String(Math.round(cur.y * 1e9)) }, { binId: upper, positionXAmount: String(Math.round(cur.x * 1e6)), positionYAmount: "0" }],
      },
    }],
  }]]);
}

const SENTINELS = { trailing_active: true, pending_exit_action: "SENTINEL", pending_exit_count: 1, pending_exit_started_at: "2026-01-01T00:00:00.000Z", pnl_tick_history: [99] };
const out = [];
async function stepOnce({ seed, i, now, held, capital, tr }) {
  if (cfg.sentinels) Object.assign(tr, json(SENTINELS));
  const pre = json(tr);
  const pendingLive = !!state.pendingFlowFor(tr, now);
  const rows = (await pnl.buildPositionsFromMapForTests(WALLET, decodedMap())).positions;
  const row = rows.find((r) => r.position === cur.pos) || null;
  const postVal = json(state.getTrackedPosition(cur.pos));
  let exit = null;
  if (row) {
    if (held) {
      state.noteHoldRangeReading?.(cur.pos, row, config.management);
      state.noteHoldCapitalReading?.(cur.pos, row, config.management, { nowMs: now });
      state.noteHoldPeakReading?.(cur.pos, row.pnl_pct, now);
    } else {
      exit = json(state.updatePnlAndCheckExits(cur.pos, row, config.management, { nowMs: now }));
    }
  }
  void seed;
  return { i, now, held, capital, fail: cur.fail, pendingLive, row: json(row), exit, pre, postVal, post: json(state.getTrackedPosition(cur.pos)) };
}
if (cfg.script) {
  const sc = cfg.script;
  cur = { pos: "DrPosEET0" + "1".repeat(35), pool: "DrPooEET0" + "1".repeat(35), active: sc.active, x: sc.x, y: sc.y, dep: sc.steps[0].dep, wd: sc.steps[0].wd, fees: sc.steps[0].fees, sig: "e0", fail: false, sigFail: false };
  pnl.resetMeteoraCacheForTests();
  state.trackPosition({ position: cur.pos, pool: cur.pool, pool_name: "EET-SOL", strategy: "spot", bin_range: { min: -653, max: -584 }, amount_sol: sc.capital, active_bin: sc.active, bin_step: BIN_STEP, initial_value_usd: sc.capital * SOL_USD });
  if (sc.held) state.setPositionHold(cur.pos, true, "driver");
  const steps = [];
  for (let i = 0; i < sc.steps.length; i++) {
    const st = sc.steps[i];
    const now = Date.parse(st.at);
    mock.timers.setTime(now);
    if (st.dep !== cur.dep || st.wd !== cur.wd) cur.sig = `e${i}`;
    Object.assign(cur, { dep: st.dep, wd: st.wd, fees: st.fees });
    steps.push(await stepOnce({ seed: 0, i, now, held: !!sc.held, capital: sc.capital, tr: state.getTrackedPosition(cur.pos) }));
  }
  out.push({ seed: 0, steps });
}
for (const seed of cfg.seeds) {
  const rnd = mulberry32(seed * 7919 + 13);
  const capital = [0.4, 1, 3, 7.5][seed % 4];
  const held = rnd() < 0.25;
  const n = String(seed).padStart(4, "0");
  cur = {
    pos: `DrPos${n}${"1".repeat(39 - n.length)}`, pool: `DrPoo${n}${"1".repeat(39 - n.length)}`,
    active: -618, y: capital * 0.4, x: (capital * 0.6) / perBaseAt(-618),
    dep: capital, wd: 0, fees: 0, sig: "s0", fail: false, sigFail: false,
  };
  let now = NOW0 + seed * 86_400_000;
  mock.timers.setTime(now);
  pnl.resetMeteoraCacheForTests();
  pnl.resetPoolDiscoveryCacheForTests?.();
  pnl.resetPriceFeedForTests?.();
  state.trackPosition({ position: cur.pos, pool: cur.pool, pool_name: "EET-SOL", strategy: "spot", bin_range: { min: -653, max: -584 }, amount_sol: capital, active_bin: -618, bin_step: BIN_STEP, initial_value_usd: capital * SOL_USD });
  if (held) state.setPositionHold(cur.pos, true, "driver");
  let D = capital, W = 0, pendingHalf = null, sigN = 0;
  const steps = [];
  for (let i = 0; i < cfg.steps; i++) {
    now += Math.round((0.1 + rnd() * 8) * 60_000);
    mock.timers.setTime(now);
    const D0 = D, W0 = W;
    const k = rnd();
    if (pendingHalf != null && rnd() < 0.6) { W += pendingHalf; pendingHalf = null; }
    else if (k < 0.15) { const a = capital * (0.25 + rnd()); D += a; W += a * (1 + (rnd() - 0.5) * 0.12); cur.y += a * 0.02; }
    else if (k < 0.25) { const a = capital * (0.3 + rnd()); D += a; pendingHalf = a * (1 + (rnd() - 0.5) * 0.06); }
    else if (k < 0.33) { const a = capital * (0.1 + rnd() * 0.8); D += a; cur.y += a; }
    else if (k < 0.41) { const a = Math.min(cur.y * 0.9, capital * (0.1 + rnd() * 0.6)); W += a; cur.y -= a; }
    else if (k < 0.48) { cur.fees += 0.001 + rnd() * 0.05; }
    else if (k < 0.52) { D = Math.max(0.05, D - capital * 0.3); }
    else if (k < 0.56) { D += 0.000001; }
    cur.active += Math.round((rnd() - 0.5) * 6);
    if (D !== D0 || W !== W0) cur.sig = `s${++sigN}`;
    let depOut = D, wdOut = W;
    const g = rnd();
    if (g < 0.05) { depOut = [NaN, null, "", "abc", -1][Math.floor(rnd() * 5)]; }
    else if (g < 0.25) { depOut = String(D); wdOut = String(W); }
    cur.dep = depOut; cur.wd = wdOut;
    cur.fail = rnd() < 0.12;      // failed /pnl refresh: basis-only copy or {} (tools/pnl.js C3)
    cur.sigFail = rnd() < 0.05;   // failed signature read: {} on a failed refresh
    const tr = state.getTrackedPosition(cur.pos);
    tr.pending_flow = rnd() < 0.08 ? { net_sol_expected: D - W + 5, net_usd_expected: 0, at: new Date(now - 60_000).toISOString() } : null;
    steps.push(await stepOnce({ seed, i, now, held, capital, tr }));
  }
  out.push({ seed, steps });
}
let adoptedSeq = 0;
for (const sc of cfg.adopted || []) {
  config.management.solMode = true;
  const n = String(++adoptedSeq).padStart(4, "0");
  const t0 = NOW0 + (1000 + adoptedSeq) * 86_400_000;
  const load = (s, i) => Object.assign(cur, { y: s.y, dep: s.dep, wd: s.wd, fees: s.fees, sig: `a${i}` });
  cur = { pos: `DrAdP${n}${"1".repeat(39 - n.length)}`, pool: `DrAdQ${n}${"1".repeat(39 - n.length)}`, active: -618, x: 0, fail: false, sigFail: false };
  load(sc.steps[0], 0);
  mock.timers.setTime(t0);
  pnl.resetMeteoraCacheForTests();
  pnl.resetPoolDiscoveryCacheForTests?.();
  pnl.resetPriceFeedForTests?.();
  const row0 = (await pnl.buildPositionsFromMapForTests(WALLET, decodedMap())).positions[0];
  state.adoptOrphanPosition(row0);
  if (sc.held) state.setPositionHold(cur.pos, true, "driver");
  const steps = [];
  for (let i = 1; i < sc.steps.length; i++) {
    const now = t0 + sc.steps[i].min * 60_000;
    mock.timers.setTime(now);
    load(sc.steps[i], i);
    steps.push(await stepOnce({ seed: sc.name, i, now, held: !!sc.held, capital: null, tr: state.getTrackedPosition(cur.pos) }));
  }
  out.push({ seed: sc.name, steps });
}
fs.writeFileSync(cfg.out, JSON.stringify(out));
process.exit(0);
