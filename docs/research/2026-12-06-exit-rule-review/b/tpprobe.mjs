import { loadPerf, loadPositions, loadPollerTicks } from "./load.mjs";
const perf = loadPerf().filter(r => r.recorded_at >= "2026-10-20" && !r.rebalance_leg);
const P = await loadPositions();
const want = new Set(perf.map(r => r.position));
const tk = await loadPollerTicks(want);
for (const r of perf) {
  const d = P.get(r.position)?.data || {}; const t = tk.get(r.position); if (!t) continue;
  const graceEnd = d.adopted_at ? Date.parse(d.adopted_at) + 3600e3 : 0;
  let run = 0, first = null;
  for (let i = 0; i < t.t.length; i++) {
    if (t.t[i] < graceEnd) continue;
    if (t.p[i] >= 20.5) { run++; if (run >= 6 && !first) first = t.t[i]; } else run = 0;
  }
  if (first) console.log(r.pool_name, r.exit_family, r.owner || (r.adopted ? "operator" : "bot"), "held", d.hold_mode, d.hold_set_at, ">=20.5 sustained at", new Date(first).toISOString(), "close", r.recorded_at, r.pnl_pct);
}
