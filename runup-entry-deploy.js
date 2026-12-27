// runup-entry-deploy.js — buy the token side, then deposit both sides (2026-12-28, runup-entry.js).
//
// Runs in place of the deploy_position tool body for a plan in enforce, after every deploy check has
// passed and inside the same wallet operation. All I/O is injected (tools/executor.js).
//
//   refused before anything is sent (too small, cooldown, no bin array, wallet unreadable, impact, no
//     quote), or a purchase that provably did not happen → the SOL-only ladder, exactly as without it
//   purchase landed, deposit did not → the tokens are sold back, nothing is tracked
//   outcome of the purchase unknown and the wallet unreadable → nothing is opened
//
// Whenever money moved and no position came out of it, one Telegram line says so.

import { straddleBaseShare } from "./straddle-range.js";
import { buyTooSmall, runupFallbackStamp, runupShapeText, reserveMint } from "./runup-entry.js";

const READ_TRIES = 6, READ_INTERVAL_MS = 2000;
// A purchase whose answer was lost can still land while its blockhash is valid (≈ 30 s).
const UNKNOWN_TRIES = 15, UNKNOWN_INTERVAL_MS = 3000;
const SELL_TRIES = 3, SELL_INTERVAL_MS = 3000;

const big = (v) => { try { return v == null ? null : BigInt(v); } catch { return null; } };
/** Raw balance of a wallet reading: "no account" is 0, anything unreadable is null. */
function rawOf(reading) {
  if (!reading || reading.behind || reading.balance == null) return null;
  const raw = big(reading.amount_raw);
  return raw ?? (Number(reading.balance) === 0 ? 0n : null);
}
const human = (raw, dec) => Number(raw) / 10 ** dec;
const text = (e) => String(e?.message || e || "unknown").slice(0, 200);

/** Did the swap fail before anything was signed and sent? (swapToken's own /order-stage messages) */
export function buyNeverSent(error) {
  return /^Swap V2 order (failed|error)|Jupiter order|^Invalid amount_raw/i.test(String(error || ""));
}

/** Raw tokens to deposit: the purchase less the straddle's headroom and the mint's transfer fee. */
export function depositRaw(boughtRaw, headroomBps, feeBps) {
  const keep = Math.max(0, 10_000 - Math.max(0, Number(headroomBps) || 0) - Math.max(0, Number(feeBps) || 0));
  return (BigInt(boughtRaw) * BigInt(Math.floor(keep))) / 10_000n;
}

/**
 * d = { deploy(args, internal), preflight, quote(sol, mint), swap(args), readBalance(mint, opts),
 *       preCheck (straddleBuyPreCheck), notify(kind, info), discover(reason), log, sleep, solMint, headroomBps }
 */
