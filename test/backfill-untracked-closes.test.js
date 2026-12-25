// scripts/backfill_untracked_closes.js — offline: Meteora's answers come from a fixture, the agent
// check is injected, the stores live in a temp data directory (json backend).
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), "backfill-closes-"));
process.env.MERIDIAN_DATA_DIR = DATA;
process.env.PERSIST_BACKEND = "json";
process.env.TELEGRAM_BOT_TOKEN = "test-token";
process.env.TELEGRAM_CHAT_ID = "1";
process.env.HIVE_MIND_URL = "https://hive.invalid";
process.env.HIVE_MIND_API_KEY = "test";

// Any network call that does not go through the injected fetch is a side effect.
const strayCalls = [];
globalThis.fetch = async (url) => { strayCalls.push(String(url)); throw new Error("network is off in this test"); };

const FIX = JSON.parse(fs.readFileSync(new URL("./fixtures/backfill-untracked-closes.json", import.meta.url), "utf8"));
const S = await import("../state.js");
const L = await import("../lessons.js");
const PM = await import("../pool-memory.js");
const { config } = await import("../config.js");
const { externalReconcilePerfRecord } = await import("../perf-record.js");
const { closedEntryFigures, meteoraTimeIso } = await import("../tools/dlmm.js");
const { ownerTag } = await import("../owner-tag.js");
const { classifyGroup, buildCloseGroups } = await import("../close-audit-group.js");
const { maxHoldCfQueue } = await import("../max-hold.js");
const { postStopVerdict } = await import("../post-stop-cooldown.js");
const { summarizeLedger } = await import("../ledger-truth.js");
const B = await import("../scripts/backfill_untracked_closes.js");

const SINCE = "2026-12-24T09:28:00Z";
const UNTIL = "2026-12-25T08:29:00Z";
const LOSS = "LossSeconds11111111111111111111111111111111111";
const WIN = "WinMillis1111111111111111111111111111111111111";
const LATE = "LatePage11111111111111111111111111111111111111";
const TRACKED = "TrackedPos11111111111111111111111111111111111";
const ALPHA = "PoolAlpha11111111111111111111111111111111111";

const requested = [];
const fakeFetch = async (url) => {
  const u = new URL(url);
  assert.equal(u.searchParams.get("user"), "WalletForTest");
  assert.equal(u.searchParams.get("status"), "closed");
  requested.push(u.pathname + "?page=" + u.searchParams.get("page"));
  const page = u.searchParams.get("page");
  const body = u.pathname === "/portfolio"
    ? FIX.portfolio[page]
    : { positions: page === "1" ? FIX.positions[u.pathname.split("/")[2]] : [] };
  return { ok: true, status: 200, json: async () => structuredClone(body) };
};
const STOPPED = () => ({ ok: true, reason: "test: stopped" });
const run = (opts = {}) => {
  const lines = [];
  return B.runBackfill({ since: SINCE, until: UNTIL, wallet: "WalletForTest", fetchImpl: fakeFetch, checkAgent: STOPPED, allowJson: true, delayMs: 0, out: (l) => lines.push(l), ...opts })
    .then((r) => ({ ...r, text: lines.join("\n") }));
};
const record = (position, recorded_at, extra = {}) => ({
  position, pool: "PoolSeed", pool_name: "SEED-SOL", base_mint: "MintSeed", pnl_pct: 1, pnl_sol: 0.01, pnl_sol_net: 0.01,
  amount_sol: 1, close_reason: "Trailing TP", exit_family: "trailing_tp", recorded_at, minutes_held: 10, ...extra,
});
const snapshot = () => Object.fromEntries(fs.readdirSync(DATA).filter((f) => f.endsWith(".json")).sort().map((f) => [f, fs.readFileSync(path.join(DATA, f), "utf8")]));

// Existing data: one tracked position; records before, inside and after the outage window.
fs.writeFileSync(path.join(DATA, "lessons.json"), JSON.stringify({
  lessons: [], performance: [record("SeedA", "2026-12-24T09:00:00.000Z"), record("SeedB", "2026-12-24T22:00:00.000Z"), record("SeedC", "2026-12-25T09:00:00.000Z")],
}));
fs.writeFileSync(path.join(DATA, "pool-memory.json"), JSON.stringify({
  [ALPHA]: { name: "ALPHA-SOL", base_mint: null, deploys: [
    { closed_at: "2026-12-23T00:00:00.000Z", pnl_pct: -5, gas_adjusted_pnl_sol: -0.1 },
    { closed_at: "2026-12-25T08:40:00.000Z", pnl_pct: 3, gas_adjusted_pnl_sol: 0.01 },
  ], notes: [] },
}));
await S.initState();
S.trackPosition({ position: TRACKED, pool: ALPHA, pool_name: "ALPHA-SOL", strategy: "spot", amount_sol: 1 });

