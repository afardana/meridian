// runup-entry-deploy.js — buy the token side, then deposit both sides (2026-12-28, runup-entry.js).
//
// Runs in place of the deploy_position tool body for a plan in enforce, after every deploy check has
// passed and inside the same wallet operation. All I/O is injected (tools/executor.js).
//
// One rule decides after every step, here and in resolvePending (a killed or unfinished entry):
//   a reported failure is not a failure. What happened is read from the chain (tx-settle.js):
//   purchase did not land                → the SOL-only ladder, exactly as without it
//   deposit landed                       → the position is tracked, nothing is sold
//   deposit provably did not land        → what THIS entry bought is sold back, nothing else
//   not provable (or no time left)      → nothing is sold; Telegram; the record in runup-pending.js
//                                          stays and the next management cycle settles it
//
// An entry holds the screening section (and the PnL poller) while it runs, so it has ENTRY_MS in all;
// every read and every wait has its own deadline inside that. What does not fit is left to the record.
//
// Whenever money moved and no position came out of it, one Telegram line says so.

import { straddleBaseShare } from "./straddle-range.js";
import { buyTooSmall, runupFallbackStamp, runupFewerBinsAbove, runupShapeText } from "./runup-entry.js";
import { isMintBeingSold, reserveMint } from "./mint-reservation.js";
import { hasPendingMint, isOpenOutcome, openPending } from "./runup-pending.js";
import { noteSlot, withDeadline } from "./tx-settle.js";

const READ_TRIES = 6, READ_INTERVAL_MS = 2000, READ_MS = 4000;
const SELL_TRIES = 3, SELL_INTERVAL_MS = 3000;
/** The whole entry, from its first read to its answer. */
export const ENTRY_MS = 60_000;
/** One resolver call (all records together) inside a management cycle. */
export const RESOLVE_MS = 45_000;
const PASS_ROUNDS = 10; // of one proof in one resolver pass (enough for a few failed reads)
const SWAP_MS = 25_000, PREFLIGHT_MS = 10_000;
const NEED_FOR_BUY_MS = 45_000, NEED_FOR_DEPOSIT_MS = 20_000, NEED_FOR_SALE_MS = 10_000;
/** An "expired" that is not definitive is checked again this much later before it is believed. */
export const RECHECK_MS = 30_000;
/** Resolver passes (one per management cycle) that may fail to sell before the tokens are left alone. */
export const MAX_SELL_PASSES = 40;
export const REPEAT_BLOCK_MS = 30 * 60_000;
/** A record still open this long after its first message is told again, then at most this often. */
export const REMIND_FIRST_MS = 30 * 60_000, REMIND_EVERY_MS = 2 * 3_600_000;
const _undone = new Map(); // pool → when a run-up entry there last failed after its purchase

const big = (v) => { try { return v == null ? null : BigInt(v); } catch { return null; } };
/** Raw balance of a wallet reading: "no account" is 0, anything unreadable is null. */
function rawOf(reading) {
  if (!reading || reading.behind || reading.balance == null) return null;
  const raw = big(reading.amount_raw);
  return raw ?? (Number(reading.balance) === 0 ? 0n : null);
}
const human = (raw, dec) => Number(raw) / 10 ** dec;
const text = (e) => String(e?.message || e || "unknown").slice(0, 200);
const min = (a, b) => (a < b ? a : b);
const landedRaw = (sw) => (sw?.amount_out_source === "tx_meta" && Number(sw.amount_out_landed) > 0 ? BigInt(Math.floor(Number(sw.amount_out_landed))) : null);

/** % the given tokens fall short of `sol` at the active-bin price (positive = paid over it). */
export function buyImpactPct(raw, dec, sol, solPerBase) {
  const out = Number(raw) / 10 ** dec, fair = Number(sol) / Number(solPerBase);
  return raw != null && out > 0 && fair > 0 && Number.isFinite(fair) ? (1 - out / fair) * 100 : null;
}

/** Raw tokens to deposit: the purchase less the straddle's headroom and the mint's transfer fee. */
export function depositRaw(boughtRaw, headroomBps, feeBps) {
  const keep = Math.max(0, 10_000 - Math.max(0, Number(headroomBps) || 0) - Math.max(0, Number(feeBps) || 0));
  return (BigInt(boughtRaw) * BigInt(Math.floor(keep))) / 10_000n;
}

const pairOf = (rec) => rec.pair || String(rec.pool).slice(0, 8);
const sayer = (d, pair) => (m, level = "deploy") => d.log(level, `[RUNUP_ENTRY] ${pair}: ${m}`);
/** A pending record that cannot be written must not stop what already happened on chain. */
function soft(fn, say) { try { fn(); } catch (e) { say(`pending record not written: ${text(e)}`, "deploy_error"); } }
/** The deps with a clock: `left()` ms remain, reads and proofs stop there. */
function timed(d, ms) {
  const end = d.now() + ms, left = () => end - d.now();
  return {
    ...d, left,
    settle: (o) => d.settle({ ...o, left }),
    readBalance: async (mint, o) => { const r = await d.race(d.readBalance(mint, o), Math.min(READ_MS, left())); noteSlot(r?.slot); return r; },
  };
}
/**
 * One swap whose answer is waited for at most `ms` (Jupiter's /execute has no deadline of its own).
 * Given up before it was signed, it can no longer be signed; after that the chain says what happened.
 */
