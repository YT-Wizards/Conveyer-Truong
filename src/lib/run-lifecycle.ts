import { randomUUID } from "node:crypto";
import db from "./db";
import { log } from "./logger";

/**
 * Phase 1 — run lifecycle & orphan recovery (no external infrastructure).
 *
 * The generation pipeline runs IN-PROCESS as a fire-and-forget task
 * (api/studio → runStudioPipeline, reassemble → resumeStudioPipeline). If that
 * process dies — server reboot, PM2 restart, crash, power loss — the run row is
 * frozen at status "running"/"pending" with no code path left to update it, so
 * the UI can never offer Resume. This module makes such a run self-healing.
 *
 * ── How we prove a run "belongs to a dead process" (no guessing) ──────────────
 *  INSTANCE_ID is a token minted ONCE per process start. A run stamps it
 *  (`beginRun`) the moment its pipeline begins executing. At startup,
 *  `reconcileOrphanedRuns()` runs BEFORE any run in this process starts, so
 *  every row still marked running/pending is necessarily from a PREVIOUS
 *  process — a new boot is a perfect, race-free "the old owner is gone" signal.
 *  We flip those to "interrupted" (a resumable terminal state). Runs started
 *  later in THIS process carry INSTANCE_ID and are never touched.
 *
 * ── Why a heartbeat / timeout threshold is deliberately NOT used ──────────────
 *  Every interruption in Phase-1 scope is a PROCESS DEATH. A time-based
 *  "stale for N seconds" rule would be strictly worse: a crash a few seconds
 *  before the machine finishes rebooting leaves a *recent* last-write, which a
 *  threshold misreads as "still alive" and leaves the run permanently stuck.
 *  The boot itself is the unambiguous signal, so no timing knob is required.
 *  (A heartbeat would only help detect a hung-but-alive process, which is out
 *  of scope here.) This holds because the app is single-process: better-sqlite3
 *  is a single-writer embedded DB, so there is never a second *live* owner of
 *  the same database — "not my instance" therefore always means "dead".
 *
 * ── Duplicate-Resume lock ─────────────────────────────────────────────────────
 *  `activeRuns` is an in-memory set of run ids whose pipeline is executing right
 *  now in this process. Because the pipeline runs in-process, this set is the
 *  authoritative answer to "is it running?" — the Resume endpoint rejects when
 *  `isRunActive` is true, so a second Resume can never start a duplicate
 *  pipeline (which would double-spend HeyGen/AI credits). After a restart the
 *  set is empty and the orphan is already "interrupted", so Resume is allowed.
 */

/** Unique per process start — the ownership token for runs this process runs. */
export const INSTANCE_ID = randomUUID();

const setOwnerStmt = db.prepare("UPDATE runs SET owner_instance = ? WHERE id = ?");
const listOrphansStmt = db.prepare(
  `SELECT id FROM runs
     WHERE status IN ('running', 'pending')
       AND (owner_instance IS NULL OR owner_instance <> ?)
       AND deleted_at IS NULL`
);
const reconcileStmt = db.prepare(
  `UPDATE runs SET status = 'interrupted', updated_at = datetime('now')
     WHERE status IN ('running', 'pending')
       AND (owner_instance IS NULL OR owner_instance <> ?)
       AND deleted_at IS NULL`
);

/** Runs whose pipeline is executing RIGHT NOW in this process. */
const activeRuns = new Set<string>();

/** True while this process is actively running the given run's pipeline. */
export function isRunActive(runId: string): boolean {
  return activeRuns.has(runId);
}

/**
 * Claim a run for this process: take the in-memory execution lock and stamp
 * ownership. Call once at the very start of a pipeline (first-run OR resume),
 * right after the run flips to "running".
 */
export function beginRun(runId: string): void {
  activeRuns.add(runId);
  try {
    setOwnerStmt.run(INSTANCE_ID, runId);
  } catch {
    // ownership stamp is best-effort — the in-memory lock still holds this run
  }
}

/** Release the in-process execution lock. Call in a `finally` at pipeline end. */
export function endRun(runId: string): void {
  activeRuns.delete(runId);
}

/**
 * Recover runs orphaned by a previous process: flip any running/pending run not
 * owned by the current process to "interrupted". Idempotent; call once at
 * startup (before any run in this process begins). Never throws — recovery must
 * not block startup. Returns the number of runs recovered.
 */
export function reconcileOrphanedRuns(): number {
  let ids: string[] = [];
  try {
    ids = (listOrphansStmt.all(INSTANCE_ID) as { id: string }[]).map((r) => r.id);
    if (ids.length === 0) return 0;
    reconcileStmt.run(INSTANCE_ID);
  } catch {
    return 0;
  }
  // Leave a breadcrumb in each run's own log so the UI explains the gap.
  for (const id of ids) {
    try {
      log(id, "warn", "Pipeline was interrupted by a server/process restart — this run can be resumed.", {
        stage: "pipeline",
      });
    } catch {
      // logging is best-effort
    }
  }
  // eslint-disable-next-line no-console
  console.log(`[run-lifecycle] recovered ${ids.length} interrupted run(s) after restart`);
  return ids.length;
}
