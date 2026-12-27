// Driver for test/trail-reread-enforce.test.js (whole-tree differential): runs the same tick
// sequences through ONE tree's real state functions (poller order: confirmPeak → evaluator →
// registerExitSignal → the trailing re-read shadow + its detached re-read) in modes shadow and off,
// and prints every registration, every tracked row and every perf record as JSON. Run once against
// the base commit's tree and once against this tree; the outputs must be equal.
//
// usage: node test/trail-reread-enforce-driver.js <tree root>   (MERIDIAN_DATA_DIR = an empty dir)
process.env.OPENAI_API_KEY = "mock-key";
process.env.OPENROUTER_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import path from "node:path";
import { pathToFileURL } from "node:url";

const root = path.resolve(process.argv[2] || ".");
const imp = (f) => import(pathToFileURL(path.join(root, f)).href);
const S = await imp("state.js");
const T = await imp("trail-reread-shadow.js");
const { buildPerfRecord } = await imp("perf-record.js");
const { config } = await imp("config.js");
config.screening.degenLaneMode = "off"; // degen lane (2026-12-27) postdates the base tree: off = byte-identical (proves it)
config.management.graceBackstopStopMode = "off"; // grace backstop (2026-12-18) postdates both trees: off = byte-identical records
await S.ensureStateInitialized();

const realNow = Date.now;
const T0 = Date.parse("2026-12-17T06:00:00+07:00");
let clock = T0;
Date.now = () => clock;
const mgmt = (mode) => ({
  trailingTakeProfit: true, trailingTriggerPct: 2, trailingDropPct: 1.5, trailingMinPnlPct: null, trailingOvershootPct: 0.5,
  stopLossPct: -15, twapGuardEnabled: false, adoptedProfitGraceMinutes: 60, harvestStraddleGraceMinutes: 60,
  graceShadowEnabled: true, graceLockShadowMode: "shadow", readingGuardMode: "shadow", trailRereadShadowMode: mode, graceBackstopStopMode: "off",
});
const row = (pnl, bin) => ({ pnl_pct: pnl, effective_pnl_pct: pnl, in_range: true, active_bin: bin, lower_bin: -700, upper_bin: -400, bin_step: 100, pnl_basis: "sol", pnl_management_ready: true, pnl_quality: "valid", pair: "TRD-SOL" });
const REREADS = {
  agreeing: async (pnl, bin) => ({ status: "ok", pnl_pct: pnl - 0.1, slot: 5000 + bin + 2, slot_max: 5000 + bin + 2, endpoint: "helius#1", active_bin: bin }),
  disagreeing: async (pnl, bin) => ({ status: "ok", pnl_pct: pnl + 0.9, slot: 5000 + bin + 2, endpoint: "helius#1", active_bin: bin }),
  failing: async () => ({ status: "failed", reason: "rpc down" }),
};
// arm, first breach (cancelled), new peak, first breach, confirmed; a stop-loss tail on another position
const SEQ = [
  [0, 1.0, -500], [5, 3.0, -495], [10, 3.2, -494], [15, 3.1, -494],
  [20, 1.4, -503], [25, 1.9, -500], [30, 3.5, -493], [35, 3.6, -492], [40, 3.6, -492, false],
  [100, 1.9, -501], [105, 1.85, -501], [110, 1.8, -501],
];
const out = {};
for (const mode of ["shadow", "off"]) {
  for (const [name, reread] of Object.entries(REREADS)) {
    T._resetTrailRereadForTests();
    const a = `DIFF_${mode}_${name}`;
    clock = T0;
    S.trackPosition({ position: a, pool: "POOL_TRD", pool_name: "TRD-SOL", amount_sol: 1, initial_value_usd: 1, strategy: "spot", bin_range: { min: -700, max: -400 }, active_bin: -500, bin_step: 100 });
    const regs = [];
    for (const [t, pnl, bin, fresh = true] of SEQ) {
      clock = T0 + t * 1000;
      const p = row(pnl, bin);
      if (fresh) S.confirmPeak(a, pnl, 2);
      const exit = S.updatePnlAndCheckExits(a, p, mgmt(mode));
      const reg = S.registerExitSignal(a, exit?.action ?? null, exit?.confirm_ticks ?? 2, null, { fresh });
      const r = S.noteTrailRereadReading(a, {
        kind: "reading", source: "poller", pair: p.pair, fresh, suspect: false, ready: true, pnl, activeBin: bin, readSlot: 5000 + bin, readSlotMax: 5000 + bin, readEndpoint: "helius#0",
        capitalSol: 1, capitalRebasePending: false, peakPct: S.getTrackedPosition(a)?.peak_pnl_pct,
        exit: exit ? { action: exit.action, threshold_pnl_pct: exit.threshold_pnl_pct ?? null, peak_pnl_pct: exit.peak_pnl_pct ?? null } : null,
        registration: { fire: reg.fire === true, count: reg.count ?? 0, action: reg.action ?? null, stale: reg.stale === true },
        gate: {},
      }, mgmt(mode), clock);
      if (r?.launch) await T.runTrailReread({ read: () => reread(pnl, bin), timeoutMs: 50, now: () => clock, onResult: (res) => S.noteTrailRereadResult(a, r.launch.first_at, res) });
      regs.push([t, exit?.action ?? null, exit?.reason ?? null, reg.fire === true, reg.count ?? 0]);
      if (reg.fire) { S.recordClose(a, exit.reason); S.noteTrailRereadClosed(a, clock); break; }
    }
    const tracked = S.getTrackedPosition(a);
    const record = buildPerfRecord({ source: "closed_api", tracked, close: { position: a, pool: "POOL_TRD", pool_name: "TRD-SOL", minutes_held: 2, minutes_oor: 0 } });
    out[`${mode}_${name}`] = { regs, tracked, record };
  }
}
Date.now = realNow;
// Wall-clock fields (new Date() ignores the Date.now override) and the per-process boot id are normalised.
const wall = realNow();
process.stdout.write(JSON.stringify(out, (k, v) => {
  if (k === "boot") return "<boot>";
  if (typeof v === "string" && /^\d{4}-\d\d-\d\dT/.test(v) && Math.abs(Date.parse(v) - wall) < 3_600_000) return "<wall clock>";
  if (typeof v === "string") return v.replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z/g, (m) => (Math.abs(Date.parse(m) - wall) < 3_600_000 ? "<wall clock>" : m));
  return v;
}));
process.exit(0);
