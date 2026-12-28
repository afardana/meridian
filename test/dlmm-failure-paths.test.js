process.env.DRY_RUN = "true";
process.env.PERSIST_BACKEND = "json";
delete process.env.WALLET_PRIVATE_KEY; // no wallet: nothing in this file can sign or send

import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 2026-12-01: two failure paths of tools/dlmm.js read names that were not in scope.
//  - rebalancePosition declared closedAtStep1 / straddleBought / preXForUnwind with `let` inside
//    its try (since 7eff4d0, 2026-09-25) and read them in the catch: every failure that reached
//    the handler threw a ReferenceError from inside it, so a leg closed at step 1 was never
//    marked closed and a straddle's bought base was never sold back.
//  - deployPosition's sizing fallback (no amount_y / amount_sol) called getWalletBalances, which
//    the file never imported (since 2f2cee4, 2026-04-10).
// No network, no wallet, no transaction: the handler and the fallback take fakes.

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const dlmm = await import("../tools/dlmm.js");
const { config, computeDeployAmount } = await import("../config.js");
const SOL = config.tokens.SOL;
const ADDR = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin"; // any valid base58 key; never on chain here
const MINT = "MintBase11111111111111111111111111111111111";

function fakes({ balance = 0, mintThrows = false, swapThrows = false, markThrows = false, balanceResult = null } = {}) {
  const calls = { log: [], mark: [], walletLoads: 0, balanceArgs: [], swaps: [], discover: [], order: [], mintLookups: 0 };
  const deps = {
    logFn: (cat, msg) => calls.log.push([cat, msg]),
    markClosed: async (address, why) => { calls.order.push("mark"); calls.mark.push([address, why]); if (markThrows) throw new Error("state write failed"); return true; },
    loadWallet: async () => {
      calls.walletLoads += 1;
      return {
        getWalletBalances: async (...a) => { calls.balanceArgs.push(a); return balanceResult ?? { sol: 1, tokens: [{ mint: MINT, balance }, { mint: "Other", balance: 99 }] }; },
        swapToken: async (args) => { calls.order.push("swap"); calls.swaps.push(args); if (swapThrows) throw new Error("jupiter down"); return { success: true }; },
      };
    },
    baseMintOf: async (address) => { calls.mintLookups += 1; assert.equal(address, ADDR); if (mintThrows) throw new Error("pool lookup failed"); return MINT; },
    discover: (reason) => { calls.order.push("discover"); calls.discover.push(reason); },
  };
  return { calls, deps };
}
const handle = (err, s, deps) => dlmm._handleRebalanceFailureForTest(err, { position_address: ADDR, ...s }, deps);

test("failure before the close: nothing marked, nothing sold, the original error is returned", async () => {
  const { calls, deps } = fakes({ balance: 500 });
  const res = await handle(new Error("getPosition failed"), { closedAtStep1: false, straddleBought: false, preXForUnwind: 0 }, deps);
  assert.deepEqual(res, { success: false, rebalanced: false, closed_leg: false, aborted: false, error: "getPosition failed" });
  assert.equal(calls.mark.length, 0);
  assert.equal(calls.walletLoads, 0);
  assert.equal(calls.swaps.length, 0);
  assert.equal(calls.discover.length, 0);
  assert.deepEqual(calls.log, [["rebalance_error", `Rebalance failed for ${ADDR}: getPosition failed`]]);
});

test("failure after the close, no buy (operator /rebalance re-deposit failed): marked closed, nothing sold", async () => {
  const { calls, deps } = fakes({ balance: 500 });
  const res = await handle(new Error("initAndAdd failed"), { closedAtStep1: true, straddleBought: false, preXForUnwind: 10 }, deps);
  assert.deepEqual(res, { success: false, rebalanced: false, closed_leg: true, aborted: false, error: "initAndAdd failed" });
  assert.deepEqual(calls.mark, [[ADDR, "rebalance failed after close — cashed out (initAndAdd failed)"]]);
  assert.equal(calls.walletLoads, 0, "no buy → no unwind");
  assert.deepEqual(calls.discover, ["rebalance-aborted"]);
});

