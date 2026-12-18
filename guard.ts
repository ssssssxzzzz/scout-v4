/**
 * Runaway guardrails — the anti-500M-token layer.
 * - Event dedupe: same Slack event_id never runs twice (durable).
 * - Daily run cap (durable counter per UTC day).
 * - Per-run timeout + tool-call cap enforced by the LLM loop.
 */
import type { DurableStore } from "./lib/durable-store.ts";

export const MAX_RUNS_PER_DAY = Number(process.env.SCOUT_MAX_RUNS_PER_DAY ?? 30);
export const RUN_TIMEOUT_MS = Number(process.env.SCOUT_RUN_TIMEOUT_MS ?? 180_000);
export const MAX_TOOL_CALLS = Number(process.env.SCOUT_MAX_TOOL_CALLS ?? 15);

function utcDay(now = new Date()): string {
  return now.toISOString().slice(0, 10);
}

export async function claimEvent(store: DurableStore, eventId: string): Promise<boolean> {
  if (!eventId) return true;
  const key = `scout:event:${eventId}`;
  const existing = await store.get(key);
  if (existing !== undefined) return false;
  await store.put(key, { at: new Date().toISOString() });
  return true;
}

export async function claimRunSlot(store: DurableStore): Promise<{ ok: boolean; count: number }> {
  const key = `scout:runs:${utcDay()}`;
  const raw = await store.get(key);
  const count =
    raw !== null && typeof raw === "object" && !Array.isArray(raw)
      ? Number((raw as Record<string, unknown>).count ?? 0)
      : 0;
  if (count >= MAX_RUNS_PER_DAY) return { ok: false, count };
  await store.put(key, { count: count + 1, day: utcDay() });
  return { ok: true, count: count + 1 };
}

export async function runsToday(store: DurableStore): Promise<number> {
  const raw = await store.get(`scout:runs:${utcDay()}`);
  if (raw !== null && typeof raw === "object" && !Array.isArray(raw)) {
    return Number((raw as Record<string, unknown>).count ?? 0);
  }
  return 0;
}
