/**
 * Watchlist — v2: durable store backed (Postgres in production).
 * v1 used a local JSON file on ephemeral disk, which wiped on every deploy.
 */
import type { DurableStore } from "./durable-store.ts";

export type Watchlist = {
  competitors: string[];
  priority: string[];
  pastWork: string[];
  notes: string;
};

const KEY = "scout:watchlist";

const DEFAULT: Watchlist = {
  competitors: [],
  priority: [],
  pastWork: [],
  notes:
    "Empty by default. Add competitors / priority / pastWork from Slack via update_watchlist. Never seed fixed account lists. Prefer pastWork only when Jacob explicitly asks about past wins.",
};

function clean(raw: unknown): Watchlist {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { competitors: [], priority: [], pastWork: [], notes: DEFAULT.notes };
  }
  const o = raw as Record<string, unknown>;
  const arr = (v: unknown): string[] =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
  return {
    competitors: arr(o.competitors),
    priority: arr(o.priority),
    pastWork: arr(o.pastWork),
    notes: typeof o.notes === "string" ? o.notes : DEFAULT.notes,
  };
}

export async function loadWatchlist(store: DurableStore): Promise<Watchlist> {
  return clean(await store.get(KEY));
}

export async function saveWatchlist(store: DurableStore, data: Watchlist): Promise<void> {
  await store.put(KEY, clean(data) as unknown as Record<string, never>);
}