test("straddle aborted after the close, before the buy: marked closed with the straddle wording, nothing sold", async () => {
  const { calls, deps } = fakes({ balance: 500 });
  const Abort = dlmm._StraddleAbortForTest;
  const res = await handle(new Abort("buy impact 4.10% > cap 3%"), { closedAtStep1: true, straddleBought: false, preXForUnwind: 0 }, deps);
  assert.equal(res.aborted, true);
  assert.equal(res.closed_leg, true);
  assert.equal(res.error, "buy impact 4.10% > cap 3%");
  assert.deepEqual(calls.mark, [[ADDR, "harvest straddle aborted after close — cashed out (buy impact 4.10% > cap 3%)"]]);
  assert.equal(calls.swaps.length, 0);
  assert.deepEqual(calls.log[0], ["rebalance", `[STRADDLE] aborted for ${ADDR}: buy impact 4.10% > cap 3%`]);
});

test("failure after the straddle buy: marked closed, then the base above the pre-close balance is sold back", async () => {
  const { calls, deps } = fakes({ balance: 1500 });
  const res = await handle(new Error("initAndAdd failed"), { closedAtStep1: true, straddleBought: true, preXForUnwind: 200 }, deps);
  assert.equal(res.closed_leg, true);
  assert.equal(res.error, "initAndAdd failed");
  assert.deepEqual(calls.balanceArgs, [[{}]]);
  assert.deepEqual(calls.swaps, [{ input_mint: MINT, output_mint: SOL, amount: 1300 }]);
  assert.deepEqual(calls.order, ["mark", "swap", "discover"]);
  assert.ok(calls.log.some(([c, m]) => c === "rebalance" && m === "[STRADDLE] unwound the bought base (1300) back to SOL: ok"));
});

test("after the buy but nothing above the pre-close balance (re-deposit took it): no sale", async () => {
  const { calls, deps } = fakes({ balance: 200 });
  await handle(new Error("state write failed"), { closedAtStep1: true, straddleBought: true, preXForUnwind: 200 }, deps);
  assert.equal(calls.walletLoads, 1);
  assert.equal(calls.swaps.length, 0);
  assert.deepEqual(calls.discover, ["rebalance-aborted"]);
});

test("a failing mark, pool lookup or swap is logged and never replaces the original error", async () => {
  for (const opt of [{ markThrows: true }, { mintThrows: true }, { swapThrows: true }]) {
    const { calls, deps } = fakes({ balance: 900, ...opt });
    const res = await handle(new Error("original"), { closedAtStep1: true, straddleBought: true, preXForUnwind: 100 }, deps);
    assert.equal(res.error, "original");
    assert.equal(res.closed_leg, true);
    assert.deepEqual(calls.discover, ["rebalance-aborted"]);
    if (opt.markThrows) {
      assert.ok(calls.log.some(([c, m]) => c === "rebalance_warn" && m.startsWith("could not mark 9xQeWvG8 closed: state write failed")));
      assert.equal(calls.swaps.length, 1, "the unwind still runs");
    } else {
      assert.ok(calls.log.some(([c, m]) => c === "rebalance_warn" && m.startsWith("[STRADDLE] unwind failed:")));
    }
    if (opt.mintThrows) assert.equal(calls.swaps.length, 0);
  }
});

test("the real rebalancePosition reaches its handler on a failure inside the try (no ReferenceError)", async () => {
  // DRY_RUN off for this one call: the first statement that can fail is getWallet(), which
  // throws here (no WALLET_PRIVATE_KEY) before any read or send.
  assert.equal(process.env.WALLET_PRIVATE_KEY, undefined);
  process.env.DRY_RUN = "false";
  let res;
  try {
    res = await dlmm.rebalancePosition({ position_address: ADDR, reason: "test" });
  } finally {
    process.env.DRY_RUN = "true";
  }
  assert.deepEqual(res, { success: false, rebalanced: false, closed_leg: false, aborted: false, error: "WALLET_PRIVATE_KEY not set" });
});

