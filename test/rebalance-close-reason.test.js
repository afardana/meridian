// A rebalanced position's old row carries close_reason (never set by the live path before 2026-12-23: only a
// note was pushed, so the dashboard had no reason to show when the leg's perf record was never written).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "meridian-rebalance-reason-"));
process.env.MERIDIAN_DATA_DIR = dir;
process.env.PERSIST_BACKEND = "json";
process.env.DRY_RUN = "true";
process.env.OPENAI_API_KEY ||= "mock-key";
const { trackPosition, rebalancePositionState, getTrackedPosition, recordReconciledClose, ensureStateInitialized, flushState } = await import("../state.js");
await ensureStateInitialized();
test.after(async () => { await flushState(); fs.rmSync(dir, { recursive: true, force: true }); });

const track = (position) => trackPosition({
  position, pool: "POOL", pool_name: "AAA-SOL", base_mint: "MINT", strategy: "spot", amount_sol: 1, bin_range: { min: 0, max: 68 }, active_bin: 68, bin_step: 100,
});
const rebalance = (from, to) => rebalancePositionState({
  old_position_address: from, new_position_address: to, new_strategy: "spot",
  new_bin_range: { min: 10, max: 78, active: 78 }, active_bin: 78, amount_sol: 0.9, reason: "operator /rebalance",
});

test("the old row is closed with close_reason, its note is kept, the new row is tracked open", () => {
  track("OLD_A");
  rebalance("OLD_A", "NEW_A");
  const old = getTrackedPosition("OLD_A");
  assert.equal(old.closed, true);
  assert.ok(old.closed_at);
  assert.equal(old.close_reason, "rebalanced into NEW_A");
  assert.ok(old.notes.includes("Closed by rebalance: moved into NEW_A (operator /rebalance)"));
  assert.ok(!old.external_close_pending, "the leg is not queued for the external-close reconciliation");
  const next = getTrackedPosition("NEW_A");
  assert.equal(next.closed, false);
  assert.equal(next.close_reason ?? null, null);
  assert.equal(next.parent_position, "OLD_A");
  assert.equal(next.rebalance_count, 1);
});

test("the reason is on disk, and a chain names each leg's own successor", async () => {
  track("OLD_B");
  rebalance("OLD_B", "MID_B");
  rebalance("MID_B", "NEW_B");
  await flushState();
  const { positions } = JSON.parse(fs.readFileSync(path.join(dir, "state.json"), "utf8"));
  assert.equal(positions.OLD_B.close_reason, "rebalanced into MID_B");
  assert.equal(positions.MID_B.close_reason, "rebalanced into NEW_B");
  assert.equal(positions.NEW_B.closed, false);
});

test("a later reconciled close keeps the rebalance reason", () => {
  track("OLD_C");
  rebalance("OLD_C", "NEW_C");
  recordReconciledClose("OLD_C", { exitPnlPct: 1.2 });
  assert.equal(getTrackedPosition("OLD_C").close_reason, "rebalanced into NEW_C");
});
