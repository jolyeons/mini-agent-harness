import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { ToolCall, READ_ONLY_TOOLS } from "./types.js";

/**
 * ── LAYER 4 (continued): GUARDRAILS / PERMISSIONS ────────────────────────
 * Read-only tools are auto-approved — they can't cause damage. Anything
 * that mutates state (write_file) is gated behind explicit approval,
 * unless AUTO_APPROVE_WRITES is set.
 *
 * This mirrors the real-world pattern Anthropic documented in their
 * Claude Code usage study: new users approve almost everything manually;
 * experienced users shift to intervention-only oversight as they build
 * trust in the harness. Toggling AUTO_APPROVE_WRITES here is a small-scale
 * version of that same trust curve — try running it both ways.
 */

const autoApproveWrites = process.env.AUTO_APPROVE_WRITES === "true";
const rl = readline.createInterface({ input: stdin, output: stdout });

export async function requestApproval(call: ToolCall): Promise<boolean> {
  if (READ_ONLY_TOOLS.includes(call.name)) {
    return true;
  }

  if (autoApproveWrites) {
    console.log(`  [auto-approved] ${call.name}(${JSON.stringify(call.args).slice(0, 80)}...)`);
    return true;
  }

  console.log(`\n  Agent wants to run: ${call.name}`);
  console.log(`  Args: ${JSON.stringify(call.args, null, 2)}`);
  const answer = await rl.question("  Approve? (y/n): ");
  return answer.trim().toLowerCase() === "y";
}

export function closePrompt() {
  rl.close();
}
