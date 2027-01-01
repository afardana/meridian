/**
 * deploy-research.js — the screener's optional, bounded, read-only research before a deploy decision (2026-12-29;
 * llm.deployResearchMode, deploy-research-config.js). Only runScreeningCycle creates a session, and agent.js uses one
 * only for a SCREENER loop that is not a chat: every other question is asked and answered without it.
 *
 * A session belongs to one agent loop. It answers the read calls itself (they never reach the executor), for the
 * pools of this cycle's candidates and other pools of the same tokens only; it counts rounds, reads and time; and it
 * checks the chosen pool again before the deploy call goes on to the executor, whose own checks stay the authority.
 * I/O is injected (index.js); nothing here throws into the loop.
 */
import { isRefusal } from "./candidate-dossier.js";
import { mentionsBotShare } from "./bot-share.js";
import { createCandleCache } from "./candle-cache.js";
import { deployCheckLine } from "./deploy-check.js";
import { POOL_TIMEFRAMES, PRICE_TIMEFRAMES, RESEARCH_LIMITS } from "./deploy-research-config.js";
import { ageText, errorKind, pct, safeName, safeWhy, usdShort } from "./env-snapshot.js";
import { formatTopLperStyle } from "./lper-signal.js";
import { simulatePool } from "./pool-simulator.js";
import { summarizeCandles } from "./straddle-decision.js";
import { isAddressShaped } from "./tool-args.js";
import { isProCandidate, rowBinStep } from "./venues/dlmm-pro/screen.js";

