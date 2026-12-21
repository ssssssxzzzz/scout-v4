/**
 * Slack channel routing — env IDs, overridable from Slack itself.
 * Jacob routes lanes by saying "@Scout route <lane> here" in the target
 * channel; that writes a KV override (Slack routing wins over env).
 * Agents never invent channel IDs. Missing lane IDs are skipped cleanly.
 */

export type SignalLane =
  | "hot_excursions"
  | "facility_events"
  | "lab_moves"
  | "weekly"
  | "digest"
  | "watchlist"
  | "ops";

export type ChannelMap = {
  digest: string | null;
  /** Hot excursions / hot leads (aliases). */
  hotExcursions: string | null;
  facilityEvents: string | null;
  labMoves: string | null;
  weekly: string | null;
  watchlist: string | null;
  ops: string | null;
  digestTeamId: string | null;
  /** @deprecated Phase 1 name — same as hotExcursions when only HOT_LEADS is set. */
  hotLeads: string | null;
};

function envId(...names: string[]): string | null {
  for (const name of names) {
    const v = (process.env[name] ?? "").trim();
    if (v !== "") return v;
  }
  return null;
}

export function loadChannelMap(): ChannelMap {
  // Digest: existing Digests-here secret wins over SCOUT_CHANNEL_DIGEST alias.
  const digest =
    envId("SCOUT_DIGEST_CHANNEL_ID") ?? envId("SCOUT_CHANNEL_DIGEST");
  // Hot excursions prefer the Phase 2 name; HOT_LEADS is the Phase 1 alias.
  const hotExcursions =
    envId("SCOUT_CHANNEL_HOT_EXCURSIONS") ??
    envId("SCOUT_CHANNEL_HOT_LEADS");
  return {
    digest,
    hotExcursions,
    facilityEvents: envId("SCOUT_CHANNEL_FACILITY_EVENTS"),
    labMoves: envId("SCOUT_CHANNEL_LAB_MOVES"),
    weekly: envId("SCOUT_CHANNEL_WEEKLY"),
    watchlist: envId("SCOUT_CHANNEL_WATCHLIST"),
    ops: envId("SCOUT_OPS_CHANNEL_ID"),
    digestTeamId: envId("SCOUT_DIGEST_TEAM_ID"),
    hotLeads: hotExcursions,
  };
}

/** Digest destination only — does not invent a fallback. */
export function resolveDigestChannel(
  map: ChannelMap = loadChannelMap(),
): string | null {
  return map.digest;
}

/** Weekly lane only — skip cleanly when unset (no digest fallback). */
export function resolveWeeklyChannel(
  map: ChannelMap = loadChannelMap(),
): string | null {
  return map.weekly;
}

/** @deprecated Use resolveLaneChannel("hot_excursions"). */
export function resolveHotLeadsChannel(
  map: ChannelMap = loadChannelMap(),
): string | null {
  return map.hotExcursions;
}

export function resolveOpsChannel(
  map: ChannelMap = loadChannelMap(),
): string | null {
  return map.ops;
}

/**
 * Resolve a signal lane to a Slack channel ID.
 * Returns null when that lane's secret is unset — callers must skip, not invent.
 */
export function resolveLaneChannel(
  lane: SignalLane,
  map: ChannelMap = loadChannelMap(),
): string | null {
  switch (lane) {
    case "hot_excursions":
      return map.hotExcursions;
    case "facility_events":
      return map.facilityEvents;
    case "lab_moves":
      return map.labMoves;
    case "weekly":
      return map.weekly;
    case "digest":
      return map.digest;
    case "watchlist":
      return map.watchlist;
    case "ops":
      return map.ops;
    default:
      return null;
  }
}

/** Env/secret names Jacob must set for each lane (for docs / tool hints). */
export function laneSecretNames(lane: SignalLane): string[] {
  switch (lane) {
    case "hot_excursions":
      return ["SCOUT_CHANNEL_HOT_EXCURSIONS", "SCOUT_CHANNEL_HOT_LEADS"];
    case "facility_events":
      return ["SCOUT_CHANNEL_FACILITY_EVENTS"];
    case "lab_moves":
      return ["SCOUT_CHANNEL_LAB_MOVES"];
    case "weekly":
      return ["SCOUT_CHANNEL_WEEKLY"];
    case "digest":
      return ["SCOUT_DIGEST_CHANNEL_ID", "SCOUT_CHANNEL_DIGEST"];
    case "watchlist":
      return ["SCOUT_CHANNEL_WATCHLIST"];
    case "ops":
      return ["SCOUT_OPS_CHANNEL_ID"];
    default:
      return [];
  }
}

export function channelMapSummary(
  map: ChannelMap = loadChannelMap(),
): Record<SignalLane, string | null> {
  return {
    digest: map.digest,
    hot_excursions: map.hotExcursions,
    facility_events: map.facilityEvents,
    lab_moves: map.labMoves,
    weekly: map.weekly,
    watchlist: map.watchlist,
    ops: map.ops,
  };
}

/** KV key holding Slack-set routing overrides: { [lane]: channelId }. */
export const ROUTING_KV_KEY = "routing:channels";

export type RoutingOverrides = Partial<Record<SignalLane, string>>;

export function parseRoutingOverrides(raw: unknown): RoutingOverrides {
  if (!raw) return {};
  try {
    const obj = (typeof raw === "string" ? JSON.parse(raw) : raw) as Record<string, unknown>;
    const out: RoutingOverrides = {};
    for (const lane of ["hot_excursions", "facility_events", "lab_moves", "weekly", "digest", "watchlist", "ops"] as SignalLane[]) {
      const v = obj[lane];
      if (typeof v === "string" && v.trim() !== "") out[lane] = v.trim();
    }
    return out;
  } catch {
    return {};
  }
}

/** Slack-set overrides win over env; env remains the fallback. */
export function applyRoutingOverrides(map: ChannelMap, o: RoutingOverrides): ChannelMap {
  const hot = o.hot_excursions ?? map.hotExcursions;
  return {
    ...map,
    digest: o.digest ?? map.digest,
    hotExcursions: hot,
    hotLeads: hot,
    facilityEvents: o.facility_events ?? map.facilityEvents,
    labMoves: o.lab_moves ?? map.labMoves,
    weekly: o.weekly ?? map.weekly,
    watchlist: o.watchlist ?? map.watchlist,
    ops: o.ops ?? map.ops,
  };
}

export async function loadChannelMapResolved(store: {
  get(key: string): Promise<unknown>;
}): Promise<ChannelMap> {
  const overrides = parseRoutingOverrides(await store.get(ROUTING_KV_KEY));
  return applyRoutingOverrides(loadChannelMap(), overrides);
}

const LANE_ALIASES: Record<string, SignalLane> = {
  "hot-excursions": "hot_excursions",
  hot_excursions: "hot_excursions",
  hot: "hot_excursions",
  excursions: "hot_excursions",
  "hot-leads": "hot_excursions",
  "facility-events": "facility_events",
  facility_events: "facility_events",
  facility: "facility_events",
  events: "facility_events",
  "lab-moves": "lab_moves",
  lab_moves: "lab_moves",
  lab: "lab_moves",
  moves: "lab_moves",
  weekly: "weekly",
  watchlist: "watchlist",
  watch: "watchlist",
  digest: "digest",
  ops: "ops",
};

export function parseLaneName(raw: string): SignalLane | null {
  return LANE_ALIASES[raw.trim().toLowerCase()] ?? null;
}
