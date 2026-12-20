// Data loading for analysis B (read-only; streams the gz files).
import fs from "node:fs";
import zlib from "node:zlib";
import readline from "node:readline";

export const D = "/private/tmp/claude-501/-Users-Angga-Repos-meridian/761265a4-8137-446b-83fe-2f68da13e683/scratchpad/exitreview/data/";

export async function* gzLines(file) {
  const rl = readline.createInterface({ input: fs.createReadStream(D + file).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  for await (const l of rl) if (l) yield l;
}

export function loadPerf() {
  const d = JSON.parse(fs.readFileSync(D + "perf.json", "utf8"));
  return Array.isArray(d) ? d : d.performance;
}

export async function loadPositions() {
  const out = new Map();
  for await (const l of gzLines("positions.jsonl.gz")) {
    let r = null;
    try { r = JSON.parse(l); } catch { try { r = JSON.parse(l.replace(/\\\\"/g, '\\"')); } catch { r = null; } }
    if (!r) continue;
    if (typeof r.data === "string") { try { r.data = JSON.parse(r.data); } catch { r.data = {}; } }
    out.set(r.position_address, r);
  }
  return out;
}

/** Poller ticks: Map position -> {t: Float64Array(ms), a: Int32Array|NaN, p: Float64Array} (time ordered). */
export async function loadPollerTicks(wanted /* Set or null */) {
  const tmp = new Map();
  for await (const l of gzLines("ticks_poller.csv.gz")) {
    const i1 = l.indexOf(","); const pos = l.slice(0, i1);
    if (wanted && !wanted.has(pos)) continue;
    const rest = l.slice(i1 + 1).split(",");
    const t = Math.round(Number(rest[0]) * 1000);
    const a = rest[1] === "" ? NaN : Number(rest[1]);
    const p = rest[2] === "" || rest[2] == null ? NaN : Number(rest[2]);
    let e = tmp.get(pos); if (!e) { e = { t: [], a: [], p: [] }; tmp.set(pos, e); }
    e.t.push(t); e.a.push(a); e.p.push(p);
  }
  const out = new Map();
  for (const [k, e] of tmp) {
    const idx = e.t.map((_, i) => i).sort((x, y) => e.t[x] - e.t[y]);
    out.set(k, { t: Float64Array.from(idx.map((i) => e.t[i])), a: Float64Array.from(idx.map((i) => e.a[i])), p: Float64Array.from(idx.map((i) => e.p[i])) });
  }
  return out;
}

export async function loadSocketTicks() {
  const m = new Map();
  for await (const l of gzLines("ticks_socket.csv.gz")) {
    const [pool, ts, a] = l.split(",");
    let e = m.get(pool); if (!e) { e = []; m.set(pool, e); }
    e.push({ t: Math.round(Number(ts) * 1000), a: Number(a) });
  }
  for (const e of m.values()) e.sort((x, y) => x.t - y.t);
  return m;
}

/** Range snapshots per position from the pool snapshot archive + live pool memory. */
export async function loadRangeSnapshots() {
  const m = new Map();
  const add = (it) => {
    if (!it || !it.position || it.lower_bin == null || it.upper_bin == null) return;
    const t = Date.parse(it.ts || it.item_ts);
    if (!Number.isFinite(t)) return;
    let e = m.get(it.position); if (!e) { e = []; m.set(it.position, e); }
    e.push({ t, lo: Number(it.lower_bin), hi: Number(it.upper_bin), pool_tvl: it.pool_tvl ?? null });
  };
  for await (const l of gzLines("pool_snapshots_archive.jsonl.gz")) {
    try { const r = JSON.parse(l); add({ ...r.item, item_ts: r.item_ts }); } catch {}
  }
  try {
    const pm = JSON.parse(zlib.gunzipSync(fs.readFileSync(D + "pool_memory.json.gz")).toString("utf8"));
    const pools = pm.pools || pm;
    for (const v of Object.values(pools)) {
      const snaps = v?.snapshots;
      if (Array.isArray(snaps)) for (const s of snaps) add(s);
      if (v?.snapshot_buckets && typeof v.snapshot_buckets === "object") for (const arr of Object.values(v.snapshot_buckets)) if (Array.isArray(arr)) for (const s of arr) add(s);
    }
  } catch (e) { console.error("pool_memory parse", e.message); }
  for (const [k, e] of m) {
    e.sort((x, y) => x.t - y.t);
    const ded = []; for (const x of e) if (!ded.length || ded[ded.length - 1].t !== x.t) ded.push(x);
    m.set(k, ded);
  }
  return m;
}
