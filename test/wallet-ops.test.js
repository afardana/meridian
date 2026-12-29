// wallet-ops.js: operations that conflict run one after the other, a close is never refused and waits a bounded
// time, everything else is refused at its bound; off is the bare call; shadow never waits.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createWalletOps, toolSpec, posKey, mintKey, CAPITAL, STALE_MS, EXTERNAL_STALE_MS, SOFT_EXIT_WAIT_MS, HUNG_TELL_MS, feePayerSolDelta, ownSolProceeds, walletOps, paceSend, SEND_GAP_MS } from "../wallet-ops.js";

const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };
/** A virtual clock: advance(ms) runs every sleeper that comes due, in order. */
function clock() {
  let t = 1_000_000, n = 0;
  const q = [];
  return {
    now: () => t,
    sleep: (ms) => new Promise((resolve) => q.push({ at: t + ms, n: n++, resolve })),
    async advance(ms) {
      const end = t + ms;
      for (await flush(); ;) {
        q.sort((a, b) => a.at - b.at || a.n - b.n);
        if (!q.length || q[0].at > end) break;
        t = Math.max(t, q[0].at);
        const at = q[0].at;
        while (q.length && q[0].at === at) q.shift().resolve();
        await flush();
      }
      t = end;
    },
  };
}
const rows = { A: { position: "A", pool_name: "A-SOL", base_mint: "mA" }, B: { position: "B", pool_name: "B-SOL", base_mint: "mB" }, B2: { position: "B2", pool_name: "B-SOL", base_mint: "mB" }, C: { position: "C", pool_name: "C-SOL", base_mint: "mC" } };
function setup(mode = "enforce") {
  const c = clock(), lines = [], log = [];
  const ops = createWalletOps({ now: c.now, sleep: c.sleep, log: (l) => lines.push(l) });
  ops.setMode(mode);
  const go = (tool, args, ms, o = {}) => {
    const id = `${tool.split("_")[0]}:${args.position_address ?? args.pool_address ?? "x"}`;
    const p = ops.run(toolSpec(tool, args, { row: rows[args.position_address], ...o }), async () => { log.push([c.now() - 1_000_000, "start", id]); if (ms === Infinity) await new Promise(() => {}); await c.sleep(ms); log.push([c.now() - 1_000_000, "end", id]); return { success: true }; });
    const r = { id, value: undefined };
    p.then((v) => { r.value = v; });
    return r;
  };
  return { c, ops, lines, log, go };
}
const started = (log, id) => log.find((e) => e[1] === "start" && e[2] === id)?.[0];

test("a stop on another token waits for nothing: not a slow close, not a straddle, not a deploy", async () => {
  const { c, log, go } = setup();
  go("close_position", { position_address: "B" }, 60_000);
  go("rebalance_position", { position_address: "C", straddle: true }, 60_000);
  await c.advance(1000);
  go("close_position", { position_address: "A" }, 5_000);
  await c.advance(200);
  assert.equal(started(log, "close:A"), 1000);
  const d = setup();
  d.go("deploy_position", { pool_address: "P" }, 60_000);
  await d.c.advance(500);
  d.go("close_position", { position_address: "A" }, 1000);
  await d.c.advance(100);
  assert.equal(started(d.log, "close:A"), 500);
});

test("same token: closes run one after the other; the second starts when the first has sold", async () => {
  const { c, log, go } = setup();
  go("close_position", { position_address: "B" }, 20_000);
  go("close_position", { position_address: "B2" }, 5_000);
  await c.advance(30_000);
  assert.deepEqual(log.map((e) => e.slice(1).join(" ")), ["start close:B", "end close:B", "start close:B2", "end close:B2"]);
  assert.ok(started(log, "close:B2") <= 20_100);
});

