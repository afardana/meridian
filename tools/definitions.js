import { config, deployBinsBelowLimit } from "../config.js";
import { NO_STORY } from "../token-story.js";
import { PRO_TOOL_NOTE, proDeploys } from "../venues/dlmm-pro/screen.js";
import { wideForBig, wideToolText } from "../wide-for-big.js";
import { RUNUP_BOUNDS, runupEntryConfig, runupRangeOffered } from "../runup-entry.js";

export const tools = [
  // ═══════════════════════════════════════════
  //  SCREENING TOOLS
  // ═══════════════════════════════════════════
  {
    type: "function",
    function: {
      name: "get_top_candidates",
      description: `Get the top pre-scored pool candidates for deployment review.
Filtering and rule-checking are done in code. Returns the eligible pools, one per token (by default the token's pool with the highest base fee tier), ordered by fee rate per 24h; the order is not a quality score.
Windowed figures (fee_active_tvl_ratio in percent, volume_window, price_change_pct) cover the window in metrics_window.
Each pool has passed the hard disqualifiers, but this does not mean deployment is mandatory.
A single returned candidate is the normal state: deploy it at full size on real conviction, with conviction="low" (minimum size) when it is safety-clean but you are less sure, and skip the cycle only on a safety flag or a hard skip rule.`,
      parameters: {
        type: "object",
        properties: {
          limit: {
            type: "number",
            description: "Number of top candidates to return. Default 3."
          }
        }
      }
    }
  },

  {
    type: "function",
    function: {
      name: "get_pool_detail",
      description: `Get detailed info for a specific DLMM pool by address.
Use this during management to check current pool health (volume, fees, organic score, price trend).
Default timeframe is 5m for real-time accuracy during position management.
Use a longer timeframe (1h, 4h) only when screening for new deployments.

IMPORTANT: Only call this with a real pool address from get_my_positions or get_top_candidates. Never guess or construct a pool address.`,
      parameters: {
        type: "object",
        properties: {
          pool_address: {
            type: "string",
            description: "The on-chain pool address (base58 public key)"
          },
          timeframe: {
            type: "string",
            enum: ["5m", "30m", "1h", "2h", "4h", "12h", "24h"],
            description: "Data timeframe. Default 5m for management (most accurate). Use 4h+ for screening."
          }
        },
        required: ["pool_address"]
      }
    }
  },

  // ═══════════════════════════════════════════
  //  POSITION DEPLOYMENT TOOLS
  // ═══════════════════════════════════════════
  {
    type: "function",
    function: {
      name: "get_active_bin",
      description: `Get the current active bin and price for a DLMM pool.
This is an on-chain call via the SDK. Returns:
- binId: the current active bin number
- price: human-readable price (token X per token Y)
- pricePerLamport: raw price in lamports

Only call this if you need the current price to calculate a specific bin range (e.g. user requested a % range). Do NOT call before every deploy — deploy_position fetches the active bin internally.`,
      parameters: {
        type: "object",
        properties: {
          pool_address: {
            type: "string",
            description: "The DLMM pool address"
          }
        },
        required: ["pool_address"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "deploy_position",
      // Read per request: the limits are the live configuration's.
      get description() {
        const { minBinStep, maxBinStep } = config.screening;
        const wide = wideForBig(config.strategy);
        return `Open a new DLMM liquidity position.

PRIORITY ORDER for strategy and bins:
1. User explicitly specifies → always follow exactly (user override is absolute)
2. No user spec → use the configured strategy from config.strategy.strategy and choose bins based on volatility

HARD RULES:
- The 'strategy' field: never pass 'curve' there (use the 'shape' field for curve — see below).
- Bin Step: Only deploy in pools with bin_step between ${minBinStep} and ${maxBinStep}.
- Range: Never deploy a tiny range. Total bins must be at least the configured minimum, with a hard floor of 35 bins.
- For single-side SOL deploys (amount_y only, amount_x=0), do not request upside exposure:
  use bins_below only, keep bins_above=0, and the upper bin will be pinned to the current active bin.
${proDeploys(config.management) ? `${PRO_TOOL_NOTE}\n` : ""}
Guidelines (only when user hasn't specified):
- Strategy: omit the strategy field — the system will use the configured default from config.strategy.strategy
- Bins: ${wide ? `${wideToolText(wide, [minBinStep, 100, maxBinStep])}; leave it out and the middle of that band is used. For a smaller deploy ` : ""}choose from configured minBinsBelow/maxBinsBelow by positive volatility. The hard lower floor is 35 bins.
- Deposit: single-sided SOL only: set amount_y/amount_sol, keep amount_x=0.
- The pool's own figures (token mint, bin step, volatility, fee/TVL, organic score) are read by the code: do not look for a field to pass them.

A result with blocked=true is the executor's refusal: its reason names the limit, "next" what is left to do.
WARNING: This executes a real on-chain transaction. Check DRY_RUN mode.`;
      },
      parameters: {
        type: "object",
        properties: {
          pool_address: {
            type: "string",
            description: "The pool's address (base58, 32-44 characters), never its name. In a candidate block: the value after pool_address: on the POOL line."
          },
          amount_y: {
            type: "number",
            description: "Amount of quote token (usually SOL) to deposit."
          },
          amount_x: {
            type: "number",
            description: "Unsupported for this agent. Keep 0; deploys must be single-side SOL via amount_y/amount_sol."
          },
          amount_sol: {
            type: "number",
            description: "Alias for amount_y. For backward compatibility."
          },
          strategy: {
            type: "string",
            enum: ["bid_ask", "spot", "dynamic"],
            description: "DLMM strategy type. If user specifies, use exactly what they said (e.g. spot, bid_ask). Use 'dynamic' to let the system decide automatically based on volatility. Otherwise omit — the system default from config.strategy.strategy will be used automatically."
          },
          shape: {
            type: "string",
            enum: ["spot", "curve", "bid_ask", "bidask"],
            description: "Optional bin-distribution shape (intra-range liquidity curve). Omit for the default (spot). bid_ask and bidask are the same shape. spot = uniform liquidity across all bins, the safe default. curve = liquidity concentrated near the current price: max fees while in range but bleeds fastest once out of range — use only with strong consolidation conviction. bidask = liquidity weighted toward the range edges (lower edge for our SOL-below deploys): a dip-accumulator for an expected retrace. Overrides the strategy field's shape when set."
          },
          bins_below: {
            type: "number",
            // Read per request: the maximum follows maxBinsBelow once wideRangeMaxBins allows over 69.
            get description() {
              const limit = deployBinsBelowLimit(), wide = wideForBig(config.strategy);
              const max = limit > 69 ? `maximum ${limit}` : "maximum 69 to stay within Meteora's 70-bin single position account limit for 1-click rebalancing";
              const { minBinStep, maxBinStep } = config.screening;
              return `Number of bins below the current active bin (${max}${wide ? `, for a deploy under ◎${wide.minSol}. ${wideToolText(wide, [minBinStep, 100, maxBinStep])}` : ""}). For single-side SOL deploys, this is the main range input: lower bin = active bin - bins_below, upper bin = active bin.`;
            },
          },
          bins_above: {
            type: "number",
            description: "Number of bins above the current active bin. Keep this at 0 for single-side SOL deploys. Only use this for dual-sided or explicit upside-exposure deploys."
          },
          downside_pct: {
            type: "number",
            description: "Optional human-friendly downside range in percent below the current active price. Converted to bins internally via the Meteora SDK."
          },
          upside_pct: {
            type: "number",
            description: "Optional human-friendly upside range in percent above the current active price. Do not use this for single-side SOL deploys."
          },
          pool_name: { type: "string", description: "Human-readable pool name for record-keeping" },
          lazy: { type: "boolean", description: "Lazy LP mode: no automated exit applies to the position. Only when the user asks for it." },
          conviction: {
            type: "string",
            enum: ["full", "low"],
            description: "Optional. Omit (= full) for a normal deploy at the amount from the goal. 'low' = the candidate is safety-clean but you are less sure about it: the executor sets the size to the minimum deploy amount, whatever amount_y you pass. Never a way around a safety flag or a hard skip rule."
          }
        },
        required: ["pool_address"]
      }
    }
  },

  // ═══════════════════════════════════════════
  //  POSITION MANAGEMENT TOOLS
  // ═══════════════════════════════════════════
  {
    type: "function",
    function: {
      name: "get_position_pnl",
      description: `Get detailed PnL and real-time Fee/TVL metrics for an open position.
Use this during management to check if yield has dropped significantly.
Returns current feePerTvl24h which indicates the current APY of the pool.`,
      parameters: {
        type: "object",
        properties: {
          pool_address: { type: "string", description: "The pool address" },
          position_address: { type: "string", description: "The position public key" }
        },
        required: ["pool_address", "position_address"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "simulate_pool",
      description: `Pre-deploy what-if for a candidate pool. Given a proposed range (downside/upside %) and deposit size, estimates APR (in-range + effective), expected fees, IL at an adverse move, and a Sharpe-esque risk-adjusted score, using the pool's live window metrics.
Deposit can be deposit_usd, or deposit_sol with sol_price_usd. All intermediate factors (dilution, in-range factor) are returned. Ballpark — for comparing candidates/ranges, not settlement.`,
      parameters: {
        type: "object",
        properties: {
          pool_address: { type: "string", description: "The pool address" },
          deposit_usd: { type: "number", description: "Deposit size in USD (or use deposit_sol + sol_price_usd)" },
          deposit_sol: { type: "number", description: "Deposit size in SOL (requires sol_price_usd)" },
          sol_price_usd: { type: "number", description: "SOL/USD price, to convert deposit_sol" },
          downside_pct: { type: "number", description: "Proposed downside coverage %, e.g. 30 or -30" },
          upside_pct: { type: "number", description: "Proposed upside coverage % (0 for single-sided SOL)" },
          timeframe: { type: "string", description: "Metric window (default screening timeframe)" }
        },
        required: ["pool_address"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "predict_range_survival",
      description: `Forecast the probability an open position's price range stays in range over 1h / 6h / 24h horizons ("weather forecast" for the range), from the pool's live volatility and the position's range edges.
Returns a per-horizon survival_pct. Ballpark normal-tail heuristic — for intuition, not a guarantee.`,
      parameters: {
        type: "object",
        properties: {
          position_address: { type: "string", description: "The position public key" },
          pool_address: { type: "string", description: "Optional pool address to disambiguate" }
        },
        required: ["position_address"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "simulate_pnl_curve",
      description: `Simulate an open position's value/PnL across a sweep of hypothetical prices spanning its range.
Answers "what would my PnL be if price moves to X?" and includes a quote-hold reference line (value if 100% held as SOL) to compare LP vs holding.
Returns a curve of points (price_move_pct, lp_value_usd, lp_pnl_pct, quote_hold_usd, in_range), plus the range downside/upside and current PnL.
Approximation (uniform CL liquidity across bins) — use for intuition about downside/upside shape, not exact settlement.`,
      parameters: {
        type: "object",
        properties: {
          position_address: { type: "string", description: "The position public key" },
          pool_address: { type: "string", description: "Optional pool address to disambiguate" },
          points: { type: "number", description: "Number of price samples (default 21)" }
        },
        required: ["position_address"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "get_my_positions",
      description: `List all open DLMM positions for the agent wallet.
Returns positions grouped by pool, each with:
- position address
- pool address and token pair
- bin range (min/max bin IDs)
- whether currently in range
- unclaimed fees, value and PnL: fields ending in _sol are SOL, _usd / _true_usd are US dollars
- total deposited value vs current value
- pnl_pct (on-chain derived PnL%) and pnl_pct_reported (Meteora indexer reported PnL%)
- pnl_pct_diff: difference between derived and indexer reported PnL% (diff > 5% indicates valuation discrepancy/drift)
- rebalance_count, parent_position, and cumulative_fees_claimed_sol (if position was rebalanced from a parent)
- time since last rebalance

Use this at the start of every management cycle.`,
      parameters: {
        type: "object",
        properties: {}
      }
    }
  },

  {
    type: "function",
    function: {
      name: "claim_fees",
      get description() {
        return `Claim accumulated swap fees from a specific position.
The bot claims by itself once unclaimed fees reach $${config.management.minClaimAmount}; below that a claim is not worth its cost unless the user asks.
Returns the transaction hash and amounts claimed.

WARNING: This executes a real on-chain transaction.`;
      },
      parameters: {
        type: "object",
        properties: {
          position_address: {
            type: "string",
            description: "The position public key to claim fees from"
          }
        },
        required: ["position_address"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "close_position",
      description: `Remove all liquidity and close a position.
This withdraws all tokens back to the wallet and closes the position account.
The bot's rules already close on stop loss, trailing profit, time out of range and low yield, with the configured limits. Use this when:
- the user asks for it, or a position's stored instruction is met
- the token shows danger signals the rules do not cover (organic score drop, volume crash)
- IL exceeds accumulated fees
- rebalancing (close old + open new)
Above its range a position is all SOL (sold out, no longer earning); below it holds the token.
The base token is swapped back to SOL automatically (auto_swap_note in the result).

WARNING: This executes a real on-chain transaction. Cannot be undone.`,
      parameters: {
        type: "object",
        properties: {
          position_address: {
            type: "string",
            description: "The position public key to close"
          },
          skip_swap: {
            type: "boolean",
            description: "Set to true if user explicitly wants to hold/keep the base token after closing. Default: false (auto-swaps base token back to SOL)."
          },
          reason: {
            type: "string",
            description: "Why this position is being closed. Include the rule that triggered it, e.g. 'low yield', 'stop loss', 'trailing TP', 'OOR'. Used for pool memory."
          }
        },
        required: ["position_address"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "rebalance_position",
      description: `Rebalance an open position into a fresh active bin range (zero-swap re-centering).
Withdraws liquidity and closes the old account (recovering rent), then re-deposits the exact tokens into a new single-account range (<= 69 total bins) at the active price: centered on it when both tokens come back, or the whole width on ONE side when only one does — all SOL → bins_below + bins_above bins below the active bin, all base token → that many above it.
Zero Jupiter swap slippage.

Use when:
- Position is out of range below, price has stabilized, and 15m candles show upward momentum.
- Position is out of range above (fully converted to SOL) and ready to roll up.`,
      parameters: {
        type: "object",
        properties: {
          position_address: {
            type: "string",
            description: "The position public key to rebalance"
          },
          target_strategy: {
            type: "string",
            enum: ["spot", "curve", "bid_ask"],
            description: "Target shape for the new range: spot, curve or bid_ask (bidask accepted; any other word is refused). Default: 'curve'"
          },
          bins_below: {
            type: "number",
            description: "Bins below active bin for the new range (default 35, total bins must be <= 70)"
          },
          bins_above: {
            type: "number",
            description: "Bins above active bin for the new range (default 34, total bins must be <= 70)"
          },
          reason: {
            type: "string",
            description: "Reason for rebalancing (e.g. 'OOR below consolidation', 'roll-up')"
          }
        },
        required: ["position_address"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "get_wallet_positions",
      description: `Get all open DLMM positions for any Solana wallet address.
Use this when the user asks about another wallet's positions, wants to monitor a wallet,
or wants to copy/compare positions.

Returns the same structure as get_my_positions but for the given wallet:
position address, pool, bin range, in-range status, unclaimed fees, PnL, age.`,
      parameters: {
        type: "object",
        properties: {
          wallet_address: {
            type: "string",
            description: "The Solana wallet address (base58 public key) to check"
          }
        },
        required: ["wallet_address"]
      }
    }
  },

  // ═══════════════════════════════════════════
  //  WALLET TOOLS
  // ═══════════════════════════════════════════
  {
    type: "function",
    function: {
      name: "get_wallet_balance",
      description: `Get current wallet balances for SOL, USDC, and all other token holdings.
Returns:
- SOL balance (native)
- USDC balance
- Other SPL token balances with USD values
- Total portfolio value in USD

Use to check available capital before deploying positions.`,
      parameters: {
        type: "object",
        properties: {}
      }
    }
  },

  {
    type: "function",
    function: {
      name: "swap_token",
      description: `Swap tokens via Jupiter aggregator.
Use when you need to rebalance wallet holdings, e.g.:
- Convert claimed fee tokens back to SOL/USDC
- Prepare token pair before deploying a position

WARNING: This executes a real on-chain transaction.`,
      parameters: {
        type: "object",
        properties: {
          input_mint: {
            type: "string",
            description: "Mint address of the token to sell"
          },
          output_mint: {
            type: "string",
            description: "Mint address of the token to buy"
          },
          amount: {
            type: "number",
            description: "Amount of input token to swap (in human-readable units, not lamports)"
          },
        },
        required: ["input_mint", "output_mint", "amount"]
      }
    }
  },

  // ═══════════════════════════════════════════
  //  LEARNING TOOLS
  // ═══════════════════════════════════════════
  {
    type: "function",
    function: {
      name: "update_config",
      description: `Update any of your operating parameters at runtime.
Non-GMGN changes persist to user-config.json; GMGN tuning persists to gmgn-config.json. Changes take effect immediately — no restart needed.

VALID KEYS (use EXACTLY these key names, nothing else):
Screening: minFeeActiveTvlRatio, minVolumeTvlRatio, minTxPerMin, minTvl, maxTvl, minHolders, minMcap, maxMcap, minBinStep, maxBinStep, timeframe, category, minTokenFeesSol, excludeHighSupplyConcentration, avoidPvpSymbols, blockPvpSymbols, maxBundlePct, maxTop10Pct, allowedLaunchpads, blockedLaunchpads, minTokenAgeHours, maxTokenAgeHours, degenLaneMode (off|shadow|enforce — second entry lane for pools with TVL from degenMinTvlUsd up to minTvl), degenMinTvlUsd (≥ 10000 and < minTvl), degenMaxPoolSharePct (0.1–20, size cap as % of pool TVL), sameTokenPoolPreference (fee_pct|fee_rate — which eligible pool of one token is admitted: highest base fee tier, or the older fee-rate order), txFloorScope (token|pool — minTxPerMin judged on all pools of the token together, or on each pool alone), runupEntryMode (off|shadow|enforce — two-sided entry after a price rise), runupEntryMinChangePct (> 0, % over the screening window), runupEntryBinsBelow (35–64), runupEntryBinsAbove (1–20), runupEntryMaxImpactPct (0.1–10, null = the straddle's cap), runupEntryRangeMode (fixed|llm — who names that entry's bins), topPerformersWindows (list of 1h, 2h, 24h — Top Performers lists read; [] = none), freshLaneMode (off|shadow — fresh top-performer lane paper capture, never trades), freshLanePollSec (≥ 30), freshLaneTrackHours (1–24)
GMGN token-info client (persisted to gmgn-config.json): gmgnApiKey, gmgnBaseUrl, gmgnFeeSource, gmgnRequestDelayMs, gmgnMaxRetries
Management: harvestStraddleDecisionMode (rule|shadow|llm — who decides cash or straddle at a round-trip harvest), minClaimAmount, autoSwapAfterClaim, outOfRangeBinsToClose, outOfRangeWaitMinutes, outOfRangeWaitMinutesAbove, outOfRangeWaitMinutesBelow, oorCooldownTriggerCount, oorCooldownHours, minVolumeToRebalance, stopLossPct, takeProfitPct, takeProfitFeePct, trailingTakeProfit, trailingTriggerPct, trailingDropPct, pnlSanityMaxDiffPct, pnlExtremeDivergencePct, postAdoptionValidTicks, solMode, deployAmountSol, gasReserve, positionSizePct, minAgeBeforeYieldCheck, lowYieldClaimQuietMinutes, lowYieldPersistMinutes, lowYieldVerifyMinutes, lowYieldCooldownHours (pool cooldown in hours after a low-yield close, 0–72, 0 = none), toxicConversionEnabled, toxicConversionThresholdPct, toxicConversionMaxAgeMinutes, toxicConversionMaxFeeYieldPct, surgeDecayExitEnabled, surgeDecayThresholdPct, surgeDecayMinAgeMinutes, degenGraceMinutes (> 0 — profit grace of degen-lane positions, used only when shorter than the normal one), profitGraceStopLossMode (paused|active), graceBackstopStopMode (off|shadow — a −20 % stop inside the paused profit grace; enforce and its threshold are operator-only in user-config.json), graceLockShadowMode (off|shadow — grace profit lock, log only), graceLockShadowArmPct, graceLockShadowDropPct, readingGuardMode (off|shadow — reading guard on non-held positions, log only), txUnindexedGuardMode (off|shadow — faster refresh and logs while a transaction on the position is not yet in Meteora's record; enforce is operator-only in user-config.json), trailRereadShadowMode (off|shadow — trailing re-read confirmation; enforce is operator-only in user-config.json), postCloseTrackEnabled (true|false — post-close pool price capture, never trades), postCloseTrackHours (1–24), firstEntryProbationMode (off|shadow|enforce), firstEntryProbationPct, firstEntryProbationMin (outOfRangeWaitMinutesAbove/Below accept literal null = disable OOR auto-close for that direction; 0 also disables)
Risk: maxPositions, maxDeployAmount
Schedule: managementIntervalMin, screeningIntervalMin, healthCheckIntervalMin
Models: managementModel, screeningModel, generalModel, temperature, maxTokens, maxSteps
Strategy: strategy, binsBelow, minBinsBelow, maxBinsBelow, defaultBinsBelow, dynamicVolatilityThreshold, targetDownsidePct
Hive/API: agentId, hiveMindPullMode, publicApiKey, agentMeridianApiUrl

Reason is optional but helpful — logged as a lesson when provided.`,
      parameters: {
        type: "object",
        properties: {
          changes: {
            type: "object",
            description: "Key-value pairs of settings to update. e.g. { \"takeProfitPct\": 8 }"
          },
          reason: {
            type: "string",
            description: "Why you are making this change — what you observed that justified it"
          }
        },
        required: ["changes"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "self_update",
      description: `Pull the latest code from git and restart the agent.
Use when the user says "update", "pull latest", "update yourself", etc.
Responds with what changed before restarting in 3 seconds.`,
      parameters: { type: "object", properties: {} }
    }
  },

  {
    type: "function",
    function: {
      name: "get_recent_decisions",
      description: `Get the recent structured decision log for deployments, closes, skips, and no-deploy outcomes. Repeated skips are one entry with a count.
Use this when the user asks explanatory questions like:
- why did you deploy that position?
- why did you close that pool?
- why didn't you deploy anything?

This is the preferred tool for answering "why did you..." questions because it returns the agent's recorded reasoning without requiring unrelated live trading actions.`,
      parameters: {
        type: "object",
        properties: {
          limit: {
            type: "number",
            description: "How many recent decisions to return. Default 6."
          }
        }
      }
    }
  },

  // ═══════════════════════════════════════════
  //  SMART WALLET TOOLS
  // ═══════════════════════════════════════════
  {
    type: "function",
    function: {
      name: "add_smart_wallet",
      description: `Add a wallet to the smart wallet tracker.
Use when the user says "add smart wallet", "track this wallet", "add to smart wallets", etc.
- type "lp": wallet is tracked for LP positions (checked before deploying). Use for LPers/whales.
- type "holder": wallet is only checked for token holdings (never fetches positions). Use for KOLs/traders who don't LP.`,
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Label for this wallet (e.g. 'alpha-1', 'whale-sol')" },
          address: { type: "string", description: "Solana wallet address (base58)" },
          category: { type: "string", enum: ["alpha", "smart", "fast", "multi"], description: "Wallet category (default: alpha)" },
          type: { type: "string", enum: ["lp", "holder"], description: "lp = tracks LP positions, holder = tracks token holdings only (default: lp)" }
        },
        required: ["name", "address"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "remove_smart_wallet",
      description: "Remove a wallet from the smart wallet tracker.",
      parameters: {
        type: "object",
        properties: {
          address: { type: "string", description: "Wallet address to remove" }
        },
        required: ["address"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "list_smart_wallets",
      description: "List all currently tracked smart wallets.",
      parameters: { type: "object", properties: {} }
    }
  },

  {
    type: "function",
    function: {
      name: "check_smart_wallets_on_pool",
      description: `Check if any tracked smart wallets have an active position in a given pool.
Use this before deploying to gauge confidence — a tracked wallet in the pool is a strong signal. None present, or tracked_wallets = 0 (no wallet is tracked at all), says nothing about the pool: rely on fundamentals (fees, volume, organic score).`,
      parameters: {
        type: "object",
        properties: {
          pool_address: { type: "string", description: "Pool address to check" }
        },
        required: ["pool_address"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "get_token_info",
      description: `Get token data from Jupiter (organic score, holders, audit, price stats, mcap).
Use this to research a token before deploying or when the user asks about a token.
Accepts token name, symbol, or mint address as query.

Returns: organic score, holder count, mcap, liquidity, audit flags (mint/freeze disabled), 1h and 24h stats.`,
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Token name, symbol, or mint address" }
        },
        required: ["query"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "get_token_holders",
      description: `Get holder distribution for a token by mint address.
Fetches top 100 holders — use limit to control how many to display (default 20).
Each holder includes: address, amount, % of supply, SOL balance, tags (Pool/AMM/etc), and funding info (who funded this wallet, amount, slot).
is_pool=true means it's a liquidity pool address, not a real holder — filter these out when analyzing concentration.

Also returns global_fees_sol — total priority/jito tips paid by ALL traders on this token (NOT Meteora LP fees).
This is a key signal: low global_fees_sol means transactions are bundled or the token is a scam.
HARD GATE: if global_fees_sol is under config.screening.minTokenFeesSol, do NOT deploy.

NOTE: Requires mint address. If you only have a symbol/name, call get_token_info first to resolve the mint.`,
      parameters: {
        type: "object",
        properties: {
          mint: { type: "string", description: "Token mint address (base58). Use get_token_info first if you only have a symbol." },
          limit: { type: "number", description: "How many holders to return (default 20, max 100)" }
        },
        required: ["mint"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "get_token_narrative",
      description: `Get the narrative or story behind a token from Jupiter ChainInsight.
Returns a plain-text description of what the token is about — its origin, theme, community, and activity.
The service often has no story: narrative null / "${NO_STORY}" is missing data, not a bad sign.
Use during token evaluation to understand if there is a real catalyst driving attention and volume.

GOOD narrative signals (proceed with more confidence):
- Specific origin story: tied to a real-world event, viral moment, person, animal, place, or cultural reference
- Active community: mentions contests, donations, real-world actions, organized activities
- Trending catalyst: references something currently viral on X/CT (KOL call, news event, meme wave)
- Named entities: real identifiable subjects (a specific animal, person, project, game, etc.)

BAD narrative signals (caution or skip):
- Pure hype/financial language only: "next 100x", "to the moon", "fair launch gem" with no substance
- Completely generic: "community-driven token", "meme coin" with zero specific context
- Copy-paste of another token's narrative`,
      parameters: {
        type: "object",
        properties: {
          mint: { type: "string", description: "Token mint address (base58)" }
        },
        required: ["mint"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "search_pools",
      description: `Search for DLMM pools by token symbol, ticker, or contract address (CA).
Use this when the user asks to deploy into a specific token or pool by name/CA,
or when you want to find pools for a specific token outside of the normal screening flow.

Examples: "find pools for ROSIE", "search BONK pools", "look up pool for CA abc123..."

Returns pool address, name, bin_step, fee %, TVL, volume, and token mints.`,
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Token symbol, ticker name, or contract address to search for"
          },
          limit: {
            type: "number",
            description: "Max results to return (default 10)"
          }
        },
        required: ["query"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "get_top_lpers",
      description: `Get the top open LPers for a pool by address — quick read-only lookup.
Use this when the user asks "who are the top LPers in this pool?" or wants to
know how others are performing in a specific pool without saving lessons.

Same data as study_top_lpers. Read "source", "definition" and "missing" in the answer and
tell the user what "top" means there; a null figure is unknown, not zero. On "error" say which
source failed; do not guess. Cached 30 minutes.`,
      parameters: {
        type: "object",
        properties: {
          pool_address: {
            type: "string",
            description: "The pool address to look up top LPers for"
          },
          limit: {
            type: "number",
            description: "Number of top LPers to return. Default 5."
          }
        },
        required: ["pool_address"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "study_top_lpers",
      description: `Fetch and analyze top open LPers for a pool to learn from their behaviour.
Source: LPAgent when the operator has set a key, else the bot's own study (the pool's open
positions read from chain + the results of the 10 largest owners from Meteora's public API),
else the Agent Meridian relay. "source" names it, "definition" says what "top" means, "sample"
and "missing" say how far it reaches: only wallets with an open position are seen
(survivorship), and a null figure is unknown, not zero.

Use this before deploying into a new pool to:
- See if top performers are scalpers (< 1h holds) or long-term holders.
- Compare range width (in bins), position in or out of range, and results.
- See whether even the largest LPs are poorly placed or losing.

On "error" no source answered: say so, do not guess. Results are cached 30 minutes.`,
      parameters: {
        type: "object",
        properties: {
          pool_address: {
            type: "string",
            description: "Pool address to study top LPers for"
          },
          limit: {
            type: "number",
            description: "Number of top LPers to study. Default 4."
          }
        },
        required: ["pool_address"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "clear_lessons",
      description: `Remove lessons from memory. Use when the user asks to erase lessons, or when lessons contain bad data (e.g. bug-caused -100% PnL records).

Modes:
- keyword: remove all lessons whose text contains the keyword (e.g. "-100%", "FAILED", "WhiteHouse")
- all: wipe every lesson
- performance: wipe all closed position performance records (the raw data lessons are derived from)`,
      parameters: {
        type: "object",
        properties: {
          mode: {
            type: "string",
            enum: ["keyword", "all", "performance"],
            description: "What to clear"
          },
          keyword: {
            type: "string",
            description: "Required when mode=keyword. Case-insensitive substring match against lesson text."
          }
        },
        required: ["mode"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "set_position_note",
      description: `Save a persistent instruction for a position that ALL future management cycles will respect.
Use this immediately whenever the user gives a specific instruction about a position:
- "hold until 5% profit"
- "don't close before fees hit $10"
- "close if it goes out of range"
- "hold for at least 2 hours"

The instruction is stored in state.json and injected into every management cycle prompt.
Pass null or empty string to clear an existing instruction.`,
      parameters: {
        type: "object",
        properties: {
          position_address: {
            type: "string",
            description: "The position address to attach the instruction to"
          },
          instruction: {
            type: "string",
            description: "The instruction to persist (e.g. 'hold until PnL >= 5%'). Pass empty string to clear."
          }
        },
        required: ["position_address", "instruction"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "add_lesson",
      description: `Save a lesson to the agent's permanent memory.
Use after studying top LPers or observing a pattern worth remembering.
Lessons are injected into the system prompt on every future cycle.
Write concrete, actionable rules — not vague observations.

Use 'role' to target a specific agent type so it only appears in the right context.
Use 'pinned: true' for critical rules that must always be present regardless of memory cap.

Examples:
- rule: "PREFER: pools where top LPers hold < 30 min", tags: ["scalping"], role: "SCREENER"
- rule: "AVOID: closing when OOR < 30min — price often recovers", tags: ["oor"], role: "MANAGER", pinned: true`,
      parameters: {
        type: "object",
        properties: {
          rule: {
            type: "string",
            description: "The lesson rule — specific and actionable"
          },
          tags: {
            type: "array",
            items: { type: "string" },
            description: "Tags e.g. ['narrative', 'screening', 'oor', 'fees', 'management']"
          },
          role: {
            type: "string",
            enum: ["SCREENER", "MANAGER", "GENERAL"],
            description: "Which agent role this lesson applies to. Omit for all roles."
          },
          pinned: {
            type: "boolean",
            description: "Pin this lesson so it's always injected regardless of memory cap. Use for critical rules."
          }
        },
        required: ["rule"]
      }
    }
  },

  // ─── Strategy Library ──────────────────────────────────────────

  {
    type: "function",
    function: {
      name: "add_strategy",
      description: `Save a new LP strategy to the strategy library.
Use when the user pastes a tweet or description of a strategy.
Parse the text and extract structured criteria, then call this tool to store it.
The strategy will be available for selection before future deployments.`,
      parameters: {
        type: "object",
        properties: {
          id:           { type: "string", description: "Short slug e.g. 'overnight_classic_bid_ask', 'panda_strat'" },
          name:         { type: "string", description: "Human-readable name" },
          author:       { type: "string", description: "Strategy author/creator" },
          lp_strategy:  { type: "string", enum: ["bid_ask", "spot", "curve"], description: "LP strategy type" },
          token_criteria: {
            type: "object",
            description: "Token selection criteria",
            properties: {
              min_mcap:      { type: "number", description: "Minimum market cap in USD" },
              min_age_days:  { type: "number", description: "Minimum token age in days" },
              requires_kol:  { type: "boolean", description: "Requires KOL presence" },
              notes:         { type: "string", description: "Additional token selection notes" }
            }
          },
          entry: {
            type: "object",
            description: "Entry conditions",
            properties: {
              condition:                    { type: "string", description: "Entry condition description" },
              price_change_threshold_pct:   { type: "number", description: "Price change % that triggers entry (e.g. -30 for -30% from ATH)" },
              single_side:                  { type: "string", description: "sol or token" }
            }
          },
          range: {
            type: "object",
            description: "Bin range configuration",
            properties: {
              type:           { type: "string", enum: ["tight", "default", "wide", "panda"], description: "Range type (tight 10-30%, default 40-57%, wide 60%+, panda 85-90%)" },
              bins_below_pct: { type: "number", description: "How far below entry price the range covers (%)" },
              notes:          { type: "string" }
            }
          },
          exit: {
            type: "object",
            properties: {
              take_profit_pct: { type: "number", description: "Take profit threshold %" },
              notes:           { type: "string" }
            }
          },
          best_for: { type: "string", description: "Short description of ideal market conditions for this strategy" },
          raw:      { type: "string", description: "Original tweet or text the strategy was parsed from" }
        },
        required: ["id", "name"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "list_strategies",
      description: "List all saved strategies in the library with a summary of each. Shows which one is currently active.",
      parameters: { type: "object", properties: {} }
    }
  },

  {
    type: "function",
    function: {
      name: "get_strategy",
      description: "Get full details of a specific strategy including all criteria, range settings, and original raw text.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Strategy ID from list_strategies" }
        },
        required: ["id"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "set_active_strategy",
      description: `Set which strategy to use for the next screening/deployment cycle.
The active strategy's token criteria, entry conditions, range, and exit rules will be applied.
Call list_strategies first to see available options.`,
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Strategy ID to activate" }
        },
        required: ["id"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "remove_strategy",
      description: "Remove a strategy from the library.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Strategy ID to remove" }
        },
        required: ["id"]
      }
    }
  },

  // ─── Lesson Management ─────────────────────────────────────────

  {
    type: "function",
    function: {
      name: "list_lessons",
      description: `Browse saved lessons with optional filters.
Use to find a lesson ID before pinning/unpinning, or to audit what the agent currently knows.`,
      parameters: {
        type: "object",
        properties: {
          role:   { type: "string", enum: ["SCREENER", "MANAGER", "GENERAL"], description: "Filter by role" },
          pinned: { type: "boolean", description: "Filter to only pinned (true) or unpinned (false) lessons" },
          tag:    { type: "string", description: "Filter by a specific tag" },
          limit:  { type: "number", description: "Max lessons to return (default 30)" }
        }
      }
    }
  },

  {
    type: "function",
    function: {
      name: "pin_lesson",
      description: `Pin a lesson by ID so it's always injected into the prompt regardless of memory cap.
Use for critical rules that must never be forgotten — e.g. narrative criteria, hard risk rules.
Call list_lessons first to find the lesson ID.`,
      parameters: {
        type: "object",
        properties: {
          id: { type: "number", description: "Lesson ID (from list_lessons)" }
        },
        required: ["id"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "unpin_lesson",
      description: "Unpin a previously pinned lesson. It will re-enter the normal rotation.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "number", description: "Lesson ID to unpin" }
        },
        required: ["id"]
      }
    }
  },

  // ─── Performance History ────────────────────────────────────────

  {
    type: "function",
    function: {
      name: "get_performance_history",
      description: `Retrieve closed position records filtered by time window.
Use when the user asks about recent performance, last 24h positions, how you've been doing, P&L history, etc.
Returns individual closed positions with PnL (pnl_sol in SOL, pnl_usd_true in dollars, pnl_pct), fees, strategy, hold time, and close reason.`,
      parameters: {
        type: "object",
        properties: {
          hours: {
            type: "number",
            description: "How many hours back to look (default 24). Use 168 for last 7 days."
          },
          limit: {
            type: "number",
            description: "Max records to return (default 50)"
          }
        }
      }
    }
  },

  // ─── Pool Memory ────────────────────────────────────────────────

  {
    type: "function",
    function: {
      name: "get_pool_memory",
      description: `Check your deploy history for a pool BEFORE deploying.
Returns the past closes, PnL, win rates in percent (with the number of closes), and any notes you've added.

Call this tool before deploying to any pool — you may have been here before and it didn't work.
Also useful during screening to skip pools with a bad track record.`,
      parameters: {
        type: "object",
        properties: {
          pool_address: {
            type: "string",
            description: "The pool address to look up"
          }
        },
        required: ["pool_address"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "add_pool_note",
      description: `Annotate a pool with a freeform note that persists across sessions.
Use when you observe something worth remembering about a specific pool:
- "volume dried up after 2h — avoid during off-hours"
- "consistently good during Asian session"
- "rugged base token — monitor closely"`,
      parameters: {
        type: "object",
        properties: {
          pool_address: {
            type: "string",
            description: "Pool address to annotate"
          },
          note: {
            type: "string",
            description: "The note to save"
          }
        },
        required: ["pool_address", "note"]
      }
    }
  },

  // ─── Token Blacklist ────────────────────────────────────────────

  {
    type: "function",
    function: {
      name: "add_to_blacklist",
      description: `Permanently blacklist a base token mint so it's never deployed into again.
Use when a token rugs, shows wash trading, or is otherwise unsafe.
Blacklisted tokens are filtered BEFORE the LLM even sees pool candidates.`,
      parameters: {
        type: "object",
        properties: {
          mint: {
            type: "string",
            description: "The base token mint address to blacklist"
          },
          symbol: {
            type: "string",
            description: "Token symbol (for readability)"
          },
          reason: {
            type: "string",
            description: "Why this token is being blacklisted"
          }
        },
        required: ["mint", "reason"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "remove_from_blacklist",
      description: "Remove a token mint from the blacklist (e.g. if it was added by mistake).",
      parameters: {
        type: "object",
        properties: {
          mint: {
            type: "string",
            description: "The mint address to remove from the blacklist"
          }
        },
        required: ["mint"]
      }
    }
  },

  {
    type: "function",
    function: {
      name: "list_blacklist",
      description: "List all blacklisted token mints with their reasons and timestamps.",
      parameters: {
        type: "object",
        properties: {}
      }
    }
  },
  {
    type: "function",
    function: {
      name: "block_deployer",
      description: "Block a deployer wallet address. Any token deployed by this wallet will be hard-filtered from screening before the LLM ever sees it.",
      parameters: {
        type: "object",
        properties: {
          wallet:  { type: "string", description: "Deployer wallet address (base58)" },
          label:   { type: "string", description: "Human-readable label (e.g. 'known rugger')" },
          reason:  { type: "string", description: "Why this deployer is being blocked" },
        },
        required: ["wallet"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "unblock_deployer",
      description: "Remove a deployer wallet from the blocklist.",
      parameters: {
        type: "object",
        properties: {
          wallet: { type: "string", description: "Deployer wallet address to unblock" },
        },
        required: ["wallet"]
      }
    }
  },
  {
    type: "function",
    function: {
      name: "list_blocked_deployers",
      description: "List all blocked deployer wallets.",
      parameters: {
        type: "object",
        properties: {}
      }
    }
  },
];

// The range of a run-up entry (runup-entry.js) is a field of deploy_position only while the model may name
// it: runupEntryMode=enforce and runupEntryRangeMode=llm, read per request. Otherwise the schema has no such
// field, so tool-args.js drops one a model passes anyway.
{
  const params = tools.find((t) => t.function.name === "deploy_position").function.parameters;
  const base = params.properties;
  const side = ([lo, hi], what) => ({ type: "integer", description: `Only for a candidate with a runup_entry line, ignored on every other deploy. ${what} (${lo}-${hi}; at most ${RUNUP_BOUNDS.maxTotal} bins with both sides and the active one). Leave it out to use the default in that line. bins_above stays 0.` });
  Object.defineProperty(params, "properties", {
    enumerable: true,
    get: () => (runupRangeOffered(runupEntryConfig(config.screening, config.management)) ? {
      ...base,
      runup_bins_below: side(RUNUP_BOUNDS.below, "SOL bins under the price"),
      runup_bins_above: side(RUNUP_BOUNDS.above, "Bins above the price, filled with the token bought for this deploy"),
    } : base),
  });
}
