-- young-token-wider-stop (docs/experiments/young-token-wider-stop.md): perf records, both owners,
-- closed 2026-10-04 … 2026-12-15T00:00Z (the replay narrows to the registered period), no rebalance legs.
copy (
 select jsonb_build_object(
   'position', e->'position', 'pool', e->'pool', 'pool_name', e->'pool_name', 'base_mint', e->'base_mint',
   'owner', e->'owner', 'adopted', e->'adopted', 'adopted_at', e->'adopted_at', 'amount_sol', e->'amount_sol',
   'pnl_pct', e->'pnl_pct', 'pnl_sol', e->'pnl_sol', 'pnl_sol_net', e->'pnl_sol_net', 'exit_family', e->'exit_family',
   'close_reason', left(e->>'close_reason', 160), 'minutes_held', e->'minutes_held', 'recorded_at', e->'recorded_at',
   'peak_pnl_pct', e->'peak_pnl_pct', 'was_held', e->'was_held', 'bin_range', e->'bin_range', 'bin_step', e->'bin_step',
   'strategy', e->'strategy', 'straddle_count', e->'straddle_count', 'rebalance_count', e->'rebalance_count',
   'base_token_created_at', e->'base_token_created_at', 'exit_slippage_sol', e->'exit_slippage_sol',
   'exit_swap_sol_received', e->'exit_swap'->'sol_received', 'fees_sol_true', e->'fees_sol_true',
   'minutes_in_range', e->'minutes_in_range', 'post_close', e->'post_close', 'rebalance_leg', e->'rebalance_leg',
   'volatility', e->'volatility', 'grace_stop_paused', e->'grace_stop_paused', 'mae_pnl_pct', e->'mae_pnl_pct'
 )::text
 from kv_store k, jsonb_array_elements(k.doc->'performance') e
 where k.key = 'lessons' and e->>'recorded_at' >= '2026-10-04' and e->>'recorded_at' < '2026-12-15T00:00:00Z'
   and (coalesce(e->>'rebalance_leg','false') <> 'true')
) to stdout;
