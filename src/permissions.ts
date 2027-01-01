import { ToolCall, READ_ONLY_TOOLS, WRITE_TOOLS } from "./types.js";

/**
 * ── LAYER 4 (continued): GUARDRAILS / PERMISSIONS ────────────────────────
 * Read-only tools are auto-approved — they can't cause damage. Anything
 * that mutates state (write_file) is gated behind explicit approval,
 * unless AUTO_APPROVE_WRITES is set. Anything else (run_tests) always
 * asks: it executes code, possibly code the model has just written.
 *
 * This mirrors the real-world pattern Anthropic documented in their
 * Claude Code usage study: new users approve almost everything manually;
 * experienced users shift to intervention-only oversight as they build
 * trust in the harness. Toggling AUTO_APPROVE_WRITES here is a small-scale
 * version of that same trust curve — try running it both ways.
 */

// Puts a question to the person and resolves to what they typed.
export type Ask = (question: string) => Promise<string>;

export async function requestApproval(call: ToolCall, ask: Ask): Promise<boolean> {
  if (READ_ONLY_TOOLS.includes(call.name)) {
    return true;
  }

  if (WRITE_TOOLS.includes(call.name) && process.env.AUTO_APPROVE_WRITES === "true") {
    console.log(`  [auto-approved] ${call.name}(${JSON.stringify(call.args).slice(0, 80)}...)`);
    return true;
  }

  console.log(`\n  Agent wants to run: ${call.name}`);
  console.log(`  Args: ${JSON.stringify(call.args, null, 2)}`);
  const answer = await ask("  Approve? (y/n): ");
  return answer.trim().toLowerCase() === "y";
}
