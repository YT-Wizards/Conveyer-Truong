// Server-only module — runs once per process start to seed default
// settings/prompts and recover runs orphaned by a previous process.
import { seedDefaults } from "./settings";
import { seedPromptDefaults } from "./prompts";
import { reconcileOrphanedRuns } from "./run-lifecycle";

let inited = false;
export function ensureInit() {
  if (inited) return;
  inited = true; // set first: ensureInit is synchronous, so this also guards re-entry
  seedDefaults();
  seedPromptDefaults();
  // Recover runs left "running"/"pending" by a dead process (reboot / PM2 /
  // crash / power loss) → "interrupted". Runs BEFORE any pipeline starts in this
  // process, so it only ever touches orphans. See run-lifecycle.ts.
  reconcileOrphanedRuns();
}
