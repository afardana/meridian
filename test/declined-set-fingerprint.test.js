// The declined-set fingerprint compares pool addresses, not the number of candidates
// (fix 2026-12-01; from commit 2c81df0 it stringified candidate objects). Offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

const { candidateFingerprint, declinedSetDecision, screeningSkipDecision } = await import("../screening-skip.js");

const MIN = 60_000;
const now = Date.parse("2026-12-01T05:00:00Z");
const c = (addr, extra = {}) => ({ pool: { pool: addr, mcap: 1_000_000, holders: 2000, fee_active_tvl_ratio: 0.5, ...extra } });
const decide = (passing, last, marginMs = 0) => declinedSetDecision({ passing, last, cooldownMin: 30, now, marginMs });
// what the cycle stores after a decline (index.js: null is never stored)
const storeAfterDecline = (passing) => { const fp = declinedSetDecision({ passing, last: null, cooldownMin: 30, now }).fp; return fp ? { fp, at: now - 5 * MIN } : { fp: null, at: 0 }; };

test("(1) two different single-candidate sets do not suppress each other; the same set does", () => {
  const last = storeAfterDecline([c("PoolA")]);
  assert.equal(decide([c("PoolB")], last).skip, false);
  assert.equal(decide([c("PoolB")], last).matches, false);
  assert.equal(decide([c("PoolA")], last).skip, true);
  assert.equal(screeningSkipDecision({ passing: [c("PoolB")], lastDeclined: last, verdictCache: new Map(), cooldownMin: 30, verdictCacheEnabled: false, now }).kind, null);
  assert.equal(screeningSkipDecision({ passing: [c("PoolA")], lastDeclined: last, verdictCache: new Map(), cooldownMin: 30, verdictCacheEnabled: false, now }).kind, "declined_set");
});

test("(2) the same pools in another order give the same fingerprint", () => {
  assert.equal(candidateFingerprint([c("PoolB"), c("PoolA"), c("PoolC")]), candidateFingerprint([c("PoolC"), c("PoolA"), c("PoolB")]));
  assert.equal(candidateFingerprint([c("PoolB"), c("PoolA")]), "PoolA,PoolB");
  assert.equal(decide([c("PoolB"), c("PoolA")], storeAfterDecline([c("PoolA"), c("PoolB")])).skip, true);
});

test("(3) same count, one pool different: not suppressed", () => {
  const last = storeAfterDecline([c("PoolA"), c("PoolB"), c("PoolC")]);
  assert.equal(decide([c("PoolA"), c("PoolB"), c("PoolD")], last).skip, false);
  assert.equal(decide([c("PoolA"), c("PoolB")], last).skip, false);
  assert.equal(decide([c("PoolA"), c("PoolB"), c("PoolC"), c("PoolD")], last).skip, false);
});

test("(4) a candidate without an address makes the fingerprint null: never suppressed, nothing stored", () => {
  for (const bad of [undefined, null, "", "   ", 42, {}, ["PoolA"]]) {
    const set = [c("PoolA"), { pool: { pool: bad } }];
    assert.equal(candidateFingerprint(set), null, String(bad));
  }
  assert.equal(candidateFingerprint([{}]), null);
  assert.equal(candidateFingerprint([{ pool: null }]), null);
  assert.equal(candidateFingerprint([]), null);
  assert.equal(candidateFingerprint(undefined), null);
  const withUnknown = [c("PoolA"), { pool: {} }];
  assert.deepEqual(storeAfterDecline(withUnknown), { fp: null, at: 0 });
  // even against an identical stored "null" fingerprint the set is re-asked
  const d = decide(withUnknown, { fp: null, at: now - MIN });
  assert.equal(d.skip, false);
  assert.equal(d.matches, false);
  assert.equal(decide(withUnknown, { fp: "PoolA", at: now - MIN }).skip, false);
  // the stored value is guarded — since efficiency Q1 (2026-12-01) it is computed by
  // screening-poller.js screeningOutcomeBookkeeping and index.js stores what that returns
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  const sp = fs.readFileSync(new URL("../screening-poller.js", import.meta.url), "utf8");
  assert.match(sp, /declined = candidateFp \? \{ fp: candidateFp, at: now\(\) \} : \{ fp: null, at: 0 \};/);
  assert.match(idx, /if \(outcome\.declined !== "keep"\) _lastDeclinedCandidates = outcome\.declined;/);
});

test("(5) a fingerprint stored by the pre-fix code can never match an address fingerprint", () => {
  const legacy = "[object Object],[object Object]";
  for (const set of [[c("PoolA"), c("PoolB")], [c("PoolC"), c("PoolD")]]) {
    const d = decide(set, { fp: legacy, at: now - MIN });
    assert.equal(d.skip, false);
    assert.equal(d.matches, false);
    assert.notEqual(d.fp, legacy);
  }
});

test("the stored value and both checks use the one function (early, late, stored)", () => {
  const idx = fs.readFileSync(new URL("../index.js", import.meta.url), "utf8");
  assert.doesNotMatch(idx, /\.map\(\(p\) => p\.pool\)\.sort\(\)/);
  assert.match(idx, /const candidateFp = declinedLate\.fp;/);
  const skip = fs.readFileSync(new URL("../screening-skip.js", import.meta.url), "utf8");
  assert.equal((skip.match(/= candidateFingerprint\(passing\)/g) || []).length, 1); // only declinedSetDecision computes it
});