async function swapOnce(d, args, ms) {
  let dead = false;
  const p = Promise.resolve().then(() => d.swap({ ...args, own_fee_payer: true, on_signed: (sig) => { if (dead) throw new Error("given up"); args.on_signed(sig); } }));
  try { return await d.race(p, ms); } catch (e) { dead = true; return { success: false, error: text(e) }; }
}

/**
 * d = { deploy(args, internal), preflight, quote(sol, mint), swap(args), readBalance(mint, opts), settle(opts),
 *       buyOutcome(signature, mint), historyHas(mint, signature, slot), trackLanded(rec, signature, { bounded(promise), wanted() }), mintBusy(mint, pool),
 *       preCheck (straddleBuyPreCheck), notify(kind, info), discover(reason), flush(), stopping(), now(),
 *       race(promise, ms), log, sleep, solMint, headroomBps }
 */
export async function deployRunupEntry({ args, plan: planned, d: deps }) {
  const d = timed(deps, ENTRY_MS);
  const pair = args.pool_name || String(args.pool_address).slice(0, 8), poolKey = String(args.pool_address);
  const say = sayer(d, pair);
  const ladder = (why, extra) => {
    say(`buy refused (${why}) — SOL-only ladder`);
    return d.deploy(args, { runupStamp: { runup_entry: runupFallbackStamp(planned, why, extra) } });
  };

  let plan = planned;
  const small = buyTooSmall(plan.buy_sol);
  if (small) return ladder(small);
  const since = d.now() - (_undone.get(poolKey) ?? -Infinity);
  if (since < REPEAT_BLOCK_MS) return ladder(`a run-up entry in this pool failed ${Math.floor(since / 60_000)} min ago (one per ${REPEAT_BLOCK_MS / 60_000} min)`);

  // ── Refusals that cost nothing ─────────────────────────────────────────────
  let pre;
  try { pre = await d.race(d.preflight({ pool_address: args.pool_address, bins_below: plan.bins_below, bins_above: plan.bins_above }), PREFLIGHT_MS); }
  catch (e) { pre = { ok: false, reason: text(e) }; }
  if (!pre?.ok) return ladder(pre?.reason || "pre-check failed");
  const share = straddleBaseShare(plan.bins_below, plan.bins_above, pre.bin_step);
  if (share == null) return ladder("bin step unknown");
  plan = { ...plan, base_share: share, buy_sol: Math.floor(plan.total_sol * share * 1e6) / 1e6 };
  if (buyTooSmall(plan.buy_sol)) return ladder(buyTooSmall(plan.buy_sol));

  const mint = pre.base_mint, dec = pre.dec_x;
  // Check and claim in one step: no sale of this mint runs beside the entry (mint-reservation.js).
  const busy = d.mintBusy(mint, poolKey) || (hasPendingMint(mint) ? "an earlier run-up entry in this token is not settled yet" : null);
  if (busy) return ladder(busy);
  const release = reserveMint(mint);
  let mark = null;
  try {
    const before = await d.readBalance(mint).catch((e) => { say(`wallet read failed: ${text(e)}`, "deploy_warn"); return null; });
    const preRaw = rawOf(before);
    if (preRaw == null) return await ladder("the wallet's token balance could not be read");
    const impactOf = (raw) => buyImpactPct(raw, dec, plan.buy_sol, pre.sol_per_base);
    const quoted = (p) => d.race(d.preCheck({
      swapSol: p.buy_sol, solPerBase: pre.sol_per_base, decX: dec, maxImpactPct: p.max_impact_pct,
      getQuote: (sol) => d.quote(sol, mint),
    }), PREFLIGHT_MS).catch((e) => ({ ok: false, reason: `the quote failed: ${text(e)}` }));
    let check = await quoted(plan);
    // A range the model chose that costs too much: once more with fewer bins above (one extra quote).
    const fewer = check.ok ? null : runupFewerBinsAbove(plan, check.impactPct, pre.bin_step);
    if (fewer && d.left() >= NEED_FOR_BUY_MS) {
      say(`${check.reason} with ${plan.bins_above} bins above — trying ${fewer.bins_above}`);
      check = await quoted(fewer);
      if (check.ok) plan = fewer;
    }
    if (!check.ok) return await ladder(check.reason, { impactPct: check.impactPct });
    if (d.left() < NEED_FOR_BUY_MS) return await ladder("the checks took too long");

    // ── Buy ──────────────────────────────────────────────────────────────────
    try {
      mark = openPending({
        at: new Date(d.now()).toISOString(), pair, pool: poolKey, mint, dec_x: dec, bin_step: pre.bin_step, sol_per_base: pre.sol_per_base, pre_raw: preRaw.toString(), pre_slot: Number(before.slot) || null,
        plan, buy: null, purchase: { sol: plan.buy_sol, signed: false, signature: null },
      });
    } catch (e) { return await ladder(`the purchase could not be recorded first (${text(e)})`); }
    say(`opening ${runupShapeText(plan)}: buying ◎${plan.buy_sol} of the token (quoted impact ${check.impactPct.toFixed(2)}% ≤ ${plan.max_impact_pct}%), ◎${(plan.total_sol - plan.buy_sol).toFixed(6)} stays SOL`);
    let signed = false, signature = null, orderImpact = null, orderRaw = null, sw;
    try {
      sw = await swapOnce(d, {
        input_mint: d.solMint, output_mint: mint, amount: plan.buy_sol, slippage_bps: 300,
        // The order that would be signed, not the quote before it, has to meet the cap.
        before_sign: ({ out_amount }) => {
          orderRaw = big(out_amount); orderImpact = impactOf(orderRaw);
          if (orderImpact == null) return "the order names no output amount";
          return orderImpact > plan.max_impact_pct ? `the order's impact is ${orderImpact.toFixed(2)}% against the active-bin price, over the ${plan.max_impact_pct}% cap` : null;
        },
        on_signed: (sig) => {
          if (!sig) throw new Error("the transaction's id is not ours to know (another fee payer)");
          mark.update({ purchase: { ...mark.rec.purchase, signed: true, signature: sig, order_impact_pct: orderImpact } }); signed = true; signature = sig;
        },
      }, SWAP_MS);
    } catch (e) { sw = { success: false, error: text(e) }; }
    const answeredOk = !!sw && !sw.error && sw.success !== false && !!sw.tx;
    if (!answeredOk && !signed) {
      soft(() => mark.close(), say); mark = null;
      return await ladder(`buy failed: ${text(sw?.error || "no transaction returned")}`, { impactPct: orderImpact });
    }
    if (!answeredOk) say(`buy answered "${text(sw?.error)}" — reading the chain before anything else is opened`, "deploy_warn");

    const got = await settlePurchase({ d, rec: mark.rec, answer: answeredOk ? sw : null });
    if (got.outcome === "none") { // confirmed on chain with an error
      soft(() => mark.close(), say); mark = null;
      return await ladder(`buy failed: ${text(sw?.error)}`, { impactPct: orderImpact });
    }
    if (got.outcome !== "bought") {
      soft(() => mark.update({ height_bound: got.height_bound ?? null, told: true }), say);
      _undone.set(poolKey, d.now());
      const error = `Run-up entry stopped: the purchase (${signature}) ${answeredOk ? "was confirmed but could not be read" : `answered "${text(sw?.error)}" and its outcome is not known yet`} (${got.why}) — nothing was deposited. The bot settles it in the next management cycles; no deploy into this token until then`;
      say(error, "deploy_error");
      d.notify("unknown", { pair, buy_sol: plan.buy_sol, tx: signature, error: got.why });
      return { success: false, error };
    }
    if (!answeredOk) say(`the purchase landed after all (${signature})`);
    const buy = got.buy;
    soft(() => mark.update({ buy }), say);
    const xRaw = depositRaw(buy.raw, d.headroomBps, pre.fee_bps);
    say(`bought ${buy.tokens} tokens for ◎${buy.sol} (${buy.impact_pct == null ? "impact unknown" : `${buy.impact_pct.toFixed(2)}% over the active-bin price`}); depositing ${human(xRaw, dec)} of them`);

    // ── Deposit ──────────────────────────────────────────────────────────────
    const { downside_pct: _d, upside_pct: _u, amount_sol: _a, amount_x: _x, ...rest } = args;
    const amountY = Math.round((plan.total_sol - plan.buy_sol) * 1e9) / 1e9;
    const handle = mark; // a deposit given up here can still answer later
    let result, attempted = false, abandoned = false;
    try {
      if (!(xRaw > 0n)) throw new Error("nothing left to deposit after the headroom");
      if (d.left() < NEED_FOR_DEPOSIT_MS) throw new Error("the purchase took too long to deposit now");
      result = await d.race(d.deploy(
        { ...rest, amount_y: amountY, bins_below: plan.bins_below, bins_above: plan.bins_above, strategy: "spot", shape: "spot" },
        { runup: {
          plan, buy, amount_x_raw: xRaw.toString(), dec_x: dec, ref_bin: pre.active_bin, min_slot: buy.slot, settle: d.settle,
          bounded: (p) => d.race(p, Math.min(READ_MS, d.left())), // a read of the landed transaction
          abandoned: () => abandoned, // given up: the deposit can no longer be signed
          // throws when it cannot be written: then the deposit is not sent
          onDeposit: (x) => { if (abandoned) throw new Error("given up"); mark.update({ deposit: { ...x, amount_x_raw: xRaw.toString(), at: new Date(d.now()).toISOString() } }); attempted = true; },
          onDepositFailed: (facts) => handle.update({ deposit: { ...handle.rec.deposit, ...facts } }),
        } },
      ), d.left());
    } catch (e) { abandoned = true; result = { success: false, error: text(e) }; }
    if (result?.success !== false && !result?.error) {
      await d.flush();
      soft(() => mark.close(), say); mark = null;
      return result;
    }

    // ── The deposit reported a failure ───────────────────────────────────────
    const why = text(result?.error);
    const dep = attempted ? (result?.runup_deposit ?? { outcome: "unknown", why }) : { outcome: "not_landed", definitive: true };
    const { runup_deposit: _facts, ...answer } = result ?? {};
    if (dep.outcome === "landed") {
      say(`the deposit landed but tracking it failed (${why})`, "deploy_error");
      soft(() => mark.update({ told: true, deposit: { ...mark.rec.deposit, landed: true, signature: dep.signature ?? null } }), say);
      const done = await resolveOne(mark, d);
      if (done.outcome === "tracked") { mark = null; return { ...answer, success: true, error: undefined, recovered_after_error: true, position: done.position, pool: poolKey, pool_name: pair }; }
      d.notify("unresolved", { pair, buy_sol: buy.sol, error: why });
      return { ...answer, success: false, error: `${why} — the deposit landed and the position exists, but it could not be tracked yet; the next management cycle does it. Do not deploy again.` };
    }
    _undone.set(poolKey, d.now());
    if (dep.outcome !== "not_landed") {
      soft(() => mark.update({ told: true, deposit: { ...mark.rec.deposit, height_bound: dep.height_bound ?? null } }), say);
      say(`deposit failed (${why}) and whether it landed could not be established (${dep.why}) — nothing is sold; settled in the next management cycle`, "deploy_error");
      d.discover("run-up entry: deposit outcome unknown");
      d.notify("unresolved", { pair, buy_sol: buy.sol, tx: buy.tx, error: why });
      return { ...answer, success: false, error: `${why} — whether the deposit landed is unknown: a position may exist. Nothing was sold back; the bot settles it in the next management cycle. Do not deploy again.` };
    }
    if (!dep.definitive) soft(() => mark.update({ recheck_at: d.now() + RECHECK_MS }), say);
    say(`deposit failed (${why}) and did not land — selling the bought tokens back`, "deploy_warn");
    if (attempted) soft(() => mark.update({ deposit: { ...mark.rec.deposit, not_landed: true, slot: dep.slot ?? null } }), say);
    const back = await sellBack({ d, mark, say, floorSlot: dep.slot ?? null });
    // Not definitive: the record stays until the second look at the deposit (resolveOne).
    if (back.done && dep.definitive) { soft(() => mark.close(), say); mark = null; } else soft(() => mark.update({ told: true, unwound: back.done }), say);
    d.notify(noticeOf(back), { pair, buy_sol: buy.sol, sol_back: back.sol, tokens: buy.tokens, tx: back.tx, error: why, sell_error: back.error });
    const end = back.sold ? `was sold back${back.sol != null ? ` for ◎${back.sol.toFixed(6)}` : ""}`
      : back.done ? "is no longer in the wallet (another sale of the same token took it)"
        : `could NOT be sold back yet (${back.error}): ${buy.tokens} tokens are left in the wallet and the bot tries again in the next management cycle`;
    return {
      ...answer, success: false,
      error: `${why} — the token side (◎${buy.sol}) had already been bought and ${end}. Nothing was opened.`,
      runup_unwind: { sold: back.sold, buy_sol: buy.sol, sol_back: back.sol, tx: back.tx, error: back.error },
    };
  } finally { mark?.release(); release(); }
}
const noticeOf = (back) => (back.sold ? "undone" : back.done ? "gone" : "stranded");

