/**
 * Slack Bolt app in Socket Mode (outbound WebSocket — no public URL needed).
 * Handles: app mentions, DMs, the 1–6 phone menu, Digests-here opt-in,
 * act-card buttons (Claim/Contacted/Not a fit/Suppress/Prep/Mute/Watch),
 * and natural-language won/lost via the briefing loop.
 */
import { App, type BlockAction, type ButtonAction } from "@slack/bolt";
import type { DurableStore } from "./lib/durable-store.ts";
import { claimEvent, claimRunSlot, runsToday, MAX_RUNS_PER_DAY } from "./guard.ts";
import { runBriefing, LlmNotConfiguredError, ZoomInfoAuthError } from "./llm.ts";
import { ZoomInfoMcp } from "./zoominfo.ts";
import { PLAYBOOKS, MENU_TEXT, routeText, isMenuAsk, systemPrompt, morningDigestPrompt, askSystemPrompt } from "./playbooks.ts";
import { saveLatestBrief, type ToolContext } from "./tools.ts";
import { DIGEST_TARGET_KV_KEY } from "./lib/digest-target.ts";
import {
  ACT_ACTION, decodeActCardValue, buildNotFitReasonBlocks, buildResolvedActCardBlocks,
  sectionTextFromBlocks, NOT_FIT_REASONS,
} from "./lib/act-cards.ts";
import { claimLead, markContacted, markOutcome } from "./lib/lead-state.ts";
import { addSuppression } from "./lib/suppression.ts";
import { loadWatchlist, saveWatchlist } from "./lib/watchlist.ts";
import { loadMuteList, saveMuteList } from "./lib/mute-list.ts";
import { postOps } from "./lib/ops.ts";

export type ScoutDeps = {
  store: DurableStore;
  zi: ZoomInfoMcp;
};

function menuBlocks(): Record<string, unknown>[] {
  const btn = (actionId: string, text: string, value: string) => ({
    type: "button",
    action_id: actionId,
    text: { type: "plain_text", text, emoji: false },
    value,
  });
  return [
    { type: "section", text: { type: "mrkdwn", text: MENU_TEXT } },
    {
      type: "actions",
      block_id: "scout_menu_row1",
      elements: [
        btn("scout_menu_1", "1 · Facility moves", "1"),
        btn("scout_menu_2", "2 · Competitors", "2"),
        btn("scout_menu_3", "3 · Priority pulse", "3"),
      ],
    },
    {
      type: "actions",
      block_id: "scout_menu_row2",
      elements: [
        btn("scout_menu_4", "4 · Intent spikes", "4"),
        btn("scout_menu_5", "5 · Prep account", "5"),
        btn("scout_menu_6", "6 · Weekly brief", "6"),
      ],
    },
    {
      type: "actions",
      block_id: "scout_menu_row3",
      elements: [
        btn("scout_cmd_digest", "Morning digest now", "digest"),
        btn("scout_cmd_usage", "Usage & cost", "usage"),
        btn("scout_cmd_routing", "Channel routing", "routing"),
        btn("scout_cmd_schedules", "Schedules", "schedules"),
      ],
    },
    {
      type: "actions",
      block_id: "scout_menu_row4",
      elements: [btn("scout_digests_here", "Send digests to this channel", "digests_here")],
    },
  ];
}

