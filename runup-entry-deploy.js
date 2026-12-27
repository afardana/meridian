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
//   not provable                         → nothing is sold; Telegram; the record in runup-pending.js
//                                          stays and the next management cycle settles it
//
// Whenever money moved and no position came out of it, one Telegram line says so.

import { straddleBaseShare } from "./straddle-range.js";
import { buyTooSmall, runupFallbackStamp, runupShapeText } from "./runup-entry.js";
import { isMintBeingSold, reserveMint } from "./mint-reservation.js";
import { hasPendingMint, openPending } from "./runup-pending.js";

const READ_TRIES = 6, READ_INTERVAL_MS = 2000;
const SELL_TRIES = 3, SELL_INTERVAL_MS = 3000;
/** Resolver passes (one per management cycle) that may fail to sell before the tokens are left alone. */
export const MAX_SELL_PASSES = 40;
export const REPEAT_BLOCK_MS = 30 * 60_000;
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

/**
 * d = { deploy(args, internal), preflight, quote(sol, mint), swap(args), readBalance(mint, opts), settle(opts),
 *       buyOutcome(signature, mint), findPurchase(mint, opts), trackLanded(rec, signature), mintBusy(mint, pool),
 *       preCheck (straddleBuyPreCheck), notify(kind, info), discover(reason), flush(), stopping(), now(),
 *       log, sleep, solMint, headroomBps }
 */