/**
 * What became of the purchase in `rec` (always our own signature: another fee payer is refused before
 * signing). `answer` = Jupiter's positive answer, when there was one.
 * → { outcome: "bought", buy } | { outcome: "none" } | { outcome: "expired", slot } | { outcome: "unknown", why, height_bound }
 */
async function settlePurchase({ d, rec, answer = null, rounds }) {
  const p = rec.purchase;
  const s = await d.settle({ signatures: [p.signature], minSlot: rec.pre_slot, heightBound: rec.height_bound, rounds: answer ? 2 : rounds });
  if (s.outcome === "failed") return { outcome: "none" };
  if (s.outcome === "expired") return { outcome: "expired", slot: s.slot, why: "it does not seem to have landed", height_bound: s.height_bound };
  if (s.outcome !== "landed" && !answer) return { outcome: "unknown", why: s.why, height_bound: s.height_bound };
  // How much: the transaction's own figure, nothing else. A difference of wallet readings would count
  // tokens the operator bought or sold by hand meanwhile.
  let raw = landedRaw(answer), gas = Number(answer?.gas_cost_sol) || 0;
  for (let i = 0; raw == null && i < 3 && d.left() > 0; i++) {
    if (i > 0) await d.sleep(READ_INTERVAL_MS);
    const o = await d.race(d.buyOutcome(p.signature, rec.mint), Math.min(READ_MS, d.left())).catch(() => null);
    raw = big(o?.landed?.amount_raw); gas ||= (Number(o?.fee_lamports) || 0) / 1e9;
  }
  if (!(raw > 0n)) return { outcome: "unknown", why: "it landed, but its transaction could not be read yet", height_bound: s.height_bound };
  return { outcome: "bought", buy: {
    tokens: human(raw, rec.dec_x), raw: raw.toString(), sol: p.sol, slot: s.outcome === "landed" ? s.slot : null, tx: p.signature, gas_sol: gas,
    impact_pct: buyImpactPct(raw, rec.dec_x, p.sol, rec.sol_per_base) ?? p.order_impact_pct ?? null, order_impact_pct: p.order_impact_pct ?? null,
  } };
}

