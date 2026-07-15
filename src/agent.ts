import { ToolCall, ToolName, ToolSchemas } from "./types.js";
import { executeTool } from "./tools.js";
import { requestApproval } from "./permissions.js";
import { Budget } from "./budget.js";
import { logEvent } from "./logger.js";

const API_KEY = process.env.GEMINI_API_KEY;
const MODEL = process.env.GEMINI_MODEL ?? "gemini-2.5-flash";
const API_URL = `https://generativelanguage.googleapis.com/v1beta/models/${MODEL}:generateContent`;

// Hand-written JSON Schema declarations for each tool. These are sent to
// the model so it knows what it's allowed to ask for — but note this is
// just a *description*. The zod schemas in types.ts are what actually
// gets enforced. Never trust the model to have obeyed the declaration;
// always re-validate on the harness side.
const TOOL_DECLARATIONS = [
  {
    name: "list_files",
    description: "List files in a directory inside the sandbox.",
    parameters: {
      type: "object",
      properties: { dir: { type: "string" } },
      required: ["dir"],
    },
  },
  {
    name: "read_file",
    description: "Read the contents of a file inside the sandbox.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
  {
    name: "write_file",
    description: "Overwrite a file inside the sandbox with new content.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "run_tests",
    description: "Run a Node.js test file inside the sandbox and return pass/fail output.",
    parameters: {
      type: "object",
      properties: { path: { type: "string" } },
      required: ["path"],
    },
  },
];

// Minimal shape of what we read out of the Gemini response — trimmed to
// only what this harness uses.
interface GeminiPart {
  text?: string;
  functionCall?: { name: string; args: Record<string, unknown> };
}
interface GeminiResponse {
  candidates?: { content: { role: string; parts: GeminiPart[] } }[];
}

export async function runAgent(task: string) {
  if (!API_KEY) {
    throw new Error("GEMINI_API_KEY is not set. Copy .env.example to .env and add your key.");
  }

  const maxCalls = Number(process.env.MAX_TOOL_CALLS ?? 15);
  const budget = new Budget(maxCalls);

  // ── LAYER 3: CONTEXT & MEMORY ─────────────────────────────────────────
  // `contents` IS the agent's working memory for this run. We deliberately
  // keep it to just the task + the running tool exchange — no unrelated
  // history, no whole-repo dump. Curating what's in here is most of what
  // "context engineering" means in practice.
  const contents: Array<{ role: string; parts: GeminiPart[] }> = [
    { role: "user", parts: [{ text: task }] },
  ];

  while (true) {
    if (!budget.canProceed()) {
      await logEvent({ type: "budget_exceeded", detail: { used: budget.used, max: maxCalls } });
      console.log(`\nBudget exceeded (${maxCalls} tool calls). Stopping.`);
      break;
    }

    const response = await callGemini(contents);
    const candidate = response.candidates?.[0];
    if (!candidate) {
      console.log("No response from model. Stopping.");
      break;
    }

    const parts = candidate.content.parts;
    const functionCallPart = parts.find((p) => p.functionCall);

    if (!functionCallPart?.functionCall) {
      // Model returned plain text with no further tool calls — it
      // considers the task done. Print its summary and stop.
      const finalText = parts.map((p) => p.text ?? "").join("");
      console.log(`\nAgent finished:\n${finalText}`);
      await logEvent({ type: "run_finished", detail: { summary: finalText } });
      break;
    }

    const call: ToolCall = {
      name: functionCallPart.functionCall.name as ToolName,
      args: functionCallPart.functionCall.args,
    };

    contents.push({ role: "model", parts: [{ functionCall: functionCallPart.functionCall }] });

    await logEvent({ type: "tool_call_requested", detail: { ...call } });

    // ── VALIDATION: re-check the model's arguments against our own
    // schema before anything executes, regardless of what the API
    // "promised" it would send.
    const schema = ToolSchemas[call.name];
    const parsed = schema.safeParse(call.args);
    if (!parsed.success) {
      const errorMsg = `Invalid arguments for ${call.name}: ${parsed.error.message}`;
      await logEvent({ type: "tool_call_denied", detail: { call, reason: errorMsg } });
      contents.push(functionResponse(call.name, { error: errorMsg }));
      budget.recordCall();
      continue;
    }

    const approved = await requestApproval(call);
    if (!approved) {
      await logEvent({ type: "tool_call_denied", detail: { call, reason: "user denied" } });
      contents.push(functionResponse(call.name, { error: "User denied this action." }));
      budget.recordCall();
      continue;
    }
    await logEvent({ type: "tool_call_approved", detail: { call } });

    let result: string;
    try {
      result = await executeTool(call);
    } catch (err) {
      result = `Error: ${(err as Error).message}`;
    }

    await logEvent({ type: "tool_call_result", detail: { call, result: result.slice(0, 500) } });
    contents.push(functionResponse(call.name, { output: result }));
    budget.recordCall();
  }
}

function functionResponse(name: string, response: Record<string, unknown>) {
  return {
    role: "function",
    parts: [{ functionResponse: { name, response } }],
  };
}

async function callGemini(
  contents: Array<{ role: string; parts: GeminiPart[] }>
): Promise<GeminiResponse> {
  const res = await fetch(`${API_URL}?key=${API_KEY}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      contents,
      tools: [{ functionDeclarations: TOOL_DECLARATIONS }],
    }),
  });

  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Gemini API error ${res.status}: ${body}`);
  }

  return (await res.json()) as GeminiResponse;
}
