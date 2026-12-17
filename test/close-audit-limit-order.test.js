process.env.OPENAI_API_KEY = "mock-key";
process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

// Close audit v12 (2026-12-17): a DLMM limit-order operation is never a sale or a purchase of
// the position's token. CALYPSO-SOL F3tfnHiE closed 2026-12-14 08:09:05Z with 184,752 tokens
// returned; 34 s later (25Z1ZWxC, inside the 180 s tail) the operator placed all of them into
// a limit order. Counted as a disposal for ◎0.000731 of rent, the remainder's value vanished
// and group HSvdX4Z7:2JhUca7j read wallet −◎3.394 vs ledger −◎1.109 (group_mismatch).
const A = await import("../close-audit.js");
const G = await import("../close-audit-group.js");
const { summarizeFlows, evaluateCloseAudit, isLimitOrderOperation, isPositionOperation, CLOSE_AUDIT_VERSION } = A;

const FX = JSON.parse(fs.readFileSync(new URL("./fixtures/close-audit-limit-order.json", import.meta.url), "utf8"));
const F3T = "F3tfnHiE4x1LMzjiWgVD934SzJuhjR7opLB3b28n6kfa";
const GKQ = "GkQWKMeH3tZpPmKeXBVsk7V4g6wWmXoE1iVzmy1rDwWt";
const PLACE = FX.limit_order_place_sig;
const clone = (o) => JSON.parse(JSON.stringify(o));
/** What the parent logic saw: the same transaction without its PlaceLimitOrder log line. */
const stripLimitOrderLog = (tx) => { const t = clone(tx); t.meta.logMessages = t.meta.logMessages.filter((l) => !/LimitOrder/.test(l)); return t; };
const txsOf = (sigs, { strip = false } = {}) => sigs.map((s) => (strip && s === PLACE ? stripLimitOrderLog(FX.txs[s]) : FX.txs[s]));
const records = FX.records;
const group = { id: "HSvdX4Z7:2JhUca7j", mint: FX.mint, members: [...records].sort((a, b) => a.position.localeCompare(b.position)) };
const groupFlows = (opts) => G.summarizeGroupFlows({
  members: group.members, memberTxs: new Map(Object.entries(FX.members).map(([p, sigs]) => [p, txsOf(sigs, opts)])),
  tokenTxs: txsOf(FX.token_txs, opts), wallet: FX.wallet, baseMint: FX.mint,
});

test("version bump and detection from the instruction log", () => {
  assert.equal(CLOSE_AUDIT_VERSION, 12);
  const logs = (...names) => ({ meta: { logMessages: names.map((n) => `Program log: Instruction: ${n}`) } });
  for (const n of ["PlaceLimitOrder", "CancelLimitOrder", "CloseLimitOrderIfEmpty"]) assert.equal(isLimitOrderOperation(logs(n)), true, n);
  for (const n of ["Swap2", "RemoveLiquidityByRange2", "ClaimFee2", "TransferChecked", "RouteV2"]) assert.equal(isLimitOrderOperation(logs(n)), false, n);
  // the real placement: logged by the DLMM program, and not a position operation
  const place = FX.txs[PLACE];
  assert.ok(place.meta.logMessages.includes("Program log: Instruction: PlaceLimitOrder"));
  assert.equal(isLimitOrderOperation(place), true);
  assert.equal(isPositionOperation(place), false);
});

test("CALYPSO group: group_mismatch on the parent's reading → group_incomplete (remainder went into a limit order)", () => {
  // Parent logic (placement read as an ordinary disposal): tokens net to 0, the remainder's value is gone.
  const old = G.evaluateGroupAudit(group, groupFlows({ strip: true }));
  assert.equal(old.status, "group_mismatch");
  assert.ok(Math.abs(old.wallet_sol - -3.393637) < 1e-6, `old wallet ${old.wallet_sol}`);
  assert.ok(Math.abs(old.ledger_sol - -1.108618) < 1e-6, `old ledger ${old.ledger_sol}`);
  assert.equal(old.residual_tokens, 0);
  // v12: the placement ends the count; the 184,752-token remainder was never sold.
  const flows = groupFlows();
  assert.equal(flows.tail_cutoff_kind, "limit_order");
  assert.ok(flows.tail_cutoff_tokens < -184752 && flows.tail_cutoff_tokens > -184753);
  assert.equal(flows.limit_order_ops, 0);
  const v = G.evaluateGroupAudit(group, flows);
  assert.equal(v.status, "group_incomplete");
  assert.equal(v.why, "the remainder went into a limit order before it was sold");
  assert.ok(v.residual_tokens > 184752 && v.residual_tokens < 184753, `residual ${v.residual_tokens}`);
  assert.ok(v.residual_token_sol > 2, `remainder ◎${v.residual_token_sol}`);
  assert.equal(v.retry, undefined);
  assert.equal(v.shares, undefined); // nothing allocated, nothing applied
});

