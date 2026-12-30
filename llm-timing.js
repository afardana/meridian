/**
 * How long the bot waited for the model for ONE Telegram message (operator, 2026-12-30). Leaf module, display only.
 *
 * Every message has its own timer, handed down to agentLoop / singleCompletion (`llmTiming`), so loops that run
 * beside each other cannot mix their times. The clock runs from asking until a usable answer of a step is in hand:
 * failed providers, retries and the waits between them included, tool execution not. No model call → null → no text.
 * A "took" is { ms, calls, failed }; `failed`: no usable answer came.
 */
export function createLlmTiming({ now = Date.now } = {}) {
  let ms = 0, calls = 0, since = null, failed = false;
  const running = () => (since == null ? 0 : Math.max(0, now() - since));
  return {
    /** Nothing when it already runs: a step that is asked again after an error is one call. */
    start() { since ??= now(); },
    stop() {
      if (since == null) return;
      ms += running(); calls += 1; since = null;
    },
    /** The end of a loop. An error while the clock still runs, or `usable: false`, means that no usable answer came. */
    end({ error = false, usable = true } = {}) {
      if ((error && since != null) || !usable) failed = true;
      this.stop();
    },
    /** The time so far, a running call included; null when no model was asked. */
    took() {
      const n = calls + (since == null ? 0 : 1);
      return n ? { ms: ms + running(), calls: n, failed } : null;
    },
  };
}

/** "2.4 s", from one minute "1m 12s"; null for anything that is no duration. */
export function fmtLlmDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 50) return "under 0.1 s";
  const tenths = Math.round(ms / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** "answered in 2.4 s (2 calls)" | "no usable answer in 45.0 s" | "" */
export function llmTookText(took) {
  const d = fmtLlmDuration(took?.ms);
  return d ? `${took.failed ? "no usable answer in" : "answered in"} ${d}${took.calls > 1 ? ` (${took.calls} calls)` : ""}` : "";
}

/** For use inside brackets: "2.4 s" | "2.4 s, 2 calls" | "" */
export function llmTookShort(took) {
  const d = fmtLlmDuration(took?.ms);
  return d ? `${d}${took.calls > 1 ? `, ${took.calls} calls` : ""}` : "";
}