test("SOL and slots: deploy, straddle and swap never overlap; at the bound they are refused and send nothing", async () => {
  const { c, log, go } = setup();
  go("rebalance_position", { position_address: "C", straddle: true }, 90_000);
  await c.advance(100);
  const dep = go("deploy_position", { pool_address: "P", pool_name: "P-SOL" }, 1000);
  const st = go("rebalance_position", { position_address: "A", straddle: true }, 1000);
  await c.advance(11_000);
  assert.equal(st.value.deferred, true);
  // the caller keeps the position (harvest-straddle.js straddleFailureNextStep)
  const { straddleFailureNextStep } = await import("../harvest-straddle.js");
  assert.equal(st.value.in_place && st.value.position_intact && straddleFailureNextStep(st.value), "keep");
  assert.equal(dep.value, undefined);
  await c.advance(60_000);
  assert.equal(dep.value.blocked && dep.value.deferred, true);
  assert.match(dep.value.reason, /^DEFERRED by the system: .*not a judgment on the pool/);
  assert.equal(log.length, 1, "neither ran");
  await c.advance(60_000);
  const again = go("deploy_position", { pool_address: "P" }, 1000);
  await c.advance(2000);
  assert.equal(again.value.success, true);
});

test("a close goes past an operation that counts as hung, never before its age", async () => {
  for (const [tool, kind] of [["claim_fees", "claim"], ["rebalance_position", "straddle"]]) {
    const { c, log, go, ops } = setup();
    go(tool, { position_address: "A", straddle: true }, Infinity);
    await c.advance(1000);
    go("close_position", { position_address: "A" }, 1000);
    await c.advance(STALE_MS[kind] - 2000);
    assert.equal(started(log, "close:A"), undefined, kind);
    await c.advance(2000);
    assert.ok(started(log, "close:A") <= STALE_MS[kind] + 200, kind);
    assert.equal(ops.stats().overtakes, 1);
  }
});

test("a waiting close goes before anything else that waits, and shutdown or a closed row ends the wait", async () => {
  const { c, log, go } = setup();
  go("close_position", { position_address: "B" }, 10_000);
  await c.advance(10);
  go("claim_fees", { position_address: "B2" }, 1000);
  await c.advance(10);
  go("close_position", { position_address: "B2" }, 1000);
  await c.advance(15_000);
  assert.ok(started(log, "close:B2") < started(log, "claim:B2"));

  const d = setup();
  let draining = false, row = rows.B2;
  d.go("close_position", { position_address: "B" }, 50_000);
  const x = d.go("close_position", { position_address: "B2" }, 1000, { isDraining: () => draining });
  const y = d.go("claim_fees", { position_address: "B2" }, 1000, { rowNow: () => row });
  row = { ...row, closed: true };
  await d.c.advance(300);
  assert.match(y.value.error, /was closed/);
  draining = true;
  await d.c.advance(300);
  assert.match(x.value.error, /shutting down/);
  assert.equal(started(d.log, "close:B2"), undefined);
});

test("a soft exit that waited 12 s is given back to the rules; stops, operator and TVL closes wait on", async () => {
  const { c, log, go } = setup();
  go("close_position", { position_address: "B" }, 40_000);
  const soft = go("close_position", { position_address: "B2" }, 1000, { soft: true });
  await c.advance(SOFT_EXIT_WAIT_MS);
  assert.equal(soft.value, undefined);
  await c.advance(500);
  assert.deepEqual([soft.value.success, soft.value.deferred], [false, true]);
  assert.equal(started(log, "close:B2"), undefined);
  const hard = go("close_position", { position_address: "B2" }, 1000);
  await c.advance(40_000);
  assert.equal(hard.value.success, true);
  const quick = go("close_position", { position_address: "B2" }, 1000, { soft: true });
  await c.advance(1100);
  assert.equal(quick.value.success, true, "without a wait it runs");
});

test("an operation other than a close that hangs: one log line at its stale time, one message, nothing for a close or a finished one", async () => {
  const c = clock(), lines = [], told = [];
  const timers = [];
  const ops = createWalletOps({ now: c.now, sleep: c.sleep, log: (l) => lines.push(l), setTimer: (fn, ms) => { const t = { on: true }; timers.push(t); c.sleep(ms).then(() => t.on && fn()); return t; }, clearTimer: (t) => { if (t) t.on = false; } });
  ops.setMode("enforce"); ops.onHung((e) => told.push(e));
  const spec = (tool, a) => toolSpec(tool, { position_address: a }, { row: rows[a] });
  void ops.run(spec("claim_fees", "A"), () => new Promise(() => {}));
  void ops.run(spec("close_position", "B"), () => new Promise(() => {}));
  void ops.run(spec("claim_fees", "C"), () => c.sleep(5000));
  await c.advance(STALE_MS.claim + 100);
  assert.deepEqual([lines.filter((l) => /counts as hung/.test(l)).length, told.length], [1, 0]);
  await c.advance(HUNG_TELL_MS);
  await c.advance(600_000);
  assert.deepEqual([lines.filter((l) => /counts as hung/.test(l)).length, told.length, told[0].kind], [1, 1, "claim"]);
});

