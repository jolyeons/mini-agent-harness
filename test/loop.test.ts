/**
 * The five layers, each shown by what an agent session leaves behind:
 * files on disk, what the model was told, what the person was asked, and
 * the audit log. Every test runs the whole loop; see helpers.ts.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { ModelReply } from "../src/gemini.js";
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

  const answers = toldModel(requests[1]);
  assert.equal(answers.length, 5);
  for (const { name, response } of answers) {
    assert.match(String(response.output), /^Error: Path traversal blocked/, name);
  }
  assert.equal(existsSync("escaped.txt"), false);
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

test("guardrails: AUTO_APPROVE_WRITES=true writes without asking", async () => {
  process.env.AUTO_APPROVE_WRITES = "true";
  const { questions } = await session([writeSample(FIXED), done]);

  assert.equal(questions.length, 0);
  assert.equal(await sampleOnDisk(), FIXED);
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
