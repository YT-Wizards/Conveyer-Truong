import { describe, it, expect, beforeAll } from "vitest";
import os from "node:os";
import fs from "node:fs";
import path from "node:path";

/**
 * Phase 1 resume/retry — orphan reconciliation + duplicate-Resume lock.
 *
 * Uses a throwaway DATA_DIR so the real ~/.faceless-studio DB is never touched.
 * FACELESS_STUDIO_DATA_DIR must be set BEFORE db.ts is imported (it opens the
 * SQLite file at import), so db + run-lifecycle are dynamically imported after.
 */
let db: typeof import("./db").default;
let lifecycle: typeof import("./run-lifecycle");

function insertRun(id: string, status: string, owner: string | null) {
  db.prepare("INSERT INTO runs (id, status, script, config_json, owner_instance) VALUES (?, ?, '', '{}', ?)").run(id, status, owner);
}
function statusOf(id: string): string {
  return (db.prepare("SELECT status FROM runs WHERE id = ?").get(id) as { status: string }).status;
}

beforeAll(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "run-lifecycle-"));
  process.env.FACELESS_STUDIO_DATA_DIR = dir;
  db = (await import("./db")).default;
  lifecycle = await import("./run-lifecycle");
});

describe("reconcileOrphanedRuns", () => {
  it("flips running/pending runs from a previous process to 'interrupted'", () => {
    insertRun("orphan-running", "running", "DEAD-PROCESS-TOKEN");
    insertRun("orphan-pending", "pending", null); // pre-owner-column / died before beginRun
    insertRun("mine-running", "running", lifecycle.INSTANCE_ID); // owned by THIS process
    insertRun("already-done", "done", "DEAD-PROCESS-TOKEN");
    insertRun("already-error", "error", "DEAD-PROCESS-TOKEN");

    const recovered = lifecycle.reconcileOrphanedRuns();

    expect(recovered).toBe(2); // only the two orphans
    expect(statusOf("orphan-running")).toBe("interrupted");
    expect(statusOf("orphan-pending")).toBe("interrupted");
    expect(statusOf("mine-running")).toBe("running"); // current process → untouched
    expect(statusOf("already-done")).toBe("done"); // terminal states untouched
    expect(statusOf("already-error")).toBe("error");
  });

  it("does not touch soft-deleted runs and is idempotent", () => {
    db.prepare("INSERT INTO runs (id, status, script, config_json, owner_instance, deleted_at) VALUES (?, 'running', '', '{}', 'DEAD', datetime('now'))").run("deleted-run");
    expect(lifecycle.reconcileOrphanedRuns()).toBe(0); // nothing left to recover
    expect(statusOf("deleted-run")).toBe("running"); // deleted rows are ignored
  });
});

describe("in-process duplicate-Resume lock", () => {
  it("reports a run active only between beginRun and endRun", () => {
    const id = "lock-run";
    insertRun(id, "interrupted", null);

    expect(lifecycle.isRunActive(id)).toBe(false);

    lifecycle.beginRun(id);
    expect(lifecycle.isRunActive(id)).toBe(true); // a second Resume would be rejected here
    // beginRun also stamps ownership so a later restart won't false-recover it
    const owner = (db.prepare("SELECT owner_instance FROM runs WHERE id = ?").get(id) as { owner_instance: string }).owner_instance;
    expect(owner).toBe(lifecycle.INSTANCE_ID);

    lifecycle.endRun(id);
    expect(lifecycle.isRunActive(id)).toBe(false); // lock released on completion
  });
});
