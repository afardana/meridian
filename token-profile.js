/**
 * token-profile.js — what is really known about a candidate's token, for the screener's question (2026-12-30;
 * llm.tokenProfileMode off | shadow | on, shown only while llm.contextSnapshotMode is on).
 *
 * Facts come from the Jupiter asset record the cycle has fetched anyway (tools/token.js keeps them beside its result):
 * no request. Figures and states, no judgement; what the source leaves out is said. Nothing the token's creator wrote
 * (name, description, links) is quoted: no filter tells a claim or an order from a description.
 * The bot-holder share is not read here (bot-share.js).
 */
import { ageText, figure, pct } from "./env-snapshot.js";
import { modeFor } from "./rule-mode.js";

export const tokenProfileMode = (raw) => modeFor("tokenProfileMode", raw);

const STALE_MS = 10 * 60_000, HOUR_MS = 3_600_000;
/** A wallet that made more tokens than this is a launch service or a program, not one person's record (seen: up to 202,679). */
export const SHARED_WALLET_TOKENS = 500;

const num = (v) => (v == null || v === "" || typeof v === "boolean" || !Number.isFinite(Number(v)) ? null : Number(v));
const flag = (v) => (typeof v === "boolean" ? v : null);
const time = (v) => { const t = typeof v === "string" ? Date.parse(v) : NaN; return Number.isFinite(t) ? t : null; };

/** The facts of one raw Jupiter asset (datapi assets/search row). Never throws; null without a mint. */
export function profileFacts(t, now = Date.now()) {
  if (!t || typeof t.id !== "string") return null;
  const a = t.audit && typeof t.audit === "object" ? t.audit : {}, x = typeof t.twitter === "string" ? t.twitter : "";
  const handle = /^https?:\/\/(?:www\.)?(?:x|twitter)\.com\/(\w{1,30})\/?(?:\?.*)?$/i.exec(x.trim())?.[1]?.toLowerCase(), measured = t.primaryTwitter?.handle;
  const taken = time(t.updatedAt);
  return {
    mint: t.id, at: taken == null ? null : Math.min(taken, now),
    verified: flag(t.isVerified), launchpad: typeof t.launchpad === "string" && /^[A-Za-z0-9.-]{1,24}$/.test(t.launchpad) ? t.launchpad : null, takeover: t.cto === true,
    created_at: time(t.createdAt), graduated_at: time(t.graduatedAt),
    holders: num(t.holderCount), holders_1h: num(t.stats1h?.holderChange), holders_24h: num(t.stats24h?.holderChange),
    x: !x ? null : /\/status\//i.test(x) ? "a post" : /\/communities\//i.test(x) ? "a community" : handle ? "an account" : "another page",
    // The source also measures the author of a linked post: followers count only for the very account that is linked.
    followers: handle && typeof measured === "string" && measured.toLowerCase() === handle ? num(t.primaryTwitter.followerCount) : null, website: typeof t.website === "string" && !!t.website.trim(),
    mint_off: flag(a.mintAuthorityDisabled), freeze_off: flag(a.freezeAuthorityDisabled),
    creator_pct: num(a.devBalancePercentage), creator_made: num(a.devMints), creator_graduated: num(a.devMigrations),
    snipers_pct: num(a.sniperPct), insiders_pct: num(a.insiderPct), bundles_pct: num(a.bundlerStats?.holdingPct), bundles_peak_pct: num(a.bundlerStats?.holdingPctATH),
  };
}

const count = (v) => Math.round(v).toLocaleString("en-US");
const share = (v) => (v > 0 && v < 0.05 ? "under 0.1%" : `${figure(v, 1)}%`);
const authority = (what, off) => (off == null ? null : `${what} authority ${off ? "off" : "on"}`);