/**
 * Before "the purchase never landed" is believed: the transaction itself is asked for once, and the
 * wallet at or after the expiry slot. A balance that did not move is the answer; one that did (the
 * operator traded by hand) is explained by the token account's history. → null | why it is not certain
 */
async function purchaseDoubt({ d, rec, slot }) {
  const { signature } = rec.purchase;
  const o = await d.race(d.buyOutcome(signature, rec.mint), Math.min(READ_MS, d.left())).catch(() => null);
  if (o?.fee_lamports != null) return "its transaction exists after all";
  const v = rawOf(await d.readBalance(rec.mint, { minContextSlot: slot }).catch(() => null));
  if (v == null) return "the wallet could not be read";
  if (v === BigInt(rec.pre_raw)) return null;
  const has = await d.race(d.historyHas(rec.mint, signature, rec.pre_slot), Math.min(2 * READ_MS, d.left())).catch(() => null);
  return has === false ? null : has ? "the token account's history shows it" : "the token balance changed and its history could not be read";
}

/**
 * Sell what the purchase in `mark` bought: at most that amount, never more than the wallet holds. The
 * balance is read at or after the purchase (an older answer is "not yet", never "nothing there"), and a
 * sale whose answer was lost is settled before another one is sent.
 * → { sold, done, sol, tx, error }; done = nothing of the purchase is left to sell.
 */
