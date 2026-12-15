-- young-token-wider-stop: position rows + events of positions closed since 2026-10-03 (read-only).
copy (
 select 'R' as t, position_address, round(extract(epoch from closed_at) * 1000)::bigint as ms, pool_address,
   jsonb_build_object('adopted_at', data->'adopted_at', 'deployed_at', to_jsonb(deployed_at), 'hold_set_at', data->'hold_set_at',
     'profit_grace_released_at', data->'profit_grace_released_at', 'profit_grace_until', data->'profit_grace_until',
     'strategy_source', data->'strategy_source', 'adopted', data->'adopted',
     'token_age_hours_at_deploy', data->'token_age_hours_at_deploy', 'base_token_created_at', data->'base_token_created_at',
     'lower_bin', lower_bin, 'upper_bin', upper_bin, 'active_bin_at_deploy', data->'active_bin_at_deploy')::text as j
 from positions
 where closed_at >= '2026-10-03'
 union all
 select 'E', position_address, round(extract(epoch from created_at) * 1000)::bigint, kind, left(payload::text, 400)
 from position_events
 where created_at >= '2026-09-25'
   and kind in ('adopt','deploy','hold','resume','rebalance_external','capital_change_external','grace_release','straddle','close')
   and position_address in (select position_address from positions where closed_at >= '2026-10-03')
) to stdout with csv;
