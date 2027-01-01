import { z } from "zod";

/**
 * ── LAYER 1: TOOL ORCHESTRATION ──────────────────────────────────────────
 * The model NEVER touches the filesystem directly. It can only emit a
 * structured request matching one of these schemas. The harness (agent.ts
 * + tools.ts) is the only thing that actually executes anything. This is
 * the core defense against prompt injection escalating into arbitrary
 * code execution: even if the model's output is manipulated, it can only
 * ever produce arguments to these specific, validated shapes.
 */

export const ListFilesArgs = z.object({
  dir: z.string().describe("Directory to list, relative to the sandbox root, e.g. '.' or 'src'"),
});

export const ReadFileArgs = z.object({
  path: z.string().describe("File path to read, relative to the sandbox root"),
});

export const WriteFileArgs = z.object({
  path: z.string().describe("File path to write, relative to the sandbox root"),
  content: z.string().describe("Full new content of the file"),
});

export const RunTestsArgs = z.object({
  path: z.string().describe("Test file to run, relative to the sandbox root"),
});

export type ToolName = "list_files" | "read_file" | "write_file" | "run_tests";

// Maps tool name -> zod schema, used by the harness to validate every
// tool call BEFORE anything touches disk.
export const ToolSchemas: Record<ToolName, z.ZodTypeAny> = {
  list_files: ListFilesArgs,
  read_file: ReadFileArgs,
  write_file: WriteFileArgs,
  run_tests: RunTestsArgs,
};

// `hasOwn`, because a plain lookup would also find "constructor".
export function isToolName(name: string): name is ToolName {
  return Object.hasOwn(ToolSchemas, name);
}

// Which tools are pure reads (safe to auto-approve) vs. which can change
// state (subject to the permission gate in permissions.ts). run_tests is in
// neither list, because it executes code: the gate always asks about it.
export const READ_ONLY_TOOLS: ToolName[] = ["list_files", "read_file"];
export const WRITE_TOOLS: ToolName[] = ["write_file"];

export interface ToolCall {
  name: ToolName;
  args: Record<string, unknown>;
}

export interface AuditEvent {
  timestamp: string;
  type: "tool_call_requested" | "tool_call_approved" | "tool_call_denied" | "tool_call_result" | "budget_exceeded" | "empty_reply" | "run_finished";
  detail: Record<string, unknown>;
}
