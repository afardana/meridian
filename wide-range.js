/**
 * Ranges wider than one standard position account (2026-12-28). Pure apart from the RPC reads of the
 * builders; no config import. Used by config.js / executor.js (bounds), tools/dlmm.js (deploy, close,
 * exit gas), straddle-range.js (caps) and scripts/research/wide-range-probe.mjs, which measures
 * every number below again — a different result there means changing WIDE_RANGE, nothing else.
 *
 * Program facts (IDL constants in @meteora-ag/dlmm 1.9.14, dist/index.mjs l. 9957 / 10030 / 10081):
 * a position account holds up to 1,400 bins; it is created with at most 70 and one instruction may
 * grow it by at most 91 (error 6086 ReallocExceedMaxLengthPerInstruction beyond that).
 *
 * Measured with simulateTransaction on mainnet, 2026-12-28 (bin step 80 and 100, five pools):
 *  - DEPLOY in ONE transaction: initialize_position(70) + increase_position_length2 × k + the same
 *    add_liquidity_by_strategy2 the ≤ 70 path sends. 70 bins 260k CU, 161 510k, 200 620k, 250 743k,
 *    ≤ 1,141 of 1,232 bytes. 256 bins pass, 257 fail for every shape and pool ("memory allocation
 *    failed": the program's heap), so the limit is not compute and a bigger CU budget does not help.
 *  - CLOSE: the SDK cuts it into 70-bin transactions sent one after another (≈ 350k CU each). One
 *    remove_liquidity_by_range2 + claim_fee2 + close over the whole width passes up to 231 bins at
 *    1.01M CU (≈ 4.4k per bin); 336 bins exceed 1.4M.
 *  - STRADDLE (rebalance_liquidity withdraws and deposits in one instruction): 30k + 4.15k per bin
 *    withdrawn + 3.2k per bin deposited is the cheap end; the same widths cost up to 25 % more in
 *    other pools (157 → 150 bins 1.38M, 152 → 150 1.35M, 154 → 150 1.25M, 152 → 120 1.25M). A side
 *    with nothing to deposit is cheaper: both sides cost up to 1.29 × one side on the same account.
 *    So the width alone does not decide: straddleUnitsCheck measures before anything is sent.
 */
export const WIDE_RANGE = Object.freeze({
  accountBins: 70,          // DEFAULT_BIN_PER_POSITION: what initialize_position creates at most
  resizeBinsPerIx: 91,      // MAX_RESIZE_LENGTH
  deployMaxTotal: 250,      // one atomic transaction; the program's heap ends at 256
  straddleMaxTotal: 120,    // 150 ↔ 150 bins costs up to 1.35M of 1.4M; 120 ↔ 120 ≤ 1.14M (model)
  straddleMaxUnits: 1_200_000,  // refuse a straddle whose stage A or estimated stage C needs more
  straddleCheckAboveBins: 90,   // no check when account and target are this narrow (≤ 100 bins: ≤ 0.9M)
  straddleBothSidesFactor: 1.3, // stage C deposits two sides; stage A often only SOL (measured ≤ 1.29)
  straddleModelMargin: 1.25,    // on the model above when a simulation is not available
  straddleCheckMs: 4000,
  straddleRecheckMs: 2000,      // one more try when the first gave no figure
  straddleDeferrals: 3,         // harvests put off in a row while the check cannot run; then the model decides
  straddleAccountMax: 161,  // widest ACCOUNT the in-place straddle takes (accountBins + resizeBinsPerIx)
  closeBinsPerTx: 70,       // SDK chunk of removeLiquidity
  closeOneTxMaxTotal: 250,  // and only when its own simulation stays under closeOneTxMaxUnits
  closeOneTxMaxUnits: 1_250_000,
  closeOneTxCheckMs: 3000,  // blockhash + simulation of the merged close; slower → the SDK's transactions
  maxUnits: 1_400_000,      // per transaction (runtime)
  accountBytes: 8120,       // 8 + POSITION_MIN_SIZE
  bytesPerBin: 112,         // POSITION_BIN_DATA_SIZE
  rentLamportsPerByte: 2575, // measured: 70 bins ◎0.0212, 250 ◎0.0732; refunded when the account closes
});