test("timestamps: seconds, milliseconds, missing", () => {
  assert.equal(meteoraTimeIso(1798140600), "2026-12-24T19:30:00.000Z");
  assert.equal(meteoraTimeIso("1798140600000"), "2026-12-24T19:30:00.000Z");
  for (const v of [null, undefined, "", 0, "x"]) assert.equal(meteoraTimeIso(v), null);
});

test("dry run selects the untracked closes of the window, oldest first, and writes nothing", async () => {
  const before = snapshot();
  const r = await run({ checkAgent: () => { throw new Error("a dry run does not ask"); } });
  assert.equal(r.code, 0);
  assert.deepEqual(r.items.map((i) => i.row.position), [LATE, WIN, LOSS]);
  assert.deepEqual(snapshot(), before);
  // stops one page after the first entirely old page; older pools are not read
  assert.deepEqual(requested.filter((u) => u.startsWith("/portfolio")).length, 5);
  assert.ok(!requested.some((u) => u.includes("PoolOld")));
  assert.match(r.text, /3 position\(s\): deposited ◎9\.3500, PnL ◎-2\.4530/);
  assert.match(r.text, /check by hand, not booked — no deposits.*: NoFigures/);
  assert.match(r.text, /dry run/);
});

test("the record is the external-reconcile adapter's, plus the backfill fields; SOL in the legacy fields", async () => {
  assert.equal(config.management.solMode, true);
  const { items } = await run();
  const { row, perf } = items.find((i) => i.row.position === LOSS);
  const entry = FIX.positions[ALPHA].find((p) => p.positionAddress === LOSS);
  const adapter = externalReconcilePerfRecord({
    tracked: row, recovered: closedEntryFigures(entry, null), position_address: LOSS, reason: B.CLOSE_REASON,
    adoptionLifetime: null, adoptionRebaseSkipped: null, minutesHeld: 120, minutesOOR: 0, closedAt: "2026-12-25T00:07:10.000Z",
  });
  const { backfilled, backfill_note, minutes_in_range, ...rest } = perf;
  const { minutes_in_range: _observed, ...expected } = adapter;
  assert.deepEqual(rest, expected);
  assert.equal(backfilled, true);
  assert.ok(backfill_note);
  assert.equal(minutes_in_range, null);
  assert.equal(perf.pnl_source, "external_reconcile");
  assert.equal(perf.pnl_sol, -2.679);
  assert.equal(perf.pnl_usd_true, -259.7);
  assert.equal(perf.initial_value_usd, 6.85); // legacy field: SOL under solMode
  assert.equal(perf.final_value_usd, 4.021);
  assert.equal(perf.fees_earned_usd, 0.15);
  assert.equal(perf.deposit_usd_true, 685);
  for (const k of ["peak_pnl_pct", "mfe_pnl_pct", "mae_pnl_pct", "entry_mcap", "entry_tvl", "adoption_pre_pnl_sol"]) assert.equal(perf[k], null, k);
  assert.equal(perf.adopted_at, undefined);
  assert.equal(perf.range_width_bins, 69);
  // an unknown upper bin is not read as bin 0
  assert.equal(items.find((i) => i.row.position === WIN).perf.range_width_bins, null);
});

test("solMode off: the legacy fields carry USD", () => {
  config.management.solMode = false;
  try {
    const entry = FIX.positions[ALPHA].find((p) => p.positionAddress === LOSS);
    const { perf } = B.buildBackfill(FIX.portfolio["1"].pools[0], entry, { backfilledAt: UNTIL });
    assert.equal(perf.initial_value_usd, 685);
    assert.equal(perf.pnl_sol, -2.679);
  } finally { config.management.solMode = true; }
});

