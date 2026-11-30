copy (
 select 'R' as t, position_address, round(extract(epoch from closed_at) * 1000)::bigint as ms, pool_address,
   jsonb_build_object('adopted_at', data->'adopted_at', 'deployed_at', data->'deployed_at', 'hold_set_at', data->'hold_set_at',
     'profit_grace_released_at', data->'profit_grace_released_at', 'strategy_source', data->'strategy_source',
     'lower_bin', lower_bin, 'upper_bin', upper_bin, 'active_bin_at_deploy', data->'active_bin_at_deploy')::text as j
 from positions
 where position_address in (select distinct position_address from position_events where kind = 'adopt' and created_at >= '2026-10-01')
 union all
 select 'E', position_address, round(extract(epoch from created_at) * 1000)::bigint, kind, left(payload::text, 400)
 from position_events
 where created_at >= '2026-10-01'
   and kind in ('adopt','hold','resume','rebalance_external','capital_change_external','grace_release','straddle','close')
   and position_address in (select distinct position_address from position_events where kind = 'adopt' and created_at >= '2026-10-01')
) to stdout with csv;
