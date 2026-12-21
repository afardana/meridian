// Management-cycle header: wallet total, not just the positions (plan 18, 2026-12-08).
import { test } from "node:test";
import assert from "node:assert/strict";
import { formatMgmtWalletHeader } from "../mgmt-header.js";
import { sanitizeTelegramHTML } from "../telegram.js";

// The operator's 2026-12-08 cycle: one Poppy-SOL position, ◎1.9920 + ◎0.0035 fees.
const AUM = {
  idle_sol: 1.4165,
  deployed_sol: 1.99,
  unclaimed_sol: 0.0034,
  rent_sol: 0.0812,
  recoverable_rent_sol: 0.0041,
  tokens_sol: 0,
  position_count: 1,
  total_sol: 3.4952,
};

test("header shows the wallet total with positions, idle, fees and rent split out", () => {
  const out = formatMgmtWalletHeader({
    positionsSol: 1.992,
    unclaimedSol: 0.0035,
    positionCount: 1,
    aum: AUM,
    solPriceUsd: 59.07,
    nextScreenText: "Immediate",
  });
  assert.equal(
    out,
    "💼 <b>◎3.4973</b> wallet ($206.59) · ⏱️ next screen <code>Immediate</code>\n" +
    "   ◎1.9920 in positions · ◎1.4165 idle · ◎0.0035 fees · ◎0.0853 rent",
  );
  assert.equal(sanitizeTelegramHTML(out), out, "already Telegram-safe");
});

test("no USD when the SOL price is unknown; tokens and open limit orders shown, orders outside the total", () => {
  const out = formatMgmtWalletHeader({
    positionsSol: 1,
    unclaimedSol: 0,
    positionCount: 1,
    aum: { ...AUM, unclaimed_sol: 0, rent_sol: 0, recoverable_rent_sol: 0, tokens_sol: 0.25 },
    orders: { sol: 0.5, count: 2 },
    solPriceUsd: 0,
  });
  assert.equal(
    out,
    "💼 <b>◎2.6665</b> wallet\n" +
    "   ◎1.0000 in positions · ◎1.4165 idle · ◎0.0000 fees · ◎0.2500 tokens\n" +
    "   📋 ◎0.5000 in 2 limit orders (not in the total)",
  );
  assert.ok(!out.includes("$"), "never a $ without a price");
});

test("a sample taken before a deploy/close is not added: positions only, idle pending", () => {
  const out = formatMgmtWalletHeader({
    positionsSol: 3.5,
    unclaimedSol: 0.01,
    positionCount: 2,
    aum: AUM, // saw 1 position
    solPriceUsd: 59.07,
    nextScreenText: "4m 10s",
  });
  assert.match(out, /^💼 <b>◎3\.5000<\/b> in positions \(\$206\.75\) · 💵 fees ◎0\.0100 · ⏱️ next screen <code>4m 10s<\/code>\n/);
  assert.match(out, /idle pending \(the wallet changed since the last read\)$/);
  assert.ok(!out.includes("wallet ("), "no wallet total from a mismatched sample");
});

test("no sample yet after a restart", () => {
  const out = formatMgmtWalletHeader({ positionsSol: 1.992, unclaimedSol: 0.0035, positionCount: 1, aum: null });
  assert.equal(out, "💼 <b>◎1.9920</b> in positions · 💵 fees ◎0.0035\n   idle pending (no wallet read yet)");
});

test("a sample without position_count is not used", () => {
  const { position_count, ...old } = AUM;
  const out = formatMgmtWalletHeader({ positionsSol: 1.992, unclaimedSol: 0.0035, positionCount: 1, aum: old });
  assert.match(out, /^💼 <b>◎1\.9920<\/b> in positions/);
});

test("a claim since the sample (fees moved into idle after the read) does not undercount the total", () => {
  // sample: fees ◎0.0400 unclaimed; this cycle: claimed, ◎0.0010 left — the sample's idle lacks the claim
  const out = formatMgmtWalletHeader({ positionsSol: 1.992, unclaimedSol: 0.001, positionCount: 1, aum: { ...AUM, unclaimed_sol: 0.04 } });
  assert.match(out, /idle pending \(the wallet changed since the last read\)$/);
  // fees that grew, or fell by less than the tolerance, keep the total
  assert.match(formatMgmtWalletHeader({ positionsSol: 1.992, unclaimedSol: 0.0035, positionCount: 1, aum: { ...AUM, unclaimed_sol: 0.0038 } }), /wallet/);
});