const num = (v, d = 2) => (v == null || v === "" || typeof v === "boolean" || !Number.isFinite(Number(v)) ? null : Number(Number(v).toFixed(d)));
const word = (v) => (typeof v === "string" ? v.replace(/[^\w.-]/g, "").slice(0, 20) || null : null);
/** Stored text (close reasons, notes): one line, without markup, without the bot-holder share. */
const untrusted = (v, max = 160) => {
  const s = typeof v === "string" ? v.replace(/[\p{Cc}\p{Cf}<>`]+/gu, " ").replace(/\s+/g, " ").trim() : "";
  return !s || mentionsBotShare(s) ? null : s.slice(0, max);
};
const no = (why, more = {}) => ({ ok: false, why, ...more });

// ── The reads ────────────────────────────────────────────────────────────────

const HOST = { get_price_history: "candles", get_token_holders: "jupiter", get_token_pools: "meteora", get_pool_detail: "meteora", study_top_lpers: "study" };
const FRESH_MS = { "1m": 60_000, "5m": 150_000 };

/**
 * Candles for research, in a list of its own. Requests go through candle-gate.js, which keeps room for the harvests;
 * `fallback` (Meteora, SOL prices, no 1m bars) answers when the source cannot be asked, as in the candidate dossier.
 */
export function createResearchCandles({ fetchCandles, fallback = null, refused = () => false, now = Date.now, cache = createCandleCache({ now }) }) {
  return async (pool, timeframe) => {
    const limit = PRICE_TIMEFRAMES[timeframe];
    let candles = now() - (cache.at(pool, timeframe) ?? -Infinity) < (FRESH_MS[timeframe] ?? Infinity) ? cache.get(pool, timeframe, limit) : null;
    if (!candles) {
      if (!refused()) candles = await fetchCandles(pool, { timeframe, limit });
      if (!candles?.length && fallback) candles = await fallback(pool, { timeframe, limit });
      if (!candles?.length) return refused() ? no("the source refused a request lately", { refused: true }) : no("no usable candles");
      cache.note(pool, timeframe, limit, candles);
    }
    return { ok: true, candles, at: cache.at(pool, timeframe) ?? now() };
  };
}

/**
 * name → async (pool, args, { ms, pools, addSibling }) → { ok, data } | { ok: false, why, refused? }.
 * `pool` = { pool, name, mint, row, window, candidate }. Units and windows are in the field names.
 */
export function createResearchReads({ candles, holders, poolsOfMint, poolRows, memory, lpStudy, depositUsd = () => null, screeningWindow = "1h", now = Date.now }) {
  const row = async (address, timeframe) => (await poolRows([address], timeframe)).find((r) => r?.pool_address === address);
  return {
    async get_price_history({ pool }, { timeframe = "1h" }) {
      if (!Object.hasOwn(PRICE_TIMEFRAMES, timeframe)) return no(`timeframe must be one of ${Object.keys(PRICE_TIMEFRAMES).join(", ")}`);
      const r = await candles(pool, timeframe);
      if (!r.ok) return r;
      const s = summarizeCandles(r.candles), list = r.candles.filter((c) => c?.open > 0 && c.close > 0);
      if (!s) return no("no usable candles");
      const half = Math.floor(list.length / 2), volume = (part) => num(part.reduce((n, c) => n + (Number(c.volume) || 0), 0), 0);
      return { ok: true, data: {
        bar: timeframe, bars: s.n, first_bar: `${ageText(now() - list[0].timestamp * 1000)} ago`, read: `${ageText(now() - r.at)} ago`,
        net_change_pct: s.net_pct, from_high_pct: s.from_high_pct, from_low_pct: s.from_low_pct, bars_up: s.green,
        last_12_bars_pct: list.slice(-12).map((c) => num((c.close / c.open - 1) * 100, 1)), volume_usd_older_half: volume(list.slice(0, half)), volume_usd_newer_half: volume(list.slice(half)),
        note: `${r.candles.source === "meteora" ? "prices in SOL, at most 96 bars" : "USD prices"}; a bar without a trade is missing`,
      } };
    },
    async get_token_holders({ mint }) {
      if (!mint) return no("the token's address is not known");
      const r = await holders(mint);
      const all = Array.isArray(r?.holders) ? r.holders : [], real = all.filter((h) => !h.is_pool && num(h.pct) != null);
      if (!real.length) return no(all.length ? "the token's supply is not known" : "the source lists no holders");
      const share = (list) => num(list.reduce((n, h) => n + Number(h.pct), 0), 1), top = [...real].sort((a, b) => b.pct - a.pct);
      const funders = Object.values(Object.groupBy(top.filter((h) => h.funding?.address), (h) => h.funding.address)).filter((g) => g.length > 1).sort((a, b) => share(b) - share(a));
      return { ok: true, data: {
        largest_accounts_read: all.length, largest_pct: share(top.slice(0, 1)), top5_pct: share(top.slice(0, 5)), top10_pct: share(top.slice(0, 10)), wallets_over_1pct: top.filter((h) => h.pct > 1).length,
        liquidity_pools_pct: share(all.filter((h) => h.is_pool && num(h.pct) != null)),
        largest_group_with_one_funder: funders[0] ? { wallets: funders[0].length, pct: share(funders[0]) } : null, token_fees_sol: num(r.global_fees_sol, 1),
        note: "percent of the total supply; pools are left out of the first four figures",
      } };
    },
    async get_token_pools({ mint }, _args, { pools, addSibling }) {
      if (!mint) return no("the token's address is not known");
      const found = (await poolsOfMint(mint)).filter((p) => p?.token_x?.address === mint && isAddressShaped(p.address)).slice(0, 6);
      if (!found.length) return no("the source lists no pool of this token");
      let figures = [], why = null, refused = false;
      try { figures = await poolRows(found.map((p) => p.address), screeningWindow); } catch (e) { why = errorKind(e); refused = isRefusal(e); }
      return { ok: true, refused, data: {
        pools: found.map((p) => {
          const f = figures.find((x) => x?.pool_address === p.address);
          const known = pools.get(p.address) ?? addSibling({ pool: p.address, name: p.name, mint, row: f ?? null, window: screeningWindow });
          return {
            pool_address: p.address, pair: safeName(p.name), candidate: known.candidate, bin_step: num(f?.dlmm_params?.bin_step ?? p.pool_config?.bin_step, 0), fee_tier_pct: num(f?.fee_pct),
            tvl_usd: num(f?.tvl ?? p.tvl, 0), [`volume_usd_${screeningWindow}`]: num(f?.volume, 0), [`fee_tvl_pct_${screeningWindow}`]: num(f?.fee_active_tvl_ratio, 3),
          };
        }),
        note: `only pools with candidate=true can be deployed into; at most 6, over $5,000 TVL${[...pools.values()].some((p) => p.mint === mint && isProCandidate(p.row)) ? "; DLMM Pro pools are not in this list" : ""}${why ? `; fee tier and volume not available (${why})` : ""}`,
      } };
    },
    async get_pool_detail(p, { timeframe = "5m" }) {
      if (!POOL_TIMEFRAMES.includes(timeframe)) return no(`timeframe must be one of ${POOL_TIMEFRAMES.join(", ")}`);
      const r = await row(p.pool, timeframe);
      if (!r) return no("the source has no row for this pool");
      if (!p.row) Object.assign(p, { row: r, window: timeframe });
      return { ok: true, data: {
        window: timeframe, fee_tvl_pct: num(r.fee_active_tvl_ratio, 3), volume_usd: num(r.volume, 0), fees_usd: num(r.fee, 0), swaps: num(r.swap_count, 0), traders: num(r.unique_traders, 0),
        price_change_pct: num(r.pool_price_change_pct, 1), volatility: num(r.volatility), change_vs_previous_window_pct: { volume: num(r.volume_change_pct, 1), traders: num(r.unique_traders_change_pct, 1), holders: num(r.base_token_holders_change_pct, 1) },
        tvl_usd: num(r.tvl, 0), active_tvl_usd: num(r.active_tvl, 0), fee_tier_pct: num(r.fee_pct), dynamic_fee_pct: num(r.dynamic_fee_pct), holders: num(r.base_token_holders, 0), lps: num(r.total_lps, 0),
        note: "flows cover the window named here; TVL, holders and LPs are current",
      } };
    },
    async get_pool_memory({ pool }) {
      const m = memory(pool);
      if (m?.error) return no("the pool memory could not be read");
      if (!m?.known) return { ok: true, data: { closes: 0, note: "this bot has no history in this pool" } };
      const ago = (iso) => (Number.isFinite(Date.parse(iso ?? "")) ? `${ageText(now() - Date.parse(iso))} ago` : null);
      return { ok: true, data: {
        closes: m.win_rate_closes, won_pct: m.win_rate_pct, avg_pnl_pct: num(m.avg_pnl_pct),
        last_closes: (m.history || []).slice(-6).reverse().map((d) => ({ closed: ago(d.closed_at), pnl_pct: num(d.pnl_pct), held_min: num(d.minutes_held, 0), entry_tvl_usd: num(d.entry_tvl, 0), reason_untrusted: untrusted(d.close_reason, 90) })),
        notes_untrusted: (m.notes || []).slice(-3).map((n) => untrusted(n?.note ?? n)).filter(Boolean),
      } };
    },
    async study_top_lpers({ pool }, _args, { ms }) {
      const study = await lpStudy(pool, ms);
      const line = formatTopLperStyle(study);
      if (!line) return no("no study for this pool");
      return { ok: true, data: {
        summary: line.replace(/^top_lpers:\s*/, ""),
        lps: study.lpers.slice(0, 4).map(({ summary: s = {} }) => ({ width_bins: num(s.avg_range_width_bins, 0), hold_h: num(s.avg_hold_hours, 1), won_pct: s.win_rate == null ? null : num(s.win_rate * 100, 0), open_pnl_pct: num(s.avg_open_pnl_pct, 1), open_sol: num(s.open_liquidity_sol, 1), shape: word(s.preferred_strategy) })),
        note: "only wallets with a position open now; those that lost and left are not seen",
      } };
    },
    async simulate_pool({ row: r, window }, { downside_pct }) {
      const down = Math.abs(Number(downside_pct));
      if (!(down >= 1 && down <= 95)) return no("downside_pct must be a number from 1 to 95");
      if (!r) return no("no figures for this pool yet; ask for its detail first");
      const usd = depositUsd();
      if (!(usd > 0)) return no("no SOL price to size it");
      const binStep = Number(r.bin_step ?? rowBinStep(r));
      const sim = simulatePool({ deposit_usd: usd, active_tvl: r.active_tvl ?? r.tvl, fee_active_tvl_ratio: r.fee_active_tvl_ratio, volatility: r.volatility, timeframe: window, downside_pct: down, bin_step: binStep > 0 ? binStep : null });
      if (sim.error) return no("the pool's figures do not allow it");
      const e = sim.estimates;
      return { ok: true, data: {
        downside_pct: down, bins_below: binStep > 0 ? Math.round(-Math.log(1 - down / 100) / Math.log(1 + binStep / 1e4)) : null, based_on: `the pool's figures per ${window}`,
        in_range_share_24h: e.in_range_factor, fee_apr_after_out_of_range_pct: e.apr_effective_pct, loss_at_adverse_move_pct: e.il_pct == null ? null : Math.max(0, -e.il_pct), /* il_pct is negative for a loss */ fees_vs_expected_loss: e.fee_edge_ratio,
        note: "rough estimate (one window repeated, even liquidity); bins_below of a deploy has its own limits",
      } };
    },
  };
}

