-- 011_agent_decisions — journal of the position agent (plan 20, F.5; 2026-12-28).
--
-- One append-only row per question the agent asked about an open position (position-agent.js through
-- db/agent-decision-store.js): what woke it, what it answered, whether the runner accepted it. Also
-- rows for a rule breach that was NOT asked (outcome not_asked: no time or the question limit).
-- NOTHING on the money path reads it: /why, the briefing and scripts/experiments/position-agent-table.js
-- do. No retention. The full prompt data (`context`) is stored only with positionAgentStoreContext=true.

CREATE TABLE IF NOT EXISTS agent_decisions (
  id               bigserial PRIMARY KEY,
  decision_id      text        NOT NULL UNIQUE,
  position_address text        NOT NULL,
  pool_address     text,
  pair             text,
  mode             text,                       -- on | shadow
  lane             text        NOT NULL,       -- urgent | standard
  urgent           boolean     NOT NULL,
  trigger_kind     text,                       -- comma-separated when triggers were merged
  episode          text,                       -- the rule breach it answers
  look             int,                        -- standard lane: 1, or 2 = second look before a close
  asked_at         timestamptz NOT NULL,       -- not_asked rows: when that was decided
  answered_at      timestamptz,
  latency_ms       int,
  provider         text,                       -- gateway | claude | last-resort
  model            text,                       -- public name only
  outcome          text        NOT NULL,       -- answered | unusable | late | dropped | failed | not_asked
  action           text,                       -- hold | defer | close | claim | note (urgent: close = let the rule close)
  family           text,                       -- the breached rule
  minutes          double precision,           -- defer: as submitted (the gate may grant less)
  floor_pnl_pct    double precision,
  clamped          text,
  reason           text,
  confidence       double precision,
  accepted         boolean     NOT NULL DEFAULT false,
  executed         boolean     NOT NULL DEFAULT false,
  why_not          text,
  pnl_pct_at_ask   double precision,
  active_bin       int,
  agent_seq        int,
  context_hash     text,                       -- of the data shown, without the nonce
  context_chars    int,
  context          text
);
CREATE INDEX IF NOT EXISTS idx_agent_decisions_position_asked ON agent_decisions (position_address, asked_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_decisions_asked ON agent_decisions (asked_at);