async function sellBack({ d, mark, say, floorSlot = null, tries = SELL_TRIES }) {
  const { rec } = mark, { mint, buy } = rec, boughtRaw = BigInt(buy.raw);
  let slot = Math.max(buy.slot ?? 0, floorSlot ?? 0) || null, pinned = buy.slot != null, error = "no time left in this cycle", sale = rec.sale ?? null;
  const fin = (o) => ({ sold: false, done: false, sol: null, tx: null, error: null, ...o });
  const settleSale = async () => {
    const s = await d.settle({ signatures: [sale.signature], minSlot: slot, heightBound: sale.height_bound, rounds: tries === 1 ? PASS_ROUNDS : undefined });
    if (s.outcome === "landed") return fin({ sold: true, done: true, tx: sale.signature });
    const again = s.outcome === "expired" && sale.expired_at && d.now() - sale.expired_at >= RECHECK_MS;
    if (s.outcome === "failed" || again) { // it did not happen
      if (s.slot) { slot = Math.max(slot ?? 0, s.slot); pinned = true; }
      sale = null; soft(() => mark.update({ sale: null }), say);
      return null;
    }
    sale = { ...sale, height_bound: s.height_bound ?? null, expired_at: sale.expired_at ?? (s.outcome === "expired" ? d.now() : null) };
    soft(() => mark.update({ sale }), say);
    return fin({ error: `a sale was sent and its outcome is not known yet (${s.why || "it is checked once more"})` });
  };
  if (sale) { const r = await settleSale(); if (r) return r; }

  for (let i = 0; i < tries && d.left() >= NEED_FOR_SALE_MS; i++) {
    if (i > 0) await d.sleep(SELL_INTERVAL_MS);
    if (i > 0 && d.stopping()) return fin({ error: "the bot is shutting down" });
    if (!pinned) {
      const s = await d.settle({ signatures: [buy.tx], rounds: 1 });
      if (s.outcome === "landed" && s.slot) { slot = Math.max(slot ?? 0, s.slot); pinned = true; }
    }
    let raw = null;
    for (let k = 0; pinned && raw == null && k < READ_TRIES && d.left() > 0; k++) {
      if (k > 0) await d.sleep(READ_INTERVAL_MS);
      raw = rawOf(await d.readBalance(mint, { minContextSlot: slot }).catch(() => null)); // an older answer is "behind" → null
    }
    if (raw == null) { error = "the wallet could not be read at or after the purchase"; continue; }
    if (raw * 10n < boughtRaw) return fin({ done: true }); // another sale of the token took it
    if (d.left() < NEED_FOR_SALE_MS) { error = "no time left in this cycle"; break; }
    const sw = await swapOnce(d, {
      input_mint: mint, output_mint: d.solMint, amount_raw: min(raw, boughtRaw).toString(),
      on_signed: (signature) => {
        if (!signature) throw new Error("the transaction's id is not ours to know (another fee payer)");
        const next = { signature, at: new Date(d.now()).toISOString() };
        mark.update({ sale: next }); sale = next; // not recorded = not sent
      },
    }, Math.min(SWAP_MS, d.left()));
    if (sw && !sw.error && sw.success !== false && sw.tx) {
      const out = Number(sw.amount_out_source === "tx_meta" ? sw.amount_out_landed : sw.amount_out);
      const sol = Number.isFinite(out) && out > 0 ? out / 1e9 : null;
      say(`sold the bought tokens back${sol != null ? ` for ◎${sol.toFixed(6)}` : ""} (${sw.tx})`);
      return fin({ sold: true, done: true, sol, tx: sw.tx });
    }
    error = text(sw?.error || "no transaction returned");
    say(`sell-back attempt ${i + 1}/${tries} failed: ${error}`, "deploy_warn");
    if (sale) { const r = await settleSale(); if (r) return r; }
  }
  say(`the bought tokens are still in the wallet (${error})`, "deploy_error");
  return fin({ error });
}