// F3tfnHiE alone. Its real window also holds a sibling's close (GkQWKMeH, 10:06:52) — that
// verdict ("another position in this token overlapped") is unchanged. To show the limit-order
// effect on the individual audit, the sibling's three transactions are left out.
function f3tFlows({ strip = false, dropSibling = true } = {}) {
  const pos = txsOf(FX.members[F3T]);
  const t0 = Math.min(...pos.map((t) => t.blockTime)), t1 = Math.max(...pos.map((t) => t.blockTime)) + 180;
  const gkqLast = Math.max(...txsOf(FX.members[GKQ]).map((t) => t.blockTime));
  const other = Object.entries(FX.members).filter(([p]) => p !== F3T).flatMap(([, s]) => s);
  const wallet = txsOf([...FX.token_txs, ...other], { strip })
    .filter((t) => t.blockTime >= t0 && t.blockTime <= t1)
    .filter((t) => !dropSibling || (t.blockTime > gkqLast + 15 && !FX.members[GKQ].includes(t.signature)));
  return summarizeFlows({ posTxs: pos, walletTxs: wallet, wallet: FX.wallet, baseMint: FX.mint });
}
const f3tRecord = records.find((r) => r.position === F3T);

test("CALYPSO F3tfnHiE individual: mismatch on the parent's reading → incomplete", () => {
  const old = evaluateCloseAudit(f3tRecord, f3tFlows({ strip: true }));
  assert.equal(old.status, "mismatch");
  assert.equal(old.residual_tokens, 0);
  const v = evaluateCloseAudit(f3tRecord, f3tFlows());
  assert.equal(v.status, "incomplete");
  assert.equal(v.why, "the remainder went into a limit order before it was sold");
  assert.ok(v.residual_sol > 2);
  // the real window (sibling included): unchanged verdict
  const real = evaluateCloseAudit(f3tRecord, f3tFlows({ dropSibling: false }));
  assert.equal(real.status, "incomplete");
  assert.equal(real.why, "another position in this token overlapped");
});

// ── Synthetic cases ────────────────────────────────────────────────────────────────────────────
const W = "WALLET", M = "MINT", ATA = "WALLET_ATA", OATA = "WALLET_OTHER_ATA", OTHER = "OTHER_MINT";
const LOG = {
  place: ["Program log: Instruction: PlaceLimitOrder", "Program log: Instruction: TransferChecked"],
  cancel: ["Program log: Instruction: CancelLimitOrder", "Program log: Instruction: TransferChecked", "Program log: Instruction: CloseLimitOrderIfEmpty"],
  remove: ["Program log: Instruction: RemoveLiquidityByRange2", "Program log: Instruction: ClosePositionIfEmpty"],
  swap: ["Program log: Instruction: RouteV2", "Program log: Instruction: Swap2"],
};
const bal = (idx, owner, mint, amount) => ({ accountIndex: idx, owner, mint, uiTokenAmount: { uiAmountString: String(amount) } });
/** One transaction. `tok` [pre, post] of the wallet's account of M (index 1), `otherTok` of OTHER_MINT (index 2). */
const tx = ({ t, slot = t, sol = 0, tok = null, otherTok = null, logs = [] }) => ({
  signature: `sig-${t}-${slot}`, slot, blockTime: t,
  transaction: { message: { accountKeys: [W, ATA, OATA, "ORDER"] } },
  meta: {
    err: null, preBalances: [10e9, 2039280, 2039280, 0], postBalances: [10e9 + Math.round(sol * 1e9), 2039280, 2039280, 0],
    preTokenBalances: [...(tok ? [bal(1, W, M, tok[0])] : []), ...(otherTok ? [bal(2, W, OTHER, otherTok[0])] : [])],
    postTokenBalances: [...(tok ? [bal(1, W, M, tok[1])] : []), ...(otherTok ? [bal(2, W, OTHER, otherTok[1])] : [])],
    logMessages: logs,
  },
});
// deploy ◎1, close returns ◎0.6 + 4,000 tokens, exit swap sells them for ◎0.42 → net +◎0.02
const posTxs = [tx({ t: 100, sol: -1 }), tx({ t: 1000, sol: 0.6, tok: [0, 4000], logs: LOG.remove })];
const exitSwap = tx({ t: 1010, sol: 0.42, tok: [4000, 0], logs: LOG.swap });
const record = { pnl_sol_net: 0.02, amount_sol: 1, recorded_at: new Date(1000e3).toISOString() };
const audit = (walletTxs, rec = record) => {
  const flows = summarizeFlows({ posTxs, walletTxs, wallet: W, baseMint: M });
  return { flows, v: evaluateCloseAudit(rec, flows) };
};

