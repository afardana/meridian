/**
 * Command-server token check (2026-11-30, dashboard API-key / Settings work, step 2; closes the
 * security audit's "the token compare uses !==, not constant time" item).
 *
 * Every /command/* handler that needs the token calls commandTokenMatches(sent, expected).
 * Both sides are hashed with SHA-256 first, so the comparison is over two equal-length buffers
 * (crypto.timingSafeEqual) and its time does not depend on where the strings differ or on the
 * length of what was sent. Equal SHA-256 ⇔ equal strings (collisions aside), so the accepted
 * set is exactly the old `sent === expected`.
 *
 * Fails closed: an empty / missing expected token never matches (the handlers answer 503 for
 * that case before calling this), a missing or non-string header never matches.
 *
 * Leaf module: node:crypto only.
 */
import { createHash, timingSafeEqual } from "node:crypto";

const digest = (s) => createHash("sha256").update(s, "utf8").digest();
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** true only when `sent` (the x-meridian-token header) equals the configured token. */
export function commandTokenMatches(sent, expected) {
  if (typeof expected !== "string" || expected === "") return false;
  if (typeof sent !== "string" || sent === "") return false;
  // UTF-8 encoding would turn lone surrogates into U+FFFD (two different ill-formed strings
  // could then hash alike). HTTP headers and process.env never carry them; refuse anyway.
  // (A regex on UTF-16 code units, so it also runs on Node 18, which lacks isWellFormed.)
  if (LONE_SURROGATE.test(sent) || LONE_SURROGATE.test(expected)) return false;
  return timingSafeEqual(digest(sent), digest(expected));
}
