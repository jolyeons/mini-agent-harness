import "dotenv/config";
import readline from "node:readline/promises";
import { stdin, stdout } from "node:process";
import { runAgent } from "./agent.js";
import { callGemini } from "./gemini.js";
import { TASK } from "./task.js";

const rl = readline.createInterface({ input: stdin, output: stdout });

runAgent(TASK, callGemini, (question) => rl.question(question))
  .catch((err) => {
    console.error("Agent run failed:", err);
    process.exitCode = 1;
  })
  .finally(() => {
    rl.close();
  });