export async function deployRunupEntry({ args, plan: planned, d }) {
  const pair = args.pool_name || String(args.pool_address).slice(0, 8);
  const say = (m, level = "deploy") => d.log(level, `[RUNUP_ENTRY] ${pair}: ${m}`);
  const ladder = (why, extra) => {
    say(`buy refused (${why}) — SOL-only ladder`);
    return d.deploy(args, { runupStamp: { runup_entry: runupFallbackStamp(planned, why, extra) } });
  };

  let plan = planned;
  const small = buyTooSmall(plan.buy_sol);
  if (small) return ladder(small);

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
  const before = await d.readBalance(mint).catch((e) => { say(`wallet read failed: ${text(e)}`, "deploy_warn"); return null; });
  const preRaw = rawOf(before);
  if (preRaw == null) return ladder("the wallet's token balance could not be read");
  const check = await d.preCheck({
    swapSol: plan.buy_sol, solPerBase: pre.sol_per_base, decX: dec, maxImpactPct: plan.max_impact_pct,
    getQuote: (sol) => d.quote(sol, mint),
  });
  if (!check.ok) return ladder(check.reason, { impactPct: check.impactPct });

  // ── Buy ────────────────────────────────────────────────────────────────────
  say(`opening ${runupShapeText(plan)}: buying ◎${plan.buy_sol} of the token (quoted impact ${check.impactPct.toFixed(2)}% ≤ ${plan.max_impact_pct}%), ◎${(plan.total_sol - plan.buy_sol).toFixed(6)} stays SOL`);
  const release = reserveMint(mint);
  try {
    let sw;
    try { sw = await d.swap({ input_mint: d.solMint, output_mint: mint, amount: plan.buy_sol, slippage_bps: 300 }); }
    catch (e) { sw = { success: false, error: text(e) }; }
    let ok = !!sw && !sw.error && sw.success !== false && !!sw.tx;
    let minSlot = Number(before.slot) || null;
    let boughtRaw = null;

    if (!ok) {
      const why = text(sw?.error || "no transaction returned");
      if (buyNeverSent(why)) return await ladder(`buy failed: ${why}`);
      // Sent, answer lost or negative: only the wallet can say whether it landed.
      say(`buy answered "${why}" — checking the wallet before anything else is opened`, "deploy_warn");
      let readable = false;
      for (let i = 0; i < UNKNOWN_TRIES && boughtRaw == null; i++) {
        await d.sleep(UNKNOWN_INTERVAL_MS);
        const now = await d.readBalance(mint, { minContextSlot: minSlot }).catch(() => null);
        const raw = rawOf(now);
        readable = raw != null; // the LAST reading has to be good
        if (raw != null && raw > preRaw) { boughtRaw = raw - preRaw; minSlot = Number(now.slot) || minSlot; ok = true; }
      }
      if (!ok && readable) return await ladder(`buy failed: ${why}`);
      if (!ok) {
        const error = `Run-up entry stopped: the purchase answered "${why}" and the wallet could not be read — nothing was opened; tokens worth up to ◎${plan.buy_sol} may be in the wallet`;
        say(error, "deploy_error");
        d.notify("unknown", { pair, buy_sol: plan.buy_sol, error: why });
        return { success: false, error };
      }
      say(`the purchase landed after all`);
    } else {
      // The confirmed transaction's own figure, and the wallet read at or after its slot.
      const landed = sw.amount_out_source === "tx_meta" && Number(sw.amount_out_landed) > 0 ? BigInt(Math.floor(Number(sw.amount_out_landed))) : null;
      for (let i = 0; i < READ_TRIES; i++) {
        const now = await d.readBalance(mint, { afterSignature: sw.tx, minContextSlot: minSlot }).catch(() => null);
        const raw = rawOf(now);
        if (raw != null && raw > preRaw) { boughtRaw = raw - preRaw; minSlot = Number(now.slot) || minSlot; break; }
        if (i < READ_TRIES - 1) await d.sleep(READ_INTERVAL_MS);
      }
      if (landed != null && (boughtRaw == null || landed < boughtRaw)) boughtRaw = landed;
      if (boughtRaw == null) {
        const error = `Run-up entry stopped: the purchase confirmed (${sw.tx}) but its tokens could not be seen in the wallet — nothing was opened`;
        say(error, "deploy_error");
        d.notify("unknown", { pair, buy_sol: plan.buy_sol, tx: sw.tx, error: "bought tokens not visible" });
        return { success: false, error };
      }
    }
    const buy = {
      tokens: human(boughtRaw, dec), raw: boughtRaw.toString(), sol: plan.buy_sol, impact_pct: check.impactPct,
      tx: sw?.tx ?? null, gas_sol: Number(sw?.gas_cost_sol) || 0,
    };
    const xRaw = depositRaw(boughtRaw, d.headroomBps, pre.fee_bps);
    say(`bought ${buy.tokens} tokens for ◎${buy.sol}; depositing ${human(xRaw, dec)} of them`);

    // ── Deposit ──────────────────────────────────────────────────────────────
    const { downside_pct: _d, upside_pct: _u, amount_sol: _a, amount_x: _x, ...rest } = args;
    const amountY = Math.round((plan.total_sol - plan.buy_sol) * 1e9) / 1e9;
    let result;
    try {
      if (!(xRaw > 0n)) throw new Error("nothing left to deposit after the headroom");
      result = await d.deploy(
        { ...rest, amount_y: amountY, bins_below: plan.bins_below, bins_above: plan.bins_above, strategy: "spot", shape: "spot" },
        { runup: { plan, buy, amount_x_raw: xRaw.toString(), dec_x: dec, ref_bin: pre.active_bin } },
      );
    } catch (e) { result = { success: false, error: text(e) }; }
    if (result?.success !== false && !result?.error) return result;
    if (result?.recovered_after_error) return result; // landed although the send reported a failure

    // ── Unwind ───────────────────────────────────────────────────────────────
    const why = text(result?.error);
    say(`deposit failed (${why}) — selling the bought tokens back`, "deploy_warn");
    const back = await sellBack({ d, mint, preRaw, boughtRaw, minSlot, say });
    if (back.gone) {
      d.discover("run-up entry: deposit reported failed but the tokens left the wallet");
      d.notify("gone", { pair, buy_sol: buy.sol, tx: buy.tx, error: why });
      return { ...result, success: false, error: `${why} — but the bought tokens are no longer in the wallet: the deposit may have landed after all; positions are being re-read. Do not deploy again.` };
    }
    d.notify(back.sold ? "undone" : "stranded", { pair, buy_sol: buy.sol, sol_back: back.sol, tokens: buy.tokens, tx: back.tx, error: why, sell_error: back.error });
    return {
      ...result, success: false,
      error: `${why} — the token side (◎${buy.sol}) had already been bought and ${back.sold ? `was sold back${back.sol != null ? ` for ◎${back.sol.toFixed(6)}` : ""}` : `could NOT be sold back (${back.error}): ${buy.tokens} tokens are left in the wallet`}. Nothing was opened.`,
      runup_unwind: { sold: back.sold, buy_sol: buy.sol, sol_back: back.sol, tx: back.tx, error: back.error },
    };
  } finally { release(); }
}

