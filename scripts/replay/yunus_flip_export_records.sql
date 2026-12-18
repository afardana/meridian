-- Read-only export for scripts/replay/yunus_flip_replay.js (docs/experiments/yunus-flip-own-exits.md).
-- Piped over stdin to `psql -X -q -At -d meridian` on the VM; one JSON object per line (bot records only,
-- closed since 2026-09-26). Output goes to the local data dir as records.jsonl.
select jsonb_build_object(
  'position', e->'position', 'pool', e->'pool', 'pool_name', e->'pool_name', 'base_mint', e->'base_mint',
  'owner', e->'owner', 'adopted', e->'adopted', 'rebalance_leg', e->'rebalance_leg',
  'recorded_at', e->'recorded_at', 'minutes_held', e->'minutes_held', 'amount_sol', e->'amount_sol',
  'pnl_pct', e->'pnl_pct', 'pnl_sol', e->'pnl_sol', 'pnl_sol_net', e->'pnl_sol_net',
  'exit_family', e->'exit_family', 'close_reason', left(e->>'close_reason', 120),
  'straddle_count', e->'straddle_count', 'rebalance_count', e->'rebalance_count', 'was_held', e->'was_held',
  'strategy', e->'strategy', 'bin_range', e->'bin_range', 'bin_step', e->'bin_step',
  'asset_profile', jsonb_build_object('token_y_mint', e->'asset_profile'->'token_y_mint'),
  'fees_sol_true', e->'fees_sol_true', 'fees_earned_usd', e->'fees_earned_usd',
  'exit_swap', jsonb_build_object('slippage_basis', e->'exit_swap'->'slippage_basis', 'sol_received', e->'exit_swap'->'sol_received'),
  'exit_slippage_sol', e->'exit_slippage_sol',
  'entry_mcap', e->'entry_mcap', 'entry_pool_age_h', e->'entry_pool_age_h', 'base_token_created_at', e->'base_token_created_at',
  'signal_snapshot', jsonb_build_object('token_age_hours', e->'signal_snapshot'->'token_age_hours', 'mcap', e->'signal_snapshot'->'mcap')
)::text
from kv_store k, jsonb_array_elements(k.doc->'performance') e
where k.key = 'lessons' and e->>'recorded_at' >= '2026-09-26'
  and coalesce(e->>'adopted', 'false') <> 'true' and coalesce(e->>'owner', 'bot') <> 'operator'
  and coalesce(e->>'rebalance_leg', 'false') <> 'true';