export function createSlackApp(deps: ScoutDeps): App {
  const app = new App({
    token: process.env.SLACK_BOT_TOKEN,
    appToken: process.env.SLACK_APP_TOKEN,
    socketMode: true,
  });

  const { store, zi } = deps;
  const inFlight = new Set<string>(); // channel/thread keys with a live ask run

  async function ops(kind: "failure" | "auth_error" | "info", title: string, detail?: string) {
    const { loadChannelMapResolved } = await import("./lib/channel-map.ts");
    const opsChannel = (await loadChannelMapResolved(store)).ops;
    await postOps(async () => app.client as never, kind, title, detail, opsChannel).catch(() => undefined);
  }


  // ---- Token usage tracking (daily aggregates in Postgres) ----
  type DayUsage = { runs: number; promptTokens: number; completionTokens: number; toolCalls: number };
  const usageKey = (d: Date) => `usage:${d.toISOString().slice(0, 10)}`;
  async function recordUsage(promptTokens: number, completionTokens: number, toolCalls: number): Promise<void> {
    const key = usageKey(new Date());
    const cur = ((await store.get(key)) ?? {}) as Partial<DayUsage>;
    await store.put(key, {
      runs: (cur.runs ?? 0) + 1,
      promptTokens: (cur.promptTokens ?? 0) + promptTokens,
      completionTokens: (cur.completionTokens ?? 0) + completionTokens,
      toolCalls: (cur.toolCalls ?? 0) + toolCalls,
    });
  }
  async function usageReport(): Promise<string> {
    const priceIn = Number(process.env.LLM_PRICE_IN_PER_M ?? 2);
    const priceOut = Number(process.env.LLM_PRICE_OUT_PER_M ?? 6);
    const lines: string[] = [];
    let tRuns = 0, tIn = 0, tOut = 0, tTools = 0;
    for (let i = 0; i < 7; i++) {
      const d = new Date(Date.now() - i * 86_400_000);
      const u = (await store.get(usageKey(d))) as DayUsage | null;
      if (!u) continue;
      const cost = (u.promptTokens / 1e6) * priceIn + (u.completionTokens / 1e6) * priceOut;
      lines.push(`• ${d.toISOString().slice(0, 10)}: ${u.runs} runs, ${u.promptTokens.toLocaleString()} in + ${u.completionTokens.toLocaleString()} out tokens, ${u.toolCalls} tool calls ≈ $${cost.toFixed(2)}`);
      tRuns += u.runs; tIn += u.promptTokens; tOut += u.completionTokens; tTools += u.toolCalls;
    }
    if (lines.length === 0) return "No usage recorded yet — counting starts with the next run after this update deployed.";
    const totalCost = (tIn / 1e6) * priceIn + (tOut / 1e6) * priceOut;
    return `*Scout token usage (last 7 days)*\n${lines.join("\n")}\n*Total:* ${tRuns} runs, ${(tIn + tOut).toLocaleString()} tokens, ${tTools} tool calls ≈ *$${totalCost.toFixed(2)}* (at $${priceIn}/$${priceOut} per 1M; xAI console is the billing source of truth). Daily run cap: ${MAX_RUNS_PER_DAY}.`;
  }

  async function runPlaybook(args: {
    playbook: number;
    extra: string;
    channelId: string;
    threadTs?: string;
    userId?: string;
    say: (msg: Record<string, unknown>) => Promise<unknown>;
  }): Promise<void> {
    const slot = await claimRunSlot(store);
    if (!slot.ok) {
      await args.say({
        text: `Scout hit today's run cap (${MAX_RUNS_PER_DAY}). Try again tomorrow, or raise SCOUT_MAX_RUNS_PER_DAY.`,
        ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
      });
      return;
    }

    await args.say({
      text: "On it — pulling ZoomInfo signals and scoring against the AHP bar. One run, no spam.",
      ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
    });

    const ctx: ToolContext = {
      store,
      zi,
      slack: app.client as unknown as ToolContext["slack"],
      channelId: args.channelId,
      threadTs: args.threadTs,
      userId: args.userId,
    };

    const isDigest = args.playbook === 0;
    const pb = isDigest ? null : PLAYBOOKS[args.playbook];
    const sys = systemPrompt(isDigest ? ["morning-digest", "three-feeds"] : (pb?.skills ?? []));
    const user = isDigest ? morningDigestPrompt() : pb!.prompt(args.extra);

    try {
      let result = await runBriefing({ systemPrompt: sys, userPrompt: user, ctx, zi, maxToolCalls: 25, timeoutMs: 300_000 });
      if (isDigest || args.playbook === 6) {
        const { digestLooksComplete, DIGEST_FINISH_PROMPT } = await import("./playbooks.ts");
        if (!digestLooksComplete(result.text, result.toolsUsed)) {
          const finish = await runBriefing({
            systemPrompt: sys,
            userPrompt: `${DIGEST_FINISH_PROMPT}\n\nYour unfinished draft was:\n${result.text.slice(0, 2000)}`,
            ctx,
            zi,
            maxToolCalls: 15,
            timeoutMs: 240_000,
          });
          result = {
            ...finish,
            toolCalls: result.toolCalls + finish.toolCalls,
            toolsUsed: [...result.toolsUsed, ...finish.toolsUsed],
            promptTokens: result.promptTokens + finish.promptTokens,
            completionTokens: result.completionTokens + finish.completionTokens,
          };
          if (!digestLooksComplete(result.text, result.toolsUsed)) {
            await ops("failure", "digest incomplete after finish pass", result.text.slice(0, 400));
            result = { ...result, text: `${result.text}\n\n(Digest incomplete — Scout could not finish scoring/routing this run. Ops has been notified; rerun with \`morning digest\`.)` };
          }
        }
      }
      const text = result.text || "No result returned. Check ops channel / logs.";
      await saveLatestBrief(store, text);
      await recordUsage(result.promptTokens, result.completionTokens, result.toolCalls);
      await args.say({
        text: text.slice(0, 38000),
        ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
      });
      console.log(
        `[scout] run ok playbook=${args.playbook} tools=${result.toolCalls} tokens=${result.promptTokens}+${result.completionTokens} runsToday=${await runsToday(store)}`,
      );
    } catch (e) {
      if (e instanceof ZoomInfoAuthError) {
        await args.say({
          text: "ZoomInfo auth failed — Scout can't pull live data. The service-account credentials need fixing (ops has the detail). No briefing was invented.",
          ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
        });
        await ops("auth_error", "ZoomInfo auth failed during briefing", e.message);
        return;
      }
      if (e instanceof LlmNotConfiguredError) {
        await args.say({
          text: "Scout's LLM key isn't set yet (LLM_API_KEY / LLM_MODEL). Menu and buttons work; briefings need that key.",
          ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
        });
        await ops("failure", "LLM not configured", e.message);
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      await args.say({
        text: `Scout run failed: ${msg.slice(0, 300)}`,
        ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
      });
      await ops("failure", "Briefing run failed", msg.slice(0, 500));
    }
  }


  /** Ask mode: open-ended plain-language ZoomInfo research with thread memory. */
  async function runAsk(args: {
    text: string;
    channelId: string;
    threadTs?: string;
    userId?: string;
    say: (msg: Record<string, unknown>) => Promise<unknown>;
  }): Promise<void> {
    const flightKey = `${args.channelId}:${args.threadTs ?? "main"}`;
    if (inFlight.has(flightKey)) {
      await args.say({
        text: "Still working on your last question — one at a time so the answers stay grounded. I'll post it here when it lands.",
        ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
      });
      return;
    }
    inFlight.add(flightKey);
    try {
    const slot = await claimRunSlot(store);
    if (!slot.ok) {
      await args.say({
        text: `Scout hit today's run cap (${MAX_RUNS_PER_DAY}). Try again tomorrow, or raise SCOUT_MAX_RUNS_PER_DAY.`,
        ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
      });
      return;
    }

    const histKey = args.threadTs
      ? `ask-history:${args.channelId}:${args.threadTs}`
      : `ask-history:${args.channelId}:${args.userId ?? "anon"}`;
    const rawHist = await store.get(histKey);
    const prior = (Array.isArray(rawHist) ? rawHist : []) as Array<{ role: "user" | "assistant"; content: string }>;

    // Ack in place, then edit the ack into the final answer (one message).
    let ackTs: string | undefined;
    try {
      const ack = (await args.say({
        text: "On it — searching ZoomInfo…",
        ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
      })) as { ts?: string } | undefined;
      ackTs = ack?.ts;
    } catch { /* ack is best-effort */ }

    const deliver = async (text: string) => {
      if (ackTs) {
        try {
          await app.client.chat.update({ channel: args.channelId, ts: ackTs, text: text.slice(0, 38000) });
          return;
        } catch { /* fall through to a fresh message */ }
      }
      await args.say({ text: text.slice(0, 38000), ...(args.threadTs ? { thread_ts: args.threadTs } : {}) });
    };

    const ctx: ToolContext = {
      store,
      zi,
      slack: app.client as unknown as ToolContext["slack"],
      channelId: args.channelId,
      threadTs: args.threadTs,
      userId: args.userId,
    };

    try {
      let lastProgressAt = 0;
      const facilityQuestion =
        /\b(facilit|expansion|shutdown|suite|cleanroom|fill-finish|relocat|decontamination|aHP)\b/i.test(args.text) &&
        /\b(north carolina|\bNC\b|raleigh|durham|holly springs|morrisville|research triangle|\bRTP\b)/i.test(args.text);
      const result = await runBriefing({
        systemPrompt: askSystemPrompt(),
        userPrompt: args.text,
        ctx,
        zi,
        maxToolCalls: Number(process.env.SCOUT_ASK_MAX_TOOL_CALLS ?? 15),
        timeoutMs: Number(process.env.SCOUT_ASK_TIMEOUT_MS ?? 300_000),
        history: prior.slice(-12),
        ...(facilityQuestion ? { forceFirstTool: "search_nc_facility_scoops" } : {}),
        onProgress: ({ toolCalls, elapsedMs }) => {
          const now = Date.now();
          if (!ackTs || now - lastProgressAt < 8_000) return;
          lastProgressAt = now;
          const secs = Math.round(elapsedMs / 1000);
          void app.client.chat
            .update({
              channel: args.channelId,
              ts: ackTs,
              text: `On it — searching ZoomInfo… (${toolCalls} searches done, ${secs}s in)`,
            })
            .catch(() => undefined);
        },
      });
      const text = result.text || "No result returned. Check ops channel / logs.";
      await deliver(text);
      // History hygiene: never persist failure conclusions — they poison later
      // runs into repeating "unavailable" without searching (observed Dec 18).
      const failureAnswer = /unavailable|server error|no matching .* signals found|no .* signals found/i.test(text) && result.toolCalls === 0;
      const next = failureAnswer
        ? prior.slice(-12)
        : [
            ...prior,
            { role: "user" as const, content: args.text.slice(0, 4000) },
            { role: "assistant" as const, content: text.slice(0, 4000) },
          ].slice(-12);
      await store.put(histKey, next);
      await recordUsage(result.promptTokens, result.completionTokens, result.toolCalls);
      console.log(
        `[scout] ask ok tools=${result.toolCalls} tokens=${result.promptTokens}+${result.completionTokens} runsToday=${await runsToday(store)}`,
      );
    } catch (e) {
      if (e instanceof ZoomInfoAuthError) {
        await deliver("ZoomInfo auth failed — Scout can't pull live data. The service-account credentials need fixing (ops has the detail). No answer was invented.");
        await ops("auth_error", "ZoomInfo auth failed during ask", e.message);
        return;
      }
      if (e instanceof LlmNotConfiguredError) {
        await deliver("Scout's LLM key isn't set yet (LLM_API_KEY / LLM_MODEL). Menu and buttons work; research answers need that key.");
        await ops("failure", "LLM not configured", e.message);
        return;
      }
      const msg = e instanceof Error ? e.message : String(e);
      await deliver(`Scout run failed: ${msg.slice(0, 300)}`);
      await ops("failure", "Ask run failed", msg.slice(0, 500));
    }
    } finally {
      inFlight.delete(flightKey);
    }
  }

  async function handleText(args: {
    text: string;
    channelId: string;
    threadTs?: string;
    userId?: string;
    say: (msg: Record<string, unknown>) => Promise<unknown>;
  }): Promise<void> {
    const text = args.text.replace(/<@[^>]+>/g, "").trim();

    // --- Slack-native channel routing ---
    const routeMatch = text.match(/^route\s+([a-z0-9_-]+)\s+here\b/i);
    const unrouteMatch = text.match(/^unroute\s+([a-z0-9_-]+)\b/i);
    if (routeMatch || unrouteMatch || /^routing\b/i.test(text)) {
      const { ROUTING_KV_KEY, parseRoutingOverrides, parseLaneName, loadChannelMapResolved } =
        await import("./lib/channel-map.ts");
      const overrides = parseRoutingOverrides(await store.get(ROUTING_KV_KEY));
      if (/^routing\b/i.test(text)) {
        const map = await loadChannelMapResolved(store);
        const fmt = (id: string | null) => (id ? `<#${id}>` : "not set");
        await args.say({
          text: [
            "*Scout channel routing*",
            `• digest → ${fmt(map.digest)}`,
            `• hot-excursions → ${fmt(map.hotExcursions)}`,
            `• facility-events → ${fmt(map.facilityEvents)}`,
            `• lab-moves → ${fmt(map.labMoves)}`,
            `• weekly → ${fmt(map.weekly)}`,
            `• watchlist → ${fmt(map.watchlist)}`,
            `• ops → ${fmt(map.ops)}`,
            "Change one: go to that channel and say `@Scout route <lane> here`. Clear one: `@Scout unroute <lane>`.",
          ].join("\n"),
          ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
        });
        return;
      }
      const lane = parseLaneName((routeMatch ?? unrouteMatch)![1]);
      if (!lane) {
        await args.say({
          text: "Lanes: `hot-excursions`, `facility-events`, `lab-moves`, `weekly`, `watchlist`, `digest`, `ops`. Example: `@Scout route watchlist here`",
          ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
        });
        return;
      }
      if (routeMatch) {
        overrides[lane] = args.channelId;
        await store.put(ROUTING_KV_KEY, overrides);
        if (lane === "digest") {
          await store.put(DIGEST_TARGET_KV_KEY, {
            channelId: args.channelId,
            ...(args.userId ? { userId: args.userId } : {}),
            setAt: new Date().toISOString(),
          });
        }
        await args.say({
          text: `Routed *${lane.replace(/_/g, "-")}* → this channel (<#${args.channelId}>). Takes effect immediately.`,
          ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
        });
      } else {
        delete overrides[lane];
        await store.put(ROUTING_KV_KEY, overrides);
        await args.say({
          text: `Cleared Slack routing for *${lane.replace(/_/g, "-")}* (falls back to the Railway variable if one is set).`,
          ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
        });
      }
      return;
    }

    // --- Editable watchlist (plain commands, no LLM) ---
    const watchAdd = text.match(/^watch\s+add\s+(.+?)(?:\s+as\s+(customer|competitor|past\s*work|priority))?\s*$/i);
    const watchRemove = text.match(/^watch\s+remove\s+(.+)$/i);
    if (watchAdd || watchRemove || /^watch\s+list\b/i.test(text) || /^watchlist\b/i.test(text)) {
      const wl = await loadWatchlist(store);
      const laneName = (l: string) => (l === "pastWork" ? "past work" : l);
      const fmtList = () => {
        const line = (label: string, names: string[]) => `• *${label}:* ${names.length ? names.join(", ") : "—"}`;
        return [
          "*Scout watchlist*",
          line("Customers (current clients)", wl.customers),
          line("Priority (tentative targets)", wl.priority),
          line("Competitors", wl.competitors),
          line("Past work", wl.pastWork),
          "Edit: `watch add <company>` · `watch add <company> as customer` · `watch remove <company>` · `watch pulse` (fresh signals now).",
        ].join("\n");
      };
      if (watchAdd) {
        const name = watchAdd[1].trim();
        const kind = (watchAdd[2] ?? "priority").toLowerCase().replace(/\s+/g, "");
        const lane = (kind === "customer" ? "customers" : kind === "competitor" ? "competitors" : kind === "pastwork" ? "pastWork" : "priority") as "customers" | "competitors" | "pastWork" | "priority";
        if (!wl[lane].some((n) => n.toLowerCase() === name.toLowerCase())) wl[lane].push(name);
        await saveWatchlist(store, wl);
        await args.say({ text: `Watching *${name}* (${laneName(lane)}). It joins the Monday pulse in the watchlist channel.\n${fmtList()}`, ...(args.threadTs ? { thread_ts: args.threadTs } : {}) });
        return;
      }
      if (watchRemove) {
        const name = watchRemove[1].trim();
        let removed = 0;
        for (const lane of ["customers", "priority", "competitors", "pastWork"] as const) {
          const before = wl[lane].length;
          wl[lane] = wl[lane].filter((n) => n.toLowerCase() !== name.toLowerCase());
          removed += before - wl[lane].length;
        }
        await saveWatchlist(store, wl);
        await args.say({ text: removed ? `Removed *${name}* from the watchlist.\n${fmtList()}` : `*${name}* isn't on the watchlist.\n${fmtList()}`, ...(args.threadTs ? { thread_ts: args.threadTs } : {}) });
        return;
      }
      await args.say({ text: fmtList(), ...(args.threadTs ? { thread_ts: args.threadTs } : {}) });
      return;
    }
    if (/^watch\s+pulse\b/i.test(text)) {
      const { WATCHLIST_PULSE_PROMPT } = await import("./playbooks.ts");
      await runPlaybook({
        playbook: 3,
        extra: WATCHLIST_PULSE_PROMPT,
        channelId: args.channelId,
        threadTs: args.threadTs,
        userId: args.userId,
        say: args.say,
      });
      return;
    }

    if (/^probe\b/i.test(text)) {
      const iso = (d: Date) => d.toISOString().slice(0, 10);
      const start180 = iso(new Date(Date.now() - 180 * 86_400_000));
      const start90 = iso(new Date(Date.now() - 90 * 86_400_000));
      const variants: Array<{ label: string; args: Record<string, unknown> }> = [
        { label: "A sanity: date only (180d)", args: { publishedStartDate: start180, pageSize: 3 } },
        { label: "B description=expansion (180d)", args: { description: "expansion", publishedStartDate: start180, pageSize: 3 } },
        { label: "C description='North Carolina' (180d)", args: { description: "North Carolina", publishedStartDate: start180, pageSize: 3 } },
        { label: "D state=NC only (180d)", args: { state: "NC", publishedStartDate: start180, pageSize: 3 } },
        { label: "E state=NC + description=expansion (90d)", args: { state: "NC", description: "expansion", publishedStartDate: start90, pageSize: 3 } },
        { label: "F scoopTypes=['Facilities Relocation / Expansion'] (180d)", args: { scoopTypes: ["Facilities Relocation / Expansion"], publishedStartDate: start180, pageSize: 3 } },
        { label: "G description=Fujifilm (180d)", args: { description: "Fujifilm", publishedStartDate: start180, pageSize: 3 } },
        { label: "H state=NC + locationSearchType=PersonOrHQ (180d)", args: { state: "NC", locationSearchType: "PersonOrHQ", publishedStartDate: start180, pageSize: 3 } },
      ];
      await args.say({
        text: "Running probe — 8 raw ZoomInfo searches in parallel, results in under a minute…",
        ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
      });
      const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> =>
        Promise.race([p, new Promise<T>((_, rej) => setTimeout(() => rej(new Error(`timed out after ${ms}ms`)), ms))]);
      const lines: string[] = ["*ZoomInfo scoops probe* (raw counts, no LLM)"];
      const settled = await Promise.all(
        variants.map(async (v) => {
          try {
            const raw = await withTimeout(zi.callTool("search_scoops", v.args), 30_000);
            return { v, raw, error: null as string | null };
          } catch (e) {
            return { v, raw: "", error: e instanceof Error ? e.message.slice(0, 160) : String(e) };
          }
        }),
      );
      for (const { v, raw, error } of settled) {
        if (error) {
          lines.push(`*${v.label}* → ERROR ${error}`);
          continue;
        }
        try {
          let count = "?";
          let sample = "";
          try {
            const parsed = JSON.parse(raw) as Record<string, unknown>;
            const content = (parsed.content as Array<{ text?: string }> | undefined)?.[0]?.text ?? raw;
            const inner = JSON.parse(content) as Record<string, unknown>;
            const arr = (inner.results ?? inner.data ?? inner.scoops ?? inner.items) as unknown[] | undefined;
            const total = inner.totalCount ?? inner.total ?? inner.count;
            count = Array.isArray(arr) ? `${arr.length} returned${total !== undefined ? ` / total ${String(total)}` : ""}` : `total=${String(total ?? "?")}`;
            sample = content.replace(/\s+/g, " ").slice(0, 220);
          } catch {
            sample = raw.replace(/\s+/g, " ").slice(0, 220);
          }
          lines.push(`*${v.label}* → ${count}\n  ${sample}`);
        } catch {
          lines.push(`*${v.label}* → (unparseable result) ${raw.replace(/\s+/g, " ").slice(0, 160)}`);
        }
      }
      await args.say({ text: lines.join("\n").slice(0, 12000), ...(args.threadTs ? { thread_ts: args.threadTs } : {}) });
      return;
    }

    if (/^schema\b/i.test(text)) {
      try {
        const tools = await zi.listTools();
        const interesting = tools.filter((tl) => /scoop|intent|search|company/i.test(tl.name));
        const lines: string[] = [`*ZoomInfo tools (${tools.length} total)*`];
        for (const tl of tools) lines.push(`• zi_${tl.name}`);
        lines.push("", "*Parameter schemas (search/scoops/intent/company tools)*");
        for (const tl of interesting) {
          const props = (tl.inputSchema?.properties ?? {}) as Record<string, Record<string, unknown>>;
          const required = Array.isArray(tl.inputSchema?.required) ? (tl.inputSchema.required as string[]) : [];
          const parts = Object.entries(props).map(([k, v]) => {
            const type = typeof v.type === "string" ? v.type : "any";
            const en = Array.isArray(v.enum) ? ` enum=[${(v.enum as unknown[]).slice(0, 12).join("|")}]` : "";
            return `${k}:${type}${required.includes(k) ? "*" : ""}${en}`;
          });
          lines.push(`*zi_${tl.name}* — ${parts.join(", ") || "(no params)"}`);
        }
        await args.say({ text: lines.join("\n").slice(0, 12000), ...(args.threadTs ? { thread_ts: args.threadTs } : {}) });
      } catch (e) {
        await args.say({ text: `Schema dump failed: ${e instanceof Error ? e.message.slice(0, 300) : String(e)}`, ...(args.threadTs ? { thread_ts: args.threadTs } : {}) });
      }
      return;
    }

    if (text.length < 40 && /\b(version|build)\b/i.test(text)) {
      const { SCOUT_BUILD } = await import("./playbooks.ts");
      await args.say({
        text: `Scout build: ${SCOUT_BUILD} · model: ${process.env.LLM_MODEL ?? "(default)"}`,
        ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
      });
      return;
    }

    if (/send morning digests here/i.test(text)) {
      await store.put(DIGEST_TARGET_KV_KEY, {
        channelId: args.channelId,
        ...(args.userId ? { userId: args.userId } : {}),
        setAt: new Date().toISOString(),
      });
      await args.say({
        text: "Digests here — weekday morning digest (≈7am ET) will post in this chat. Monday weekly ≈8am ET also runs.",
        ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
      });
      return;
    }

    if (/schedules?|when do you (fire|run)|only monday/i.test(text)) {
      const { parseDigestTarget, digestTargetFromEnv } = await import("./lib/digest-target.ts");
      const armed = (parseDigestTarget(await store.get(DIGEST_TARGET_KV_KEY)) ?? digestTargetFromEnv()) !== null;
      await args.say({
        text:
          `Two schedules:\n• Weekday morning digest — Mon–Fri ≈7am ET (Slack delivery ${armed ? "*armed*" : "*not armed yet* — say `send morning digests here`"})\n• Monday weekly brief — ≈8am ET\nYou can also DM \`morning digest\` or \`weekly brief\` any time.`,
        ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
      });
      return;
    }

    if (/^(usage|tokens?|spend|cost)\b/i.test(text)) {
      await args.say({
        text: await usageReport(),
        ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
      });
      return;
    }

    if (isMenuAsk(text)) {
      await args.say({
        text: MENU_TEXT,
        blocks: menuBlocks(),
        ...(args.threadTs ? { thread_ts: args.threadTs } : {}),
      });
      return;
    }

    const routed = routeText(text);
    if (routed) {
      await runPlaybook({
        playbook: routed.playbook,
        extra: routed.extra,
        channelId: args.channelId,
        threadTs: args.threadTs,
        userId: args.userId,
        say: args.say,
      });
      return;
    }

    // Plain-language question -> Ask mode (open ZoomInfo research).
    await runAsk({
      text,
      channelId: args.channelId,
      threadTs: args.threadTs,
      userId: args.userId,
      say: args.say,
    });
  }

  app.event("app_mention", async ({ event, say }) => {
    const fresh = await claimEvent(store, (event as { event_id?: string }).event_id ?? event.ts);
    if (!fresh) return;
    await handleText({
      text: event.text ?? "",
      channelId: event.channel,
      threadTs: event.thread_ts,
      userId: event.user,
      say: async (m) => say(m as never),
    });
  });

  app.message(async ({ message, say }) => {
    const m = message as {
      subtype?: string; bot_id?: string; channel_type?: string;
      text?: string; channel: string; ts: string; thread_ts?: string; user?: string;
      event_id?: string;
    };
    if (m.subtype || m.bot_id) return;
    if (m.channel_type !== "im") return; // DMs only; channels use @mention
    const fresh = await claimEvent(store, m.event_id ?? m.ts);
    if (!fresh) return;
    await handleText({
      text: m.text ?? "",
      channelId: m.channel,
      threadTs: m.thread_ts,
      userId: m.user,
      say: async (msg) => say(msg as never),
    });
  });

  // Menu buttons
  for (let n = 1; n <= 6; n++) {
    app.action(`scout_menu_${n}`, async ({ ack, body, client }) => {
      await ack();
      const b = body as BlockAction;
      const channelId = b.channel?.id ?? "";
      const threadTs = b.message?.ts;
      const say = async (m: Record<string, unknown>) =>
        client.chat.postMessage({ channel: channelId, ...m } as never);
      if (n === 5) {
        await say({ text: "Prep which account? Reply `prep <company>` (e.g. `prep Fujifilm Holly Springs`).", ...(threadTs ? { thread_ts: threadTs } : {}) });
        return;
      }
      await runPlaybook({
        playbook: n, extra: "", channelId, threadTs,
        userId: b.user?.id, say,
      });
    });
  }

  app.action("scout_digests_here", async ({ ack, body, client }) => {
    await ack();
    const b = body as BlockAction;
    const channelId = b.channel?.id ?? "";
    await store.put(DIGEST_TARGET_KV_KEY, {
      channelId,
      ...(b.user?.id ? { userId: b.user.id } : {}),
      setAt: new Date().toISOString(),
    });
    await client.chat.postMessage({ channel: channelId, text: "Digests here — weekday morning digest (≈7am ET) will post in this chat.", ...(b.message?.ts ? { thread_ts: b.message.ts } : {}) });
  });

  // Quick-command menu buttons
  app.action("scout_cmd_digest", async ({ ack, body, client }) => {
    await ack();
    const b = body as BlockAction;
    const channelId = b.channel?.id ?? "";
    const say = async (m: Record<string, unknown>) =>
      client.chat.postMessage({ channel: channelId, ...m } as never);
    await runPlaybook({ playbook: 0, extra: "", channelId, threadTs: b.message?.ts, userId: b.user?.id, say });
  });
  app.action("scout_cmd_usage", async ({ ack, body, client }) => {
    await ack();
    const b = body as BlockAction;
    await client.chat.postMessage({ channel: b.channel?.id ?? "", text: await usageReport(), ...(b.message?.ts ? { thread_ts: b.message.ts } : {}) });
  });
  app.action("scout_cmd_routing", async ({ ack, body, client }) => {
    await ack();
    const b = body as BlockAction;
    const { loadChannelMapResolved } = await import("./lib/channel-map.ts");
    const map = await loadChannelMapResolved(store);
    const fmt = (id: string | null) => (id ? `<#${id}>` : "not set");
    await client.chat.postMessage({
      channel: b.channel?.id ?? "",
      text: [
        "*Scout channel routing*",
        `• digest → ${fmt(map.digest)}`,
        `• hot-excursions → ${fmt(map.hotExcursions)}`,
        `• facility-events → ${fmt(map.facilityEvents)}`,
        `• lab-moves → ${fmt(map.labMoves)}`,
        `• weekly → ${fmt(map.weekly)}`,
        `• ops → ${fmt(map.ops)}`,
        "Change one: go to that channel and say `@Scout route <lane> here`.",
      ].join("\n"),
      ...(b.message?.ts ? { thread_ts: b.message.ts } : {}),
    });
  });
  app.action("scout_cmd_schedules", async ({ ack, body, client }) => {
    await ack();
    const b = body as BlockAction;
    const { loadChannelMapResolved } = await import("./lib/channel-map.ts");
    const map = await loadChannelMapResolved(store);
    const lean = process.env.SCOUT_LEAN === "1";
    await client.chat.postMessage({
      channel: b.channel?.id ?? "",
      text: `*Scout schedules*\n• Morning digest — ${lean ? "Mon/Wed/Fri" : "Mon–Fri"} ≈7am ET (delivery ${map.digest ? `*armed* → <#${map.digest}>` : "*not armed* — tap 'Send digests to this channel'"})\n• Weekly brief — Mondays ≈8am ET\n• Ops heartbeat — daily ≈6am ET\nRun any of them now from the menu buttons.`,
      ...(b.message?.ts ? { thread_ts: b.message.ts } : {}),
    });
  });

  // Act-card buttons
  app.action(/scout_(claim|contacted|not_fit|suppress|prep|mute|watch|not_fit_reason)/, async ({ ack, body, client }) => {
    await ack();
    const b = body as BlockAction;
    const action = b.actions[0] as ButtonAction;
    const value = decodeActCardValue(action.value ?? "");
    const company = value.c;
    const channelId = b.channel?.id ?? "";
    const messageTs = b.message?.ts ?? "";
    const userId = b.user?.id ?? "";
    const bodyText = sectionTextFromBlocks(b.message?.blocks as unknown[] | undefined) || `*${company}*`;

    const updateCard = async (statusNote: string) => {
      if (!channelId || !messageTs) return;
      await client.chat.update({
        channel: channelId,
        ts: messageTs,
        text: bodyText,
        blocks: buildResolvedActCardBlocks({ bodyText, statusNote }) as never,
      }).catch(() => undefined);
    };

    try {
      switch (action.action_id) {
        case ACT_ACTION.claim: {
          const r = await claimLead(store, {
            company, signalType: value.s, lane: value.l,
            ownerSlackId: userId, channelId, messageTs,
          });
          await updateCard(
            r.ok
              ? `Claimed by <@${userId}>${r.idempotent ? " (already yours)" : ""}.`
              : r.reason === "owned_by_other"
                ? `Already owned by <@${r.priorOwner ?? "another user"}>.`
                : `Claim not applied (${r.reason ?? r.record.status}).`,
          );
          break;
        }
        case ACT_ACTION.contacted: {
          const r = await markContacted(store, {
            company, signalType: value.s, ownerSlackId: userId, channelId, messageTs,
          });
          await updateCard(r.ok ? `Contacted — marked by <@${userId}>.` : `Contacted not applied (${r.reason ?? r.record.status}).`);
          break;
        }
        case ACT_ACTION.notFit: {
          if (channelId && messageTs) {
            await client.chat.update({
              channel: channelId, ts: messageTs, text: bodyText,
              blocks: buildNotFitReasonBlocks({ company, signalType: value.s, lane: value.l, bodyText }) as never,
            }).catch(() => undefined);
          }
          break;
        }
        case ACT_ACTION.notFitReason: {
          const reasonLabel = NOT_FIT_REASONS.find((r) => r.id === value.r)?.label ?? "Not a fit";
          await markOutcome(store, {
            company, signalType: value.s, status: "not_fit",
            reason: reasonLabel, expDays: 90, ownerSlackId: userId, channelId, messageTs,
          });
          await addSuppression(store, {
            company, signalType: value.s,
            reason: `not_fit: ${reasonLabel}`,
            expiresAt: new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString(),
          });
          await updateCard(`Not a fit (${reasonLabel}) — suppressed for 90 days.`);
          break;
        }
        case ACT_ACTION.suppress: {
          await markOutcome(store, {
            company, signalType: value.s, status: "suppressed",
            reason: "suppressed from Slack", ownerSlackId: userId, channelId, messageTs,
          });
          await addSuppression(store, { company, signalType: value.s, reason: "suppressed from Slack" });
          await updateCard("Suppressed — Scout will not re-alert this company/signal.");
          break;
        }
        case ACT_ACTION.mute: {
          const ml = await loadMuteList(store);
          if (!ml.terms.includes(company)) ml.terms.push(company);
          await saveMuteList(store, ml);
          await client.chat.postMessage({ channel: channelId, thread_ts: messageTs, text: `Muted *${company}* — added to the mute list.` }).catch(() => undefined);
          break;
        }
        case ACT_ACTION.watch: {
          const wl = await loadWatchlist(store);
          if (!wl.priority.includes(company)) wl.priority.push(company);
          await saveWatchlist(store, wl);
          await client.chat.postMessage({ channel: channelId, thread_ts: messageTs, text: `Added *${company}* to the priority watchlist.` }).catch(() => undefined);
          break;
        }
        case ACT_ACTION.prep: {
          await client.chat.postMessage({ channel: channelId, thread_ts: messageTs, text: `Prepping *${company}*…` }).catch(() => undefined);
          await runPlaybook({
            playbook: 5, extra: company, channelId, threadTs: messageTs, userId,
            say: async (m) => client.chat.postMessage({ channel: channelId, ...m } as never),
          });
          break;
        }
      }
    } catch (e) {
      await ops("failure", `Act-card action ${action.action_id} failed`, e instanceof Error ? e.message : String(e));
    }
  });

  app.error(async (error) => {
    console.error("[scout] Bolt error:", error);
    await ops("failure", "Slack Bolt error", error instanceof Error ? error.message : String(error));
  });

  return app;
}