test("--apply is refused while the agent runs, also when it starts during the listing", async () => {
  const before = snapshot();
  const live = await run({ apply: true, checkAgent: () => ({ ok: false, reason: "PM2 app 'meridian' is online" }) });
  assert.equal(live.code, 3);
  assert.match(live.text, /refusing --apply: PM2 app 'meridian' is online/);
  let calls = 0;
  const late = await run({ apply: true, checkAgent: () => (++calls === 1 ? STOPPED() : { ok: false, reason: "started" }) });
  assert.equal(late.code, 3);
  assert.match(late.text, /nothing written/);
  assert.deepEqual(snapshot(), before);
});

test("a failed or malformed Meteora read aborts with nothing written", async () => {
  const before = snapshot();
  await assert.rejects(run({ apply: true, fetchImpl: async () => ({ ok: false, status: 503 }) }), /HTTP 503/);
  await assert.rejects(run({ apply: true, fetchImpl: async () => ({ ok: true, json: async () => ({ data: [] }) }) }), /no pools list/);
  assert.deepEqual(snapshot(), before);
});

test("--apply writes row, record and pool deploy, in time order, without side effects", async () => {
  const configFile = path.join(DATA, "user-config.json");
  const eventsBefore = JSON.stringify(JSON.parse(fs.readFileSync(path.join(DATA, "state.json"), "utf8")).recentEvents);
  const r = await run({ apply: true });
  assert.equal(r.code, 0);
  assert.match(r.text, /written and read back: 3 registry row\(s\), 3 performance record\(s\), 3 pool deploy\(s\)/);

  const row = S.peekTrackedPosition(LOSS);
  assert.equal(row.closed, true);
  assert.equal(row.closed_at, "2026-12-25T00:07:10.000Z");
  assert.equal(row.deployed_at, meteoraTimeIso(1798150000));
  assert.equal(row.pool_name, "ALPHA-SOL");
  assert.equal(row.base_mint, FIX.portfolio["1"].pools[0].tokenXMint);
  assert.equal(row.external_close_source, "outage_backfill");
  assert.equal(row.external_close_pending, false);
  assert.equal(row.close_reason, B.CLOSE_REASON);
  assert.equal(row.exit_pnl_pct, -39.11);
  assert.ok(row.backfilled_at);
  assert.equal(ownerTag(row).owner, "manual");
  assert.equal(S.getTrackedPositions(true).length, 1); // only the seeded open one

  const perf = L.getAllPerformance();
  assert.deepEqual(perf.map((p) => p.position), ["SeedA", LATE, WIN, "SeedB", LOSS, "SeedC"]);
  const rec = perf.find((p) => p.position === LOSS);
  assert.equal(rec.exit_family, "external");
  assert.equal(rec.unit_era, "v3");
  assert.equal(rec.pnl_sol_net, -2.679);
  assert.equal(rec.pnl_pct, -39.11);
  assert.equal(rec.owner, "operator");
  assert.equal(rec.range_efficiency, null);

  const pool = JSON.parse(fs.readFileSync(path.join(DATA, "pool-memory.json"), "utf8"))[ALPHA];
  assert.deepEqual(pool.deploys.map((d) => d.closed_at), ["2026-12-23T00:00:00.000Z", "2026-12-25T00:07:10.000Z", "2026-12-25T08:40:00.000Z"]);
  assert.equal(pool.last_deployed_at, "2026-12-25T08:40:00.000Z");
  assert.equal(pool.cooldown_until, undefined); // a live close here would set the gas-negative cooldown

  const lessons = JSON.parse(fs.readFileSync(path.join(DATA, "lessons.json"), "utf8"));
  assert.deepEqual(lessons.lessons, []);
  assert.equal(lessons.evolutions, undefined);
  assert.equal(fs.existsSync(configFile), false); // evolution would have written it
  assert.equal(JSON.stringify(JSON.parse(fs.readFileSync(path.join(DATA, "state.json"), "utf8")).recentEvents), eventsBefore);
  assert.deepEqual(strayCalls, []); // no Telegram, no hive
});

