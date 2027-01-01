/**
 * The two ways in, run as a visitor would: the offline demo and the live
 * agent. Each is started as its own process, with no keyboard attached and
 * with its network access replaced by something that throws.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { TASK } from "../src/task.js";
import { BROKEN, readLog, types, useSandbox } from "./helpers.js";

useSandbox();

/** Runs src/<entry>.ts (compiled) in the sandbox, after the code in `preload`. */
function start(entry: "demo" | "index", preload: string, args: string[] = [], env = {}) {
  const script = fileURLToPath(new URL(`../src/${entry}.js`, import.meta.url));
  const preloadUrl = `data:text/javascript,${encodeURIComponent(preload)}`;
  return spawnSync(process.execPath, ["--import", preloadUrl, script, ...args], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
    env: { TMPDIR: path.resolve("tmp"), ...env }, // and nothing else, so no key
    timeout: 60_000,
  });
}

const NO_NETWORK = `
  import net from "node:net";
  const refuse = () => { throw new Error("This test allows no network."); };
  globalThis.fetch = refuse;
  net.Socket.prototype.connect = refuse;
`;

// ── npm run demo ───────────────────────────────────────────────────────

async function runDemo(...args: string[]) {
  await mkdir("tmp"); // the demo's own temp folder goes here, and away with the sandbox
  const { status, stdout, stderr } = start("demo", NO_NETWORK, args);
  const logPath = /^Audit log: (.+)$/m.exec(stdout)?.[1];
  assert.ok(logPath, `The demo printed no audit log path.\n${stdout}\n${stderr}`);

  const log = await readLog(logPath);
  const results = log
    .filter((event) => event.type === "tool_call_result")
    .map((event) => String(event.detail.result));
  const exitCodes = results.flatMap((result) => /^Exit code: (\d+)/.exec(result)?.[1] ?? []);
  return { status, stdout, log, results, exitCodes };
}

test("demo: offline, a scripted model fails, is refused, tries again and really fixes the bug", async () => {
  const { status, stdout, log, results, exitCodes } = await runDemo();

  assert.match(stdout.split("\n")[0], /script/i, "says up front that it is scripted");
  // What a visitor sees, in order.
  assert.match(
    stdout,
    /Exit code: 1[^]*Path traversal blocked[^]*Approve\?[^]*Exit code: 1[^]*Exit code: 0[^]*^FIXED/m
  );
  assert.equal(stdout.match(/Approve\?/g)?.length, 5, "asks before each of 2 writes and 3 test runs");
  assert.equal(status, 0);

  // The audit log tells the same story.
  assert.deepEqual(exitCodes, ["1", "1", "0"]);
  assert.ok(results.some((result) => result.startsWith("Error: Path traversal blocked")));
  const approved = log.filter((event) => event.type === "tool_call_approved");
  assert.equal(approved.filter((event) => JSON.stringify(event).includes('"write_file"')).length, 2);
  assert.equal(log.at(-1)?.type, "run_finished");
});

test("demo: leaves the folder it was started in as it was, so it can be run again", async () => {
  const before = await readdir(".", { recursive: true });
  await runDemo();

  const after = await readdir(".", { recursive: true });
  assert.deepEqual(after.filter((file) => !file.startsWith("tmp")), before);
  assert.equal(await readFile("workspace/sample.js", "utf-8"), BROKEN);
});

test("demo: --bad-fix scripts a second wrong fix, and the demo admits it", async () => {
  const { status, stdout, exitCodes } = await runDemo("--bad-fix");

  assert.deepEqual(exitCodes, ["1", "1", "1"]);
  assert.match(stdout, /^NOT FIXED/m);
  assert.doesNotMatch(stdout, /^FIXED/m);
  assert.equal(status, 1);
});

test("demo: the verdict comes from the test run, not from the script", async () => {
  // The same script as ever, but now no fix can satisfy the sample's test.
  await writeFile("workspace/sample.test.js", 'throw new Error("never satisfied");\n');
  const { status, stdout } = await runDemo();

  assert.match(stdout, /^NOT FIXED/m);
  assert.doesNotMatch(stdout, /^FIXED/m);
  assert.equal(status, 1);
});

// ── npm start ──────────────────────────────────────────────────────────

test("live: without a key, it says what to do and stops", async () => {
  const { status, stderr } = start("index", NO_NETWORK);

  assert.match(stderr, /GEMINI_API_KEY is not set\. Copy \.env\.example to \.env and add your key\./);
  assert.equal(status, 1);
});

test("live: an error from Gemini stops the run and is shown", async () => {
  const refuses = 'globalThis.fetch = async () => new Response("quota used up", { status: 429 });';
  const { status, stderr } = start("index", refuses, [], { GEMINI_API_KEY: "test-key" });

  assert.match(stderr, /Gemini API error 429: quota used up/);
  assert.ok(!stderr.includes("test-key"), "the key is not in the message");
  assert.equal(status, 1);
});

test("live: with a key, Gemini gets the task and the tools, and its calls go through the harness", async () => {
  // Gemini's side: note each request in a file, ask to read a file, then finish.
  const fakeGemini = `${NO_NETWORK}
    import { appendFileSync } from "node:fs";
    const turns = [
      { functionCall: { name: "read_file", args: { path: "sample.js" } } },
      { text: "Done." },
    ];
    globalThis.fetch = async (url, { method, headers, body }) => {
      const request = { url: String(url), method, headers, body: JSON.parse(body) };
      appendFileSync("requests.jsonl", JSON.stringify(request) + "\\n");
      return Response.json({ candidates: [{ content: { role: "model", parts: [turns.shift()] } }] });
    };
  `;
  const { status, stderr } = start("index", fakeGemini, [], { GEMINI_API_KEY: "test-key" });
  assert.equal(status, 0, stderr);

  const lines = (await readFile("requests.jsonl", "utf-8")).trim().split("\n");
  const [first, second] = lines.map((line) => JSON.parse(line));

  const { origin, pathname } = new URL(first.url);
  assert.equal(
    origin + pathname,
    "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent"
  );
  assert.equal(first.method, "POST");
  assert.ok(JSON.stringify([first.url, first.headers]).includes("test-key"), "the key is sent");

  assert.deepEqual(first.body.contents, [{ role: "user", parts: [{ text: TASK }] }]);
  const declared: { name: string; parameters: { required: string[] } }[] =
    first.body.tools[0].functionDeclarations;
  assert.deepEqual(
    declared.map((tool) => [tool.name, ...tool.parameters.required]),
    [
      ["list_files", "dir"],
      ["read_file", "path"],
      ["write_file", "path", "content"],
      ["run_tests", "path"],
    ]
  );

  // The read really ran: Gemini got the file, and the log has the steps.
  assert.equal(second.body.contents[2].parts[0].functionResponse.response.output, BROKEN);
  assert.deepEqual(types(await readLog("logs/audit.jsonl")), [
    "tool_call_requested",
    "tool_call_approved",
    "tool_call_result",
    "run_finished",
  ]);
});
