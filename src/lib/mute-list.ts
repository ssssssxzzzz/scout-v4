/**
 * Mute list — v2: durable store backed (Postgres in production).
 * v1 used a local JSON file on ephemeral disk, which wiped on every deploy.
 */
import type { DurableStore } from "./durable-store.ts";

export type MuteList = {
  terms: string[];
  notes: string;
};

const KEY = "scout:mute-list";
const DEFAULT_TERMS = ["clinical trials", "earnings", "restaurants"];
const DEFAULT_NOTES =
  "Mute terms filter noise before act cards. Defaults: clinical trials, earnings, restaurants. Edit from Slack via update_mute_list.";

function clean(raw: unknown): MuteList {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return { terms: [...DEFAULT_TERMS], notes: DEFAULT_NOTES };
  }
  const o = raw as Record<string, unknown>;
  const terms = Array.isArray(o.terms)
    ? o.terms.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
    : [...DEFAULT_TERMS];
  return { terms, notes: typeof o.notes === "string" ? o.notes : DEFAULT_NOTES };
}

export async function loadMuteList(store: DurableStore): Promise<MuteList> {
  return clean(await store.get(KEY));
}

export async function saveMuteList(store: DurableStore, data: MuteList): Promise<void> {
  await store.put(KEY, clean(data) as unknown as Record<string, never>);
}