test("the waits do not add up: a close that wallet-ops let past a hung operation does not wait again in the position guard", async () => {
  const { createPositionOpGuard } = await import("../position-op-guard.js");
  const g = createPositionOpGuard();
  void g.run("A", "straddle", () => new Promise(() => {}), () => null);
  const t0 = Date.now();
  assert.equal(await g.run("A", "close", async () => "sent", () => "refused", { closeWaitMs: 0 }), "sent");
  assert.ok(Date.now() - t0 < 500);
});

test("holds from outside (run-up entry, dust sale, skim) are waited for, a close not longer than their bound", async () => {
  const { c, log, go, ops } = setup();
  let by = "a sale of this token";
  ops.addExternal((k) => (k === mintKey("mA") ? by : null));
  ops.addExternal(() => { throw new Error("unreadable"); });
  go("close_position", { position_address: "A" }, 1000);
  await c.advance(3000);
  assert.equal(log.length, 0);
  by = null;
  await c.advance(200);
  assert.equal(started(log, "close:A") <= 3100, true);
  const d = setup();
  d.ops.addExternal((k) => (k === mintKey("mA") ? "x" : null));
  d.go("close_position", { position_address: "A" }, 1000);
  await d.c.advance(EXTERNAL_STALE_MS + 200);
  assert.ok(started(d.log, "close:A") >= EXTERNAL_STALE_MS);
});

test("off is the bare call; shadow never waits and says what would have", async () => {
  const off = setup("off");
  off.go("close_position", { position_address: "B" }, 5000);
  off.go("close_position", { position_address: "B2" }, 5000);
  await off.c.advance(0);
  assert.deepEqual([off.log.length, off.lines.length, off.ops.busy(), off.ops.stats().runs], [2, 0, false, 0]);
  const sh = setup("shadow");
  sh.go("close_position", { position_address: "B" }, 5000);
  sh.go("close_position", { position_address: "B2" }, 5000);
  await sh.c.advance(0);
  assert.equal(sh.log.length, 2);
  assert.match(sh.lines[0], /^\[WALLET_OPS_SHADOW\] close of B-SOL would wait for close of B-SOL \(mint\)/);
  assert.equal(walletOps.mode(), "off", "the process's coordinator is off until the executor sets it");
});

test("a throwing operation frees its keys", async () => {
  const { c, ops } = setup();
  await assert.rejects(ops.run({ kind: "close", keys: ["k"], exit: true }, async () => { throw new Error("x"); }), /x/);
  assert.equal(ops.busy(), false);
  await c.advance(0);
});