/**
 * `wideRangeMaxBins` (operator key): the most bins a deploy may span, the active bin included.
 * Absent, junk or ≤ 70 → 70, i.e. exactly the one-account limit; above deployMaxTotal → that.
 */
export function wideRangeMaxTotal(raw) {
  const v = raw == null || raw === "" || typeof raw === "boolean" ? NaN : Number(raw);
  if (!Number.isFinite(v)) return WIDE_RANGE.accountBins;
  return Math.min(WIDE_RANGE.deployMaxTotal, Math.max(WIDE_RANGE.accountBins, Math.floor(v)));
}

/** Rent (SOL) of a position account of `bins` bins; comes back when the position closes. */
export function positionRentSol(bins) {
  const extra = Math.max(0, Math.ceil(Number(bins) || 0) - WIDE_RANGE.accountBins);
  return ((WIDE_RANGE.accountBytes + extra * WIDE_RANGE.bytesPerBin + 128) * WIDE_RANGE.rentLamportsPerByte) / 1e9;
}

/** Transactions the SDK's removeLiquidity sends for a position of `bins` bins (unknown → 1). */
export function closeTxCount(bins) {
  const n = Number(bins);
  return n > 0 ? Math.ceil(n / WIDE_RANGE.closeBinsPerTx) : 1;
}

/**
 * Whether an account of this width is considered for an in-place re-centre at all. Up to here
 * straddleUnitsCheck decides per pool; six accounts of 192–233 bins (2026-12-28) needed 1.01M to
 * 1.37M units for stage A on three and more than 1.4M on the other three.
 */
export const canRecentreInPlace = (bins) => !(Number(bins) > WIDE_RANGE.straddleAccountMax);

const within = (promise, ms, what) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms); })])
    .finally(() => clearTimeout(timer));
};

/** Upper end of what a rebalance_liquidity over these widths needs, from the measurements above. */
export const rebalanceUnitsModel = (withdrawBins, depositBins) =>
  Math.round((30_000 + 4150 * withdrawBins + 3200 * depositBins) * WIDE_RANGE.straddleModelMargin);

/**
 * Compute check of an in-place straddle, before anything is sent. Stage A is simulated on chain as it
 * would be sent. Stage C cannot be (its token is not bought yet). It withdraws and deposits the target
 * width, both sides, so it is the LOWER of
 *   - stage A × straddleBothSidesFactor (× 1 when stage A deposits both sides) + the bins grown, and
 *   - the model for target ↔ target, raised by as much as stage A exceeded its own model.
 * The second covers an account that shrinks (stage A withdraws bins stage C never sees). Without a
 * figure for stage A both stages are the model: within the pools the model covers, that is never
 * less than the simulated path gives.
 * Unless the account shrinks, stage A × the factor (+ the bins grown) must also stay inside the
 * transaction's own maximum: in a dear pool the model can be too low for stage C.
 * `resp` = the SDK's stage-A simulation. → { ok, stageA, stageC, source, unavailable, why }. Never throws.
 */
