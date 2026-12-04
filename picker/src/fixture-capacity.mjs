// Node 22.13+ optional capacity adapter. The owner initializes one trusted local
// database per receiver. Only the local, fixed, zero-cost contract fixture can use it.
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";

export const fixtureTitle = "Check the provider contract fixture";
const day = 86_400_000;
const ttl = 5 * 60_000;
const count = x => Number.isSafeInteger(x) && x >= 0;
const identity = x => typeof x === "string" && /^[A-Za-z0-9._-]{1,96}$/.test(x);

function transaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = work();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function openCapacity(file, initialize = false) {
  if (!isAbsolute(file) || (!initialize && !existsSync(file))) throw Error("missing receiver capacity database");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=3000");
  return db;
}

export function initializeCapacity(db, policy) {
  const {project, target, slots, startsPerDay, quotaPerDay, cooldownMs} = policy;
  if (!identity(project) || !identity(target) || ![slots, startsPerDay, quotaPerDay].every(n => count(n) && n > 0) ||
      !count(cooldownMs) || cooldownMs > day) throw Error("invalid receiver policy");
  transaction(db, () => {
    db.exec(`CREATE TABLE IF NOT EXISTS policy(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      project TEXT, target TEXT, slots INTEGER, startsPerDay INTEGER, quotaPerDay INTEGER, cooldownMs INTEGER);
      CREATE TABLE IF NOT EXISTS reservations(request TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL,
      created INTEGER NOT NULL, expires INTEGER NOT NULL, started INTEGER, generation INTEGER,
      phase TEXT NOT NULL CHECK(phase IN ('reserved','running','done','unknown')))`);
    const existing = db.prepare("SELECT project,target,slots,startsPerDay,quotaPerDay,cooldownMs FROM policy").get();
    const fields = {project,target,slots,startsPerDay,quotaPerDay,cooldownMs};
    if (existing && !Object.keys(fields).every(k => existing[k] === fields[k])) throw Error("different initialized receiver policy");
    if (!existing) db.prepare("INSERT INTO policy VALUES (1,?,?,?,?,?,?)").run(project,target,slots,startsPerDay,quotaPerDay,cooldownMs);
  });
}

function scope(db, job) {
  const policy = db.prepare("SELECT * FROM policy WHERE singleton=1").get();
  if (!policy || job?.project !== policy.project || job?.target !== policy.target || job.title !== fixtureTitle ||
      job.turn || job.takeover || !identity(job.requestId)) throw Error("outside receiver fixture scope");
  return policy;
}

function grant(policy, row) {
  return {version: 1, project: policy.project, target: policy.target, request: row.request,
    reservationId: row.id, reserved: true, observedAt: row.created, expiresAt: row.expires, cooldownUntil: row.created,
    authorized: true, authenticated: true, capable: true, accepting: true, hardLimitsEnforced: true,
    slotsRemaining: 1, startsRemainingToday: 1, quotaRemaining: 1, quotaRequired: 1,
    budgetRemainingMicros: 0, maxCostMicros: 0};
}

export function reserve(db, job, now = Date.now()) {
  return transaction(db, () => {
    const policy = scope(db, job);
    const old = db.prepare("SELECT * FROM reservations WHERE request=?").get(job.requestId);
    if (old) return old.phase === "reserved" && old.created <= now && now < old.expires ? grant(policy, old) : null;
    const {used} = db.prepare(`SELECT COUNT(*) AS used FROM reservations WHERE
      phase IN ('running','unknown') OR (phase='reserved' AND expires>?)`).get(now);
    const {charged, last} = db.prepare(`SELECT COUNT(*) AS charged, MAX(COALESCE(started,created)) AS last
      FROM reservations WHERE (started IS NOT NULL AND started>?) OR (phase='reserved' AND expires>?)`).get(now-day,now);
    if (used >= policy.slots || charged >= Math.min(policy.startsPerDay, policy.quotaPerDay) ||
        (last !== null && now < last + policy.cooldownMs)) return null;
    const row = {request: job.requestId, id: randomUUID(), created: now, expires: now+ttl};
    db.prepare("INSERT INTO reservations(request,id,created,expires,phase) VALUES(?,?,?,?,'reserved')").run(row.request,row.id,now,row.expires);
    return grant(policy, row);
  });
}

export function hasReservation(db, job, now = Date.now()) {
  if (job.title !== fixtureTitle) return false;
  scope(db, job);
  return Boolean(db.prepare("SELECT 1 FROM reservations WHERE request=? AND phase='reserved' AND created<=? AND expires>?")
    .get(job.requestId,now,now));
}

export function take(db, job, now = Date.now()) {
  return transaction(db, () => {
    const policy = scope(db, job);
    if (!count(job.generation) || !job.generation || typeof job.reservationId !== "string") return false;
    const {last} = db.prepare("SELECT MAX(started) AS last FROM reservations").get();
    if (last !== null && now < last + policy.cooldownMs) return false;
    const result = db.prepare(`UPDATE reservations SET phase='running', started=?, generation=?
      WHERE request=? AND id=? AND phase='reserved' AND created<=? AND expires>?`)
      .run(now,job.generation,job.requestId,job.reservationId,now,now);
    return result.changes === 1;
  });
}

export function settle(db, job, verified) {
  return transaction(db, () => {
    scope(db, job);
    return db.prepare("UPDATE reservations SET phase=? WHERE request=? AND id=? AND generation=? AND phase='running'")
      .run(verified ? "done" : "unknown", job.requestId, job.reservationId, job.generation).changes === 1;
  });
}
