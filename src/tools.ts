/**
 * Scout local tools — deterministic core from v1 lib/, exposed to the LLM
 * as function tools. ZoomInfo MCP tools are merged in by llm.ts (zi_ prefix).
 * Tool names match v1 instructions.md exactly so the salvaged prompts work.
 */
import type { DurableStore } from "./lib/durable-store.ts";
import { scoreLead, type ScoreFactorId } from "./lib/scoring.ts";
import { whyNowFromScore, whyNowFromBreakdown } from "./lib/why-now.ts";
import { checkAlertDedup, recordAlert } from "./lib/alert-dedup.ts";
import { isSuppressed, loadSuppressions, addSuppression, removeSuppression } from "./lib/suppression.ts";
import { loadWatchlist, saveWatchlist } from "./lib/watchlist.ts";
import { loadMuteList, saveMuteList } from "./lib/mute-list.ts";
import { loadLead, ensureLead, markOutcome, checkDayDedupe, recordDayPost } from "./lib/lead-state.ts";
import { DIGEST_TARGET_KV_KEY, parseDigestTarget, digestTargetFromEnv } from "./lib/digest-target.ts";
import { loadChannelMapResolved, resolveLaneChannel, laneSecretNames } from "./lib/channel-map.ts";
import { laneForSignalType, parseLane } from "./lib/lanes.ts";
import { postOps, type OpsKind } from "./lib/ops.ts";
import { buildActCardBlocks, actCardFallbackText, type ActCardInput } from "./lib/act-cards.ts";

export type ToolContext = {
  store: DurableStore;
  zi?: import("./zoominfo.ts").ZoomInfoMcp;
  /** Slack WebClient (Bolt app.client) — typed loosely to avoid SDK coupling here. */
  slack: {
    chat: {
      postMessage: (args: Record<string, unknown>) => Promise<{ ok?: boolean; ts?: string; error?: string }>;
    };
  } | null;
  channelId?: string;
  threadTs?: string;
  userId?: string;
};

export type LocalTool = {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  run: (ctx: ToolContext, args: Record<string, unknown>) => Promise<string>;
};

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const strArr = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];

const FACTOR_KEYS: ScoreFactorId[] = [
  "facility_expansion", "suite_qualification", "shutdown_signal", "cleanroom_validation",
  "landlord_move", "buyer_adjacent_hiring", "intent_site_named", "intent_paired",
  "watchlist_priority", "watchlist_competitor", "rtp_geo", "named_site",
];

function cardFromArgs(raw: Record<string, unknown>): ActCardInput {
  return {
    company: str(raw.company),
    signal: str(raw.signal),
    whyAhp: str(raw.whyAhp),
    ...(str(raw.nextStep) ? { nextStep: str(raw.nextStep) } : {}),
    ...(str(raw.site) ? { site: str(raw.site) } : {}),
    ...(str(raw.rank) ? { rank: str(raw.rank) } : {}),
    ...(str(raw.signalType) ? { signalType: str(raw.signalType) } : {}),
    ...(parseLane(str(raw.lane)) ? { lane: parseLane(str(raw.lane))! } : {}),
  };
}