// ── The session ──────────────────────────────────────────────────────────────

const LABEL = {
  get_price_history: (a) => `price history ${word(a.timeframe) ?? "1h"}`, get_token_holders: () => "holders", get_token_pools: () => "other pools of the token", get_pool_detail: (a) => `pool figures ${word(a.timeframe) ?? "5m"}`,
  get_pool_memory: () => "pool memory", study_top_lpers: () => "top LPs", simulate_pool: (a) => `range simulation ${num(Math.abs(a.downside_pct), 0) ?? "?"} %`,
};

export const FOUND_MAX = 120;
const of = (v, text) => (v == null ? null : text(v));
/** What a read found, in one line for the operator: only figures and our own words, never a text from the source. */
const FOUND = {
  get_price_history: (d) => [`${pct(d.net_change_pct)} over ${d.bars} bars of ${d.bar}`, of(d.from_high_pct, (v) => `${pct(v)} from the high`), of(d.from_low_pct, (v) => `${pct(v)} from the low`), of(d.volume_usd_newer_half, (v) => `volume ${usdShort(d.volume_usd_older_half)} then ${usdShort(v)}`)],
  get_token_holders: (d) => [of(d.largest_pct, (v) => `largest holder ${v}%`), of(d.top10_pct, (v) => `top 10 ${v}%`), of(d.wallets_over_1pct, (v) => `${v} over 1%`), of(d.largest_group_with_one_funder, (g) => `${g.wallets} with one funder ${g.pct}%`), of(d.token_fees_sol, (v) => `token fees ◎${v}`)],
  get_token_pools: (d) => { const top = (k) => Math.max(...d.pools.map((p) => p[k] ?? -1)); return [`${d.pools.length} pools, ${d.pools.filter((p) => p.candidate).length} of them candidates`, top("fee_tier_pct") >= 0 ? `highest fee tier ${top("fee_tier_pct")}%` : null, top("tvl_usd") >= 0 ? `largest TVL ${usdShort(top("tvl_usd"))}` : null]; },
  get_pool_detail: (d) => [of(d.fee_tvl_pct, (v) => `${d.window}: fees ${v}% of TVL`), of(d.volume_usd, (v) => `volume ${usdShort(v)}`), of(d.swaps, (v) => `${v} swaps`), of(d.price_change_pct, (v) => `price ${pct(v)}`), of(d.tvl_usd, (v) => `TVL ${usdShort(v)}`)],
  get_pool_memory: (d) => (d.closes ? [`${d.closes} closes`, of(d.won_pct, (v) => `${v}% won`), of(d.avg_pnl_pct, (v) => `average ${pct(v)}`), of(d.last_closes?.[0]?.pnl_pct, (v) => `last ${pct(v)}`)] : ["no closes of this bot"]),
  study_top_lpers: (d) => { const l = d.lps[0] ?? {}; return [`LPs read: ${d.lps.length}`, of(l.width_bins, (v) => `best: ${v} bins wide`), of(l.hold_h, (v) => `held ${v} h`), of(l.won_pct, (v) => `${v}% won`), of(l.open_pnl_pct, (v) => `open PnL ${pct(v)}`)]; },
  simulate_pool: (d) => [`range to -${d.downside_pct}%`, of(d.bins_below, (v) => `${v} bins`), of(num(d.in_range_share_24h), (v) => `in range ${Math.round(v * 100)}% of 24h`), of(num(d.loss_at_adverse_move_pct, 1), (v) => `loss at that move ${v}%`), of(num(d.fees_vs_expected_loss, 1), (v) => `fees ${v}x the expected loss`)],
};
/** Whole parts up to FOUND_MAX characters; null when there is nothing to say. Never throws. */
export function foundLine(name, data) {
  try {
    let out = "";
    for (const part of FOUND[name](data)) if (part && out.length + part.length + 2 <= FOUND_MAX) out += `${out ? ", " : ""}${part}`;
    return out || null;
  } catch { return null; }
}