export async function straddleUnitsCheck({ web3, BN, connection, pool, resp, user, fromBins, toBins, timeouts = [WIDE_RANGE.straddleCheckMs, WIDE_RANGE.straddleRecheckMs] }) {
  const W = WIDE_RANGE;
  if (!(Math.max(fromBins, toBins) > W.straddleCheckAboveBins)) return { ok: true, skipped: true };
  const modelA = rebalanceUnitsModel(fromBins, toBins), modelC = rebalanceUnitsModel(toBins, toBins);
  let stageA = null, note = "";
  for (const timeoutMs of timeouts) {
   try {
    stageA = await within((async () => {
      const { initBinArrayInstructions, rebalancePositionInstruction } = await pool.rebalancePosition(resp, new BN(3), user, 100);
      const budget = web3.ComputeBudgetProgram;
      const ixs = [budget.setComputeUnitLimit({ units: W.maxUnits }), ...[...initBinArrayInstructions, ...rebalancePositionInstruction].filter((ix) => !ix.programId.equals(budget.programId))];
      const { blockhash } = await connection.getLatestBlockhash("confirmed");
      const message = new web3.TransactionMessage({ payerKey: user, recentBlockhash: blockhash, instructions: ixs }).compileToLegacyMessage();
      const { value } = await connection.simulateTransaction(new web3.VersionedTransaction(message), { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" });
      const units = Number(value.unitsConsumed);
      if (value.err && !(units >= W.maxUnits * 0.95)) throw new Error(`simulation: ${JSON.stringify(value.err).slice(0, 100)}`);
      if (!(units > 0)) throw new Error("simulation without compute units");
      return units;
    })(), timeoutMs, "the simulation");
    break;
   } catch (e) {
    note = ` (${String(e?.message || e).replace(/https?:\/\/\S+/g, "<url>").slice(0, 140)})`;
   }
  }
  const unavailable = stageA == null;
  const source = unavailable ? "model" : "simulated";
  if (unavailable) stageA = modelA; else note = "";
  const s = resp?.simulationResult ?? {};
  const has = (v) => Number(v?.toString?.() ?? 0) > 0;
  const bothSides = has(s.amountXDeposited) && has(s.amountYDeposited);
  const fromA = Math.round(stageA * (bothSides ? 1 : W.straddleBothSidesFactor) + Math.max(0, toBins - fromBins) * 4150 * W.straddleModelMargin);
  const stageC = unavailable ? modelC : Math.round(Math.min(fromA, modelC * Math.max(1, stageA / modelA)));
  const need = Math.max(stageA, stageC);
  const worst = toBins < fromBins ? 0 : fromA;
  const text = `stage A ${Math.round(stageA / 1000)}k, stage C ≈ ${Math.round(stageC / 1000)}k compute units for ${fromBins} → ${toBins} bins, ${source}${note}${worst > W.maxUnits ? `; at worst ${Math.round(worst / 1000)}k of ${W.maxUnits / 1000}k` : ""}`;
  return { ok: need <= W.straddleMaxUnits && worst <= W.maxUnits, stageA, stageC, source, unavailable, why: `${text}; limit ${W.straddleMaxUnits / 1000}k` };
}

/** Upper bin ids of the increase_position_length2 steps from the first 70 bins to `maxBinId`. */
export function resizeSteps(minBinId, maxBinId) {
  const out = [];
  for (let end = minBinId + WIDE_RANGE.accountBins - 1; end < maxBinId;) {
    end = Math.min(end + WIDE_RANGE.resizeBinsPerIx, maxBinId);
    out.push(end);
  }
  return out;
}

/**
 * Instructions of a deploy over any width, in the order of the SDK's
 * initializePositionAndAddLiquidityByStrategy (l. 18736): that method creates the account at the full
 * width, which the program refuses above 70, so the account is created at 70 and grown first. The
 * deposit itself is the SDK's instruction, with the same activeId and bin tolerance; everything is
 * one transaction, so the deposit lands as a whole or nothing exists afterwards.
 * `sdk` = the @meteora-ag/dlmm module, `web3` = @solana/web3.js.
 */
export async function buildWideDeployInstructions({ sdk, BN, web3, pool, position, user, totalXAmount, totalYAmount, minBinId, maxBinId, strategyType, slippage }) {
  const methods = pool.program.methods;
  const programId = pool.program.programId;
  const conn = pool.program.provider.connection;
  const lb = pool.lbPair;
  const SOL = "So11111111111111111111111111111111111111112";
  const ixs = [
    await methods.initializePosition(minBinId, Math.min(maxBinId - minBinId + 1, WIDE_RANGE.accountBins))
      .accountsPartial({ payer: user, position, lbPair: pool.pubkey, owner: user, rent: web3.SYSVAR_RENT_PUBKEY }).instruction(),
  ];
  for (const end of resizeSteps(minBinId, maxBinId)) {
    ixs.push(await methods.increasePositionLength2(end).accountsPartial({ lbPair: pool.pubkey, position, funder: user, owner: user }).instruction());
  }
  const [x, y] = await Promise.all([
    sdk.getOrCreateATAInstruction(conn, pool.tokenX.publicKey, user, pool.tokenX.owner),
    sdk.getOrCreateATAInstruction(conn, pool.tokenY.publicKey, user, pool.tokenY.owner),
  ]);
  if (x.ix) ixs.push(x.ix);
  if (y.ix) ixs.push(y.ix);
  if (pool.tokenX.publicKey.toBase58() === SOL && !totalXAmount.isZero()) ixs.push(...sdk.wrapSOLInstruction(user, x.ataPubKey, BigInt(totalXAmount.toString())));
  if (pool.tokenY.publicKey.toBase58() === SOL && !totalYAmount.isZero()) ixs.push(...sdk.wrapSOLInstruction(user, y.ataPubKey, BigInt(totalYAmount.toString())));
  const lower = new BN(minBinId), upper = new BN(maxBinId);
  const overflow = [lower, upper].some((b) => sdk.isOverflowDefaultBinArrayBitmap(sdk.binIdToBinArrayIndex(b)));
  const { slices, accounts: hookAccounts } = pool.getPotentialToken2022IxDataAndAccounts(0);
  ixs.push(await methods.addLiquidityByStrategy2({
    amountX: totalXAmount,
    amountY: totalYAmount,
    activeId: lb.activeId,
    maxActiveBinSlippage: Math.ceil(slippage / (lb.binStep / 100)),
    strategyParameters: sdk.toStrategyParameters({ minBinId, maxBinId, strategyType }),
  }, { slices }).accountsPartial({
    position,
    lbPair: pool.pubkey,
    userTokenX: x.ataPubKey,
    userTokenY: y.ataPubKey,
    reserveX: lb.reserveX,
    reserveY: lb.reserveY,
    tokenXMint: lb.tokenXMint,
    tokenYMint: lb.tokenYMint,
    binArrayBitmapExtension: overflow ? sdk.deriveBinArrayBitmapExtension(pool.pubkey, programId)[0] : null,
    sender: user,
    tokenXProgram: pool.tokenX.owner,
    tokenYProgram: pool.tokenY.owner,
    memoProgram: sdk.MEMO_PROGRAM_ID,
  }).remainingAccounts(hookAccounts)
    .remainingAccounts(sdk.getBinArrayAccountMetasCoverage(lower, upper, pool.pubkey, programId))
    .instruction());
  if ([pool.tokenX, pool.tokenY].some((t) => t.publicKey.toBase58() === SOL)) {
    const unwrap = await sdk.unwrapSOLInstruction(user);
    if (unwrap) ixs.push(unwrap);
  }
  return ixs;
}

/** The transaction deployPosition signs and sends for a range over 70 bins. */
export async function buildWideDeployTransaction(params) {
  const { sdk, web3, pool, user } = params;
  const conn = pool.program.provider.connection;
  const ixs = await buildWideDeployInstructions(params);
  // As in the SDK: the simulated units + 10 %, or the 1.4M maximum when the simulation fails (the
  // send's own preflight then reports why).
  const cu = await sdk.getEstimatedComputeUnitIxWithBuffer(conn, ixs, user);
  const { blockhash, lastValidBlockHeight } = await conn.getLatestBlockhash("confirmed");
  return new web3.Transaction({ blockhash, lastValidBlockHeight, feePayer: user }).add(cu, ...ixs);
}

const CLOSE_RANGE_IXS = [["remove_liquidity_by_range2", 8], ["claim_fee2", 8], ["claim_reward2", 16]]; // name, offset of min_bin_id

/**
 * The SDK's close transactions of one position (70 bins each, same instructions, different bins) as
 * ONE instruction list over the whole width, or null when they do not have that shape. Every token
 * account, amount and the close itself stay the SDK's; only the bin range and its bin arrays change.
 */
export function mergeCloseInstructions({ sdk, BN, web3, pool, txs }) {
  if (!Array.isArray(txs) || txs.length < 2) return null;
  const programId = pool.program.programId;
  const budget = web3.ComputeBudgetProgram.programId;
  const lists = txs.map((t) => t.instructions.filter((ix) => !ix.programId.equals(budget)));
  const kinds = new Map(CLOSE_RANGE_IXS.map(([name, offset]) => [
    Buffer.from(sdk.IDL.instructions.find((i) => i.name === name).discriminator).toString("hex"), offset]));
  const headOf = (ix) => (ix.programId.equals(programId) ? Buffer.from(ix.data.subarray(0, 8)).toString("hex") : null);
  const first = lists[0];
  if (lists.some((l) => l.length !== first.length || l.some((ix, i) => !ix.programId.equals(first[i].programId) || headOf(ix) !== headOf(first[i])))) return null;
  const rangeOf = (ix, offset) => [Buffer.from(ix.data).readInt32LE(offset), Buffer.from(ix.data).readInt32LE(offset + 4)];
  const metas = (lo, hi) => sdk.getBinArrayAccountMetasCoverage(new BN(lo), new BN(hi), pool.pubkey, programId);
  let ranged = 0;
  const out = first.map((ix, i) => {
    const offset = kinds.get(headOf(ix));
    if (offset == null) return ix;
    ranged++;
    const ranges = lists.map((l) => rangeOf(l[i], offset));
    const lo = Math.min(...ranges.map((r) => r[0])), hi = Math.max(...ranges.map((r) => r[1]));
    const own = new Set(metas(...ranges[0]).map((m) => m.pubkey.toBase58()));
    const data = Buffer.from(ix.data);
    data.writeInt32LE(lo, offset);
    data.writeInt32LE(hi, offset + 4);
    return new web3.TransactionInstruction({ programId, data, keys: [...ix.keys.filter((k) => !own.has(k.pubkey.toBase58())), ...metas(lo, hi)] });
  });
  return ranged ? out : null;
}

/**
 * One close transaction instead of the SDK's chunks when it is proven to work right now: merged,
 * simulated, no error, and inside the compute bound. Anything else → { tx: null, why } and the caller
 * sends the chunks, in the same call. Its two reads share closeOneTxCheckMs. Never throws.
 */
export async function oneTxClose({ sdk, BN, web3, pool, txs, user, bins, connection, timeoutMs = WIDE_RANGE.closeOneTxCheckMs }) {
  try {
    if (!(bins <= WIDE_RANGE.closeOneTxMaxTotal)) return { tx: null, why: `${bins} bins, over ${WIDE_RANGE.closeOneTxMaxTotal}` };
    const ixs = mergeCloseInstructions({ sdk, BN, web3, pool, txs });
    if (!ixs) return { tx: null, why: "the chunks do not have the expected instructions" };
    const deadline = Date.now() + timeoutMs;
    const left = (promise, what) => within(promise, Math.max(1, deadline - Date.now()), what);
    const { blockhash, lastValidBlockHeight } = await left(connection.getLatestBlockhash("confirmed"), "the blockhash");
    const limit = (units) => web3.ComputeBudgetProgram.setComputeUnitLimit({ units });
    const message = new web3.TransactionMessage({ payerKey: user, recentBlockhash: blockhash, instructions: [limit(WIDE_RANGE.maxUnits), ...ixs] }).compileToLegacyMessage();
    const { value } = await left(connection.simulateTransaction(new web3.VersionedTransaction(message), { sigVerify: false, replaceRecentBlockhash: true, commitment: "confirmed" }), "the simulation");
    if (value.err) return { tx: null, why: `simulation: ${JSON.stringify(value.err).slice(0, 120)}` };
    const units = Number(value.unitsConsumed);
    if (!(units > 0 && units <= WIDE_RANGE.closeOneTxMaxUnits)) return { tx: null, why: `${value.unitsConsumed ?? "unknown"} compute units` };
    const tx = new web3.Transaction({ blockhash, lastValidBlockHeight, feePayer: user }).add(limit(Math.min(WIDE_RANGE.maxUnits, Math.ceil(units * 1.2))), ...ixs);
    return { tx, units, chunks: txs.length };
  } catch (e) {
    return { tx: null, why: String(e?.message || e).slice(0, 160) };
  }
}