/** One pass over one unsettled record. → { outcome: "tracked"|"late"|"none"|"sold"|"gone"|"closed"|"open"|"given_up", … } */
async function resolveOne(mark, d) {
  const { rec } = mark, pair = pairOf(rec), say = sayer(d, pair);
  const close = (outcome, o) => { mark.close(); return { outcome, ...o }; };
  if (!rec.buy) {
    if (!rec.purchase.signed) return close(rec.told ? "none" : "closed"); // never signed: never sent
    const got = await settlePurchase({ d, rec, rounds: PASS_ROUNDS });
    if (got.outcome === "none") return close("none");
    if (got.outcome === "expired") {
      const doubt = await purchaseDoubt({ d, rec, slot: got.slot });
      if (!doubt && rec.expired_at && d.now() - rec.expired_at >= RECHECK_MS) return close("none");
      mark.update({ height_bound: got.height_bound ?? null, expired_at: rec.expired_at ?? d.now() });
      return { outcome: "open", why: doubt || "it does not seem to have landed; checked once more" };
    }
    if (got.outcome !== "bought") { mark.update({ height_bound: got.height_bound ?? null }); return { outcome: "open", why: got.why }; }
    mark.update({ buy: got.buy });
  }
  const dep = rec.deposit;
  const settleDeposit = () => d.settle({
    signatures: dep.signatures ?? [], complete: dep.complete === true, neverSent: dep.never_sent === true, lastValidBlockHeight: dep.last_valid_block_height ?? null,
    heightBound: rec.deposit.height_bound ?? null, account: dep.position, minSlot: rec.buy.slot ?? rec.pre_slot, rounds: PASS_ROUNDS,
  });
  const track = async (signature, outcome = "tracked") => {
    // Only the read of the transaction has a deadline; what follows it is one synchronous write.
    const row = await d.trackLanded(rec, signature, { bounded: (p) => d.race(p, Math.min(READ_MS, d.left())), wanted: mark.wanted });
    await d.flush();
    say(`the interrupted deposit landed: position ${row.position} is tracked`);
    return close(outcome, row);
  };
  // A row discovery adopted first was never settled here: the sent signature still names the deposit,
  // so what the pool took is read (a failed or unread transaction books the amounts sent).
  const sentAs = dep?.signature ?? dep?.signatures?.at(-1) ?? null;
  let floorSlot = dep?.slot ?? null;
  if (dep && !dep.not_landed) {
    if (dep.landed || d.isTracked(dep.position)) return track(sentAs);
    const s = await settleDeposit();
    if (s.outcome === "landed") { mark.update({ deposit: { ...rec.deposit, landed: true, signature: s.signature } }); return track(s.signature); }
    if (s.outcome === "unknown") { mark.update({ deposit: { ...rec.deposit, height_bound: s.height_bound ?? null } }); return { outcome: "open", why: s.why }; }
    floorSlot = s.slot;
    mark.update({ deposit: { ...rec.deposit, not_landed: true, slot: s.slot ?? null, height_bound: s.height_bound ?? null }, recheck_at: s.definitive ? null : d.now() + RECHECK_MS });
  } else if (rec.recheck_at && d.now() >= rec.recheck_at) {
    // The second look at a deposit that seemed to have expired.
    const s = d.isTracked(dep.position) ? { outcome: "landed", signature: sentAs } : await settleDeposit();
    if (s.outcome === "landed") { say("the deposit landed after it had been given up", "deploy_error"); return track(s.signature, "late"); }
    if (s.outcome === "unknown") return { outcome: "open", why: s.why };
    mark.update({ recheck_at: null });
  }
  if (!rec.unwound) {
    const back = await sellBack({ d, mark, say, floorSlot, tries: 1 });
    const info = { sol_back: back.sol, tx: back.tx, sell_error: back.error };
    if (!back.done) {
      const passes = (rec.sell_passes ?? 0) + 1;
      mark.update({ sell_passes: passes });
      return passes >= MAX_SELL_PASSES && !rec.sale && !rec.recheck_at ? close("given_up", info) : { outcome: "open", why: back.error, ...info };
    }
    const outcome = back.sold ? "sold" : "gone";
    if (!rec.recheck_at) return close(outcome, info);
    mark.update({ unwound: true, told: true });
    return { outcome, ...info };
  }
  return rec.recheck_at ? { outcome: "open", why: "the deposit is checked once more" } : close("closed");
}

