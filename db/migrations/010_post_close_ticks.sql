-- 010_post_close_ticks — the pool's path for N hours after each close (DATA CAPTURE ONLY, 2026-12-06).
--
-- Operator: "record pool price for 6 hours after each close." Written by post-close-track.js
-- through db/post-close-store.js: every closed position's pool is followed for
-- postCloseTrackHours (default 6) after its close with one batched Meteora pool-discovery request
-- per poll (postCloseTrackPollSec, default 60 s). Purpose: grading looser exit rules later
-- (price_ticks only carries ~10 minutes after a close). NOTHING on the money path reads these
-- tables; no dashboard reads them (no GRANT to meridian_dashboard needed). No retention.
--
-- Reading post_close_ticks: rows are DEDUPED — a row equal to the pool's previous stored row
-- (TVL / market cap within 0.5 %, SOL price ignored) is not stored unless 5 minutes passed, so
-- the series is a step function (the value at t = the last row at or before t; rows of a
-- followed pool are at most ~5 min + one poll apart unless polls failed or were rate-limited).
-- scripts/replay/post_close_path.js reads it that way.

CREATE TABLE IF NOT EXISTS post_close_ticks (
  id                  bigserial PRIMARY KEY,
  pool_address        text        NOT NULL,
  at                  timestamptz NOT NULL,              -- local time of the poll
  seen                boolean     NOT NULL DEFAULT true, -- false: the (successful) batch answer did not carry the pool
  active_bin          int,                               -- derived from pool_price (fresh-lane.js priceToBin), null when not derivable
  bin_step            int,
  price               double precision,                  -- pool_price, SOL per whole base token; null for a pool not quoted in SOL
  tvl                 double precision,                  -- USD
  active_tvl          double precision,                  -- USD
  volume_usd          double precision,                  -- API `volume` at timeframe=5m: volume so far in the CURRENT clock-aligned 5-min bucket
  fee_usd             double precision,                  -- API `fee` at timeframe=5m (same bucket semantics)
  volume_window_min   real,                              -- 5
  volume_bucket_start timestamptz,                       -- the bucket the volume / fee belong to (server Date − 30 s lag)
  market_cap          double precision,                  -- USD
  holders             int,
  sol_price_usd       double precision                   -- token_y price when the quote is SOL, else null
);
CREATE INDEX IF NOT EXISTS idx_post_close_ticks_pool_at ON post_close_ticks (pool_address, at);

-- One row per closed position that entered the followed set: joins a close to the pool rows
-- without the position registry.
CREATE TABLE IF NOT EXISTS post_close_follows (
  position_address text PRIMARY KEY,
  pool_address     text        NOT NULL,
  pool_name        text,
  closed_at        timestamptz NOT NULL,                 -- the registry's closed_at (upserted if it later changes)
  close_reason     text,
  close_source     text,                                 -- external_close_source, 'adopted', or null (a bot close)
  exit_bin         int,                                  -- the position's last poller bin at or before closed_at (price_ticks), when known
  followed_from    timestamptz NOT NULL,                 -- first poll that followed it (the earliest across restarts)
  followed_until   timestamptz NOT NULL,                 -- closed_at + postCloseTrackHours
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_post_close_follows_pool_closed ON post_close_follows (pool_address, closed_at);