test("source: the handler inputs are declared before rebalancePosition's try and passed to the handler", () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  const start = src.indexOf("export async function rebalancePosition(");
  const body = src.slice(start, src.indexOf("\nclass StraddleAbort", start));
  const tryAt = body.indexOf("\n  try {\n");
  assert.ok(tryAt > 0);
  for (const decl of ["let closedAtStep1 = false;", "let straddleBought = false;", "let preXForUnwind = 0;"]) {
    const at = body.indexOf(decl);
    assert.ok(at > 0 && at < tryAt, `${decl} must be declared before the try`);
    assert.equal(body.indexOf(decl, at + 1), -1, `${decl} must not be re-declared inside the try`);
  }
  assert.ok(/\n  \} catch \(error\) \{\n    return handleRebalanceFailure\(error, \{ position_address, closedAtStep1, straddleBought, preXForUnwind \}\);\n  \}\n\}\n?$/.test(body),
    "the catch must hand the three hoisted values to handleRebalanceFailure");
});

test("deploy sizing fallback: explicit amounts never read the wallet", async () => {
  let loads = 0;
  const loadWallet = async () => { loads += 1; return { getWalletBalances: async () => ({ sol: 10 }) }; };
  for (const a of [{ amount_y: 0.7 }, { amount_sol: 0.7 }, { amount_y: 0 }, { amount_y: 0.7, amount_sol: 1 }]) {
    assert.equal(await dlmm._fallbackDeployAmountYForTest(a, { loadWallet }), 0);
  }
  assert.equal(loads, 0);
});

test("deploy sizing fallback: no amount → computeDeployAmount(free wallet SOL)", async () => {
  const args = [];
  const loadWallet = async () => ({ getWalletBalances: async (...a) => { args.push(a); return { sol: 10 }; } });
  const v = await dlmm._fallbackDeployAmountYForTest({ amount_y: undefined, amount_sol: null }, { loadWallet });
  assert.equal(v, computeDeployAmount(10));
  assert.deepEqual(args, [[]], "called as getWalletBalances() — as the original line did");
  // The real module, imported at the point of use (no wallet key → it answers sol 0 without a read).
  assert.equal(await dlmm._fallbackDeployAmountYForTest({}), computeDeployAmount(0));
});

test("source: deployPosition sizes through the fallback helper", () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  const body = src.slice(src.indexOf("export async function deployPosition("), src.indexOf("export async function deployPosition(") + 20000);
  assert.ok(/const fallbackAmountY = await fallbackDeployAmountY\(\{ amount_y, amount_sol \}\);/.test(body), "deployPosition must size through fallbackDeployAmountY");
  assert.ok(!/await getWalletBalances\(\)/.test(body.slice(0, body.indexOf("const finalAmountY"))), "no bare getWalletBalances() call in the sizing");
});

// ─── 2026-12-01 (review follow-up) ────────────────────────────────────────────────────────────
// Fix 1: getWalletBalances does not throw on a failed read — it answers { sol: 0, tokens: [],
// error }. Used as the pre-close snapshot that is preX = 0: step 2 would deposit the wallet's
// whole balance of the base mint and the unwind would sell all of it. Refused before step 1.
// Fix 2: the "zero token balances" branch after the close returned instead of throwing, so the
// handler never ran (leg not marked closed, closed_leg missing → the straddle router sent
// close_position for an account that no longer exists).

const FAILED_READ = { wallet: ADDR, sol: 0, sol_price: 0, sol_usd: 0, usdc: 0, tokens: [], total_usd: 0, error: "rpc down" };
const rebalanceBody = () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  const start = src.indexOf("export async function rebalancePosition(");
  return src.slice(start, src.indexOf("\nclass StraddleAbort", start));
};
const inPlaceBody = () => {
  const src = fs.readFileSync(path.join(ROOT, "tools/dlmm.js"), "utf8");
  const start = src.indexOf("async function straddlePositionInPlaceUnchecked(");
  assert.ok(start > 0);
  return src.slice(start, src.indexOf("\n}\n", start));
};

test("snapshot check: the reason is masked (url, api key, full address) and still short", () => {
  const problem = dlmm._rebalanceSnapshotProblemForTest;
  const addr = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const r = problem({ sol: 0, tokens: [], error: `All Solana RPC endpoints failed. Last error: fetch failed https://example-rpc.invalid/?api-key=SECRETSECRET for account ${addr}` });
  assert.ok(!r.includes("SECRETSECRET") && !r.includes("example-rpc.invalid") && !r.includes(addr), r);
  assert.ok(r.length <= 160 && /failed/.test(r), r);
  assert.equal(problem({ sol: 0, tokens: [], error: "plain error text" }), "plain error text");
});

