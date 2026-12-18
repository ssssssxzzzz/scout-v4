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
  toolsUsed: string[];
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
  onProgress?: (info: { toolCalls: number; lastTools: string[]; elapsedMs: number }) => void;
  forceFirstTool?: string;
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

  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  let nudges = 0;
  const toolsUsed: string[] = [];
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
        ...(allowTools
          ? {
              tools: defs,
              tool_choice:
                step === 0 && args.forceFirstTool
                  ? { type: "function", function: { name: args.forceFirstTool } }
                  : "auto",
            }
          : {}),
        max_tokens: MAX_TOKENS,
        temperature: 0.3,
      }),
      signal: AbortSignal.timeout(Math.min(remaining, 180_000)),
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
      const finalText = (msg.content ?? "").trim();
      // Guard: a progress narration ("I'm checking…") is not an answer.
      // If tools were available and barely used, push the model to finish.
      const looksLikeProgress =
        (/^(i'?m |i am |let me |checking|searching|looking|working on|one moment|hold on)/i.test(finalText) ||
          /\b(scoring them|checking suppression|might clear the bar|did not return usable|still checking|will follow up)\b/i.test(finalText)) &&
        finalText.length < 600;
      if (looksLikeProgress && toolCalls < maxToolCalls && nudges < 2) {
        nudges++;
        messages.push(msg);
        messages.push({
          role: "user",
          content:
            "That was a progress update, not an answer. Do not narrate. Call the tools you need now (batch independent searches in parallel), then give the final answer with evidence. If data is thin, say what you searched and what came back empty.",
        });
        continue;
      }
      return { text: finalText, toolCalls, toolsUsed, promptTokens, completionTokens };
    }

    messages.push(msg);

    // Execute this step's tool calls in parallel — ZoomInfo latency dominates.
    const results = await Promise.all(
      msg.tool_calls.map(async (call) => {
        let parsed: Record<string, unknown> = {};
        try {
          parsed = JSON.parse(call.function.arguments || "{}") as Record<string, unknown>;
        } catch {
          parsed = {};
        }
        try {
          if (ziNames.has(call.function.name)) {
            return { id: call.id, text: await args.zi.callTool(call.function.name.replace(/^zi_/, ""), parsed) };
          }
          const local = localByName.get(call.function.name);
          if (!local) return { id: call.id, text: JSON.stringify({ error: `unknown tool ${call.function.name}` }) };
          return { id: call.id, text: await local.run(args.ctx, parsed) };
        } catch (e) {
          if (e instanceof ZoomInfoAuthError) throw e; // fail fast — auth will not fix itself inside the loop
          const errMsg = e instanceof Error ? e.message : String(e);
          const isScoops500 = /search_scoops|scoops/i.test(call.function.name) && /500|Internal Server Error/i.test(errMsg);
          return {
            id: call.id,
            text: JSON.stringify({
              error: errMsg,
              note: isScoops500
                ? "ZoomInfo scoops 500s when a search has no description/text anchor (verified by probe). This is NOT zero results. Retry once WITH description keywords (place + facility terms, e.g. 'North Carolina expansion', 'Holly Springs', 'cleanroom'). Never report a 500 as 'no signals found'."
                : "Tool failed once. Do not retry the same call; finish with what you have or report the failure in one line.",
            }),
          };
        }
      }),
    );
    toolCalls += msg.tool_calls.length;
    toolsUsed.push(...msg.tool_calls.map((c) => c.function.name));
    for (const r of results) {
      // ZoomInfo payloads are huge; 15k chars keeps the signal, drops the bloat
      // that was slowing every subsequent model step.
      const trimmed =
        r.text.length > 15_000
          ? `${r.text.slice(0, 15_000)}\n[result truncated at 15000 chars — narrow the search if you need more]`
          : r.text;
      messages.push({ role: "tool", tool_call_id: r.id, content: trimmed });
    }
    // Context budget: if history balloons, stub out the oldest tool results.
    let totalChars = messages.reduce((n, m) => n + (typeof m.content === "string" ? m.content.length : 0), 0);
    for (const m of messages) {
      if (totalChars <= 140_000) break;
      if (m.role === "tool" && typeof m.content === "string" && m.content.length > 2_000) {
        totalChars -= m.content.length - 200;
        m.content = "[earlier tool result trimmed to keep the run fast — re-search narrowly if needed]";
      }
    }
    console.log(
      `[scout] step ${step} tools=[${msg.tool_calls.map((c) => c.function.name).join(",")}] elapsed=${Math.round((Date.now() - startedAt) / 1000)}s ctxChars=${totalChars}`,
    );
    args.onProgress?.({
      toolCalls,
      lastTools: msg.tool_calls.map((c) => c.function.name),
      elapsedMs: Date.now() - startedAt,
    });
  }

  throw new Error(`Run exceeded ${maxToolCalls} tool calls without finishing.`);
}

export { ZoomInfoAuthError, ZoomInfoUnavailableError };
