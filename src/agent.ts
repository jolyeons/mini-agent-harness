import { ToolCall, ToolSchemas, isToolName } from "./types.js";
import { executeTool } from "./tools.js";
import { Ask, requestApproval } from "./permissions.js";
import { Budget } from "./budget.js";
import { logEvent } from "./logger.js";
import { Content, FunctionCall, Model, Part } from "./gemini.js";

// The two things outside the harness are passed in: `model` supplies the
// next turn, `ask` puts a question to the person at the terminal.
// Everything between them is the same code for Gemini, the demo and tests.
export async function runAgent(task: string, model: Model, ask: Ask): Promise<void> {
  const maxCalls = Number(process.env.MAX_TOOL_CALLS ?? 15);
  const budget = new Budget(maxCalls);

  // ── LAYER 3: CONTEXT & MEMORY ─────────────────────────────────────────
  // `contents` IS the agent's working memory for this run. We deliberately
  // keep it to just the task + the running tool exchange — no unrelated
  // history, no whole-repo dump. Curating what's in here is most of what
  // "context engineering" means in practice.
  const contents: Content[] = [{ role: "user", parts: [{ text: task }] }];

  while (true) {
    if (!budget.canProceed()) {
      await logEvent({ type: "budget_exceeded", detail: { used: budget.used, max: maxCalls } });
      console.log(`\nBudget exceeded (${maxCalls} tool calls). Stopping.`);
      break;
    }

    const reply = await model(contents);
    const candidate = reply.candidates?.[0];
    // A blocked or cut-off reply can arrive with no content, or no parts.
    const turn: Content = { role: "model", parts: [], ...candidate?.content };
    const calls = turn.parts.flatMap((p) => p.functionCall ?? []);

    if (calls.length === 0) {
      const summary = turn.parts.map((p) => p.text ?? "").join("");
      if (summary.trim()) {
        // Plain text with no further tool calls — the model considers the
        // task done. Print its summary and stop.
        console.log(`\nAgent finished:\n${summary}`);
        await logEvent({ type: "run_finished", detail: { summary } });
      } else {
        const reason =
          reply.promptFeedback?.blockReason ?? candidate?.finishReason ?? "no reason given";
        console.log(`\nThe model sent nothing to act on (${reason}). Stopping.`);
        await logEvent({ type: "empty_reply", detail: { reason } });
      }
      break;
    }

    // Keep the model's turn exactly as it came, then answer every call in
    // it with one message. The model sees its own results on the next turn.
    contents.push(turn);
    const answers: Part[] = [];
    for (const call of calls) {
      const response = await handleCall(call, budget, ask);
      answers.push({ functionResponse: { id: call.id, name: call.name, response } });
    }
    contents.push({ role: "function", parts: answers });
  }
}

// Everything that stands between a model asking for something and it
// happening, in order: budget, known tool, valid arguments, approval.
// Whatever the outcome, it is logged and returned for the model to read.
async function handleCall(
  requested: FunctionCall,
  budget: Budget,
  ask: Ask
): Promise<Record<string, unknown>> {
  const { name, args = {} } = requested;
  await logEvent({ type: "tool_call_requested", detail: { name, args } });

  async function deny(reason: string) {
    await logEvent({ type: "tool_call_denied", detail: { call: { name, args }, reason } });
    return { error: reason };
  }

  // One turn can hold several calls, so the ceiling is checked per call.
  if (!budget.canProceed()) return deny("Not run: the tool call budget is used up.");
  budget.recordCall();

  if (!isToolName(name)) return deny(`Unknown tool: ${name}`);

  // ── VALIDATION: re-check the model's arguments against our own schema
  // before anything executes, regardless of what the API "promised" it
  // would send.
  const parsed = ToolSchemas[name].safeParse(args);
  if (!parsed.success) return deny(`Invalid arguments for ${name}: ${parsed.error.message}`);

  const call: ToolCall = { name, args };
  if (!(await requestApproval(call, ask))) return deny("User denied this action.");
  await logEvent({ type: "tool_call_approved", detail: { call } });

  let result: string;
  try {
    result = await executeTool(call);
  } catch (err) {
    result = `Error: ${(err as Error).message}`;
  }
  await logEvent({ type: "tool_call_result", detail: { call, result: result.slice(0, 500) } });
  return { output: result };
}