/** A record as one resolver pass sees it: once the pass is given up, it can change (and send) nothing. */
function passHandle(mark) {
  let over = false;
  const live = () => { if (over) throw new Error("this pass was given up"); };
  return {
    rec: mark.rec, wanted: () => !over, giveUp: () => { over = true; },
    update(patch) { live(); mark.update(patch); }, close() { live(); mark.close(); },
  };
}

let _resolving = false, _passes = 0;
/**
 * Settle what earlier entries left open (start-up and the top of every management cycle). `handles` =
 * the orphaned records. Never throws; each record that ends gets one Telegram line.
 * Every read inside has its own deadline; the whole pass has RESOLVE_MS on top, so nothing that hangs
 * can hold the management cycle or block the next pass.
 */
export async function resolvePending({ handles, d: deps }) {
  if (_resolving || !handles.length) return [];
  _resolving = true;
  const out = [], d = timed(deps, RESOLVE_MS), bound = deps.bound ?? withDeadline;
  try {
    // Another record first each time: one whose reads use up the pass must not keep the others waiting.
    const from = _passes++ % handles.length;
    for (const orphan of [...handles.slice(from), ...handles.slice(0, from)]) {
      if (!orphan.exists()) continue; // cleared by the operator while an earlier one was being settled
      const mark = passHandle(orphan);
      if (d.stopping() || d.left() < NEED_FOR_DEPOSIT_MS) break;
      const { rec } = mark, pair = pairOf(rec);
      if (isMintBeingSold(rec.mint)) continue; // another sale of the token is running: next cycle
      let r;
      const release = reserveMint(rec.mint), leave = orphan.enter();
      try { r = await bound(resolveOne(mark, d), d.left()); } catch (e) { r = { outcome: "open", why: text(e) }; } finally { mark.giveUp(); release(); leave(); }
      out.push(r);
      d.log(r.outcome === "open" ? "deploy_warn" : "deploy", `[RUNUP_ENTRY] ${pair}: entry of ${rec.at} — ${r.outcome}${r.why ? ` (${r.why})` : ""}`);
      const kind = { tracked: "tracked", late: "late", none: "none", sold: "undone", gone: "gone", given_up: "given_up" }[r.outcome]
        ?? (r.outcome === "closed" && rec.reminded_at != null ? "closed" : null); // told as open since: its end is told too
      if (kind) d.notify(kind, { pair, buy_sol: rec.purchase.sol, tokens: rec.buy?.tokens, error: "settled later", sol_back: r.sol_back, sell_error: r.sell_error });
      // A record nobody has heard of yet (the process was killed): say once that it is open.
      else if (r.outcome === "open" && !rec.told) { soft(() => orphan.update({ told: true, told_at: d.now() }), sayer(d, pair));
        d.notify(!rec.buy ? "unknown" : rec.deposit && !rec.deposit.not_landed ? "unresolved" : "stranded", { pair, buy_sol: rec.purchase.sol, tokens: rec.buy?.tokens, error: "interrupted", sell_error: r.why }); }
    }
    for (const orphan of handles) remind(orphan, d);
  } finally { _resolving = false; }
  return out;
}
/** Say again that a record is still open: after 30 minutes, then every 2 hours, with the way out. */
function remind(orphan, d) {
  const { rec } = orphan, now = d.now();
  if (!rec.told || !orphan.exists()) return;
  const since = rec.told_at ?? (Date.parse(rec.at) || 0);
  if (rec.reminded_at != null ? now - rec.reminded_at < REMIND_EVERY_MS : now - since < REMIND_FIRST_MS) return;
  soft(() => orphan.update({ reminded_at: now }), sayer(d, pairOf(rec)));
  d.notify("reminder", { pair: pairOf(rec), buy_sol: rec.purchase.sol, tokens: rec.buy?.tokens, id: rec.id, pool: rec.pool, mint: rec.mint, open: isOpenOutcome(rec),
    minutes: Math.round((now - (Date.parse(rec.at) || now)) / 60_000), what: !rec.buy ? "purchase" : rec.deposit && !rec.deposit.not_landed ? "deposit" : rec.unwound ? "second look" : "sale" });
}

