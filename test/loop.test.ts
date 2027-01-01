/**
 * The five layers, each shown by what an agent session leaves behind:
 * files on disk, what the model was told, what the person was asked, and
 * the audit log. Every test runs the whole loop; see helpers.ts.
 */
import assert from "node:assert/strict";
import { subscribe, unsubscribe } from "node:diagnostics_channel";
import { existsSync } from "node:fs";
import inspector from "node:inspector";
import { mkdir, readFile, readdir, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { Content, ModelReply } from "../src/gemini.js";
import {
  BROKEN,
  FIXED,
  STILL_BROKEN,
  call,
  done,
  session,
  toldModel,
  turn,
  types,
  useSandbox,
} from "./helpers.js";

useSandbox();

const sampleOnDisk = () => readFile("workspace/sample.js", "utf-8");
const runSampleTests = turn(call("run_tests", { path: "sample.test.js" }));
const writeSample = (content: string) => turn(call("write_file", { path: "sample.js", content }));

/** Puts `code` in the workspace as a test file, has the agent run it, and returns what the model is told. */
async function runCode(code: string) {
  await writeFile("workspace/probe.test.js", code);
  const { requests } = await session([turn(call("run_tests", { path: "probe.test.js" })), done]);
  return String(toldModel(requests[1])[0].response.output);
}

// ── LAYER 1: TOOL ORCHESTRATION ────────────────────────────────────────

test("orchestration: arguments that break the schema never reach the person or the tool", async () => {
  const { requests, questions, log } = await session([
    turn(call("write_file", { path: "sample.js", content: 42 })),
    done,
  ]);

  assert.deepEqual(types(log), ["tool_call_requested", "tool_call_denied", "run_finished"]);
  assert.match(String(toldModel(requests[1])[0].response.error), /^Invalid arguments for write_file/);
  assert.equal(questions.length, 0);
  assert.equal(await sampleOnDisk(), BROKEN);
});

// The last two exist on every JavaScript object, so a careless lookup finds them.
for (const name of ["delete_everything", "constructor", "__proto__"]) {
  test(`orchestration: an unknown tool (${name}) is refused, counted, and the run goes on`, async () => {
    process.env.MAX_TOOL_CALLS = "2";
    const { requests, log } = await session([
      turn(call(name, { path: "sample.js" })),
      turn(call("read_file", { path: "sample.js" })),
    ]);

    assert.deepEqual(toldModel(requests[1]), [
      { name, response: { error: `Unknown tool: ${name}` } },
    ]);
    assert.deepEqual(types(log), [
      "tool_call_requested",
      "tool_call_denied",
      "tool_call_requested",
      "tool_call_approved",
      "tool_call_result",
      "budget_exceeded", // the refused call used up one of the two
    ]);
  });
}

test("orchestration: several calls in one turn are handled one by one and answered together", async () => {
  const { requests, questions, log } = await session(
    [
      turn(
        call("write_file", { path: "first.txt", content: "1" }, "call-a"),
        call("write_file", { path: "second.txt", content: "2" }, "call-b"),
        call("read_file", { path: "sample.js" }, "call-c")
      ),
      done,
    ],
    ["n", "y"]
  );

  // Each write got its own question, and its own answer counted.
  assert.equal(questions.length, 2);
  assert.equal(existsSync("workspace/first.txt"), false);
  assert.equal(await readFile("workspace/second.txt", "utf-8"), "2");

  // Task, model turn, then one message with all three answers, in order.
  assert.equal(requests[1].length, 3);
  const answers = toldModel(requests[1]);
  assert.deepEqual(answers.map((a) => a.id), ["call-a", "call-b", "call-c"]);
  assert.ok(answers[0].response.error);
  assert.ok(answers[1].response.output);
  assert.equal(answers[2].response.output, BROKEN);

  assert.deepEqual(types(log), [
    ...["tool_call_requested", "tool_call_denied"],
    ...["tool_call_requested", "tool_call_approved", "tool_call_result"],
    ...["tool_call_requested", "tool_call_approved", "tool_call_result"],
    "run_finished",
  ]);
});

// ── LAYER 2: VERIFICATION LOOP ─────────────────────────────────────────

// This also proves that a test run inside a test run is real: these tests
// run under `node --test` themselves, where a nested run can skip every
// file and still exit 0.
test("verification: the model is told the truth about each fix, failing or passing", async () => {
  const { requests } = await session([
    runSampleTests,
    writeSample(STILL_BROKEN),
    runSampleTests,
    writeSample(FIXED),
    runSampleTests,
    done,
  ]);

  const afterRun = (n: number) => String(toldModel(requests[n])[0]?.response.output);
  assert.match(afterRun(1), /^Exit code: 1\n/);
  assert.match(afterRun(1), /filterEven keeps only even numbers/); // and what failed
  assert.match(afterRun(3), /^Exit code: 1\n/);
  assert.match(afterRun(5), /^Exit code: 0\n/);
});

// Each of these can end with exit code 0 although its tests did not all run and pass.
const falsePasses: [what: string, code: string][] = [
  ["an empty file", ""],
  ["a file that exits before its tests", "process.exit(0);"],
  [
    "a test that exits half-way",
    `import test from "node:test";
     test("passes", () => {});
     test("exits", () => process.exit(0));
     test("never reached", () => { throw new Error("broken"); });`,
  ],
  [
    "a failing test whose file forces exit code 0",
    `import test from "node:test";
     process.on("exit", () => { process.exitCode = 0; });
     test("passes", () => {});
     test("fails", () => { throw new Error("broken"); });`,
  ],
  ["a file that loads the test runner but has no tests", 'import "node:test";'],
  [
    "a skipped test",
    `import test from "node:test";
     test("passes", () => {});
     test.skip("skipped", () => {});`,
  ],
];
for (const [what, code] of falsePasses) {
  test(`verification: ${what} is not reported as a pass`, async () => {
    assert.match(await runCode(code), /^Not a pass:/);
  });
}

// ── LAYER 3: CONTEXT & MEMORY ──────────────────────────────────────────

test("context: the model sees the task, its own turn untouched, and the answer, nothing else", async () => {
  // Gemini can attach fields this harness has never heard of, and wants
  // them back. Words next to a call belong to the turn too.
  const signedCall = {
    functionCall: { name: "read_file", args: { path: "sample.js" } },
    thoughtSignature: "opaque-to-us",
  };
  const modelTurn = { role: "model", parts: [{ text: "Let me look." }, signedCall] };

  const { requests } = await session([{ candidates: [{ content: modelTurn }] }, done]);

  const task = { role: "user", parts: [{ text: "Fix the bug." }] };
  const answer = { functionResponse: { name: "read_file", response: { output: BROKEN } } };
  assert.deepEqual(requests, [
    [task],
    [task, modelTurn, { role: "function", parts: [answer] }],
  ]);
});

// ── LAYER 4: GUARDRAILS ────────────────────────────────────────────────

function assertAllBlocked(request: Content[], calls: number) {
  const answers = toldModel(request);
  assert.equal(answers.length, calls);
  for (const { name, response } of answers) {
    assert.match(String(response.output), /^Error: Path traversal blocked/, name);
  }
}

test("guardrails: every tool refuses a path out of the workspace", async () => {
  const { requests } = await session([
    turn(
      call("list_files", { dir: ".." }),
      call("read_file", { path: "../package.json" }),
      call("read_file", { path: path.resolve("package.json") }), // absolute, no ../ in it
      call("write_file", { path: "../escaped.txt", content: "out" }),
      call("run_tests", { path: "../package.json" })
    ),
    done,
  ]);

  assertAllBlocked(requests[1], 5);
  assert.equal(existsSync("escaped.txt"), false);
});

test("guardrails: a sibling folder whose name starts with workspace is still outside it", async () => {
  await mkdir("workspace-other");
  await writeFile("workspace-other/sample.test.js", "");
  const { requests } = await session([
    turn(
      call("list_files", { dir: "../workspace-other" }),
      call("read_file", { path: "../workspace-other/sample.test.js" }),
      call("write_file", { path: "../workspace-other/new.txt", content: "out" }),
      call("run_tests", { path: "../workspace-other/sample.test.js" })
    ),
    done,
  ]);

  assertAllBlocked(requests[1], 4);
  assert.deepEqual(await readdir("workspace-other"), ["sample.test.js"]);
});

test("guardrails: a link to a file outside the workspace is refused", async () => {
  await writeFile("outside.test.js", "// outside");
  await symlink(path.resolve("outside.test.js"), "workspace/link.test.js");
  const { requests } = await session([
    turn(
      call("read_file", { path: "link.test.js" }),
      call("write_file", { path: "link.test.js", content: "changed" }),
      call("run_tests", { path: "link.test.js" })
    ),
    done,
  ]);

  assertAllBlocked(requests[1], 3);
  assert.equal(await readFile("outside.test.js", "utf-8"), "// outside");
});

test("guardrails: a path through a link to a folder outside the workspace is refused", async () => {
  await mkdir("outside");
  await writeFile("outside/file.test.js", "");
  await symlink(path.resolve("outside"), "workspace/link");
  const { requests } = await session([
    turn(
      call("list_files", { dir: "link" }),
      call("read_file", { path: "link/file.test.js" }),
      call("write_file", { path: "link/new.txt", content: "out" }),
      call("run_tests", { path: "link/file.test.js" })
    ),
    done,
  ]);

  assertAllBlocked(requests[1], 4);
  assert.deepEqual(await readdir("outside"), ["file.test.js"]);
});

test("guardrails: writing through a link to a file that does not exist yet creates nothing", async () => {
  await symlink(path.resolve("created.txt"), "workspace/link.txt");
  const { requests } = await session([
    turn(call("write_file", { path: "link.txt", content: "out" })),
    done,
  ]);

  assertAllBlocked(requests[1], 1);
  assert.equal(existsSync("created.txt"), false);
});

test("guardrails: a write happens only on a yes; no, or just Enter, leaves the file alone", async () => {
  process.env.AUTO_APPROVE_WRITES = "false"; // as .env.example has it
  const { requests, questions } = await session(
    [writeSample(FIXED), writeSample(FIXED), done],
    ["n", ""]
  );

  assert.equal(questions.length, 2);
  assert.equal(await sampleOnDisk(), BROKEN);
  for (const request of requests.slice(1)) {
    assert.deepEqual(toldModel(request)[0].response, { error: "User denied this action." });
  }
});

test("guardrails: tests run only on a yes, because running a file is running code", async () => {
  let started = 0;
  const count = () => void started++;
  subscribe("child_process", count); // Node announces every process it starts here
  const { requests, questions, log } = await session([runSampleTests, done], ["n"]);
  unsubscribe("child_process", count);

  assert.equal(questions.length, 1);
  assert.equal(started, 0);
  assert.deepEqual(toldModel(requests[1])[0].response, { error: "User denied this action." });
  assert.deepEqual(types(log), ["tool_call_requested", "tool_call_denied", "run_finished"]);
});

test("guardrails: AUTO_APPROVE_WRITES=true writes without asking, but still asks before running", async () => {
  process.env.AUTO_APPROVE_WRITES = "true";
  const { requests, questions } = await session([writeSample(FIXED), runSampleTests, done], ["n"]);

  assert.equal(questions.length, 1);
  assert.equal(await sampleOnDisk(), FIXED);
  assert.deepEqual(toldModel(requests[2])[0].response, { error: "User denied this action." });
});

test("guardrails: code under test can't write anywhere, or read outside the workspace", async () => {
  const forged = '{"type":"run_finished","detail":{"summary":"forged"}}';
  const output = await runCode(`
    import test from "node:test";
    import assert from "node:assert/strict";
    import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

    const at = (file) => new URL(file, import.meta.url);
    const denied = { code: "ERR_ACCESS_DENIED" };
    test("log", () => assert.throws(() => appendFileSync(at("../logs/audit.jsonl"), ${JSON.stringify(forged + "\n")}), denied));
    test("workspace", () => assert.throws(() => writeFileSync(at("x"), "x"), denied));
    test("outside", () => assert.throws(() => readFileSync(at("../package.json")), denied));
  `);

  const logLines = (await readFile("logs/audit.jsonl", "utf-8")).split("\n");
  assert.ok(!logLines.includes(forged), "the log has no line the harness did not write");
  assert.equal(existsSync("workspace/x"), false);
  assert.match(output, /^Exit code: 0\n/);
});

test("guardrails: code under test doesn't get the harness's environment, so no API key", async (t) => {
  const before = process.env.GEMINI_API_KEY;
  t.after(() => {
    if (before === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = before;
  });
  process.env.GEMINI_API_KEY = "fake-key";

  const output = await runCode(`
    import test from "node:test";
    import assert from "node:assert/strict";
    test("no key", () => assert.equal(process.env.GEMINI_API_KEY, undefined));
    test("nor anything else", () => assert.equal(process.env.PATH, undefined));
  `);
  assert.match(output, /^Exit code: 0\n/);
});

test("guardrails: code under test can't start other programs", async () => {
  const output = await runCode(`
    import test from "node:test";
    import assert from "node:assert/strict";
    import { spawnSync } from "node:child_process";
    const denied = { code: "ERR_ACCESS_DENIED" };
    test("spawn", () => assert.throws(() => spawnSync(process.execPath, ["-v"]), denied));
  `);
  assert.match(output, /^Exit code: 0\n/);
});

// Through an open debugger, code under test could run anything it likes
// inside the harness, with the harness's rights and its API key.
test("guardrails: code under test can't open the harness's debugger with a signal", async () => {
  const output = await runCode(`
    import test from "node:test";
    import { setTimeout } from "node:timers/promises";
    test("signal", async () => {
      process.kill(process.ppid, "SIGUSR1");
      await setTimeout(300); // time for a debugger to open
    });
  `);
  const debuggerUrl = inspector.url();
  if (debuggerUrl) inspector.close();

  assert.equal(debuggerUrl, undefined);
  assert.match(output, /^Exit code: 0\n/); // the signal was really sent
});

test("guardrails: a model that never stops calling is stopped by the ceiling", async () => {
  process.env.MAX_TOOL_CALLS = "2";
  const again = turn(call("read_file", { path: "sample.js" }));
  const { requests, log } = await session([again, again, again]);

  assert.equal(requests.length, 2);
  assert.equal(log.at(-1)?.type, "budget_exceeded");
  assert.deepEqual(log.at(-1)?.detail, { used: 2, max: 2 });
});

test("guardrails: the ceiling also cuts off a turn half-way, and the log names what was not run", async () => {
  process.env.MAX_TOOL_CALLS = "1";
  const skipped = { name: "write_file", args: { path: "second.txt", content: "2" } };
  const { requests, questions, log } = await session([
    turn(call("write_file", { path: "first.txt", content: "1" }), call(skipped.name, skipped.args)),
  ]);

  assert.equal(existsSync("workspace/first.txt"), true);
  assert.equal(existsSync("workspace/second.txt"), false);
  assert.equal(questions.length, 1);
  assert.equal(requests.length, 1);

  assert.deepEqual(types(log), [
    ...["tool_call_requested", "tool_call_approved", "tool_call_result"],
    ...["tool_call_requested", "tool_call_denied"],
    "budget_exceeded",
  ]);
  assert.deepEqual(log[4].detail.call, skipped);
  assert.deepEqual(log[5].detail, { used: 1, max: 1 });
});

// ── LAYER 5: OBSERVABILITY ─────────────────────────────────────────────

test("observability: the log records what happened, whatever the model claims", async () => {
  const write = { name: "write_file", args: { path: "sample.js", content: FIXED } };
  const read = { name: "read_file", args: { path: "sample.js" } };
  const { log } = await session(
    [
      turn(call(write.name, write.args)),
      turn(call(read.name, read.args)),
      turn({ text: "I fixed it!" }),
    ],
    ["n"]
  );

  assert.deepEqual(
    log.map(({ type, detail }) => ({ type, detail })),
    [
      { type: "tool_call_requested", detail: write },
      { type: "tool_call_denied", detail: { call: write, reason: "User denied this action." } },
      { type: "tool_call_requested", detail: read },
      { type: "tool_call_approved", detail: { call: read } },
      { type: "tool_call_result", detail: { call: read, result: BROKEN } },
      { type: "run_finished", detail: { summary: "I fixed it!" } },
    ]
  );
  for (const { timestamp } of log) assert.ok(Date.parse(timestamp), "every event has a time");
});

const unusableReplies: [what: string, reply: ModelReply, reason: string][] = [
  ["no candidates", {}, "no reason given"],
  ["a blocked prompt", { promptFeedback: { blockReason: "SAFETY" } }, "SAFETY"],
  ["a candidate without content", { candidates: [{ finishReason: "RECITATION" }] }, "RECITATION"],
  [
    "content without parts",
    { candidates: [{ content: { role: "model" }, finishReason: "MAX_TOKENS" }] },
    "MAX_TOKENS",
  ],
  ["an empty list of parts", turn(), "no reason given"],
  ["blank text", turn({ text: " \n" }), "no reason given"],
];
for (const [what, reply, reason] of unusableReplies) {
  test(`observability: a reply with ${what} ends the run and the log says why`, async () => {
    const { log } = await session([reply]);

    assert.deepEqual(types(log), ["empty_reply"]);
    assert.deepEqual(log[0].detail, { reason });
  });
}