function factsLine(p, now) {
  const missing = [];
  const need = (label, v) => { if (v == null) missing.push(label); return v != null; };
  const born = need("launchpad", p.launchpad) ? `launched on ${p.launchpad}` : null;
  const left = born && p.created_at != null && p.graduated_at > p.created_at ? `, left it after ${ageText(p.graduated_at - p.created_at)}` : "";
  // A change over a window longer than the token's life is a change from nothing (seen: +155,550% at 22 hours).
  const lived = p.created_at == null ? Infinity : (p.at ?? now) - p.created_at;
  const change = [["1h", p.holders_1h, HOUR_MS], ["24h", p.holders_24h, 24 * HOUR_MS]].filter(([, v, ms]) => v != null && lived >= ms).map(([w, v]) => `${pct(v)} in ${w}`);
  const held = [need("creator's holding", p.creator_pct) ? `creator holds ${share(p.creator_pct)}` : null, need("snipers", p.snipers_pct) ? `snipers ${share(p.snipers_pct)}` : null,
    need("insiders", p.insiders_pct) ? `insiders ${share(p.insiders_pct)}` : null, need("bundles", p.bundles_pct) ? `bundles ${share(p.bundles_pct)}${p.bundles_peak_pct != null ? ` (peak ${share(p.bundles_peak_pct)})` : ""}` : null].filter(Boolean);
  const several = [p.creator_pct, p.snipers_pct, p.insiders_pct, p.bundles_pct].filter((v) => v > 0).length > 1; // one wallet can be in each of them
  const rights = p.mint_off != null && p.mint_off === p.freeze_off ? [authority("mint and freeze", p.mint_off)] : [authority("mint", p.mint_off), authority("freeze", p.freeze_off)].filter(Boolean);
  if (p.mint_off == null) missing.push("mint authority");
  if (p.freeze_off == null) missing.push("freeze authority");
  const age = p.at == null ? "age unknown" : `${ageText(now - p.at)} old${now - p.at > STALE_MS ? ", STALE" : ""}`;
  return `token profile (Jupiter, ${age}): ${[
    [born && `${born}${left}`, p.takeover ? "since taken over by its community" : null].filter(Boolean).join(", ") || null, need("Jupiter verification", p.verified) ? (p.verified ? "on Jupiter's verified list" : "not on Jupiter's verified list") : null,
    need("holders", p.holders) ? `holders ${count(p.holders)}${change.length ? `, ${change.join(", ")}` : ""}` : null,
    `X link: ${p.x ?? "none"}${p.x && p.followers != null ? ` with ${count(p.followers)} followers (not shown to be the token's own)` : ""}; website: ${p.website ? "given" : "none"}`,
    rights.join(", ") || null, held.length ? `${held.join(", ")}${several ? " (these can overlap)" : ""}` : null,
    need("creator's other tokens", p.creator_made) ? p.creator_made > SHARED_WALLET_TOKENS ? `launched through a shared or automated wallet (${count(p.creator_made)} tokens), which does not tell who created it` : `creator's wallet made ${count(p.creator_made)} token${p.creator_made === 1 ? "" : "s"}${p.creator_graduated != null ? `, ${count(p.creator_graduated)} left the launchpad` : ""}` : null,
    missing.length ? `not stated: ${missing.join(", ")}` : null,
  ].filter(Boolean).join(" | ")}`;
}

/** One candidate's line. `profile` = profileFacts() or null. */
export function profileLines({ profile, now = Date.now() }) {
  return [profile ? factsLine(profile, now) : "token profile: not available (the token lookup failed); this says nothing about the token"];
}
export const PROFILE_NOTE = "token profile: launch, holder and wallet figures as the source states them; they clear no safety check.";

/** The profile as a part of the cycle's context (candidate-dossier.js assembleContext). */
export function profilePart(mode, { now = Date.now() } = {}) {
  if (mode === "off") return null;
  const of = (c) => (c.ti?.profile && c.ti.profile.mint === c.pool?.base?.mint ? c.ti.profile : null);
  return {
    name: "token profile", mode, note: PROFILE_NOTE, replaces: "story",
    lines: (c) => profileLines({ profile: of(c), now }),
    status: (c) => { const p = of(c); return !p ? { status: "missing", why: "token lookup failed" } : { status: p.at == null || now - p.at > STALE_MS ? "stale" : "ok" }; },
  };
}
