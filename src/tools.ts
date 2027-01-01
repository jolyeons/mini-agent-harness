import { lstat, readFile, readdir, realpath, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import path from "node:path";
import { ToolCall } from "./types.js";

// ── LAYER 4: GUARDRAILS ─────────────────────────────────────────────────
// Every path the agent touches is resolved against this root and checked
// to make sure it can't escape via "../../etc/passwd" style traversal.
// This is what actually enforces the sandbox — not a prompt instruction
// telling the model to "stay in the workspace folder."
const sandboxRoot = () => realpath(path.resolve(process.cwd(), "workspace"));

async function resolveSafe(relativePath: string): Promise<string> {
  const root = await sandboxRoot();
  const resolved = path.resolve(root, relativePath);
  // The separator matters: "/x/workspace-other" also starts with "/x/workspace".
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(
      `Path traversal blocked: "${relativePath}" resolves outside the sandbox (${root}).`
    );
  }

  // A link inside the workspace can lead out of it, so no step of the path
  // may be one. lstat looks at the link itself, so this also catches a link
  // to a file that doesn't exist yet, which a write would create.
  let current = root;
  for (const segment of path.relative(root, resolved).split(path.sep)) {
    current = path.join(current, segment);
    const stats = await lstat(current).catch((err) => {
      if (err.code === "ENOENT") return null; // not there yet, so not a link
      throw err;
    });
    if (stats?.isSymbolicLink()) {
      throw new Error(`Path traversal blocked: "${relativePath}" goes through a symbolic link.`);
    }
  }
  return resolved;
}

export async function executeTool(call: ToolCall): Promise<string> {
  switch (call.name) {
    case "list_files": {
      const dir = await resolveSafe((call.args.dir as string) ?? ".");
      const entries = await readdir(dir, { withFileTypes: true });
      return entries.map((e) => (e.isDirectory() ? `${e.name}/` : e.name)).join("\n");
    }

    case "read_file": {
      const filePath = await resolveSafe(call.args.path as string);
      return await readFile(filePath, "utf-8");
    }

    case "write_file": {
      const filePath = await resolveSafe(call.args.path as string);
      await writeFile(filePath, call.args.content as string, "utf-8");
      return `Wrote ${(call.args.content as string).length} bytes to ${call.args.path}`;
    }

    case "run_tests": {
      // ── LAYER 2: VERIFICATION LOOP ──────────────────────────────────
      // This is what lets the agent check its own work instead of the
      // harness (or you) just trusting whatever it claims. The raw
      // pass/fail output gets fed straight back into the model's
      // context so it can self-correct on the next turn.
      const filePath = await resolveSafe(call.args.path as string);
      return await runNodeTest(filePath, await sandboxRoot());
    }

    default:
      throw new Error(`Unknown tool: ${call.name}`);
  }
}

// The end of Node's TAP report when at least one test ran and all of them
// passed: \1 makes "pass" equal "tests", so skipped ones don't count.
const ALL_PASSED = /\n# tests ([1-9]\d*)\n# suites \d+\n# pass \1\n# fail 0\n(# .*\n)*$/;

// Node opens its debugger when it gets this signal, and --permission doesn't
// stop the code under test from sending it. Through the debugger that code
// could run anything inside the harness. Having a listener turns this off.
process.on("SIGUSR1", () => {});

function runNodeTest(filePath: string, root: string): Promise<string> {
  // The model may have written this code, so it can read the workspace and
  // write nothing. It is run directly because `node --test` needs to start
  // a child process, which --permission forbids.
  // This is not a full sandbox: the code can still use the network, signal
  // other processes, follow links it finds in the workspace, and print a fake
  // report. That is why the permission gate asks before every run.
  const args = ["--permission", `--allow-fs-read=${root}`, "--test-reporter=tap", filePath];

  return new Promise((resolve, reject) => {
    // The empty env keeps the API key from the code under test. It also drops
    // NODE_TEST_CONTEXT, which would change how the tests run and report
    // whenever the harness itself runs inside a test runner.
    const proc = spawn(process.execPath, args, { env: {} });
    let report = ""; // stdout alone, so stderr can't land in the middle of it
    let output = "";
    proc.stdout.on("data", (d) => {
      report += d.toString();
      output += d.toString();
    });
    proc.stderr.on("data", (d) => (output += d.toString()));
    proc.on("error", reject); // Node could not be started at all
    proc.on("close", (code) => {
      // Exit code 0 alone proves little: an empty file, or one that exits
      // before its tests have run, has it too.
      if (code === 0 && !ALL_PASSED.test(report)) {
        resolve(`Not a pass: exit code 0, but no report that every test ran and passed.\n\n${output}`);
      } else {
        resolve(`Exit code: ${code}\n\n${output}`);
      }
    });
  });
}