test("a second run finds nothing; an interrupted run is completed", async () => {
  const before = snapshot();
  const again = await run({ apply: true });
  assert.equal(again.items.length, 0);
  assert.match(again.text, /nothing to add/);
  assert.deepEqual(snapshot(), before);

  // row written, record lost
  const file = path.join(DATA, "lessons.json");
  const doc = JSON.parse(fs.readFileSync(file, "utf8"));
  doc.performance = doc.performance.filter((p) => p.position !== WIN);
  fs.writeFileSync(file, JSON.stringify(doc));
  const repaired = await run({ apply: true });
  assert.deepEqual(repaired.items.map((i) => [i.row.position, i.needsRow]), [[WIN, false]]);
  assert.deepEqual(L.getAllPerformance().map((p) => p.position), ["SeedA", LATE, WIN, "SeedB", LOSS, "SeedC"]);
  // pool deploy lost: only that is written again, identical to the first one
  const poolFile = path.join(DATA, "pool-memory.json");
  const pools = JSON.parse(fs.readFileSync(poolFile, "utf8"));
  const lost = pools.PoolBeta111111111111111111111111111111111111.deploys.pop();
  fs.writeFileSync(poolFile, JSON.stringify(pools));
  const deployOnly = await run({ apply: true });
  assert.deepEqual(deployOnly.items.map((i) => [i.row.position, i.needsRow, i.needsRecord, i.needsDeploy]), [[WIN, false, false, true]]);
  assert.deepEqual(JSON.parse(fs.readFileSync(poolFile, "utf8")).PoolBeta111111111111111111111111111111111111.deploys, [lost]);
  assert.equal((await run({ apply: true })).items.length, 0);

  const beta = JSON.parse(fs.readFileSync(path.join(DATA, "pool-memory.json"), "utf8")).PoolBeta111111111111111111111111111111111111;
  assert.equal(beta.deploys.length, 1); // the deploy entry is not doubled
});

test("what later readers do with the records", () => {
  const now = Date.parse("2026-12-25T09:30:00Z");
  const perf = L.getAllPerformance();
  // audited individually while ≤ 24 h old, newest first; the queue is not cut off by an older record
  assert.deepEqual(L.getCloseAuditQueue({ now, limit: 10, version: 12 }).map((p) => p.position), ["SeedC", LOSS, "SeedB", WIN, LATE]);
  assert.deepEqual(L.getCloseAuditQueue({ now: now + 24 * 3600e3, limit: 10, version: 12 }), []);
  assert.ok(!maxHoldCfQueue(perf, { now, limit: 10 }).some((p) => p.backfilled)); // bot records only
  assert.equal(postStopVerdict(perf, ALPHA, now, config.screening, { familyOf: L.exitFamilyOf }).wouldSkip, false);
  assert.equal(classifyGroup(buildCloseGroups(perf).find((g) => g.members.some((m) => m.position === LOSS)), { now }).state, "single");
  const sum = summarizeLedger(perf.filter((p) => p.backfilled));
  assert.equal(Math.round(sum.net * 1e6) / 1e6, -2.453);
  assert.equal(sum.adopted_lifetime_scored, 0);
});

// ── Review follow-up: each case has one pool of its own, read from an injected answer ──────────
const total = (sol, usd) => ({ total: { sol, ...(usd == null ? {} : { usd }) } });
const closedEntry = (positionAddress, { dep = 1, wd = 1, fee = 0.1, pnl = 0.1, usd = true, ...extra } = {}) => ({
  positionAddress, createdAt: 1798130000, closedAt: 1798140000,
  allTimeDeposits: total(dep, usd ? dep * 100 : null), allTimeWithdrawals: total(wd, usd ? wd * 100 : null),
  allTimeFees: total(fee, usd ? fee * 100 : null), pnlSol: pnl, ...(usd ? { pnlUsd: pnl * 100 } : {}), lowerBinId: -10, upperBinId: 10, ...extra,
});
const onePool = (poolAddress, pages) => async (url) => {
  const u = new URL(url);
  const page = Number(u.searchParams.get("page"));
  const body = u.pathname === "/portfolio"
    ? { hasNext: false, pools: [{ poolAddress, tokenX: "ONE", tokenY: "SOL", tokenXMint: `Mint${poolAddress}`, binStep: 100, lastClosedAt: 1798140000 }] }
    : { positions: pages[page - 1] ?? [] };
  return { ok: true, json: async () => structuredClone(body) };
};

test("an entry without a readable close time is listed for a manual check", async () => {
  const r = await run({ fetchImpl: onePool("PoolNoTime", [[closedEntry("NoCloseTime", { closedAt: null })]]) });
  assert.equal(r.items.length, 0);
  assert.match(r.text, /check by hand, not booked — no readable close time: NoCloseTime/);
});