test("snapshot check: the failed-read shape of getWalletBalances is refused, a normal snapshot passes", () => {
  const problem = dlmm._rebalanceSnapshotProblemForTest;
  assert.equal(problem({ sol: 0, tokens: [], error: "rpc down" }), "rpc down");
  assert.equal(problem(FAILED_READ), "rpc down");
  assert.equal(problem({ wallet: null, sol: 0, tokens: [], error: "Wallet not configured" }), "Wallet not configured");
  assert.equal(problem(null), "no balance result");
  assert.equal(problem(undefined), "no balance result");
  assert.equal(problem("x"), "no balance result");
  assert.equal(problem({ sol: 1 }), "token list missing");
  assert.equal(problem({ sol: 1, tokens: null }), "token list missing");
  assert.equal(problem({ sol: 1, tokens: {} }), "token list missing");
  assert.equal(problem({ sol: 1, tokens: [], error: "a\n  very   long " + "x".repeat(300) }).length, 160);
  assert.equal(problem({ sol: 1, tokens: [] }), null);
  assert.equal(problem({ sol: 0, tokens: [{ mint: MINT, balance: 5 }], aum: {} }), null);
});

test("snapshot check: the refusal text", () => {
  assert.equal(dlmm._rebalanceSnapshotRefusalForTest("rpc down"),
    "Rebalance refused — the wallet balance snapshot failed (rpc down), so the tokens this rebalance returns could not be told apart from tokens already held");
});

