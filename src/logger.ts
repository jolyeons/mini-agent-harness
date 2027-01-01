import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { AuditEvent } from "./types.js";

/**
 * ── LAYER 5: OBSERVABILITY ────────────────────────────────────────────
 * Every meaningful thing the harness does gets appended to an append-only
 * JSONL audit log. This is what lets you (or a reviewer, or a postmortem)
 * reconstruct exactly what the agent attempted, what was approved or
 * denied, and what actually happened — independent of whatever the model
 * claims happened in its own final summary.
 */

export const logFile = () => path.resolve(process.cwd(), "logs", "audit.jsonl");

export async function logEvent(event: Omit<AuditEvent, "timestamp">): Promise<void> {
  await mkdir(path.dirname(logFile()), { recursive: true });
  const full: AuditEvent = { ...event, timestamp: new Date().toISOString() };
  await appendFile(logFile(), JSON.stringify(full) + "\n", "utf-8");
  // Also echo a short line to the console so you can watch the run live.
  console.log(`  [audit] ${full.type}: ${JSON.stringify(full.detail).slice(0, 100)}`);
}
