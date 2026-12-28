/**
 * The one place where the position agent touches the rest of the bot (contract: plan 20 part A,
 * `positionAgentCoreDeps()`). Everything injected is wrapped here so that a missing or throwing
 * dependency reads as "unknown" and never as a decision; a contract change is an edit of this file.
 */
import { deferralFloor } from "./position-agent-gate.js";

const quiet = (fn, fallback) => { try { const v = fn(); return v === undefined ? fallback : v; } catch { return fallback; } };
const fin = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
export const toMs = (v) => { const t = typeof v === "number" ? v : Date.parse(v ?? ""); return Number.isFinite(t) ? t : null; };

/** Least room between the current PnL and a floor the gate grants (contract §4). */
export const MIN_FLOOR_ROOM_PP = 0.5;

export function createAgentPorts(deps = {}) {
  const now = () => quiet(() => (deps.now ?? Date.now)(), Date.now());
  return {
    now,
    /** Parsed positionAgentConfig; an unreadable one is "off". */
    config: () => { const c = quiet(() => deps.config(), null); return c && typeof c === "object" ? c : { mode: "off" }; },
    log: (line) => { quiet(() => deps.log?.("position_agent", line)); },
    notify: (text) => { quiet(() => { Promise.resolve(deps.notify?.(text)).catch(() => {}); }); },
    isDraining: () => quiet(() => deps.isDraining?.() === true, false),
    /** null = could not be read (never "no positions"). */
    positions: () => { const l = quiet(() => deps.listOpenPositions(), null); return Array.isArray(l) ? l.filter((p) => p?.position) : null; },
    view: (position) => { const v = quiet(() => deps.getView(position), null); return v && typeof v === "object" ? v : null; },
    readings: (position, n) => { const r = quiet(() => deps.tickRing(position, n), []); return Array.isArray(r) ? r : []; },
    candles: (pool, o) => Promise.resolve().then(() => deps.candles(pool, o)),
    ask: (o) => Promise.resolve().then(() => deps.ask(o)),
    /** The runner never rejects by contract; if it does, that is a refusal. */
    submit: async (decision) => {
      try {
        const r = await deps.submitAgentDecision(decision);
        return r && typeof r === "object" ? r : { accepted: false, why: "no answer from the runner" };
      } catch { return { accepted: false, why: "runner failed" }; }
    },
  };
}

/** The numbers the system prompts state, from the gate's parsed config. */
export const promptLimits = (cfg = {}) => ({
  stopMaxMin: cfg.stop?.maxMin, stopMaxLossPp: cfg.stop?.maxLossPp, stopMaxCount: cfg.stop?.maxCount,
  softMaxMin: cfg.soft?.maxMin, softMaxLossPp: cfg.soft?.maxLossPp, softMaxCount: cfg.soft?.maxCount, totalMin: cfg.maxTotalMin,
});

/**
 * What may be asked for at this breach, or null when no deferral is possible (then nothing is
 * asked and the rule acts). The same formula as the gate's grant (deferralFloor, on the view's levels and
 * earlier limits), so the model is offered exactly what it can get on this reading.
 */
export function deferBounds(view, exit, cfg) {
  const cls = exit?.class === "stop" ? cfg.stop : exit?.class === "soft" ? cfg.soft : null;
  const pnl = fin(view?.reading?.pnl_pct);
  if (!cls || !exit.family || pnl == null) return null;
  const d = view.deferral ?? {};
  const left = fin(exit.class === "stop" ? d.stop_left : d.soft_left?.[exit.family]) ?? fin(cls.maxCount) ?? 0;
  const maxMinutes = Math.min(fin(cls.maxMin) ?? 0, fin(d.minutes_left) ?? fin(cfg.maxTotalMin) ?? 0);
  const loss = fin(cls.maxLossPp) ?? 0;
  if (!(left > 0) || !(maxMinutes > 0) || !(loss > 0)) return null;
  const floor = deferralFloor({ cls: exit.class, family: exit.family, pnl, lossPp: loss, cfg, levels: d.levels ?? {}, stopLossPct: d.stop_loss_pct ?? null, previous: d.floors?.[exit.class] ?? null });
  if (pnl - floor < MIN_FLOOR_ROOM_PP) return null;
  const minFloorPnlPct = Math.ceil(floor * 100 - 1e-9) / 100 + 0; // + 0: never −0
  return { allowed: ["let_rule_act", "defer"], family: exit.family, maxMinutes, minFloorPnlPct, pnlPct: pnl };
}

/** The figure a look judges by: the plain percent, or on the cost basis after a partial withdrawal (reading-proof.js). */
export const judgedPnl = (view) => fin(view?.proof?.pnl) ?? fin(view?.reading?.pnl_pct);

/** The view split into what the context builder takes. */
export function contextInputs(view) {
  const tracked = view.row && typeof view.row === "object" ? view.row : {};
  const flow = [tracked.flow_guard?.last, tracked.flow_guard_shadow_state?.last].find((l) => l?.counted === true) ?? null;
  return {
    p: view.reading ?? {},
    tracked: { ...tracked, adopted: view.owner ? view.owner !== "bot" : tracked.adopted, hold_mode: view.held === true },
    proof: view.proof ?? null, flow, deferral: view.deferral?.active ?? null, rules: view.rules ?? null, graceMinLeft: view.grace_min_left ?? null, pool: view.pool ?? null, closes: view.closes ?? null,
  };
}

/** Contract §5. `reason` 200 characters. A breach is answered with let_rule_act or defer, a look with the other four. */
export function toDecision({ id, position, view, answer, lane, trigger = null, model, askedAt, answeredAt, look = null }) {
  const breach = lane === "urgent";
  return {
    decision_id: id, position, agent_seq: view.agent_seq,
    action: answer.action,
    family: breach ? trigger?.exit?.family ?? null : null,
    episode: breach ? trigger?.episode ?? null : null,
    ...(answer.action === "defer" ? { minutes: answer.minutes, floor_pnl_pct: answer.floor_pnl_pct } : {}),
    reason: Array.from(answer.reason).slice(0, 200).join(""),
    model, asked_at: askedAt, answered_at: answeredAt,
    pnl_shown_pct: breach ? fin(view.reading?.pnl_pct) : judgedPnl(view), lane,
    ...(look === 2 ? { confirmations: 2 } : {}),
  };
}

/** Provider and model names that may be stored and shown: the gateway is only ever "gateway/default". */
export function publicProvider(model) {
  const m = typeof model === "string" ? model.trim() : "";
  if (!m) return { provider: null, model: null };
  if (/^gateway\b/i.test(m)) return { provider: "gateway", model: "gateway/default" };
  if (/^claude-cli\//i.test(m)) return { provider: "claude", model: m.slice(0, 60) };
  return { provider: "last-resort", model: "last-resort" };
}
