import "dotenv/config";
import { runAgent } from "./agent.js";
import { closePrompt } from "./permissions.js";

const task = `
There is a file at sample.js inside the sandbox with a bug, and a
corresponding test file at sample.test.js that currently fails.

1. Read sample.js and sample.test.js to understand what's expected.
2. Run the tests to confirm the current failure.
3. Fix the bug in sample.js.
4. Re-run the tests to confirm they now pass.
5. Only report success once the tests actually pass — do not assume.
`.trim();

runAgent(task)
  .catch((err) => {
    console.error("Agent run failed:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    closePrompt();
  });
