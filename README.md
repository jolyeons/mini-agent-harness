# Mini Agent Harness

A deliberately small, heavily-commented agent harness. The point isn't the
task it performs (fixing one bug) — it's seeing all five harness layers
in ~250 lines of code you can actually read start to finish, so you can
speak to them concretely in an interview instead of just naming them.

## Setup

```bash
npm install
npm run demo   # a full agent run, offline: no key, no typing
npm test       # the harness's own tests, also offline
```

In the demo the model is a script; the loop, approval gate, test runs and
audit log are the real ones. It works on a temporary copy of `workspace/`.
`npm run demo -- --bad-fix` scripts a second wrong fix, and the run ends
with `NOT FIXED`.

`npm run test:sample` runs the sample's own tests. Two of the three fail
until the bug in `workspace/sample.js` is fixed.

To run it with a real model:

```bash
cp .env.example .env
# Add a free Gemini key from https://aistudio.google.com/apikey to .env
npm start
```

You'll be prompted to approve the `write_file` call when the agent tries
to fix `workspace/sample.js`. Say `y`. Watch it re-run the tests
afterward to verify its own fix before declaring success.

Try setting `AUTO_APPROVE_WRITES=true` in `.env` and re-running (after
resetting the bug — see below) to feel the difference between
per-action approval and intervention-only oversight.

To reset the bug for another run:
```bash
git checkout workspace/sample.js   # if you've put this in git
# or just re-flip `=== 0` back to `=== 1` in workspace/sample.js
```

## The five layers, and where to find them

| Layer | File | What to look at |
|---|---|---|
| **Tool orchestration** | `src/types.ts`, `src/agent.ts` | The model only ever returns a `functionCall`. The harness validates it against a zod schema (`ToolSchemas`) before anything executes — never trusts the API response as already-safe. |
| **Verification loop** | `src/tools.ts` (`run_tests`) | The agent's own test run result gets fed back into `contents` in `agent.ts`, so a failed fix produces a fresh attempt instead of a false "done." |
| **Context & memory** | `agent.ts` (`contents` array) | The working memory for the run is deliberately narrow: task + tool exchange only. No repo dump, no unrelated history. |
| **Guardrails** | `src/tools.ts` (`resolveSafe`), `src/budget.ts`, `src/permissions.ts` | Path-traversal blocking, a hard call-count ceiling, and a read/write permission split. |
| **Observability** | `src/logger.ts`, `logs/audit.jsonl` | Every requested/approved/denied/executed action is appended as its own line — independent of whatever the model's final summary claims happened. |

## Things worth actually breaking, to learn faster

- Comment out the `resolveSafe` check and ask the agent to read
  `../../../etc/passwd` — watch it work, then understand why that's bad.
- Set `MAX_TOOL_CALLS=2` and watch the budget guardrail cut off a
  legitimate run — this is the real tension between safety and task
  completion that harness engineering has to balance.
- Make `run_tests` always return "all tests passed" regardless of
  reality, and watch the agent confidently report success on a still-broken
  fix. This is the clearest possible demo of *why* the verification
  loop has to check ground truth, not model-reported status.

## Interview talking points this exercise gives you

- **"What's the difference between a model and an agent?"** — Point at
  `agent.ts`: the model just returns a `functionCall` object; everything
  that actually *happens* — validation, sandboxing, execution, retry — is
  harness code you wrote, not the model.
- **"How do you keep an agent from doing something destructive?"** —
  `resolveSafe` (can't escape the sandbox), the read/write permission
  split in `permissions.ts`, and the budget ceiling in `budget.ts`.
- **"How does an agent know if its own fix worked?"** — The verification
  loop: `run_tests` output goes back into context, so the model sees its
  own failure and gets another turn, rather than the harness (or a human)
  having to check by hand.
- **"How would you debug a misbehaving agent in production?"** —
  `logs/audit.jsonl`: an append-only, structured record of every action
  requested, approved/denied, and its result — independent of the model's
  self-reported summary.

## Extending it (good next practice steps)

- Swap `run_tests` for a real test runner in a language you use at work.
- Add a second tool that requires a *reason* string, and have the harness
  log the reason alongside the action — a lightweight version of
  agent-generated audit trails used in real systems.
- Try the same task with `AUTO_APPROVE_WRITES=true` and a lower
  `MAX_TOOL_CALLS`, and see how the agent's behavior changes when it has
  less room to retry after a failed fix.