test("placement in the tail after the remainder was sold: verdict as today", () => {
  // a bid placed in this pool 60 s after the exit swap: SOL into the order, the token account listed
  const bid = tx({ t: 1070, sol: -0.5007, tok: [0, 0], logs: LOG.place });
  const before = audit([exitSwap, stripLimitOrderLog(bid)]).v;
  const { flows, v } = audit([exitSwap, bid]);
  assert.equal(before.status, "ok");
  assert.equal(v.status, "ok");
  assert.equal(v.net_sol, before.net_sol);
  assert.equal(flows.tail_cutoff_kind, "limit_order");
  assert.equal(flows.tail_excluded, 1);
});

test("cancel returning SOL in the tail is not income", () => {
  const cancel = tx({ t: 1100, sol: 0.75, tok: [0, 0], logs: LOG.cancel });
  const { flows, v } = audit([exitSwap, cancel]);
  assert.equal(v.status, "ok");
  assert.ok(Math.abs(flows.net_sol - 0.02) < 1e-9);
  // with the remainder still unsold, a cancel in the tail stops the count with its own reason
  const late = audit([cancel]).v;
  assert.equal(late.status, "incomplete");
  assert.equal(late.why, "a limit order in this token was cancelled or closed before this one's remainder was sold");
});

test("the remainder placed into an ask before it was sold → incomplete, never a mismatch", () => {
  const ask = tx({ t: 1034, sol: -0.000731, tok: [4000, 0], logs: LOG.place });
  assert.equal(audit([stripLimitOrderLog(ask)]).v.status, "mismatch");
  const { v } = audit([ask]);
  assert.equal(v.status, "incomplete");
  assert.equal(v.why, "the remainder went into a limit order before it was sold");
});

test("a limit order in another mint has no effect", () => {
  const otherLife = tx({ t: 500, sol: -0.3, otherTok: [100, 0], logs: LOG.place });
  const otherTail = tx({ t: 1050, sol: 0.3, otherTok: [0, 100], logs: LOG.cancel });
  const base = audit([exitSwap]);
  const { flows, v } = audit([exitSwap, otherLife, otherTail]);
  assert.equal(v.status, base.v.status);
  assert.equal(v.net_sol, base.v.net_sol);
  assert.equal(flows.limit_order_ops, 0);
  assert.equal(flows.tail_cutoff_time, null);
});

test("a limit order moving this token during the position's life → incomplete (individual and group)", () => {
  // the operator sells 1,000 of the position's tokens into an ask mid-life, cancels it unfilled later
  const place = tx({ t: 400, sol: -0.000731, tok: [0, 0], logs: LOG.place });
  place.meta.preTokenBalances = [bal(1, W, M, 1000)];
  const cancel = tx({ t: 600, sol: 0.000731, tok: [0, 1000], logs: LOG.cancel });
  const { flows, v } = audit([exitSwap, place, cancel]);
  assert.equal(flows.limit_order_ops, 2);
  assert.equal(v.status, "incomplete");
  assert.equal(v.why, "a limit order in this token overlapped");
  // A SOL-only order in this pool during the life (token account listed, no token moved) is
  // simply not counted: no verdict change.
  const bid = tx({ t: 400, sol: -0.5, tok: [0, 0], logs: LOG.place });
  const bidCancel = tx({ t: 600, sol: 0.5, tok: [0, 0], logs: LOG.cancel });
  const quiet = audit([exitSwap, bid, bidCancel]);
  assert.equal(quiet.flows.limit_order_ops, 0);
  assert.equal(quiet.v.status, "ok");
  // group: same rule
  const members = [{ position: "P1", amount_sol: 1, pnl_sol_net: 0.02, recorded_at: record.recorded_at, chain_audit: { status: "incomplete" } },
    { position: "P2", amount_sol: 1, pnl_sol_net: 0, recorded_at: record.recorded_at, chain_audit: { status: "incomplete" } }];
  const gf = G.summarizeGroupFlows({ members, memberTxs: new Map([["P1", posTxs], ["P2", [tx({ t: 200, sol: -0.000001, logs: LOG.remove })]]]), tokenTxs: [exitSwap, place, cancel], wallet: W, baseMint: M });
  const gv = G.evaluateGroupAudit({ id: "MINT:P1", mint: M, members }, gf);
  assert.equal(gv.status, "group_incomplete");
  assert.equal(gv.why, "a limit order in this token overlapped the group's window");
});