export const LOCAL_TOOLS: LocalTool[] = [
  {
    name: "search_nc_facility_scoops",
    description:
      "Deterministic NC facility-signal search (probe-verified mechanics). Runs parallel ZoomInfo scoops description-keyword searches for NC pharma/biotech facility moves and returns deduped results with per-query counts. USE THIS FIRST for any North Carolina facility/expansion/shutdown/suite question and for digest facility feeds. Do not hand-roll zi_search_scoops filter stacks for NC facility discovery — they return ZoomInfo 500s or zero.",
    parameters: {
      type: "object",
      properties: {
        days: { type: "number", description: "Lookback window in days (default 180 — facility events are infrequent; use 90 only when explicitly asked for a quarter). Max 365." },
        extraKeywords: { type: "array", items: { type: "string" }, description: "Optional extra description keyword phrases to add." },
      },
    },
    async run(ctx, args) {
      if (!ctx.zi) return JSON.stringify({ ok: false, reason: "zoominfo_unavailable" });
      const days = Math.min(365, Math.max(7, Number(args.days ?? 180) || 180));
      const start = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
      const lean = process.env.SCOUT_LEAN === "1";
      const queries = [
        "Holly Springs",
        "North Carolina expansion",
        "Research Triangle",
        "fill-finish North Carolina",
        "suite qualification",
        "cleanroom North Carolina",
        "hospital expansion North Carolina",
        "laboratory relocation",
        "Fujifilm Holly Springs",
        "Durham biotech",
        "North Carolina shutdown",
        "lab move North Carolina",
        ...(Array.isArray(args.extraKeywords) ? args.extraKeywords.filter((x): x is string => typeof x === "string").slice(0, 4) : []),
      ];
      const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> =>
        Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timed out ${ms}ms`)), ms))]);
      // Credit guardrail: reuse a <12h-old identical search instead of re-burning ZoomInfo credits.
      const effectiveQueries = lean ? [queries[0], queries[1], queries[5], queries[6], queries[7]] : queries;
      const cacheTtlMs = lean ? 7 * 24 * 3_600_000 : 12 * 3_600_000;
      const cacheKey = `nc-scoops-cache:${days}:${effectiveQueries.join("|")}`;
      const cached = (await ctx.store.get(cacheKey)) as { at?: number; payload?: string } | undefined;
      if (cached?.payload && cached.at && Date.now() - cached.at < cacheTtlMs) {
        const parsedCache = JSON.parse(cached.payload) as Record<string, unknown>;
        return JSON.stringify({ ...parsedCache, cached: true, cachedAgeHours: Math.round((Date.now() - cached.at) / 3_600_000) });
      }
      const seen = new Map<string, { company: string; date: string; description: string; query: string }>();
      const perQuery: Array<{ query: string; returned: number; error?: string }> = [];
      // ZoomInfo's MCP server processes slowly/serially (probe: 8 parallel calls took ~2 min).
      // Batch 3 at a time with a 90s per-call budget so queued calls don't time out.
      const runQuery = async (q: string): Promise<void> => {
          try {
            const raw = await withTimeout(
              ctx.zi!.callTool("search_scoops", { description: q, publishedStartDate: start, pageSize: lean ? 5 : 10, sort: "-originalPublishedDate" }),
              90_000,
            );
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            const content = (parsed.content as Array<{ text?: string }> | undefined)?.[0]?.text ?? raw;
            const inner = JSON.parse(content) as { data?: Array<{ id?: string; attributes?: { company?: { name?: string }; description?: string; originalPublishedDate?: string; publishedDate?: string } }> };
            const rows = Array.isArray(inner.data) ? inner.data : [];
            perQuery.push({ query: q, returned: rows.length });
            for (const r of rows) {
              const id = String(r.id ?? `${r.attributes?.company?.name ?? ""}:${(r.attributes?.description ?? "").slice(0, 80)}`);
              if (seen.has(id)) continue;
              seen.set(id, {
                company: r.attributes?.company?.name ?? "(unknown)",
                date: r.attributes?.originalPublishedDate ?? r.attributes?.publishedDate ?? "",
                description: (r.attributes?.description ?? "").slice(0, 400),
                query: q,
              });
            }
          } catch (e) {
            perQuery.push({ query: q, returned: 0, error: e instanceof Error ? e.message.slice(0, 140) : String(e) });
          }
      };
      for (let i = 0; i < effectiveQueries.length; i += 3) {
        await Promise.all(effectiveQueries.slice(i, i + 3).map(runQuery));
      }
      const results = [...seen.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 40);
      const payload = JSON.stringify({
        ok: true,
        windowDays: days,
        publishedStartDate: start,
        perQuery,
        totalUnique: seen.size,
        results,
        note: "Raw description-keyword results — filter to lab/pharma facility relevance yourself; drop housing/retail/office noise. If nothing qualifies, you MUST list the top 5 nearest results (company, date, one-line snippet) with why each was excluded — never a bare none-found. A query error is a failed search, not zero signals.",
      });
      await ctx.store.put(cacheKey, { at: Date.now(), payload });
      return payload;
    },
  },

  {
    name: "score_lead",
    description:
      "Score one AHP lead candidate with config/scoring.yaml weights. Returns total, breakdown, clearsThreshold (~50), signalType, and the deterministic templated whyNow. Call before posting any card.",
    parameters: {
      type: "object",
      properties: {
        company: { type: "string" },
        factors: {
          type: "object",
          properties: Object.fromEntries(FACTOR_KEYS.map((k) => [k, { type: "boolean" }])),
        },
        signalType: { type: "string" },
      },
      required: ["company", "factors"],
    },
    async run(_ctx, args) {
      const factorsRaw = (args.factors ?? {}) as Record<string, unknown>;
      const factors: Partial<Record<ScoreFactorId, boolean>> = {};
      for (const k of FACTOR_KEYS) if (factorsRaw[k] === true) factors[k] = true;
      const score = scoreLead({
        factors,
        ...(str(args.signalType) ? { signalType: str(args.signalType) } : {}),
      });
      const why = whyNowFromScore(score);
      return JSON.stringify({ company: str(args.company), ...score, whyNow: why.whyNow });
    },
  },
  {
    name: "check_lead_alert",
    description:
      "Suppression + 14d cooldown check for a company/signal. Skip the card when shouldAlert is false. After a successful post, call again with record=true.",
    parameters: {
      type: "object",
      properties: {
        company: { type: "string" },
        signalType: { type: "string" },
        score: { type: "number" },
        record: { type: "boolean" },
      },
      required: ["company", "signalType", "score"],
    },
    async run(ctx, args) {
      const company = str(args.company);
      const signalType = str(args.signalType);
      const score = Number(args.score ?? 0);
      const sup = await isSuppressed(ctx.store, company, signalType);
      if (sup.suppressed) {
        return JSON.stringify({
          shouldAlert: false, reason: "suppressed", match: sup.match,
          whyNow: whyNowFromBreakdown({}, { status: "suppressed" }).whyNow,
        });
      }
      const dedup = await checkAlertDedup(ctx.store, company, signalType, score);
      if (args.record === true && dedup.shouldAlert) {
        await recordAlert(ctx.store, company, signalType, score);
      }
      return JSON.stringify(dedup);
    },
  },
  {
    name: "get_watchlist",
    description: "Return the watchlist (competitors, priority, pastWork, customers). Customers = current clients Jacob plugged in. Empty is normal — never invent names.",
    parameters: { type: "object", properties: {} },
    async run(ctx) {
      return JSON.stringify(await loadWatchlist(ctx.store));
    },
  },
  {
    name: "update_watchlist",
    description: "Add or remove watchlist names. lane is competitors, priority, pastWork, or customers (current clients).",
    parameters: {
      type: "object",
      properties: {
        lane: { type: "string", enum: ["competitors", "priority", "pastWork", "customers"] },
        add: { type: "array", items: { type: "string" } },
        remove: { type: "array", items: { type: "string" } },
      },
      required: ["lane"],
    },
    async run(ctx, args) {
      const lane = str(args.lane) as "competitors" | "priority" | "pastWork" | "customers";
      const wl = await loadWatchlist(ctx.store);
      const set = new Set(wl[lane]);
      for (const n of strArr(args.add)) set.add(n.trim());
      for (const n of strArr(args.remove)) set.delete(n.trim());
      wl[lane] = [...set].filter(Boolean);
      await saveWatchlist(ctx.store, wl);
      return JSON.stringify(wl);
    },
  },
  {
    name: "get_mute_list",
    description: "Return mute terms that filter noise before cards.",
    parameters: { type: "object", properties: {} },
    async run(ctx) {
      return JSON.stringify(await loadMuteList(ctx.store));
    },
  },
  {
    name: "update_mute_list",
    description: "Add or remove mute terms.",
    parameters: {
      type: "object",
      properties: {
        add: { type: "array", items: { type: "string" } },
        remove: { type: "array", items: { type: "string" } },
      },
    },
    async run(ctx, args) {
      const ml = await loadMuteList(ctx.store);
      const set = new Set(ml.terms);
      for (const t of strArr(args.add)) set.add(t.trim());
      for (const t of strArr(args.remove)) set.delete(t.trim());
      ml.terms = [...set].filter(Boolean);
      await saveMuteList(ctx.store, ml);
      return JSON.stringify(ml);
    },
  },
  {
    name: "get_suppression_list",
    description: "Return suppressed companies/signals that must not re-alert.",
    parameters: { type: "object", properties: {} },
    async run(ctx) {
      return JSON.stringify(await loadSuppressions(ctx.store));
    },
  },
  {
    name: "update_suppression",
    description: "Add or remove a suppression for a company (optional signalType).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["add", "remove"] },
        company: { type: "string" },
        signalType: { type: "string" },
        reason: { type: "string" },
      },
      required: ["action", "company"],
    },
    async run(ctx, args) {
      if (str(args.action) === "remove") {
        return JSON.stringify(await removeSuppression(ctx.store, str(args.company), str(args.signalType) || undefined));
      }
      return JSON.stringify(
        await addSuppression(ctx.store, {
          company: str(args.company),
          signalType: str(args.signalType) || undefined,
          reason: str(args.reason) || undefined,
        }),
      );
    },
  },
  {
    name: "get_lead_status",
    description: "Who owns a lead and what state it is in (new/claimed/contacted/not_fit/suppressed/won/lost).",
    parameters: {
      type: "object",
      properties: { company: { type: "string" }, signalType: { type: "string" } },
      required: ["company"],
    },
    async run(ctx, args) {
      const lead = await loadLead(ctx.store, str(args.company), str(args.signalType) || "*");
      return JSON.stringify(lead ?? { found: false, company: str(args.company) });
    },
  },
  {
    name: "record_lead_outcome",
    description: "Record a won/lost outcome for a lead from chat (no slash commands).",
    parameters: {
      type: "object",
      properties: {
        company: { type: "string" },
        outcome: { type: "string", enum: ["won", "lost"] },
        signalType: { type: "string" },
        reason: { type: "string" },
      },
      required: ["company", "outcome"],
    },
    async run(ctx, args) {
      const outcome = str(args.outcome) === "won" ? "won" : "lost";
      const r = await markOutcome(ctx.store, {
        company: str(args.company),
        signalType: str(args.signalType) || undefined,
        status: outcome,
        reason: str(args.reason) || undefined,
        ownerSlackId: ctx.userId,
      });
      return JSON.stringify(r);
    },
  },
  {
    name: "get_digest_destination",
    description: "Whether the weekday morning digest has a Slack destination saved.",
    parameters: { type: "object", properties: {} },
    async run(ctx) {
      const target = parseDigestTarget(await ctx.store.get(DIGEST_TARGET_KV_KEY)) ?? digestTargetFromEnv();
      return JSON.stringify({ armed: target !== null, target });
    },
  },
  {
    name: "set_digest_destination",
    description: "Save the current Slack chat as the morning-digest destination. Only when Jacob said 'send morning digests here' / tapped Digests here, with confirm=true.",
    parameters: {
      type: "object",
      properties: { confirm: { type: "boolean" } },
      required: ["confirm"],
    },
    async run(ctx, args) {
      if (args.confirm !== true) return JSON.stringify({ ok: false, reason: "confirm_required" });
      if (!ctx.channelId) return JSON.stringify({ ok: false, reason: "no_channel_context" });
      const target = {
        channelId: ctx.channelId,
        ...(ctx.userId ? { userId: ctx.userId } : {}),
        setAt: new Date().toISOString(),
      };
      await ctx.store.put(DIGEST_TARGET_KV_KEY, target);
      return JSON.stringify({ ok: true, target });
    },
  },
  {
    name: "report_scout_ops",
    description: "Post an ops note (failure, zero_results, auth_error, info) to the ops channel when configured.",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["failure", "zero_results", "auth_error", "info", "heartbeat"] },
        title: { type: "string" },
        detail: { type: "string" },
      },
      required: ["kind", "title"],
    },
    async run(ctx, args) {
      if (!ctx.slack) return JSON.stringify({ ok: false, skipped: true, reason: "no_slack_client" });
      const slack = ctx.slack;
      const r = await postOps(async () => slack as never, str(args.kind) as OpsKind, str(args.title), str(args.detail) || undefined);
      return JSON.stringify(r);
    },
  },
  {
    name: "post_act_cards",
    description:
      "Post ≤3 Slack act cards (Claim / Contacted / Not a fit / Suppress / Prep me / Mute this / Add to watchlist) for kept leads. Include signalType from score_lead.",
    parameters: {
      type: "object",
      properties: {
        cards: {
          type: "array",
          items: {
            type: "object",
            properties: {
              company: { type: "string" }, signal: { type: "string" }, whyAhp: { type: "string" },
              nextStep: { type: "string" }, site: { type: "string" }, rank: { type: "string" },
              signalType: { type: "string" }, lane: { type: "string" },
            },
            required: ["company", "signal", "whyAhp"],
          },
        },
      },
      required: ["cards"],
    },
    async run(ctx, args) {
      if (!ctx.slack || !ctx.channelId) return JSON.stringify({ ok: false, reason: "no_slack_context" });
      const rawCards = Array.isArray(args.cards) ? (args.cards as Record<string, unknown>[]) : [];
      const results: unknown[] = [];
      for (const raw of rawCards.slice(0, 3)) {
        const card = cardFromArgs(raw);
        const posted = await ctx.slack.chat.postMessage({
          channel: ctx.channelId,
          ...(ctx.threadTs ? { thread_ts: ctx.threadTs } : {}),
          text: actCardFallbackText(card),
          blocks: buildActCardBlocks(card),
        });
        if (posted.ok && posted.ts) {
          await ensureLead(ctx.store, {
            company: card.company,
            signalType: card.signalType,
            lane: card.lane ?? laneForSignalType(card.signalType ?? ""),
            channelId: ctx.channelId,
            messageTs: posted.ts,
          });
        }
        results.push({ company: card.company, ok: posted.ok === true, ts: posted.ts, error: posted.error });
      }
      return JSON.stringify({ posted: results });
    },
  },
  {
    name: "route_lead_alerts",
    description:
      "Fan kept cards out to signal-lane channels (hot excursions / facility events / lab moves) when those channel env vars are set. Missing channels skip cleanly. Same company deduped per UTC day.",
    parameters: {
      type: "object",
      properties: {
        cards: {
          type: "array",
          items: {
            type: "object",
            properties: {
              company: { type: "string" }, signal: { type: "string" }, whyAhp: { type: "string" },
              nextStep: { type: "string" }, site: { type: "string" }, rank: { type: "string" },
              signalType: { type: "string" }, lane: { type: "string" },
            },
            required: ["company", "signal", "whyAhp"],
          },
        },
      },
      required: ["cards"],
    },
    async run(ctx, args) {
      if (!ctx.slack) return JSON.stringify({ ok: false, reason: "no_slack_client" });
      const rawCards = Array.isArray(args.cards) ? (args.cards as Record<string, unknown>[]) : [];
      const results: unknown[] = [];
      const map = await loadChannelMapResolved(ctx.store);
      for (const raw of rawCards.slice(0, 3)) {
        const card = cardFromArgs(raw);
        const lane = card.lane ?? laneForSignalType(card.signalType ?? "");
        const channelId = resolveLaneChannel(lane, map);
        if (!channelId) {
          results.push({ company: card.company, lane, skipped: "skipped_missing_channel", hint: `Say "@Scout route ${lane.replace(/_/g, "-")} here" in the target Slack channel, or set ${laneSecretNames(lane).join(" or ")}` });
          continue;
        }
        const dup = await checkDayDedupe(ctx.store, card.company);
        if (dup.duplicate) {
          results.push({ company: card.company, lane, skipped: "already_posted_today" });
          continue;
        }
        const posted = await ctx.slack.chat.postMessage({
          channel: channelId,
          text: actCardFallbackText(card),
          blocks: buildActCardBlocks(card),
        });
        if (posted.ok && posted.ts) {
          await recordDayPost(ctx.store, card.company, { lane, channelId, messageTs: posted.ts });
          await ensureLead(ctx.store, {
            company: card.company, signalType: card.signalType, lane,
            channelId, messageTs: posted.ts,
          });
        }
        results.push({ company: card.company, lane, channelId, ok: posted.ok === true, error: posted.error });
      }
      return JSON.stringify({ routed: results, channelMap: map });
    },
  },
  {
    name: "get_latest_brief",
    description: "Optional scratch only — the last saved brief text. Never treat as live ZoomInfo data.",
    parameters: { type: "object", properties: {} },
    async run(ctx) {
      const raw = await ctx.store.get("scout:latest-brief");
      return JSON.stringify(raw ?? { found: false });
    },
  },
];

export async function saveLatestBrief(store: DurableStore, text: string): Promise<void> {
  await store.put("scout:latest-brief", { text: text.slice(0, 20000), at: new Date().toISOString() });
}
