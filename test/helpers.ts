/**
 * What every test here shares: a throwaway folder to work in, and a way to
 * run one whole agent session with a scripted model and a scripted person.
 * Nothing else is faked. The loop, validation, approval gate, file tools,
 * test runs, budget and audit log are the real ones.
 */
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, mock } from "node:test";
import { runAgent } from "../src/agent.js";
import type { Content, ModelReply, Part } from "../src/gemini.js";
import type { AuditEvent } from "../src/types.js";

const repoRoot = process.cwd();

const sample = (condition: string) =>
  `export function filterEven(nums) {\n  return nums.filter((n) => ${condition});\n}\n`;
export const BROKEN = sample("n % 2 === 1");
export const STILL_BROKEN = sample("n % 2 == 1");
export const FIXED = sample("n % 2 === 0");

/**
 * Gives each test a fresh temp folder as its working directory, holding
 * workspace/sample.js (always broken, even if the repo's copy has been
 * fixed) and the repo's own sample.test.js. Paths in tests are relative to
 * that folder. It is removed afterwards.
 */
export function useSandbox() {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "harness-test-"));
    await mkdir(path.join(dir, "workspace"));
    await cp(path.join(repoRoot, "package.json"), path.join(dir, "package.json"));
    await cp(
      path.join(repoRoot, "workspace/sample.test.js"),
      path.join(dir, "workspace/sample.test.js")
    );
    await writeFile(path.join(dir, "workspace/sample.js"), BROKEN);
    process.chdir(dir);

    delete process.env.MAX_TOOL_CALLS;
    delete process.env.AUTO_APPROVE_WRITES;
    mock.method(console, "log", () => {}); // the harness narrates; keep test output readable
  });

  afterEach(async () => {
    mock.restoreAll();
    process.chdir(repoRoot);
    await rm(dir, { recursive: true, force: true });
  });
}

// ── Writing the model's side of a session ──────────────────────────────

export const call = (name: string, args: Record<string, unknown>, id?: string): Part => ({
  functionCall: { id, name, args },
});
export const turn = (...parts: Part[]): ModelReply => ({
  candidates: [{ content: { role: "model", parts } }],
});
export const done = turn({ text: "Done." });

// ── Running it ─────────────────────────────────────────────────────────

/**
 * Runs one session. `replies` are the model's turns in order. `answers` are
 * what the person types at each approval question; after the last one they
 * keep saying "y".
 *
 * Returns what can be seen from outside: each request the model received,
 * the questions the person was asked, and the audit log.
 */
export async function session(replies: ModelReply[], answers: string[] = []) {
  const script = [...replies];
  const typed = [...answers];
  const requests: Content[][] = [];
  const questions: string[] = [];

  await runAgent(
    "Fix the bug.",
    async (contents) => {
      // The loop keeps adding to this array, so copy it as the wire would.
      requests.push(JSON.parse(JSON.stringify(contents)));
      const reply = script.shift();
      if (!reply) throw new Error("The loop asked for a model turn this test did not expect.");
      return reply;
    },
    async (question) => {
      questions.push(question);
      return typed.shift() ?? "y";
    }
  );

  return { requests, questions, log: await readLog("logs/audit.jsonl") };
}

// ── Looking at the outcome ─────────────────────────────────────────────

/** The tool answers in the newest message of a request, in order. */
export const toldModel = (request: Content[]) =>
  (request.at(-1)?.parts ?? []).flatMap((part) => part.functionResponse ?? []);

export async function readLog(file: string): Promise<AuditEvent[]> {
  const lines = (await readFile(file, "utf-8")).trim().split("\n");
  return lines.map((line) => JSON.parse(line));
}

export const types = (log: AuditEvent[]) => log.map((event) => event.type);
