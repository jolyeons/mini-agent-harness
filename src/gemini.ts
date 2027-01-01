/**
 * The only file that knows which model is on the other end. The loop in
 * agent.ts asks a `Model` for the next turn and never sees where it came
 * from, so the demo and the tests can supply a scripted one instead.
 */

// Minimal shape of the Gemini wire format, trimmed to what this harness
// reads. Real parts can carry more (e.g. `thoughtSignature`), which is why
// the loop sends the model's turn back whole instead of rebuilding it.
export interface FunctionCall {
  id?: string;
  name: string;
  args?: Record<string, unknown>;
}
export interface Part {
  text?: string;
  functionCall?: FunctionCall;
  functionResponse?: { id?: string; name: string; response: Record<string, unknown> };
}
export interface Content {
  role: string;
  parts: Part[];
}
export interface ModelReply {
  candidates?: { content?: Partial<Content>; finishReason?: string }[];
  promptFeedback?: { blockReason?: string };
}
export type Model = (contents: Content[]) => Promise<ModelReply>;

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

export const callGemini: Model = async (contents) => {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not set. Copy .env.example to .env and add your key.");
  }

  const model = process.env.GEMINI_MODEL ?? "gemini-2.5-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;
  const res = await fetch(`${url}?key=${apiKey}`, {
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

  return (await res.json()) as ModelReply;
};