test("a record the sanity checks refuse is listed and gets no row", async () => {
  const entries = [
    closedEntry("UnitMix", { dep: 25, wd: 24, fee: 0.5, pnl: -0.5 }),
    closedEntry("Absurd", { dep: 30, wd: 0, fee: 0, pnl: -30 }),
    closedEntry("BelowGuard", { dep: 19, wd: 0, fee: 0, pnl: -19 }),
  ];
  const r = await run({ apply: true, fetchImpl: onePool("PoolGuard", [entries]) });
  assert.deepEqual(r.items.map((i) => i.row.position), ["BelowGuard"]);
  for (const p of ["UnitMix", "Absurd"]) {
    assert.match(r.text, new RegExp(`refused by the record sanity checks: ${p}`));
    assert.equal(S.peekTrackedPosition(p), null);
    assert.ok(!L.getAllPerformance().some((x) => x.position === p));
  }
});

test("the plan's sanity check agrees with lessons.js on every combination", async () => {
  const perfs = [];
  for (const initial of [1, 19.99, 20, 30]) for (const amount of [0.2, 0.25, 1, 30]) for (const final of [0, 1, 2, 2.01, 25, 61]) for (const fees of [0, 5]) {
    perfs.push({ position: `G${perfs.length}`, pool: null, close_reason: B.CLOSE_REASON, recorded_at: UNTIL, initial_value_usd: initial, final_value_usd: final, fees_earned_usd: fees, amount_sol: amount, pnl_sol: 0 });
  }
  const { skipped } = await L.insertBackfilledPerformance(perfs);
  assert.ok(skipped.length > 0 && skipped.length < perfs.length);
  assert.deepEqual(perfs.filter(B.refusedBySanityChecks).map((p) => p.position), skipped.map((x) => x.position));
});

test("closed positions are paged until a page brings nothing new, whatever its size", async () => {
  const pages = [[closedEntry("PageA")], [closedEntry("PageB")], [closedEntry("PageB")], [closedEntry("NeverRead")]];
  const r = await run({ fetchImpl: onePool("PoolPages", pages) });
  assert.deepEqual(r.items.map((i) => i.row.position).sort(), ["PageA", "PageB"]);
});

test("USD totals Meteora did not send are null, not 0", async () => {
  const r = await run({ apply: true, fetchImpl: onePool("PoolNoUsd", [[closedEntry("NoUsd", { usd: false })]]) });
  assert.equal(r.code, 0);
  const rec = L.getAllPerformance().find((p) => p.position === "NoUsd");
  for (const k of ["pnl_usd_true", "fees_usd_true", "deposit_usd_true"]) assert.equal(rec[k], null, k);
  assert.equal(rec.pnl_sol, 0.1);
  const row = S.peekTrackedPosition("NoUsd");
  assert.equal(row.initial_value_usd, null);
  assert.equal(row.total_fees_claimed_true_usd, null);
  assert.equal(row.total_fees_claimed_sol, 0.1);
});

test("--apply needs the pg backend unless --allow-json is given", async () => {
  const before = snapshot();
  const r = await run({ apply: true, allowJson: false, checkAgent: () => { throw new Error("refused before the agent check"); } });
  assert.equal(r.code, 3);
  assert.match(r.text, /PERSIST_BACKEND is not pg/);
  assert.deepEqual(snapshot(), before);
});

test("a pool-memory write that does not reach the disk is reported", async () => {
  // the read-back sees the old file: the deploy entry is missing there
  const file = path.join(DATA, "pool-memory.json");
  const realRename = fs.renameSync;
  fs.renameSync = (from, to) => (to === file ? undefined : realRename(from, to));
  try {
    await assert.rejects(run({ apply: true, fetchImpl: onePool("PoolLost", [[closedEntry("LostDeploy")]]) }), /not stored: LostDepl \(pool-memory deploy\)/);
  } finally { fs.renameSync = realRename; }
  const again = await run({ apply: true, fetchImpl: onePool("PoolLost", [[closedEntry("LostDeploy")]]) });
  assert.deepEqual(again.items.map((i) => [i.needsRow, i.needsRecord, i.needsDeploy]), [[false, false, true]]);
  assert.equal(PM.getPoolDeploys("PoolLost").length, 1);
});