/** The Telegram line for a purchase that did not simply become a position. HTML; `esc` escapes text. */
export function runupNoticeHtml(kind, { pair, buy_sol, sol_back = null, tokens = null, error = null, sell_error = null, problem = null, blocks = false, id = null, pool = null, mint = null, open = false, minutes = 0, what = null }, esc = (s) => String(s)) {
  if (kind === "damaged") {
    return `⚠️ <b>Run-up entry: the record file is damaged</b> — ${esc(problem)}. An unsettled purchase or position in it cannot be settled: check the wallet for tokens and Meteora for a position. A copy is kept beside it (runup-pending.json.corrupt-…).${blocks ? " Until the file is repaired or deleted (no restart needed) the bot opens NO new position; setting Run-up entry to shadow lifts that." : ""}`;
  }
  if (kind === "reminder") {
    const state = { purchase: "whether the purchase happened is still not known", deposit: "whether the position was opened is still not known", sale: `${tokens ?? "the"} bought tokens are still waiting to be sold back` }[what] ?? "the deposit is still to be checked once more";
    const block = open ? "Until it is settled the bot opens nothing in this pool or token" : "Until it is settled no run-up entry opens in this token and the bot refuses to swap it from chat";
    return `⏳ <b>Run-up entry still open</b> — ${esc(pair)}, ${minutes} min: ${state} (◎${Number(buy_sol).toFixed(4)}). ${block}. Pool <code>${esc(pool)}</code>, token <code>${esc(mint)}</code>. The bot keeps trying. To forget it by hand (check the wallet and Meteora first): <code>/runup clear ${esc(id)}</code>`;
  }
  const why = error ? ` (${esc(String(error).slice(0, 160))})` : "", sol = `◎${Number(buy_sol).toFixed(4)}`;
  if (kind === "undone") {
    const cost = sol_back != null ? ` for ◎${sol_back.toFixed(4)} (cost ◎${(buy_sol - sol_back).toFixed(4)})` : "";
    return `↩️ <b>Run-up entry undone</b> — ${esc(pair)}: the token side (${sol}) was bought, the deposit failed${why}; the tokens were sold back${cost}. Nothing was opened.`;
  }
  if (kind === "stranded") {
    return `⚠️ <b>Run-up entry: tokens left in the wallet</b> — ${esc(pair)}: ${sol} of the token was bought, the deposit failed${why} and did not land; selling back has not worked yet (${esc(String(sell_error || "unknown").slice(0, 160))}). ${tokens ?? "The"} tokens are in the wallet, no position was opened. The bot tries again every management cycle.`;
  }
  if (kind === "given_up") {
    return `⚠️ <b>Run-up entry: tokens left in the wallet</b> — ${esc(pair)}: ${tokens ?? "the"} tokens (${sol}) could not be sold back in ${MAX_SELL_PASSES} tries (${esc(String(sell_error || "unknown").slice(0, 160))}). The bot stops trying; the dust sweeper sells them only while they are under its size limit, otherwise sell them by hand.`;
  }
  if (kind === "gone") {
    return `ℹ️ <b>Run-up entry undone</b> — ${esc(pair)}: the deposit did not land${why}, and the bought tokens (${sol}) are not in the wallet any more: another sale of the same token took them. Nothing was opened.`;
  }
  if (kind === "none") return `✅ <b>Run-up entry settled</b> — ${esc(pair)}: the purchase (${sol}) never happened: nothing was bought and nothing is left in the wallet. Deploys into this token are allowed again.`;
  if (kind === "closed") return `✅ <b>Run-up entry settled</b> — ${esc(pair)}: the second look at the deposit found nothing either. Nothing was opened, nothing is left to settle; the token is free again.`;
  if (kind === "late") return `⚠️ <b>Run-up entry: the deposit landed after all</b> — ${esc(pair)}: an earlier message said nothing was opened. The position exists and is tracked as the bot's; check it.`;
  if (kind === "tracked") return `✅ <b>Run-up entry settled</b> — ${esc(pair)}: the deposit had landed; the position is tracked as the bot's.`;
  if (kind === "unresolved") {
    return `⚠️ <b>Run-up entry not settled</b> — ${esc(pair)}: ${sol} was used to buy the token${why} and it is not known yet whether the position was opened. Nothing was sold. The bot checks again every management cycle and reports the result; until then it deploys nothing into this token (/runup shows it).`;
  }
  return `⚠️ <b>Run-up entry stopped</b> — ${esc(pair)}: ${sol} was sent to buy the token and the result is not known yet${why}. Nothing was deposited. The bot checks again every management cycle, sells the tokens back if they arrived, and reports it; until then it deploys nothing into this token (/runup shows it).`;
}
/** Tests: forget the per-pool block. */
export function _clearUndoneForTests() { _undone.clear(); }
