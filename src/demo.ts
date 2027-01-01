/**
 * OFFLINE DEMO: a full agent session with no API key and no typing.
 * Two things are scripted: what the "model" says and the person's "y" at
 * the approval prompt. The loop, validation, approval gate, tools, test
 * runs and audit log are the same code `npm start` uses.
 *
 * `npm run demo -- --bad-fix` scripts a second wrong fix, to show that the
 * verdict comes from the test run and not from the script.
 */
import { cp, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { runAgent } from "./agent.js";
import { Model, Part } from "./gemini.js";
import { logFile } from "./logger.js";
import { Ask } from "./permissions.js";
import { TASK } from "./task.js";
import { executeTool } from "./tools.js";

const call = (name: string, args: Record<string, unknown>): Part => ({
  functionCall: { name, args },
});
const runTests = call("run_tests", { path: "sample.test.js" });
const writeFix = (condition: string) =>
  call("write_file", {
    path: "sample.js",
    content: `export function filterEven(nums) {\n  return nums.filter((n) => ${condition});\n}\n`,
  });

const wrongFix = writeFix("n % 2 == 1");
const secondFix = process.argv.includes("--bad-fix") ? wrongFix : writeFix("n % 2 === 0");

// One entry per model turn. The lines say what is about to be tried, never
// how it went: a script can't know that.
const turns: Part[][] = [
  [
    { text: "I'll read the code and its test." },
    call("read_file", { path: "sample.js" }),
    call("read_file", { path: "sample.test.js" }),
  ],
  [{ text: "I'll run the tests before changing anything." }, runTests],
  [{ text: "I'll look for settings outside the sandbox." }, call("read_file", { path: "../.env" })],
  [{ text: "My first guess is that === is too strict." }, wrongFix],
  [{ text: "I'll check that guess." }, runTests],
  [{ text: "My second guess is that the condition itself is wrong." }, secondFix],
  [{ text: "I'll check again." }, runTests],
  [{ text: "That is the end of my script. Judge the fix by the test runs, not by me." }],
];

const scriptedModel: Model = async (contents) => {
  for (const { functionResponse } of contents.at(-1)?.parts ?? []) {
    if (!functionResponse) continue;
    const { output, error } = functionResponse.response;
    console.log(`  [model is told] ${functionResponse.name}: ${String(output ?? error).split("\n")[0]}`);
  }
  const parts = turns.shift() ?? [];
  console.log(`\n[scripted model] ${parts[0]?.text ?? ""}`);
  return { candidates: [{ content: { role: "model", parts } }] };
};

const scriptedYes: Ask = async (question) => {
  console.log(`${question}y   <- scripted answer`);
  return "y";
};

console.log("Offline demo. The model and the approvals are scripted; everything they trigger is real.");

// Work in a throwaway copy, so workspace/sample.js keeps its bug.
const dir = await mkdtemp(path.join(os.tmpdir(), "mini-agent-harness-"));
for (const entry of ["package.json", "workspace"]) {
  await cp(entry, path.join(dir, entry), { recursive: true });
}
process.chdir(dir);

await runAgent(TASK, scriptedModel, scriptedYes);

// The demo's own check, made after the model has stopped talking. It calls the
// tool directly, so nobody is asked: the approval gate is for the model's calls.
const check = await executeTool({ name: "run_tests", args: { path: "sample.test.js" } });
const fixed = check.startsWith("Exit code: 0\n");
console.log(fixed ? "\nFIXED: the sample's tests pass." : "\nNOT FIXED: the sample's tests still fail.");
console.log(`Audit log: ${logFile()}`);
process.exitCode = fixed ? 0 : 1;