/**
 * The second look at a chosen pool: the deploy check, the active bin, and the gates that can have changed while the
 * model read (blacklists, cooldowns, held token: recheckSharedCandidates, no request).
 * → { check, bin, blocked }: blocked = why it may not be deployed into any more, in our own words, or null.
 */
export const createFreshCheck = ({ preview, readBin, recheck }) => async (pool) => {
  const [check, bin] = await Promise.all([preview(pool), readBin(pool.pool)]);
  const gates = await recheck([pool]); // last, so that it sees what changed during the reads
  // its reason is "<pool name>: <gate>", and the name is foreign text
  return { check, bin: bin?.ok ? bin.active_bin : null, blocked: gates?.ok === true ? null : String(gates?.reason ?? "gates not readable").split(": ").at(-1) };
};

/**
 * passing: the cycle's candidates; checks: Map pool → previewDeploy result and bins: active bins in their order, both as
 * shown to the model. reads: createResearchReads(). allowed(): null, or why research may not start (asked at the first
 * read: a setting can have changed meanwhile). onKeptBack(why, pool): the model wanted a pool and the system did not deploy it.
 * onDeployed(position, stamp): a researched deploy landed. freshCheck(row): createFreshCheck(). readBin(pool): { ok, active_bin }, for a
 * candidate that was shown without its active bin. tolerancePct: the deploy's price tolerance.
 */
