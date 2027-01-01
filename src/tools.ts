import { readFile, writeFile, readdir } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { ToolCall } from "./types.js";

// ── LAYER 4: GUARDRAILS ─────────────────────────────────────────────────
// Every path the agent touches is resolved against this root and checked
// to make sure it can't escape via "../../etc/passwd" style traversal.
// This is what actually enforces the sandbox — not a prompt instruction
// telling the model to "stay in the workspace folder."
const sandboxRoot = () => path.resolve(process.cwd(), "workspace");

function resolveSafe(relativePath: string): string {
  const root = sandboxRoot();
  const resolved = path.resolve(root, relativePath);
  if (!resolved.startsWith(root)) {
    throw new Error(
      `Path traversal blocked: "${relativePath}" resolves outside the sandbox (${root}).`
    );
  }
  return resolved;
}

export async function executeTool(call: ToolCall): Promise<string> {
  switch (call.name) {
    case "list_files": {
      const dir = resolveSafe((call.args.dir as string) ?? ".");
      const entries = await readdir(dir, { withFileTypes: true });
      return entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).join("\n");
    }

    case "read_file": {
      const filePath = resolveSafe(call.args.path as string);
      return await readFile(filePath, "utf-8");
    }

    case "write_file": {
      const filePath = resolveSafe(call.args.path as string);
      await writeFile(filePath, call.args.content as string, "utf-8");
      return `Wrote ${(call.args.content as string).length} bytes to ${call.args.path}`;
    }

    case "run_tests": {
      // ── LAYER 2: VERIFICATION LOOP ──────────────────────────────────
      // This is what lets the agent check its own work instead of the
      // harness (or you) just trusting whatever it claims. The raw
      // pass/fail output gets fed straight back into the model's
      // context so it can self-correct on the next turn.
      const filePath = resolveSafe(call.args.path as string);
      return await runNodeTest(filePath);
    }

    default:
      throw new Error(`Unknown tool: ${call.name}`);
  }
}

function runNodeTest(filePath: string): Promise<string> {
  return new Promise((resolve) => {
    // `node --test` marks its children with this variable, and a nested run
    // that sees it skips every file and exits 0. Without this line the
    // harness would report a pass whenever it ran inside a test runner.
    const { NODE_TEST_CONTEXT, ...env } = process.env;
    const proc = spawn(process.execPath, ["--test", filePath], { env });
    let output = "";
    proc.stdout.on("data", (d) => (output += d.toString()));
    proc.stderr.on("data", (d) => (output += d.toString()));
    proc.on("close", (code) => {
      resolve(`Exit code: ${code}\n\n${output}`);
    });
  });
}
