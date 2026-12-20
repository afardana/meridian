/**
 * user-config.json writes (2026-11-30, dashboard Settings write path, step 4; operator D10).
 *
 * writeUserConfigAtomic(path, obj): temp file in the same directory (created exclusively, the
 * existing file's mode kept, 0600 for a new file), fsync, rename over the target, directory
 * fsync — so a crash mid-write leaves either the old or the new file, never a torn one. A
 * pre-placed symlink at the temp name is never followed (O_EXCL); the rename replaces a
 * symlink at the target rather than writing through it.
 *
 * backupUserConfig(path, dir, { keep }): a 0600 copy into `dir` (created 0700) before a change
 * from the dashboard; the newest `keep` backups are kept; a copy identical to the newest backup
 * is not written again; a failed write leaves no partial backup. Returns { path, reused }, or
 * null when there is no user-config.json yet (nothing to back up). Throws on any failure — the caller
 * then changes nothing.
 *
 * Leaf module: node built-ins only.
 */
import fs from "fs";
import path from "path";
import { randomBytes } from "node:crypto";

function writeFdAll(fd, text) {
  const buf = Buffer.from(text, "utf8");
  let off = 0;
  while (off < buf.length) off += fs.writeSync(fd, buf, off, buf.length - off);
}

function fsyncDir(dir) {
  try {
    const dfd = fs.openSync(dir, "r");
    try { fs.fsyncSync(dfd); } finally { fs.closeSync(dfd); }
  } catch { /* best effort: not every platform can fsync a directory */ }
}

export function writeUserConfigAtomic(filePath, obj) {
  const dir = path.dirname(filePath);
  let mode = 0o600;
  try { mode = fs.statSync(filePath).mode & 0o777; } catch { /* new file */ }
  const tmp = path.join(dir, `.${path.basename(filePath)}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, "wx", mode);
    fs.fchmodSync(fd, mode); // the umask may have narrowed it
    writeFdAll(fd, JSON.stringify(obj, null, 2));
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, filePath);
  } catch (err) {
    if (fd != null) { try { fs.closeSync(fd); } catch { /* ignore */ } }
    try { fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
  fsyncDir(dir);
}

const BACKUP_RE = /^user-config\.\d{8}T\d{6}\d{3}Z\.[0-9a-f]{6}\.json$/;

export function backupUserConfig(filePath, backupDir, { keep = 50, now = new Date() } = {}) {
  let text;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  // Same content as the newest backup: nothing new to keep (refused or repeated attempts must
  // not push real backups out of the newest-`keep` window).
  try {
    const newest = fs.readdirSync(backupDir).filter((f) => BACKUP_RE.test(f)).sort().pop();
    if (newest && fs.readFileSync(path.join(backupDir, newest), "utf8") === text) return { path: path.join(backupDir, newest), reused: true };
  } catch { /* fall through: write a new one */ }
  const stamp = now.toISOString().replace(/[-:.]/g, "");
  const name = `user-config.${stamp}.${randomBytes(3).toString("hex")}.json`;
  const dest = path.join(backupDir, name);
  const fd = fs.openSync(dest, "wx", 0o600);
  try {
    writeFdAll(fd, text);
    fs.fsyncSync(fd);
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    try { fs.unlinkSync(dest); } catch { /* ignore */ } // never leave a truncated backup behind
    throw err;
  }
  fs.closeSync(fd);
  fsyncDir(backupDir);
  // Keep the newest `keep` (names sort by time). Pruning never fails the backup.
  try {
    const all = fs.readdirSync(backupDir).filter((f) => BACKUP_RE.test(f)).sort();
    for (const f of all.slice(0, Math.max(0, all.length - keep))) {
      try { fs.unlinkSync(path.join(backupDir, f)); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
  return { path: dest, reused: false };
}
