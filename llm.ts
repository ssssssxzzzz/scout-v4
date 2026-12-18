/**
 * Capped LLM tool loop (OpenAI-compatible chat completions).
 * Works with xAI (https://api.x.ai/v1) or OpenAI (https://api.openai.com/v1)
 * via LLM_BASE_URL / LLM_API_KEY / LLM_MODEL.
 *
 * Hard caps per run (the anti-burn contract):
 * - max tool calls (guard.MAX_TOOL_CALLS), then the model must answer
 * - wall-clock timeout (guard.RUN_TIMEOUT_MS) via AbortSignal
 * - max output tokens per completion (LLM_MAX_TOKENS, default 4000)
 * - tool results truncated; ZoomInfo failures surface as one clean error
 */
import { MAX_TOOL_CALLS, RUN_TIMEOUT_MS } from "./guard.ts";
import { LOCAL_TOOLS, type ToolContext } from "./tools.ts";
import { ZoomInfoMcp, ZoomInfoAuthError, ZoomInfoUnavailableError } from "./zoominfo.ts";

export class LlmNotConfiguredError extends Error {}

type ChatMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
};

export type RunResult = {
  text: string;
  toolCalls: number;
  promptTokens: number;
  completionTokens: number;
};

const BASE_URL = (process.env.LLM_BASE_URL ?? "https://api.x.ai/v1").replace(/\/$/, "");
const MODEL = process.env.LLM_MODEL ?? "";
const MAX_TOKENS = Number(process.env.LLM_MAX_TOKENS ?? 4000);

function llmConfigured(): boolean {
  return Boolean((process.env.LLM_API_KEY ?? "").trim() && MODEL.trim());
}

async function buildToolDefs(zi: ZoomInfoMcp): Promise<{
  defs: Array<Record<string, unknown>>;
  ziNames: Set<string>;
}> {
  const defs: Array<Record<string, unknown>> = LOCAL_TOOLS.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));

  const ziNames = new Set<string>();
  if (zi.configured()) {
    const ziTools = await zi.listTools();
    for (const t of ziTools) {
      // Skip credit-burning / write tools unless explicitly enabled.
      if (/update_gtm_context|bulk|enrich.*bulk/i.test(t.name) && process.env.SCOUT_ALLOW_BULK !== "1") {
        continue;
      }
      const prefixed = `zi_${t.name}`;
      ziNames.add(prefixed);
      defs.push({
        type: "function",
        function: {
          name: prefixed,
          description: `[ZoomInfo] ${t.description}`.slice(0, 1000),
          parameters: t.inputSchema,
        },
      });
    }
  }
  return { defs, ziNames };
}

export async function runBriefing(args: {
  systemPrompt: string;
  userPrompt: string;
  ctx: ToolContext;
  zi: ZoomInfoMcp;
  maxToolCalls?: number;
  timeoutMs?: number;
  history?: Array<{ role: "user" | "assistant"; content: string }>;
}): Promise<RunResult> {
  const maxToolCalls = args.maxToolCalls ?? MAX_TOOL_CALLS;
  const timeoutMs = args.timeoutMs ?? RUN_TIMEOUT_MS;
  if (!llmConfigured()) {
    throw new LlmNotConfiguredError(
      "LLM not configured: set LLM_API_KEY and LLM_MODEL (xAI or OpenAI key).",
    );
  }

  const { defs, ziNames } = await buildToolDefs(args.zi);
  const localByName = new Map(LOCAL_TOOLS.map((t) => [t.name, t]));

  const messages: ChatMessage[] = [
    { role: "system", content: args.systemPrompt },
    ...(args.history ?? []),
    { role: "user", content: args.userPrompt },
  ];

  const deadline = Date.now() + timeoutMs;
  let toolCalls = 0;
  let promptTokens = 0;
  let completionTokens = 0;

  for (let step = 0; step <= maxToolCalls; step++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(`Run timed out after ${timeoutMs}ms (tool calls so far: ${toolCalls}).`);
    }

    const allowTools = toolCalls < maxToolCalls;
    const res = await fetch(`${BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${process.env.LLM_API_KEY}`,
      },
      body: JSON.stringify({
        model: MODEL,
        messages,
        ...(allowTools ? { tools: defs, tool_choice: "auto" } : {}),
        max_tokens: MAX_TOKENS,
        temperature: 0.3,
      }),
      signal: AbortSignal.timeout(Math.min(remaining, 120_000)),
    });

    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new Error(`LLM API failed (HTTP ${res.status}): ${text.slice(0, 300)}`);
    }

    const json = (await res.json()) as {
      choices?: Array<{ message?: ChatMessage }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number };
    };
    promptTokens += json.usage?.prompt_tokens ?? 0;
    completionTokens += json.usage?.completion_tokens ?? 0;

    const msg = json.choices?.[0]?.message;
    if (!msg) throw new Error("LLM returned no message.");

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      return {
        text: (msg.content ?? "").trim(),
        toolCalls,
        promptTokens,
        completionTokens,
      };
    }

    messages.push(msg);

    for (const call of msg.tool_calls) {
      toolCalls++;
      let resultText: string;
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
      } catch {
        parsed = {};
      }

      try {
        if (ziNames.has(call.function.name)) {
          resultText = await args.zi.callTool(call.function.name.replace(/^zi_/, ""), parsed);
        } else {
          const local = localByName.get(call.function.name);
          if (!local) {
            resultText = JSON.stringify({ error: `unknown tool ${call.function.name}` });
          } else {
            resultText = await local.run(args.ctx, parsed);
          }
        }
      } catch (e) {
        if (e instanceof ZoomInfoAuthError) {
          throw e; // fail fast — auth will not fix itself inside the loop
        }
        resultText = JSON.stringify({
          error: e instanceof Error ? e.message : String(e),
          note: "Tool failed once. Do not retry the same call; finish with what you have or report the failure in one line.",
        });
      }

      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: resultText.slice(0, 60_000),
      });
    }
  }

  throw new Error(`Run exceeded ${maxToolCalls} tool calls without finishing.`);
}

export { ZoomInfoAuthError, ZoomInfoUnavailableError };
