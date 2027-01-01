// venues/dlmm-pro/ops.js — which transactions are DLMM Pro (tick-based) position or limit-order
// operations. Leaf module, pure.
//
// The names (AddLiquidity, ClaimFee, ClosePosition …) are also logged by other programs, and a
// swap routed THROUGH a Pro pool invokes the Pro program too. So an operation counts only when
// the instruction is logged while the Pro program itself is the one executing.

export const DLMM_PRO_PROGRAM_ID = "dPro1D5wiqnGMH8vMDG23jh35btTHoWdyqXjqkqxe8n";

// Instruction names from the program's IDL (SDK 0.3.2); a prefix covers the variants
// (AddLiquidityByWeight, RemoveLiquidityByBps …).
const PRO_POSITION = /^Program log: Instruction: (OpenPosition|ExpandPosition|ClosePosition|RemovePosition|AddLiquidity|RemoveLiquidity|ClaimFee|ClaimReward)/;
const PRO_LIMIT_ORDER = /^Program log: Instruction: (OpenLimitOrder|CancelLimitOrder|CloseLimitOrder)/;
const INVOKE = /^Program ([1-9A-HJ-NP-Za-km-z]{32,44}) invoke \[(\d+)\]$/;
const RETURNED = /^Program [1-9A-HJ-NP-Za-km-z]{32,44} (success$|failed)/;

function proProgramRan(tx, ...names) {
  const stack = [];
  for (const line of tx?.meta?.logMessages || []) {
    if (typeof line !== "string") continue;
    const call = line.match(INVOKE);
    if (call) { stack.length = Number(call[2]) - 1; stack.push(call[1]); continue; }
    if (RETURNED.test(line)) { stack.pop(); continue; }
    if (stack.at(-1) === DLMM_PRO_PROGRAM_ID && names.some((n) => n.test(line))) return true;
  }
  return false;
}

export const isDlmmProPositionOperation = (tx) => proProgramRan(tx, PRO_POSITION);
export const isDlmmProLimitOrderOperation = (tx) => proProgramRan(tx, PRO_LIMIT_ORDER);
export const isDlmmProOperation = (tx) => proProgramRan(tx, PRO_POSITION, PRO_LIMIT_ORDER);