/** Sell what the purchase added to the wallet; each attempt re-reads it, so nothing is sold twice. */
async function sellBack({ d, mint, preRaw, boughtRaw, minSlot, say }) {
  let error = null, sent = false;
  for (let i = 0; i < SELL_TRIES; i++) {
    if (i > 0) await d.sleep(SELL_INTERVAL_MS);
    const raw = rawOf(await d.readBalance(mint, { minContextSlot: minSlot }).catch(() => null));
    let amount = boughtRaw;
    if (raw != null) {
      const held = raw > preRaw ? raw - preRaw : 0n;
      // Under a tenth of the purchase is left: it was deposited — or sold by the attempt before.
      if (held * 10n < boughtRaw) return sent ? { sold: true, sol: null, tx: null, error: null } : { gone: true };
      if (held < boughtRaw) amount = held;
    }
    let sw;
    try { sw = await d.swap({ input_mint: mint, output_mint: d.solMint, amount_raw: amount.toString() }); }
    catch (e) { sw = { success: false, error: text(e) }; }
    if (sw && !sw.error && sw.success !== false && sw.tx) {
      const out = Number(sw.amount_out_source === "tx_meta" ? sw.amount_out_landed : sw.amount_out);
      const sol = Number.isFinite(out) && out > 0 ? out / 1e9 : null;
      say(`sold the bought tokens back${sol != null ? ` for ◎${sol.toFixed(6)}` : ""} (${sw.tx})`);
      return { sold: true, sol, tx: sw.tx, error: null };
    }
    error = text(sw?.error || "no transaction returned");
    sent ||= !buyNeverSent(error);
    say(`sell-back attempt ${i + 1}/${SELL_TRIES} failed: ${error}`, "deploy_warn");
  }
  // The last attempt's answer may have been lost too.
  const raw = rawOf(await d.readBalance(mint, { minContextSlot: minSlot }).catch(() => null));
  if (sent && raw != null && (raw > preRaw ? raw - preRaw : 0n) * 10n < boughtRaw) return { sold: true, sol: null, tx: null, error: null };
  say(`the bought tokens are left in the wallet (${error})`, "deploy_error");
  return { sold: false, sol: null, tx: null, error };
}

/** The Telegram line for a purchase that did not become a position. HTML; `esc` escapes text. */
export function runupNoticeHtml(kind, { pair, buy_sol, sol_back = null, tokens = null, error = null, sell_error = null }, esc = (s) => String(s)) {
  const why = error ? ` (${esc(String(error).slice(0, 160))})` : "";
  if (kind === "undone") {
    const cost = sol_back != null ? ` for ◎${sol_back.toFixed(4)} (cost ◎${(buy_sol - sol_back).toFixed(4)})` : "";
    return `↩️ <b>Run-up entry undone</b> — ${esc(pair)}: the token side (◎${buy_sol.toFixed(4)}) was bought, the deposit failed${why}; the tokens were sold back${cost}. Nothing was opened.`;
  }
  if (kind === "stranded") {
    return `⚠️ <b>Run-up entry: tokens left in the wallet</b> — ${esc(pair)}: ◎${buy_sol.toFixed(4)} of the token was bought, the deposit failed${why} and selling back failed too (${esc(String(sell_error || "unknown").slice(0, 160))}). ${tokens ?? "The"} tokens are in the wallet and no position was opened. The dust sweeper sells them only while they are under its size limit; otherwise sell them by hand.`;
  }
  if (kind === "gone") {
    return `⚠️ <b>Run-up entry: check positions</b> — ${esc(pair)}: the deposit reported a failure${why}, but the bought tokens left the wallet, so it may have landed. Positions are being re-read.`;
  }
  return `⚠️ <b>Run-up entry stopped</b> — ${esc(pair)}: ◎${buy_sol.toFixed(4)} was sent to buy the token and the result could not be confirmed${why}. No position was opened; check the wallet for the tokens.`;
}
