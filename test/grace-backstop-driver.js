// Driver for test/grace-backstop-stop.test.js (whole-tree differential): runs the same tick
// sequences through ONE tree's real state functions (poller order: confirmPeak → evaluator →
// registerExitSignal) with graceBackstopStopMode off and shadow, and prints every registration,
// every tracked row and every perf record as JSON. Run once against the base commit's tree (which
// has no backstop and ignores the key) and once against this tree.
//
// usage: node test/grace-backstop-driver.js <tree root>   (MERIDIAN_DATA_DIR = an empty dir)
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(process.argv[2] || ".");
const imp = (f) => import(pathToFileURL(path.join(root, f)).href);
const S = await imp("state.js");
const { buildPerfRecord } = await imp("perf-record.js");
const { config } = await imp("config.js");
config.screening.degenLaneMode = "off"; // degen lane (2026-12-27) postdates the base tree: off = byte-identical (proves it)
await S.ensureStateInitialized();

const mgmt = (mode, over = {}) => ({
  trailingTakeProfit: true, trailingTriggerPct: 2, trailingDropPct: 1.5, trailingMinPnlPct: null, trailingOvershootPct: 0.5,
  stopLossPct: -15, twapGuardEnabled: false, adoptedProfitGraceMinutes: 60, harvestStraddleGraceMinutes: 60,
  youngStopEnabled: true, youngStopPct: -10, firstEntryProbationMode: "enforce",
  graceBackstopStopMode: mode, graceBackstopStopPct: -20, ...over,
});
const row = (pnl, bin, over = {}) => ({ pnl_pct: pnl, effective_pnl_pct: pnl, in_range: true, active_bin: bin, lower_bin: -700, upper_bin: -400, bin_step: 100, pnl_basis: "sol", pnl_management_ready: true, pnl_quality: "valid", ...over });
const minsAgo = (m) => new Date(Date.now() - m * 60_000).toISOString();
const inMin = (m) => new Date(Date.now() + m * 60_000).toISOString();

// [pnl, bin, rowOverrides?, action?]; action "endGrace" moves the grace into the past before the tick
const SCENARIOS = {
  adoption: {
    track: { adopted: true, strategy: "manual" },
    seq: [[0, -500], [-5, -505], [-16, -516], [-21, -520], [-22.5, -522], [-19, -519], [-24, -524], [-25, -525, { pnl_pct_suspicious: true }],
      [-23, -523, { flow_pending: true }], [-12, -512], [-16.5, -517, null, "endGrace"], [-16.6, -518]],
  },
  straddle: {
    track: { strategy: "spot", first_entry: true },
    setup: (p) => { p.deployed_at = minsAgo(30); p.profit_grace_until = inMin(40); p.token_age_hours_at_deploy = 2; },
    seq: [[-9, -509], [-21, -521], [-23, -523], [-18, -518], [-21.5, -521], [-26, -526], [-27, -527]],
  },
  active: {
    track: { adopted: true, strategy: "manual" }, mgmt: { profitGraceStopLossMode: "active" },
    seq: [[-10, -510], [-21, -521], [-22, -522]],
  },
  noGrace: {
    track: { strategy: "spot" },
    seq: [[-5, -505], [-21, -521], [-22, -522]],
  },
  held: {
    track: { adopted: true, strategy: "manual" }, setup: (p) => { p.hold_mode = true; },
    seq: [[-21, -521], [-30, -530]],
  },
  pendingFlow: {
    track: { adopted: true, strategy: "manual" }, setup: (p) => { p.pending_flow = { net_sol_expected: 1, at: new Date().toISOString() }; },
    seq: [[-21, -521], [-22, -522]],
  },
};

const out = {};
for (const mode of ["off", "shadow"]) {
  config.management.graceBackstopStopMode = mode; // perf-record reads config.management (no effect on a tree without the key)
  for (const [name, sc] of Object.entries(SCENARIOS)) {
    const a = `GBD_${mode}_${name}`;
    S.trackPosition({ position: a, pool: `POOL_${name}`, pool_name: `${name.toUpperCase()}-SOL`, amount_sol: 1, initial_value_usd: 1, bin_range: { min: -700, max: -400 }, active_bin: -500, bin_step: 100, ...sc.track });
    const pos = S.getTrackedPosition(a);
    if (sc.setup) sc.setup(pos);
    const m = mgmt(mode, sc.mgmt);
    const regs = [];
    for (const [pnl, bin, over, action] of sc.seq) {
      if (action === "endGrace") { const p = S.getTrackedPosition(a); p.adopted_at = minsAgo(61); }
      const r = row(pnl, bin, over || {});
      if (!r.pnl_pct_suspicious) S.confirmPeak(a, pnl, 2);
      const exit = S.updatePnlAndCheckExits(a, r, m);
      const reg = S.registerExitSignal(a, exit?.action ?? null, exit?.confirm_ticks ?? 2, null, { fresh: true });
      regs.push([pnl, exit?.action ?? null, exit?.rule ?? null, exit?.family ?? null, exit?.urgent ?? null, exit?.reason ?? null, reg.fire === true, reg.count ?? 0]);
      if (reg.fire) { S.recordClose(a, exit.reason); break; }
    }
    const tracked = S.getTrackedPosition(a);
    const record = buildPerfRecord({ source: "closed_api", tracked, close: { position: a, pool: `POOL_${name}`, pool_name: `${name.toUpperCase()}-SOL`, minutes_held: 2, minutes_oor: 0 } });
    out[`${mode}_${name}`] = { regs, tracked, record };
  }
}
// Wall-clock fields and the per-run position address are normalised.
const wall = Date.now();
process.stdout.write(JSON.stringify(out, (k, v) => {
  if (typeof v === "string") {
    const s = v.replace(/GBD_(off|shadow)_/g, "GBD_");
    return s.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, (m) => (Math.abs(Date.parse(m) - wall) < 3 * 3_600_000 ? "<wall clock>" : m));
  }
  return v;
}));
process.exit(0);
