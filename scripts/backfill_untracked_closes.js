#!/usr/bin/env node
// Backfill positions that were opened AND closed while the bot was down (outage 2026-12-24 →
// 12-25: the operator traded in the Meteora UI, the bot never saw those accounts). Such a position
// has no registry row and no performance record, so its result is missing from the ledger.
// Meteora's closed-positions API still lists it; this writes what an adopted position closed in
// the Meteora UI normally ends with: one closed registry row (operator-owned), one performance
// record (perf-record.js, pnl_source external_reconcile) and the pool-memory deploy entry.
//
// Only what Meteora reports is filled in. Peak, path, minutes in range, entry metrics and shadow
// fields stay empty. The percent is on Meteora's deposits, which count every re-deposit: for a
// position rebalanced in the UI they are larger than its capital (the SOL result is not affected).
//
// Default is a DRY RUN: reads only, prints the table, writes nothing. --apply needs the agent AND
// meridian-watchdog stopped (same check as backfill_baseline_payments.js): the live agent holds
// both stores in memory and would overwrite the write. No Telegram message, lesson, threshold
// evolution or pool cooldown. Idempotent; an interrupted run is completed by the next one.
// --apply writes to Postgres only; --allow-json permits the json backend (tests).
//
// Usage (on the VM, as the PM2 user, from the repo root):
//   node scripts/backfill_untracked_closes.js --since <ISO> [--until <ISO>] [--apply]
import "../envcrypt.js";
import { pathToFileURL } from "url";
import { config } from "../config.js";
import { usePg, query, closePool } from "../db/pool.js";
import { initAllDocStores, flushAllDocStores } from "../db/doc-store.js";
import { initState, flushState, peekTrackedPosition, buildBackfilledClosedRow, insertBackfilledClosedRow, recordReconciledClose } from "../state.js";
import { getPoolDeploys, recordPoolDeploy } from "../pool-memory.js";
import { getAllPerformance, insertBackfilledPerformance } from "../lessons.js";
import { externalReconcilePerfRecord } from "../perf-record.js";
import { closedEntryFigures, meteoraTimeIso } from "../tools/dlmm.js";
import { getWalletAddress } from "../tools/wallet.js";
import { checkAgentStopped } from "./backfill_baseline_payments.js";

export const CLOSE_REASON = "External close (backfilled: opened and closed while the bot was down)";
export const CLOSE_SOURCE = "outage_backfill";
const BACKFILL_NOTE = "Rebuilt from Meteora's closed-position data; the bot never tracked this position. Percent is on Meteora's gross deposits.";
const API = "https://dlmm.datapi.meteora.ag";
const MAX_PAGES = 200;
const PAGE_SIZE = 100;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const symbolOf = (t) => (typeof t === "string" ? t : t?.symbol) || null;
const has = (v) => v != null && v !== "" && Number.isFinite(Number(v));

