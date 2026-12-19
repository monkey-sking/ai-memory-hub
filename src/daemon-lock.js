import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const DAEMON_LOCK_FILE = "daemon.lock";
export const INVALID_LOCK_GRACE_MS = 5000;
const MAX_ACQUIRE_ATTEMPTS = 8;

export function getDaemonLockPath(memoryDir) {
  return path.join(memoryDir, "state", DAEMON_LOCK_FILE);
}

function stageAndLinkLock(lockPath, payload, token) {
  const tmpPath = path.join(path.dirname(lockPath), `.${DAEMON_LOCK_FILE}.${process.pid}.${token}.tmp`);
  try {
    fs.writeFileSync(tmpPath, payload, { encoding: "utf8", mode: 0o600 });
    fs.linkSync(tmpPath, lockPath);
  } finally {
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup errors
    }
  }
}

export function acquireDaemonLock(
  memoryDir,
  {
    pid = process.pid,
    isProcessAlive = defaultProcessAlive,
    invalidLockGraceMs = INVALID_LOCK_GRACE_MS,
    now = () => Date.now()
  } = {}
) {
  const lockPath = getDaemonLockPath(memoryDir);
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });

  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt += 1) {
    const token = `${process.pid}-${now()}-${crypto.randomUUID()}`;
    const payload = `${JSON.stringify({ pid, token, acquiredAt: new Date(now()).toISOString() })}\n`;
    try {
      stageAndLinkLock(lockPath, payload, token);
      return { acquired: true, fd: null, lockPath, pid, token };
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      const existing = readDaemonLock(lockPath);
      if (!existing) {
        let stat = null;
        try {
          stat = fs.statSync(lockPath);
        } catch (statError) {
          if (statError.code === "ENOENT") {
            continue;
          }
          throw statError;
        }
        const ageMs = Math.max(0, now() - stat.mtimeMs);
        if (ageMs < invalidLockGraceMs) {
          return { acquired: false, lockPath, pid: null, reason: "invalid-lock" };
        }
        try {
          fs.unlinkSync(lockPath);
        } catch (unlinkError) {
          if (unlinkError.code !== "ENOENT") {
            return { acquired: false, lockPath, pid: null, reason: "invalid-lock-not-removable" };
          }
        }
        continue;
      }
      const existingPid = Number(existing?.pid || 0);
      if (existingPid > 0 && isProcessAlive(existingPid)) {
        return { acquired: false, lockPath, pid: existingPid, reason: "already-running" };
      }
      try {
        fs.unlinkSync(lockPath);
      } catch (unlinkError) {
        if (unlinkError.code !== "ENOENT") {
          return { acquired: false, lockPath, pid: existingPid, reason: "stale-lock-not-removable" };
        }
      }
    }
  }

  return { acquired: false, lockPath, pid: null, reason: "lock-contention" };
}

export function releaseDaemonLock(lock, { pid = process.pid } = {}) {
  if (!lock?.lockPath) return false;
  try {
    const current = readDaemonLock(lock.lockPath);
    if (!current || Number(current.pid || 0) !== Number(pid)) return false;
    if (lock.token && current.token !== lock.token) return false;
    if (lock.fd != null) fs.closeSync(lock.fd);
    fs.unlinkSync(lock.lockPath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return true;
    return false;
  }
}

function readDaemonLock(lockPath) {
  try { return JSON.parse(fs.readFileSync(lockPath, "utf8")); } catch { return null; }
}

function defaultProcessAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === "EPERM"; }
}