test("source: rebalancePosition refuses a failed snapshot before step 1 sends anything, in the pre-close refusal shape", () => {
  const body = rebalanceBody();
  const snap = body.indexOf("const preBalances = await getWalletBalancesPre({});");
  const check = body.indexOf("const preSnapshotProblem = rebalanceSnapshotProblem(preBalances);");
  const firstSend = body.indexOf("sendAndConfirmWithRetry(");
  const firstClose = Math.min(body.indexOf("pool.removeLiquidity("), body.indexOf("pool.closePosition("));
  assert.ok(snap > 0 && check > snap, "the check follows the snapshot");
  assert.ok(check < firstSend && check < firstClose, "the check runs before any transaction of the function");
  assert.equal(body.slice(snap, check).match(/\bpreBalances\b/g).length, 1, "nothing reads the snapshot before the check");
  const refusal = body.slice(check, firstSend);
  assert.ok(/const msg = rebalanceSnapshotRefusal\(preSnapshotProblem\);\n\s+log\("rebalance_warn", [^\n]+\);\n\s+return \{ success: false, rebalanced: false, error: msg \};/.test(refusal));
  // Same keys as the other pre-close refusal (no capital basis): no closed_leg, no in_place, so
  // index.js routes it as "refused before the close" and closes the still-open position to cash.
  assert.ok(/return \{ success: false, rebalanced: false, error: "Refusing rebalance: no capital basis/.test(body));
  // Both straddle variants read the snapshot only via the checked object.
  assert.ok(check < body.indexOf("preXForUnwind = preX;"));
});

test("source: the in-place straddle refuses a failed snapshot before stage A, in its pre-send refusal shape", () => {
  const body = inPlaceBody();
  const snap = body.indexOf("const pre = await wm.getWalletBalances({});");
  const check = body.indexOf("const preProblem = rebalanceSnapshotProblem(pre);");
  assert.ok(snap > 0 && check > snap);
  for (const later of ["const sendRebalance = async", "await sendRebalance(", "straddleBuyPreCheck(", "swapToken("]) {
    const at = body.indexOf(later);
    assert.ok(at > check, `${later} comes after the check`);
  }
  assert.ok(/return \{ success: false, in_place: true, error: msg \};/.test(body.slice(check, body.indexOf("const preSol"))));
  assert.ok(/return \{ success: false, in_place: true, error: "in-place straddle supports SOL-quoted pools only" \};/.test(body), "same shape as the SOL-quote refusal");
});

test("source: after the close, a failed balance read throws into the handler instead of reading as zero tokens", () => {
  const body = rebalanceBody();
  const closed = body.indexOf("closedAtStep1 = true;");
  const read = body.indexOf("const balances = await getWalletBalances({});");
  const guard = body.indexOf("const postCloseProblem = rebalanceSnapshotProblem(balances);");
  const firstUse = body.indexOf("balances.tokens?.find(");
  assert.ok(closed > 0 && read > closed && guard > read && guard < firstUse);
  assert.ok(/if \(postCloseProblem\) \{\n\s+throw new Error\(`Wallet balance read after the close failed \(\$\{postCloseProblem\}\)/.test(body.slice(guard, firstUse)));
});

test("source: after the close, the only return in the try is the success return (failures throw into the handler)", () => {
  const body = rebalanceBody();
  const closed = body.indexOf("closedAtStep1 = true;");
  const catchAt = body.indexOf("\n  } catch (error) {\n    return handleRebalanceFailure(");
  assert.ok(closed > 0 && catchAt > closed);
  const tail = body.slice(closed, catchAt).split("\n").map((l) => l.replace(/\s*\/\/.*$/, "")).join("\n"); // comments out
  const returns = [...tail.matchAll(/\breturn\b/g)];
  assert.equal(returns.length, 1, "exactly one return after closedAtStep1 = true");
  assert.ok(/^return \{\n\s+success: true,/.test(tail.slice(returns[0].index)), "and it is the success return");
  assert.ok(/throw new Error\("Zero token balances available to re-deposit after close\."\);/.test(tail));
  assert.ok(!/new StraddleAbort\([^)]*Zero token/.test(tail), "not a straddle-abort: the handler words it as a failed rebalance");
});

test("zero balances after the close: the handler marks the leg closed and returns closed_leg with the original message, no unwind", async () => {
  const { calls, deps } = fakes({ balance: 500 });
  const msg = "Zero token balances available to re-deposit after close.";
  const res = await handle(new Error(msg), { closedAtStep1: true, straddleBought: false, preXForUnwind: 0 }, deps);
  assert.deepEqual(res, { success: false, rebalanced: false, closed_leg: true, aborted: false, error: msg });
  assert.deepEqual(calls.mark, [[ADDR, `rebalance failed after close — cashed out (${msg})`]]);
  assert.equal(calls.walletLoads, 0, "no buy → no unwind");
  assert.equal(calls.swaps.length, 0);
  assert.deepEqual(calls.discover, ["rebalance-aborted"]);
  assert.deepEqual(calls.log[0], ["rebalance_error", `Rebalance failed for ${ADDR}: ${msg}`]);
});

test("post-close read failure reaches the handler: leg closed, a straddle's bought base sold back on a good re-read", async () => {
  const msg = "Wallet balance read after the close failed (rpc down) — the tokens the close returned could not be measured; nothing re-deposited";
  const { calls, deps } = fakes({ balance: 1500 });
  const res = await handle(new Error(msg), { closedAtStep1: true, straddleBought: true, preXForUnwind: 200 }, deps);
  assert.equal(res.closed_leg, true);
  assert.equal(res.aborted, false);
  assert.equal(res.error, msg);
  assert.deepEqual(calls.swaps, [{ input_mint: MINT, output_mint: SOL, amount: 1300 }]);
});

test("unwind with a failed balance read: nothing sold, no pool lookup, logged; the leg is still marked closed", async () => {
  const { calls, deps } = fakes({ balanceResult: FAILED_READ });
  const res = await handle(new Error("initAndAdd failed"), { closedAtStep1: true, straddleBought: true, preXForUnwind: 0 }, deps);
  assert.deepEqual(res, { success: false, rebalanced: false, closed_leg: true, aborted: false, error: "initAndAdd failed" });
  assert.equal(calls.swaps.length, 0, "a failed read is never taken as the wallet's balance");
  assert.equal(calls.mintLookups, 0);
  assert.equal(calls.mark.length, 1);
  assert.deepEqual(calls.discover, ["rebalance-aborted"]);
  assert.ok(calls.log.some(([c, m]) => c === "rebalance_warn" && m === "[STRADDLE] unwind skipped: wallet balance read failed (rpc down) — bought base left in wallet for the dust sweeper"));
});