export async function deployRunupEntry({ args, plan: planned, d }) {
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
  try { pre = await d.preflight({ pool_address: args.pool_address, bins_below: plan.bins_below, bins_above: plan.bins_above }); }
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
    const check = await d.preCheck({
      swapSol: plan.buy_sol, solPerBase: pre.sol_per_base, decX: dec, maxImpactPct: plan.max_impact_pct,
      getQuote: (sol) => d.quote(sol, mint),
    });
    if (!check.ok) return await ladder(check.reason, { impactPct: check.impactPct });

    // ── Buy ──────────────────────────────────────────────────────────────────
    try {
      mark = openPending({
        pair, pool: poolKey, mint, dec_x: dec, bin_step: pre.bin_step, sol_per_base: pre.sol_per_base, pre_raw: preRaw.toString(), pre_slot: Number(before.slot) || null,
        plan, buy: null, purchase: { sol: plan.buy_sol, signed: false, signature: null },
      });
    } catch (e) { return await ladder(`the purchase could not be recorded first (${text(e)})`); }
    say(`opening ${runupShapeText(plan)}: buying ◎${plan.buy_sol} of the token (quoted impact ${check.impactPct.toFixed(2)}% ≤ ${plan.max_impact_pct}%), ◎${(plan.total_sol - plan.buy_sol).toFixed(6)} stays SOL`);
    let signed = false, signature = null, orderImpact = null, orderRaw = null, sw;
    try {
      sw = await d.swap({
        input_mint: d.solMint, output_mint: mint, amount: plan.buy_sol, slippage_bps: 300,
        // The order that would be signed, not the quote before it, has to meet the cap.
        before_sign: ({ out_amount }) => {
          orderRaw = big(out_amount); orderImpact = impactOf(orderRaw);
          if (orderImpact == null) return "the order names no output amount";
          return orderImpact > plan.max_impact_pct ? `the order's impact is ${orderImpact.toFixed(2)}% against the active-bin price, over the ${plan.max_impact_pct}% cap` : null;
        },
        on_signed: (sig) => { mark.update({ purchase: { ...mark.rec.purchase, signed: true, signature: sig, order_raw: orderRaw?.toString() ?? null, order_impact_pct: orderImpact } }); signed = true; signature = sig; },
      });
    } catch (e) { sw = { success: false, error: text(e) }; }
    const answeredOk = !!sw && !sw.error && sw.success !== false && !!sw.tx;
    if (answeredOk) signature = sw.tx;
    if (!answeredOk && !signed) {
      soft(() => mark.close(), say); mark = null;
      return await ladder(`buy failed: ${text(sw?.error || "no transaction returned")}`, { impactPct: orderImpact });
    }
    if (answeredOk) soft(() => mark.update({ purchase: { ...mark.rec.purchase, signed: true, signature } }), say);
    else say(`buy answered "${text(sw?.error)}" — reading the chain before anything else is opened`, "deploy_warn");

    const got = await settlePurchase({ d, rec: mark.rec, say, answer: answeredOk ? sw : null });
    if (got.outcome === "none") {
      soft(() => mark.close(), say); mark = null;
      return await ladder(`buy failed: ${text(sw?.error)}`, { impactPct: orderImpact });
    }
    if (got.outcome !== "bought") {
      soft(() => mark.update({ height_bound: got.height_bound ?? null, told: true }), say);
      _undone.set(poolKey, d.now());
      const error = `Run-up entry stopped: ${answeredOk ? `the purchase confirmed (${signature}) but its tokens could not be read` : `the purchase answered "${text(sw?.error)}" and its outcome could not be established`} (${got.why}) — nothing was deposited; it is settled in the next management cycle`;
      say(error, "deploy_error");
      d.notify("unknown", { pair, buy_sol: plan.buy_sol, tx: signature, error: got.why });
      return { success: false, error };
    }
    const buy = got.buy;
    soft(() => mark.update({ buy }), say);
    const xRaw = depositRaw(buy.raw, d.headroomBps, pre.fee_bps);
    say(`bought ${buy.tokens} tokens for ◎${buy.sol} (${buy.impact_pct == null ? "impact unknown" : `${buy.impact_pct.toFixed(2)}% over the active-bin price`}); depositing ${human(xRaw, dec)} of them`);

    // ── Deposit ──────────────────────────────────────────────────────────────
    const { downside_pct: _d, upside_pct: _u, amount_sol: _a, amount_x: _x, ...rest } = args;
    const amountY = Math.round((plan.total_sol - plan.buy_sol) * 1e9) / 1e9;
    let result, attempted = false;
    try {
      if (!(xRaw > 0n)) throw new Error("nothing left to deposit after the headroom");
      result = await d.deploy(
        { ...rest, amount_y: amountY, bins_below: plan.bins_below, bins_above: plan.bins_above, strategy: "spot", shape: "spot" },
        { runup: {
          plan, buy, amount_x_raw: xRaw.toString(), dec_x: dec, ref_bin: pre.active_bin, min_slot: buy.slot, settle: d.settle,
          // throws when it cannot be written: then the deposit is not sent
          onDeposit: (x) => { mark.update({ deposit: { ...x, amount_x_raw: xRaw.toString(), at: new Date(d.now()).toISOString() } }); attempted = true; },
          onDepositFailed: (facts) => mark.update({ deposit: { ...mark.rec.deposit, ...facts } }),
        } },
      );
    } catch (e) { result = { success: false, error: text(e) }; }
    if (result?.success !== false && !result?.error) {
      await d.flush();
      soft(() => mark.close(), say); mark = null;
      return result;
    }

    // ── The deposit reported a failure ───────────────────────────────────────
    const why = text(result?.error);
    const dep = attempted ? (result?.runup_deposit ?? { outcome: "unknown", why }) : { outcome: "not_landed" };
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
    say(`deposit failed (${why}) and did not land — selling the bought tokens back`, "deploy_warn");
    if (attempted) soft(() => mark.update({ deposit: { ...mark.rec.deposit, not_landed: true, slot: dep.slot ?? null } }), say);
    const back = await sellBack({ d, mark, say, floorSlot: dep.slot ?? null });
    if (back.done) { soft(() => mark.close(), say); mark = null; } else soft(() => mark.update({ told: true }), say);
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
 * What became of the purchase in `rec`. `answer` = Jupiter's positive answer, when there was one.
 * → { outcome: "bought", buy } | { outcome: "none" } | { outcome: "unknown", why, height_bound }
 */
async function settlePurchase({ d, rec, say, answer = null, rounds }) {
  const p = rec.purchase, dec = rec.dec_x, preRaw = BigInt(rec.pre_raw);
  const s = await d.settle({ signatures: [p.signature], minSlot: rec.pre_slot, heightBound: rec.height_bound, rounds: answer ? READ_TRIES : rounds });
  if (s.outcome === "failed" || (s.outcome === "expired" && p.signature)) return { outcome: "none" };
  // Confirmed by Jupiter and the status not readable yet: the purchase stands, its slot is still unknown.
  if (s.outcome === "unknown" && !answer) return { outcome: "unknown", why: s.why, height_bound: s.height_bound };

  let signature = s.signature ?? p.signature, landed = landedRaw(answer), gas = Number(answer?.gas_cost_sol) || 0, missing = null;
  let slot = s.outcome === "landed" ? s.slot : null;
  if (landed == null && signature) {
    const o = await Promise.resolve(d.buyOutcome(signature, rec.mint)).catch(() => null);
    landed = big(o?.landed?.amount_raw); gas ||= (Number(o?.fee_lamports) || 0) / 1e9;
  }
  // With no signature of ours the expiry slot is the bound: at or after it the wallet is the answer.
  const floor = slot ?? (s.outcome === "expired" ? s.slot : null);
  let raw = null, empty = false;
  for (let i = 0; i < READ_TRIES; i++) {
    const now = await d.readBalance(rec.mint, { minContextSlot: floor ?? rec.pre_slot, ...(signature && floor == null ? { afterSignature: signature } : {}) }).catch(() => null);
    const v = rawOf(now);
    if (v != null && v > preRaw) { raw = v - preRaw; slot ??= Number(now.slot) || null; break; }
    if (v != null && floor != null) { empty = true; if (!signature) break; } // conclusive: nothing arrived
    if (i < READ_TRIES - 1) await d.sleep(READ_INTERVAL_MS);
  }
  if (raw == null && !signature && empty) return { outcome: "none" };
  // The transaction's own figure bounds the wallet's difference; without it the order's amount does.
  const cap = landed ?? big(p.order_raw);
  if (raw == null) raw = landed; else if (cap != null) raw = min(raw, cap);
  if (raw == null) return { outcome: "unknown", why: "the bought tokens could not be read", height_bound: s.height_bound };
  if (!signature) {
    const f = await Promise.resolve(d.findPurchase(rec.mint, { minSlot: rec.pre_slot })).catch((e) => ({ signature: null, reason: text(e) }));
    signature = f.signature; missing = f.reason ?? null;
    say(signature ? `the purchase landed after all (${signature})` : `the purchase landed after all; its signature was not found (${missing})`);
  } else if (!answer) say(`the purchase landed after all (${signature})`);
  return { outcome: "bought", buy: {
    tokens: human(raw, dec), raw: raw.toString(), sol: p.sol, slot, tx: signature ?? null, tx_missing: missing, gas_sol: gas,
    impact_pct: buyImpactPct(landed ?? raw, dec, p.sol, rec.sol_per_base) ?? p.order_impact_pct ?? null, order_impact_pct: p.order_impact_pct ?? null,
  } };
}

/**
 * Sell what the purchase in `mark` added to the wallet. Every read is pinned at or after the purchase
 * (an older answer is "not yet", never "nothing there"), every sale is settled before the next one.
 * → { sold, done, sol, tx, error }; done = nothing of the purchase is left to sell.
 */
async function sellBack({ d, mark, say, floorSlot = null, tries = SELL_TRIES }) {
  const { rec } = mark, { mint, buy } = rec, preRaw = BigInt(rec.pre_raw), boughtRaw = BigInt(buy.raw);
  let slot = Math.max(buy.slot ?? 0, floorSlot ?? 0) || null, pinned = buy.slot != null, sent = false, error = "not tried", sale = rec.sale ?? null;
  const fin = (o) => ({ sold: false, done: false, sol: null, tx: null, error: null, ...o });
  const settleSale = async () => {
    const s = await d.settle({ signatures: [sale.signature], minSlot: slot, heightBound: sale.height_bound, rounds: tries === 1 ? 3 : undefined });
    if (s.outcome === "unknown") {
      soft(() => mark.update({ sale: { ...sale, height_bound: s.height_bound ?? null } }), say);
      return fin({ error: `a sale was sent and its outcome is not known yet (${s.why})` });
    }
    if (s.outcome === "landed") return fin({ sold: true, done: true, tx: sale.signature });
    if (s.slot) { slot = Math.max(slot ?? 0, s.slot); pinned = true; } // did not land, or (no signature of ours) the wallet at this slot tells
    sent ||= !sale.signature;
    sale = null; soft(() => mark.update({ sale: null }), say);
    return null;
  };
  if (sale) { const r = await settleSale(); if (r) return r; }

  for (let i = 0; i < tries; i++) {
    if (i > 0) await d.sleep(SELL_INTERVAL_MS);
    if (i > 0 && d.stopping()) return fin({ error: "the bot is shutting down" });
    if (!pinned && buy.tx) {
      const s = await d.settle({ signatures: [buy.tx], rounds: 1 });
      if (s.outcome === "landed" && s.slot) { slot = Math.max(slot ?? 0, s.slot); pinned = true; }
    }
    let raw = null;
    for (let k = 0; k < READ_TRIES && raw == null; k++) {
      if (k > 0) await d.sleep(READ_INTERVAL_MS);
      const now = await d.readBalance(mint, { minContextSlot: slot }).catch(() => null);
      const v = rawOf(now);
      if (v != null && ((pinned && (now.slot == null || now.slot >= slot)) || v > preRaw)) raw = v;
    }
    let amount = boughtRaw;
    if (raw != null) {
      const held = raw > preRaw ? raw - preRaw : 0n;
      if (held * 10n < boughtRaw) return fin({ sold: sent, done: true }); // sold by the sale before, or by somebody else
      amount = min(held, boughtRaw);
    } else if (preRaw > 0n) { error = "the wallet could not be read"; continue; } // never risk tokens held before
    let sw;
    try {
      sw = await d.swap({
        input_mint: mint, output_mint: d.solMint, amount_raw: amount.toString(),
        on_signed: (signature) => { sale = { signature, at: new Date(d.now()).toISOString() }; soft(() => mark.update({ sale }), say); },
      });
    } catch (e) { sw = { success: false, error: text(e) }; }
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
  // A sale without a signature of ours may have been the last attempt: the wallet decides.
  if (sent && slot) {
    const v = rawOf(await d.readBalance(mint, { minContextSlot: slot }).catch(() => null));
    if (v != null && (v > preRaw ? v - preRaw : 0n) * 10n < boughtRaw) return fin({ sold: true, done: true });
  }
  say(`the bought tokens are still in the wallet (${error})`, "deploy_error");
  return fin({ error });
}

/** One pass over one unsettled record. → { outcome: "tracked"|"none"|"sold"|"gone"|"open"|"given_up", … } */
async function resolveOne(mark, d) {
  const { rec } = mark, pair = pairOf(rec), say = sayer(d, pair);
  const close = (outcome, o) => { mark.close(); return { outcome, ...o }; };
  if (!rec.buy) {
    if (!rec.purchase.signed) return close("none"); // killed before it was signed
    const got = await settlePurchase({ d, rec, say, rounds: 4 });
    if (got.outcome === "none") { say("the interrupted purchase never landed — nothing to undo"); return close("none"); }
    if (got.outcome !== "bought") { mark.update({ height_bound: got.height_bound ?? null }); return { outcome: "open", why: got.why }; }
    mark.update({ buy: got.buy });
  }
  const dep = rec.deposit;
  let floorSlot = dep?.slot ?? null;
  if (dep && !dep.not_landed) {
    let signature = dep.signature ?? null;
    if (!dep.landed && !d.isTracked(dep.position)) {
      const s = await d.settle({
        signatures: dep.signatures ?? [], complete: dep.complete === true, neverSent: dep.never_sent === true, lastValidBlockHeight: dep.last_valid_block_height ?? null,
        heightBound: dep.height_bound ?? null, account: dep.position, minSlot: rec.buy.slot ?? rec.pre_slot, rounds: 4,
      });
      if (s.outcome === "unknown") { mark.update({ deposit: { ...dep, height_bound: s.height_bound ?? null } }); return { outcome: "open", why: s.why }; }
      if (s.outcome === "landed") { signature = s.signature; mark.update({ deposit: { ...dep, landed: true, signature } }); }
      else { floorSlot = s.slot; mark.update({ deposit: { ...dep, not_landed: true, slot: s.slot ?? null } }); }
    }
    if (!rec.deposit.not_landed) {
      const row = await d.trackLanded(rec, signature);
      await d.flush();
      say(`the interrupted deposit landed: position ${row.position} is tracked`);
      return close("tracked", row);
    }
  }
  const back = await sellBack({ d, mark, say, floorSlot, tries: 1 });
  const info = { sol_back: back.sol, tx: back.tx, sell_error: back.error };
  if (back.done) return close(back.sold ? "sold" : "gone", info);
  const passes = (rec.sell_passes ?? 0) + 1;
  mark.update({ sell_passes: passes });
  return passes >= MAX_SELL_PASSES && !rec.sale ? close("given_up", info) : { outcome: "open", why: back.error, ...info };
}

let _resolving = false;
/**
 * Settle what earlier entries left open (start-up and the top of every management cycle). `handles` =
 * the orphaned records. Never throws; each record that ends gets one Telegram line.
 */
export async function resolvePending({ handles, d }) {
  if (_resolving || !handles.length) return [];
  _resolving = true;
  const out = [];
  try {
    for (const mark of handles) {
      if (d.stopping()) break;
      const { rec } = mark, pair = pairOf(rec);
      if (isMintBeingSold(rec.mint)) continue; // another sale of the token is running: next cycle
      let r;
      const release = reserveMint(rec.mint);
      try { r = await resolveOne(mark, d); } catch (e) { r = { outcome: "open", why: text(e) }; } finally { release(); }
      out.push(r);
      d.log(r.outcome === "open" ? "deploy_warn" : "deploy", `[RUNUP_ENTRY] ${pair}: entry of ${rec.at} — ${r.outcome}${r.why ? ` (${r.why})` : ""}`);
      const kind = { tracked: "tracked", sold: "undone", gone: "gone", given_up: "given_up" }[r.outcome];
      if (kind) d.notify(kind, { pair, buy_sol: rec.purchase.sol, tokens: rec.buy?.tokens, error: "settled later", sol_back: r.sol_back, sell_error: r.sell_error });
      // A record nobody has heard of yet (the process was killed): say once that it is open.
      else if (r.outcome === "open" && !rec.told) { soft(() => mark.update({ told: true }), sayer(d, pair)); 
        d.notify(!rec.buy ? "unknown" : rec.deposit && !rec.deposit.not_landed ? "unresolved" : "stranded", { pair, buy_sol: rec.purchase.sol, tokens: rec.buy?.tokens, error: "interrupted", sell_error: r.why }); }
    }
  } finally { _resolving = false; }
  return out;
}

/** The Telegram line for a purchase that did not simply become a position. HTML; `esc` escapes text. */
export function runupNoticeHtml(kind, { pair, buy_sol, sol_back = null, tokens = null, error = null, sell_error = null }, esc = (s) => String(s)) {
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
  if (kind === "tracked") return `✅ <b>Run-up entry settled</b> — ${esc(pair)}: the deposit had landed; the position is tracked as the bot's.`;
  if (kind === "unresolved") {
    return `⚠️ <b>Run-up entry not settled</b> — ${esc(pair)}: ${sol} was used to buy the token${why} and it is not known yet whether the position was opened. Nothing was sold. The bot checks again every management cycle and reports the result.`;
  }
  return `⚠️ <b>Run-up entry stopped</b> — ${esc(pair)}: ${sol} was sent to buy the token and the result is not known yet${why}. Nothing was deposited. The bot checks again every management cycle, sells the tokens back if they arrived, and reports it.`;
}
/** Tests: forget the per-pool block. */
export function _clearUndoneForTests() { _undone.clear(); }