/** One Meteora read; throws after 3 failed tries, so an incomplete listing is never acted on. */
async function readJson(url, listKey, { fetchImpl, delayMs }) {
  let last;
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (delayMs) await sleep(delayMs * attempt);
    try {
      const res = await fetchImpl(url, { signal: AbortSignal.timeout(15_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = await res.json();
      if (!Array.isArray(body?.[listKey])) throw new Error(`answer has no ${listKey} list`);
      return body;
    } catch (e) { last = e; }
  }
  throw new Error(`Meteora read failed (${listKey}): ${last.message}`);
}

/** Pools whose last close is at or after `sinceMs`: pages until one is entirely older, plus one more. */
export async function fetchCandidatePools(wallet, sinceMs, io) {
  const pools = new Map();
  let oldPages = 0;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const body = await readJson(`${API}/portfolio?user=${wallet}&status=closed&page=${page}`, "pools", io);
    let allOlder = true;
    for (const pool of body.pools) {
      if (!pool?.poolAddress) throw new Error("Meteora portfolio row without poolAddress — answer format changed?");
      const lastClosed = Date.parse(meteoraTimeIso(pool.lastClosedAt)); // unreadable → read the pool to be sure
      if (lastClosed < sinceMs) continue;
      allOlder = false;
      pools.set(pool.poolAddress, pool);
    }
    oldPages = allOlder ? oldPages + 1 : 0;
    if (oldPages >= 2 || !body.pools.length || body.hasNext === false) return [...pools.values()];
  }
  throw new Error(`Meteora portfolio has more than ${MAX_PAGES} pages — narrow --since`);
}

async function fetchClosedEntries(wallet, poolAddress, io) {
  const entries = new Map();
  for (let page = 1; page <= MAX_PAGES; page++) {
    const { positions } = await readJson(`${API}/positions/${poolAddress}/pnl?user=${wallet}&status=closed&pageSize=${PAGE_SIZE}&page=${page}`, "positions", io);
    const before = entries.size;
    for (const p of positions) {
      if (!p?.positionAddress) throw new Error("Meteora closed position without positionAddress — answer format changed?");
      entries.set(p.positionAddress, p);
    }
    // Not "a short page is the last one": the API may cap a page below the size asked for.
    if (entries.size === before) return [...entries.values()];
  }
  throw new Error(`pool ${poolAddress.slice(0, 8)} has more than ${MAX_PAGES} pages of closed positions`);
}

/** Registry row and performance record of one closed Meteora entry. Pure. */
export function buildBackfill(pool, entry, { backfilledAt, existingRow = null }) {
  const closedAt = meteoraTimeIso(entry.closedAt);
  const openedAt = meteoraTimeIso(entry.createdAt);
  const recovered = closedEntryFigures(entry, null);
  // The parser reads a missing figure as 0; a USD total Meteora did not send is unknown.
  if (!has(entry.pnlUsd)) recovered.pnl_usd_true = null;
  if (!has(entry.allTimeFees?.total?.usd)) recovered.fees_usd_true = null;
  if (!has(entry.allTimeDeposits?.total?.usd)) recovered.initial_usd_true = null;
  const symbols = [symbolOf(pool.tokenX), symbolOf(pool.tokenY)];
  const bin = (v) => (has(v) ? Number(v) : undefined); // undefined, not null: Number(null) is bin 0
  const row = existingRow ?? buildBackfilledClosedRow({
    position: entry.positionAddress,
    pool: pool.poolAddress,
    pool_name: symbols.every(Boolean) ? symbols.join("-") : null,
    base_mint: pool.tokenXMint || null,
    asset_profile: {
      token_x_mint: pool.tokenXMint, token_y_mint: pool.tokenYMint,
      token_x_symbol: symbols[0], token_y_symbol: symbols[1],
      source: "meteora_closed_api", validated_at: backfilledAt,
    },
    bin_range: { min: bin(entry.lowerBinId), max: bin(entry.upperBinId) },
    bin_step: has(pool.binStep) ? Number(pool.binStep) : null,
    amount_sol: recovered.initial_sol_true,
    initial_value_usd: recovered.initial_usd_true,
    deployed_at: openedAt,
  }, { closed_at: closedAt, close_reason: CLOSE_REASON, backfilled_at: backfilledAt });
  if (!existingRow && recovered.fees_usd_true == null) row.total_fees_claimed_true_usd = null;
  const heldMs = Date.parse(closedAt) - Date.parse(openedAt);
  const perf = {
    ...externalReconcilePerfRecord({
      tracked: row, recovered, position_address: entry.positionAddress, reason: CLOSE_REASON,
      adoptionLifetime: null, adoptionRebaseSkipped: null,
      minutesHeld: heldMs >= 0 ? Math.floor(heldMs / 60_000) : null, minutesOOR: 0, closedAt,
    }),
    minutes_in_range: null, // never observed
    backfilled: true,
    backfill_note: BACKFILL_NOTE,
  };
  return { row, perf, recovered };
}

/**
 * Would lessons.js refuse this record? Same two guards as its performanceEntry (not exported);
 * the test holds the two together. Under solMode the legacy "usd" figures here are SOL.
 */
export function refusedBySanityChecks(perf) {
  const { initial_value_usd: initial, final_value_usd: final, fees_earned_usd: fees, amount_sol: amount } = perf;
  if (!(initial >= 20)) return false;
  const unitMix = amount >= 0.25 && final > 0 && final <= amount * 2;
  const absurd = ((final + fees - initial) / initial) * 100 <= -90;
  return unitMix || absurd;
}

/** Why an entry cannot be booked, or null. Without these the bot's parser reads 0: a made-up result. */
function unusableReason(entry) {
  const total = (key, unit) => entry[key]?.total?.[unit];
  if (!(Number(total("allTimeDeposits", "sol")) > 0) || !has(entry.pnlSol ?? entry.pnl?.valueNative)
    || !has(total("allTimeWithdrawals", "sol")) || !has(total("allTimeFees", "sol"))) return "no deposits, withdrawals, fees or PnL in SOL";
  if (!config.management.solMode && !["allTimeDeposits", "allTimeWithdrawals", "allTimeFees"].every((k) => has(total(k, "usd")))) return "no USD totals (solMode off)";
  return null;
}

const recordsByPosition = () => new Map(getAllPerformance().map((r) => [r.position, r]));
const hasPoolDeploy = (rec) => getPoolDeploys(rec.pool).some((d) => d.closed_at === rec.recorded_at && d.pnl_pct === rec.pnl_pct);

/**
 * What is missing in the window, oldest first: { items, byHand: [{ position, why }] }. Positions
 * the bot tracks are skipped; what an interrupted run left out (row, record or pool deploy) is
 * taken again.
 */
export async function planBackfill({ wallet, sinceMs, untilMs, backfilledAt, io }) {
  const records = recordsByPosition();
  const items = [];
  const byHand = [];
  for (const pool of await fetchCandidatePools(wallet, sinceMs, io)) {
    for (const entry of await fetchClosedEntries(wallet, pool.poolAddress, io)) {
      const position = entry.positionAddress;
      const existingRow = peekTrackedPosition(position) ?? null;
      if (existingRow && !existingRow.backfilled_at) continue;
      const record = records.get(position) ?? null;
      const needsRow = !existingRow;
      const needsRecord = !record;
      const needsDeploy = record?.backfilled === true && !hasPoolDeploy(record);
      if (!needsRow && !needsRecord && !needsDeploy) continue;
      const closedMs = Date.parse(meteoraTimeIso(entry.closedAt));
      if (Number.isNaN(closedMs)) { byHand.push({ position, why: "no readable close time" }); continue; }
      if (closedMs < sinceMs || closedMs > untilMs) continue;
      const unusable = unusableReason(entry);
      if (unusable) { byHand.push({ position, why: unusable }); continue; }
      const built = buildBackfill(pool, entry, { backfilledAt, existingRow });
      if (needsRecord && refusedBySanityChecks(built.perf)) { byHand.push({ position, why: "refused by the record sanity checks" }); continue; }
      items.push({ ...built, needsRow, needsRecord, needsDeploy });
    }
  }
  items.sort((a, b) => Date.parse(a.row.closed_at) - Date.parse(b.row.closed_at));
  return { items, byHand };
}

/** The pool-memory entry of a stored record, for one that is missing (insertBackfilledPerformance writes it otherwise). */
function restorePoolDeploy(rec) {
  recordPoolDeploy(rec.pool, {
    ...rec,
    closed_at: rec.recorded_at,
    fee_earned_pct: rec.initial_value_usd > 0 ? (rec.fees_earned_usd / rec.initial_value_usd) * 100 : null,
    gas_adjusted_pnl_sol: rec.pnl_sol - rec.total_gas_sol,
  }, { backfill: true });
}

async function writeBackfill(items) {
  // Records first: a record the store refuses then never leaves a row behind.
  const { skipped } = await insertBackfilledPerformance(items.filter((i) => i.needsRecord).map((i) => i.perf));
  const stored = recordsByPosition();
  for (const { row, needsDeploy } of items) if (needsDeploy) restorePoolDeploy(stored.get(row.position));
  await flushAllDocStores();
  for (const { row, recovered, needsRow } of items) {
    if (!needsRow || !stored.has(row.position) || !insertBackfilledClosedRow(row)) continue;
    recordReconciledClose(row.position, {
      closedAt: row.closed_at,
      exitPnlPct: recovered.pnl_pct, exitPnlValue: recovered.pnl_value,
      feesValue: recovered.fees_value, feesSol: recovered.fees_sol_true,
      feesTrueUsd: recovered.fees_usd_true ?? NaN, // unknown: left as it is (null would be stored as 0)
      source: CLOSE_SOURCE, note: CLOSE_REASON,
    });
  }
  await flushState();
  // The stores log a failed write instead of throwing: read all three back from the backend.
  await initState();
  await initAllDocStores();
  const records = recordsByPosition();
  const why = new Map(skipped.map((s) => [s.position, s.why]));
  const missing = items.flatMap(({ row: { position } }) => {
    const rec = records.get(position);
    const parts = [
      !peekTrackedPosition(position) && "registry row",
      !rec && `record${why.has(position) ? `: ${why.get(position)}` : ""}`,
      rec?.backfilled && !hasPoolDeploy(rec) && "pool-memory deploy",
    ].filter(Boolean);
    return parts.length ? [`${position.slice(0, 8)} (${parts.join(", ")})`] : [];
  });
  if (missing.length) throw new Error(`not stored: ${missing.join("; ")} — see the log, then run again`);
}

async function resolveWallet() {
  if (usePg()) {
    const { rows } = await query("SELECT value FROM state_meta WHERE key = 'walletAddress'");
    if (typeof rows[0]?.value === "string") return rows[0].value;
  }
  return getWalletAddress();
}

const wib = (iso) => (iso ? new Date(Date.parse(iso) + 7 * 3600e3).toISOString().slice(5, 16).replace("T", " ") : "?");
const signed = (n, digits) => `${n >= 0 ? "+" : ""}${n.toFixed(digits)}`;

function printPlan({ items, byHand }, out) {
  out("pair           | position | opened (WIB) | closed (WIB) | deposited ◎ |      PnL ◎ |       %");
  for (const { row, recovered } of items) {
    out([
      String(row.pool_name || row.pool.slice(0, 8)).padEnd(14), row.position.slice(0, 8),
      wib(row.deployed_at).padEnd(12), wib(row.closed_at).padEnd(12),
      recovered.initial_sol_true.toFixed(4).padStart(11), signed(recovered.pnl_sol, 4).padStart(10),
      signed(recovered.pnl_pct_sol, 2).padStart(7),
    ].join(" | "));
  }
  const sum = (key) => items.reduce((s, i) => s + i.recovered[key], 0);
  out(`${items.length} position(s): deposited ◎${sum("initial_sol_true").toFixed(4)}, PnL ◎${signed(sum("pnl_sol"), 4)}`);
  for (const { position, why } of byHand) out(`check by hand, not booked — ${why}: ${position}`);
}

/** Runs the backfill; returns { code, items }. `fetchImpl`, `checkAgent`, `wallet`, `out` are injectable. */
export async function runBackfill({ since, until = null, apply = false, allowJson = false, wallet = null, fetchImpl = fetch, checkAgent = checkAgentStopped, out = console.log, delayMs = 150 }) {
  const sinceMs = Date.parse(since);
  const untilMs = until ? Date.parse(until) : Date.now();
  if (!(untilMs > sinceMs)) {
    out("usage: backfill_untracked_closes.js --since <ISO> [--until <ISO>] [--apply]");
    return { code: 2, items: [] };
  }
  if (apply && !usePg() && !allowJson) {
    out("refusing --apply: PERSIST_BACKEND is not pg — pass --allow-json to write the json files");
    return { code: 3, items: [] };
  }
  if (apply) {
    const v = checkAgent();
    if (!v.ok) { out(`refusing --apply: ${v.reason}`); return { code: 3, items: [] }; }
    out(`agent check: ${v.reason}`);
  }
  await initState();
  await initAllDocStores();
  const owner = wallet ?? await resolveWallet();
  if (!owner) throw new Error("wallet address unknown (state_meta walletAddress / WALLET_PRIVATE_KEY)");
  const plan = await planBackfill({
    wallet: owner, sinceMs, untilMs,
    backfilledAt: new Date().toISOString(), io: { fetchImpl, delayMs },
  });
  out(`window ${new Date(sinceMs).toISOString()} → ${new Date(untilMs).toISOString()}; backend ${usePg() ? "pg" : "json"}; solMode ${!!config.management.solMode}`);
  printPlan(plan, out);
  const { items } = plan;
  if (!apply) { out("(dry run — pass --apply, with the agent and its watchdog stopped, to write)"); return { code: 0, items }; }
  if (!items.length) { out("nothing to add"); return { code: 0, items }; }
  const again = checkAgent(); // the listing took a while
  if (!again.ok) { out(`agent no longer stopped: ${again.reason} — nothing written`); return { code: 3, items }; }
  await writeBackfill(items);
  out(`written and read back: ${items.filter((i) => i.needsRow).length} registry row(s), ${items.filter((i) => i.needsRecord).length} performance record(s), ${items.filter((i) => i.needsRecord || i.needsDeploy).length} pool deploy(s). Start the agent and its watchdog again now.`);
  return { code: 0, items };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const argv = process.argv.slice(2);
  const valueOf = (flag) => (argv.includes(flag) ? argv[argv.indexOf(flag) + 1] : null);
  runBackfill({ since: valueOf("--since"), until: valueOf("--until"), apply: argv.includes("--apply"), allowJson: argv.includes("--allow-json") })
    .then(({ code }) => code, (e) => { console.error(`backfill failed: ${e.message}`); return 1; })
    .then(async (code) => { await closePool(); process.exit(code); });
}