export function createDeployResearch({ passing, checks = new Map(), bins = [], reads, refusedHosts = [], budgetMs, allowed = () => null, freshCheck, readBin = async () => null, tolerancePct = 5, limits = RESEARCH_LIMITS, onKeptBack = () => {}, onDeployed = () => {}, now = Date.now, log = () => {} }) {
  const L = { ...RESEARCH_LIMITS, ...limits };
  const pools = new Map(); // address → { pool, name, mint, row, window, candidate }
  const shown = new Map(); // address → { refused, bin }: what the model last saw
  passing.forEach(({ pool: p }, i) => {
    pools.set(p.pool, { pool: p.pool, name: p.name, mint: p.base?.mint ?? null, row: p, window: p.metrics_window || "1h", candidate: true });
    shown.set(p.pool, { refused: checks.get(p.pool)?.status === "refused", bin: bins[i] ?? null });
  });
  const addSibling = (s) => { const e = { ...s, candidate: false }; pools.set(s.pool, e); return e; };
  for (const { pool: p } of passing) for (const o of p._poolChoice?.others ?? []) if (o?.pool && !pools.has(o.pool)) addSibling({ pool: o.pool, name: p.name, mint: p.base?.mint ?? null, row: null, window: null });

  const refused = new Set(refusedHosts), running = new Map(), answers = new Map(), list = [];
  let rounds = 0, startedAt = null, endedAt = null, over = false, overWhy = null, overBy = null, told = false, late = 0, wrong = 0;
  let changed = false, confirming = null, heldStep = null, ended = false, acted = false, reportBy = null, missingBins = null;
  const left = () => (startedAt == null ? budgetMs : startedAt + budgetMs - now());
  const readTime = () => left() - L.decideMs;
  const say = (text) => { try { log(`[RESEARCH] ${text}`); } catch { /* log only */ } };
  const nameOf = (address) => safeName(pools.get(address)?.name);
  /** by: what ended it, for the record: model (its decision, or its failure) | time | rounds (rounds or reads) | refused. The first one stands, unless the system then refuses the deploy. */
  const close = (why, by) => { if (!over) { over = true; overWhy = why; overBy = by; } };
  const seconds = (ms) => Math.max(0, Math.round(ms / 1000));

  async function bounded(ms, work) {
    let timer;
    const cut = new Promise((r) => { timer = setTimeout(() => r(no("not in time")), Math.max(0, ms)); });
    try { return await Promise.race([Promise.resolve().then(work).catch((e) => no(errorKind(e), { refused: isRefusal(e) })), cut]); } finally { clearTimeout(timer); }
  }
  /** One of `perHost` places at a source; false when the time for reads ends first. */
  async function place(host) {
    while ((running.get(host) ?? 0) >= L.perHost) {
      if (readTime() <= 0) return false;
      await new Promise((r) => { setTimeout(r, Math.min(50, readTime())); });
    }
    running.set(host, (running.get(host) ?? 0) + 1);
    return true;
  }

  async function run(name, args, target) {
    const host = HOST[name];
    if (host && !(await place(host))) return no("not in time");
    try {
      if (host && refused.has(host)) return no("not asked, the source refused a request");
      const ms = Math.min(L.readMs, readTime());
      if (ms <= 0) return no("not in time");
      const r = await bounded(ms, () => reads[name](target, args, { ms, pools, addSibling }));
      if (r?.refused && host) refused.add(host);
      return r?.ok && JSON.stringify(r.data).length > L.resultChars ? no("the answer was too long") : r ?? no("nothing returned");
    } finally { if (host) running.set(host, running.get(host) - 1); }
  }

  /** The first call of the model starts the clock. → why it may not, or null. */
  function begin() {
    if (startedAt != null) return null;
    let blocked;
    try { blocked = allowed(); } catch { blocked = "the open positions are not known"; }
    if (blocked) { close(`it may not start: ${blocked}`, "refused"); say(`not started: ${blocked}`); return blocked; }
    startedAt = now();
    // The price-move question before the deploy needs a bin from before the reads; one that was not read by then is read now, once.
    missingBins = Promise.all([...shown].filter(([, was]) => was.bin == null).map(async ([address, was]) => {
      const r = await bounded(L.checkMs, () => readBin(address));
      if (r?.ok === true && Number.isFinite(r.active_bin)) was.bin = r.active_bin;
    }));
    return null;
  }

  /** An answer that held only calls of tools the screener does not have here is a round too, or it could ask for ever. */
  function refusedRound() {
    if (over) { late++; return; }
    if (begin()) return;
    rounds++;
    say(`round ${rounds}: only tools that are not offered`);
    if (rounds >= L.rounds) close(`${rounds} rounds`, list.length ? "rounds" : "refused");
  }

  /**
   * When the answer asked for now must be there (ms), or null: research has not started, and the providers keep their
   * own limits. While it is open that is the end of the budget; once over, answerMs more. After the deploy call the
   * report has answerMs of its own, whatever the deploy took.
   */
  function answerBy() {
    if (startedAt == null) return null;
    if (acted) return (reportBy ??= now() + L.answerMs);
    return startedAt + budgetMs + (over ? L.answerMs : 0);
  }
  /** No answer came by answerBy(). true: ask once more, for the decision alone; false: that was the last one. */
  function timeUp() {
    if (over || acted) return false;
    close("its time is used up", "time");
    return true;
  }

  /**
   * The read calls of one model answer (`names`) are one round. `withDeploy`: the answer also carries a deploy call,
   * which is the decision, so its reads are not made. → { n, why }: how many of them may run, and why no more.
   */
  function startRound(names, { withDeploy = false } = {}) {
    if (!names.length) return { n: 0, why: null };
    if (withDeploy) return { n: 0, why: "not read: the same answer already decides with a deploy_position call" };
    if (over) { late++; return { n: 0, why: `research is over (${overWhy}); decide with what you have` }; }
    const blocked = begin();
    if (blocked) return { n: 0, why: `research is not possible now (${safeWhy(blocked, 90)}); decide with what you have` };
    if (readTime() <= 0) { close("its time is used up", "time"); return { n: 0, why: "research is over (its time is used up); decide with what you have" }; }
    rounds++;
    const n = Math.min(names.length, L.reads - list.length);
    if (rounds >= L.rounds) close(`${rounds} rounds`, "rounds");
    if (list.length + n >= L.reads) close(`${L.reads} reads`, "rounds");
    return { n, why: `at most ${L.reads} reads; this one was not made` };
  }

  /** One read → what the model gets for it. Never throws. */
  async function read(name, args) {
    const t0 = now(), address = args?.pool_address;
    const entry = { what: (LABEL[name] ?? (() => "read"))(args ?? {}), pair: null, ok: false, ms: 0, found: null };
    list.push(entry);
    let r;
    try {
      const target = isAddressShaped(address) ? pools.get(address) : null;
      if (!target || typeof reads[name] !== "function") r = no("pool_address is not a candidate of this cycle or another pool of its token");
      else {
        entry.pair = safeName(target.name);
        const key = JSON.stringify([name, address, args.timeframe ?? null, args.downside_pct ?? null]);
        if (!answers.has(key)) answers.set(key, run(name, args, target)); // asked twice = read once
        r = await answers.get(key);
      }
    } catch (e) { r = no(errorKind(e)); }
    entry.ok = r.ok === true;
    entry.ms = Math.max(0, Math.round(now() - t0));
    if (entry.ok) entry.found = foundLine(name, r.data);
    entry.why = entry.ok ? null : safeWhy(r.why, 110);
    return entry.ok ? { pair: entry.pair, pool_address: address, ...r.data } : { pair: entry.pair, not_available: entry.why };
  }

  /** After a round: the log line, and once the message that research is over; null otherwise. */
  function afterRound() {
    if (readTime() <= 0 && startedAt != null) close("its time is used up", "time");
    if (!over || told) return null;
    told = true;
    return `Research is over: ${overWhy}. Decide now with what you have, in your next answer: call deploy_position, or answer NO DEPLOY. Data that was not available says nothing about a candidate, except safety data, where unknown is a reason for caution.`;
  }
  const logRound = (from) => say(`round ${rounds}: ${list.slice(from).map((e) => `${e.what}${e.pair ? ` of ${e.pair}` : ""} ${e.ok ? "ok" : `not available (${e.why})`} ${e.ms} ms`).join("; ")} | ${list.length}/${L.reads} reads, ${seconds(left())} s left`);

  /**
   * Before a deploy call goes to the executor. null = go on. Else { result, final }: the answer the model gets
   * instead; `final` = the cycle's attempt is used. Without a research round only the address is checked. A call that
   * goes on ends research.
   */
  async function beforeDeploy(address, step) {
    const target = pools.get(address);
    if (!target?.candidate) {
      const final = ++wrong > L.wrongPools;
      // The attempt is used without the model having judged the candidates: no declined mark for them.
      if (final) {
        onKeptBack("the model named no candidate pool in its deploy calls", address);
        close("no deploy is possible any more", "refused"); // nothing left to research for
        told = acted = true;
        overBy = "refused";
      }
      return { final, result: { blocked: true, attempt_used: final, reason: "This pool is not one of the candidates above. Nothing was executed.", next: final ? "Report NO DEPLOY." : "Call deploy_position with the pool_address of a candidate block, or answer NO DEPLOY." } };
    }
    if (!rounds) { close("a pool is chosen", "model"); told = true; return null; }
    if (heldStep === step) return { final: false, result: { blocked: true, attempt_used: false, reason: "Not executed: read the update on your first deploy call in this answer." } };
    close("a pool is chosen", "model");
    told = true;
    if (confirming && confirming !== address) return stop(target, `only ${nameOf(confirming)} could still be confirmed`);
    const [got] = await Promise.all([bounded(L.checkMs, () => freshCheck(target.row)), missingBins]);
    if (got?.blocked) return stop(target, `a safety gate now excludes it (${safeWhy(got.blocked)})`);
    const check = got?.check ?? null, bin = Number.isFinite(got?.bin) ? got.bin : null, was = shown.get(address);
    const step1 = 1 + Number(target.row?.bin_step) / 1e4;
    const move = bin != null && was.bin != null && step1 > 1 ? (step1 ** (bin - was.bin) - 1) * 100 : null;
    // Without both bins nobody knows how far the price ran while the model read: not deployed, and not judged either.
    if (move == null) return stop(target, "how far its price moved meanwhile could not be read");
    const moved = Math.abs(move) > tolerancePct + 1e-9, refusedNow = check?.status === "refused" && !was.refused;
    if (!moved && !refusedNow) { finish(`deploy call for ${nameOf(address)}${confirming ? ", confirmed" : ""}`); acted = true; return null; }
    changed = true;
    const what = [moved ? `its price moved ${pct(move)} (active bin ${was.bin} to ${bin})` : null, refusedNow ? "the executor's checks would now refuse it" : null].filter(Boolean).join(" and ");
    if (!confirming && left() >= L.confirmMs) {
      confirming = address; heldStep = step;
      shown.set(address, { refused: check?.status === "refused", bin });
      say(`${nameOf(address)}: ${what} since it was shown — asked to confirm or decline, ${seconds(left())} s left`);
      return { final: false, result: {
        blocked: true, attempt_used: false, reason: `Not deployed yet: since you were shown this pool ${what}.`, deploy_check: deployCheckLine(check, now()).replace(/^deploy_check\s*/, ""), active_bin: bin,
        next: "One last answer, no more data: call deploy_position again for this same pool to confirm, or answer NO DEPLOY.",
      } };
    }
    if (moved) return stop(target, `${what}, and there was ${confirming ? "no second chance" : "no time left"} to decide again`);
    finish(`deploy call for ${nameOf(address)}, ${what}`); // the executor refuses it and remembers why
    acted = true;
    return null;
  }
  function stop(target, why) {
    onKeptBack(`after research ${why}`, target.pool);
    finish(`${nameOf(target.pool)} not deployed: ${why}`);
    acted = true;
    overBy = "refused";
    return { final: true, result: { blocked: true, attempt_used: true, reason: `Not deployed by the system: ${why}. This is no judgment on the pool; the next cycle looks at it again.`, next: "Report NO DEPLOY and give this reason." } };
  }

  /** The end, once: the time stops and one line is logged. */
  function finish(how) {
    if (ended || startedAt == null) return;
    ended = true; endedAt = now();
    say(`${rounds} round(s), ${list.length} read(s), ${((endedAt - startedAt) / 1000).toFixed(1)} s: ${how}${changed ? " (something changed while it researched)" : ""}`);
  }

  /** { rounds, reads: [{ what, pair, ok, ms, found }], seconds, changed_after_check, ended_by }, or null without a round. */
  const record = () => (rounds ? { rounds, reads: list.map(({ what, pair, ok, ms, found }) => ({ what, pair, ok, ms, found })), seconds: num(((endedAt ?? now()) - startedAt) / 1000, 1), changed_after_check: changed, ended_by: overBy ?? "model" } : null);

  return {
    open: () => !over,
    answerBy, timeUp, refusedRound, startRound, read, afterRound, logRound, beforeDeploy, finish, record,
    readsSoFar: () => list.length,
    rounds: () => rounds,
    deployed: (position) => { try { if (rounds) onDeployed(position, researchStamp(record())); } catch { /* record only */ } },
    /** The model still asks for data after the end: the loop stops without a decision. */
    exhausted: () => late >= L.lateAnswers,
  };
}

/** The flag kept with the position and its record: the counts, not the reads. */
export const researchStamp = (r) => (r ? { rounds: r.rounds, reads: r.reads.length, reads_ok: r.reads.filter((x) => x.ok).length, seconds: r.seconds, changed_after_check: r.changed_after_check } : null);

/** One screening cycle: the session (mode on, conditions met), or null. Shadow only logs what they would have allowed. */
export function researchForCycle({ mode, blocked, create, log = () => {} }) {
  if (mode !== "shadow" && mode !== "on") return null;
  if (mode === "shadow") { log(`[RESEARCH] ${blocked ? `would not be offered: ${blocked}` : "would be offered"} (deployResearchMode=shadow)`); return null; }
  if (blocked) { log(`[RESEARCH] not offered this cycle: ${blocked}`); return null; }
  try { return create(); } catch (e) { log(`[RESEARCH] not offered this cycle: ${errorKind(e)}`); return null; }
}
