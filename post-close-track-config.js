// post-close-track-config.js — the post-close pool tracker's three keys (management section).
// Leaf module (no imports): read by config.js at load and hot reload, by tools/executor.js for
// update_config validation, and by post-close-track.js at every poll. CAPTURE ONLY — no rule
// reads anything the tracker writes.

export const POST_CLOSE_TRACK_DEFAULT_HOURS = 6;
export const POST_CLOSE_TRACK_MIN_HOURS = 1;
export const POST_CLOSE_TRACK_MAX_HOURS = 24;
export const POST_CLOSE_TRACK_DEFAULT_POLL_SEC = 60;
export const POST_CLOSE_TRACK_MIN_POLL_SEC = 30;
export const POST_CLOSE_TRACK_MAX_POLL_SEC = 600;

const num = (v) => (v == null || v === "" || typeof v === "boolean" ? null : Number.isFinite(Number(v)) ? Number(v) : null);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/**
 * { enabled, hours, pollSec } from config.management (or user-config). enabled: anything but
 * false / "false" is on (default on). hours: clamped to 1–24, unreadable → 6. pollSec: clamped
 * to 30–600, unreadable → 60.
 */
export function postCloseTrackConfig(m = {}) {
  const e = m?.postCloseTrackEnabled;
  const enabled = !(e === false || e === "false");
  const h = num(m?.postCloseTrackHours);
  const hours = h == null || h <= 0 ? POST_CLOSE_TRACK_DEFAULT_HOURS : clamp(h, POST_CLOSE_TRACK_MIN_HOURS, POST_CLOSE_TRACK_MAX_HOURS);
  const p = num(m?.postCloseTrackPollSec);
  const pollSec = p == null || p <= 0 ? POST_CLOSE_TRACK_DEFAULT_POLL_SEC : clamp(p, POST_CLOSE_TRACK_MIN_POLL_SEC, POST_CLOSE_TRACK_MAX_POLL_SEC);
  return { enabled, hours, pollSec };
}

export const isValidPostCloseTrackEnabled = (v) => [true, false, "true", "false"].includes(v);
export const isValidPostCloseTrackHours = (v) => num(v) != null && num(v) >= POST_CLOSE_TRACK_MIN_HOURS && num(v) <= POST_CLOSE_TRACK_MAX_HOURS;
export const isValidPostCloseTrackPollSec = (v) => num(v) != null && num(v) >= POST_CLOSE_TRACK_MIN_POLL_SEC && num(v) <= POST_CLOSE_TRACK_MAX_POLL_SEC;
