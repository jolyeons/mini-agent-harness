# Mini Agent Harness

A small, commented AI agent harness in TypeScript that you can read from start
to finish. A language model only ever *asks* for things. Everything around it,
which checks the request, runs it, limits it and writes down what happened, is
the harness. This repo shows that part in under 600 lines, comments included.

It is for developers who use coding agents and want to see what sits between
the model and their files. The agent has one job, fixing one bug in
`workspace/sample.js`, so that the layers stay easy to see.

**Status:** finished at this scope, on purpose. See [Scope](#scope).

## Try it

You need Node 22.13 or newer. No API key is needed for the demo or the tests.

```bash
npm install
npm run demo   # a full agent run, offline
npm test       # the harness's own tests, also offline
```

In the demo the model's words and the approvals are scripted. The loop, the
approval gate, the test runs and the audit log are the real ones. The scripted
model gets its first fix wrong, is refused a file outside the sandbox, tries
again and passes. Shortened output:

```text
[scripted model] I'll look for settings outside the sandbox.
  [model is told] read_file: Error: Path traversal blocked: "../.env" resolves outside the sandbox (...)

[scripted model] My first guess is that === is too strict.
  Agent wants to run: write_file
  Approve? (y/n): y   <- scripted answer

[scripted model] I'll check that guess.
  [model is told] run_tests: Exit code: 1

[scripted model] My second guess is that the condition itself is wrong.
[scripted model] I'll check again.
  [model is told] run_tests: Exit code: 0

FIXED: the sample's tests pass.
```

`npm run demo -- --bad-fix` scripts a second wrong fix, and the run ends with
`NOT FIXED`. The verdict comes from the tests, not from the model.

### With a real model

```bash
cp .env.example .env
# Add a Gemini key from https://aistudio.google.com/apikey to .env
npm start
```

The agent asks before it writes a file and before it runs the tests. Answer `y`
and watch it check its own fix. `npm run test:sample` runs the sample's tests
yourself; two of the three fail until the bug is fixed. To put the bug back:

```bash
git checkout workspace/sample.js
```

## The five layers

| Layer | File | What to look at |
|---|---|---|
| **Tool orchestration** | `src/types.ts`, `src/agent.ts` | The model only returns a `functionCall`. The harness checks it against a zod schema (`ToolSchemas`) before anything runs, and refuses tools it doesn't know. |
| **Verification loop** | `src/tools.ts` (`run_tests`) | The real test result goes back to the model, so a failed fix leads to another attempt instead of a false "done". |
| **Context and memory** | `src/agent.ts` (`contents`) | The model sees the task and its own tool exchange, nothing else. |
| **Guardrails** | `src/tools.ts`, `src/permissions.ts`, `src/budget.ts` | Paths can't leave `workspace/`, writes and test runs need a yes, tested code runs with reduced rights, and the number of calls is capped. |
| **Observability** | `src/logger.ts`, `logs/audit.jsonl` | Every requested, approved, denied and executed action gets its own line, whatever the model's summary claims. |

`src/gemini.ts` is the only file that knows which model is on the other end.

## What the guardrails do and don't cover

Running tests means running code the model may have just written. So:

- `run_tests` always asks first. `AUTO_APPROVE_WRITES=true` covers writes only.
- Tested code runs under Node's [permission model](https://nodejs.org/api/permissions.html).
  Its own attempts to write files, read outside `workspace/` or start other
  programs are denied, and it isn't given the harness's environment, where your
  API key is.
- Exit code 0 isn't enough. The harness also wants a report that every test
  ran and passed, so an empty test file is not a pass.
- The tools refuse paths that go through symbolic links.

This limits accidents. It is not a wall against hostile code, and Node says the
same of its permission model. What gets through:

- Tested code can use the network, send signals to your other processes
  (enough to stop the harness, or to open another Node program's debugger),
  follow links already in `workspace/`, and print a fake test report. There is
  no time limit on a run.
- The model may edit the tests as well as the code, and a weaker test is an
  easy way to pass. Your approval of each write is the check on that, so with
  `AUTO_APPROVE_WRITES=true` nobody sees it happen. The prompt for a test run
  shows only the file's path, not its contents.

A harness for untrusted code should run it in a container or virtual machine.

## Things worth breaking

Each of these shows why a layer is there.

- Set `MAX_TOOL_CALLS=2` in `.env` and watch the budget cut off a run that was
  going well. That is the trade-off between safety and finishing the task.
- Set `AUTO_APPROVE_WRITES=true` and feel the difference between approving
  every change and stepping in only when needed.
- Make `run_tests` always return `Exit code: 0`, then run
  `npm run demo -- --bad-fix`. The demo now says `FIXED` over a bug that is
  still there.
- Remove the checks in `resolveSafe` and run `npm test` to see what gets through.

## Scope

One task, four tools, one model provider. More tools, more providers, streaming
and a user interface are left out on purpose: they would add code without adding
a layer. Ideas for your own copy: a second tool that must give a reason, which
the harness logs, or a test runner for another language.

## License

[MIT](LICENSE)