test("random schedules: no two operations share a key unless a close went past a hung one; every close starts in time", async () => {
  const rng = (seed) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  let ran = 0, refused = 0, waited = 0;
  for (let seed = 1; seed <= 150; seed++) {
    const R = rng(seed), c = clock();
    const ops = createWalletOps({ now: c.now, sleep: c.sleep });
    ops.setMode("enforce");
    const live = new Set();
    const pos = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`P${i}`, { position: `P${i}`, base_mint: `m${i % 4}` }]));
    for (let k = 0; k < 40; k++) {
      const tool = ["close_position", "close_position", "claim_fees", "rebalance_position", "deploy_position", "swap_token"][Math.floor(R() * 6)];
      const addr = `P${Math.floor(R() * 6)}`;
      const args = tool === "deploy_position" ? { pool_address: "x" } : tool === "swap_token" ? { input_mint: `m${Math.floor(R() * 4)}`, output_mint: "SOL" } : { position_address: addr, straddle: true };
      const spec = toolSpec(tool, args, { row: args.position_address ? pos[addr] : null });
      const at = c.now(), hang = R() < 0.03, ms = R() < 0.2 ? 60_000 * R() : 8_000 * R();
      void ops.run(spec, async () => {
        const mine = { keys: spec.keys, kind: spec.kind, since: c.now() };
        for (const o of live) {
          const shared = o.keys.some((x) => mine.keys.includes(x));
          assert.ok(!shared || (spec.exit && mine.since - o.since >= STALE_MS[o.kind]), `seed ${seed}: ${spec.kind} overlaps ${o.kind}`);
        }
        if (spec.exit) { assert.ok(c.now() - at <= 12 * 180_000); if (c.now() > at) waited++; }
        live.add(mine); ran++;
        try { await (hang ? new Promise(() => {}) : c.sleep(ms)); } finally { live.delete(mine); }
        return { success: true };
      }).then((r) => { if (r?.deferred || r?.success === false) { assert.ok(!spec.exit); refused++; } });
      await c.advance(6_000 * R());
    }
    await c.advance(30 * 60_000);
    // nothing waits for ever
    assert.equal(ops.stats().waiting, 0, `seed ${seed}`);
  }
  assert.ok(ran > 3000 && refused > 100 && waited > 100, JSON.stringify({ ran, refused, waited }));
});

test("SOL a straddle or rebalance spends as its own comes from its own transactions, not from a balance another close raised", async () => {
  const tx = (pre, post, err = null) => ({ meta: { err, preBalances: [pre * 1e9, 5], postBalances: [post * 1e9, 5] } });
  assert.equal(feePayerSolDelta(tx(1, 1.5)), 0.5);
  assert.equal(feePayerSolDelta(tx(1, 1.5, { x: 1 })), null);
  assert.equal(feePayerSolDelta(null), null);
  // another position's close paid ◎2 in between
  assert.equal(ownSolProceeds({ txs: [tx(1, 1.5)], measured: 2.5, expected: 0.51 }), 0.5);
  assert.equal(ownSolProceeds({ txs: [null], measured: 2.5, expected: 0.51 }), 0.51, "unreadable: never more than simulated");
  assert.equal(ownSolProceeds({ txs: null, measured: 0.4, expected: 0.51 }), 0.4);
  const { straddleProceedsSol } = await import("../tools/dlmm.js");
  const resp = { simulationResult: { actualAmountYWithdrawn: 1e9, actualAmountYDeposited: 0.5e9 } };
  assert.ok(Math.abs(straddleProceedsSol({ tx: tx(1, 1.515), resp, measured: 2.5, rentBackSol: 0.015 }) - 0.5) < 1e-9, "rent handed back is not proceeds");
  assert.ok(Math.abs(straddleProceedsSol({ tx: null, resp, measured: 2.5, rentBackSol: 0.015 }) - 0.5) < 1e-9);
});

test("sends are paced one per 1.1 s only when enforced", async () => {
  const waits = [];
  const o = { now: () => 5_000_000, sleep: async (ms) => { waits.push(ms); } };
  await paceSend(o); await paceSend(o);
  assert.deepEqual(waits, []);
  walletOps.setMode("enforce");
  await paceSend(o); await paceSend(o); await paceSend(o);
  assert.deepEqual(waits, [SEND_GAP_MS, 2 * SEND_GAP_MS]);
  walletOps.setMode("off");
});

test("the keys: a close does not hold the free SOL; every token of a pair is covered; SOL is never a token key", () => {
  const row = { base_mint: "So11111111111111111111111111111111111111112", asset_profile: { token_x_mint: "So11111111111111111111111111111111111111112", token_y_mint: "USDC" } };
  assert.deepEqual(toolSpec("close_position", { position_address: "A" }, { row }).keys, [posKey("A"), mintKey("USDC")]);
  assert.ok(toolSpec("rebalance_position", { position_address: "A" }, { row }).keys.includes(CAPITAL));
  assert.deepEqual(toolSpec("swap_token", { input_mint: "x", output_mint: "SOL" }).keys, [CAPITAL, mintKey("x")]);
});
