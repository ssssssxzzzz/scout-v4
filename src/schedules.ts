/**
 * Autonomous schedules (in-process cron, UTC — process is always-on):
 * - ops-heartbeat: daily 11:00 UTC (≈6am ET EST / 7am EDT)
 * - morning-digest: Mon–Fri 12:00 UTC (≈7am ET EST / 8am EDT)
 * - weekly-brief: Mon 13:00 UTC (≈8am ET EST / 9am EDT)
 * Single replica only — Railway must run exactly 1 instance.
 */
import { Cron } from "croner";
import type { App } from "@slack/bolt";
import type { DurableStore } from "./lib/durable-store.ts";
import { claimRunSlot } from "./guard.ts";
import { runBriefing, ZoomInfoAuthError } from "./llm.ts";
import { ZoomInfoMcp } from "./zoominfo.ts";
import { systemPrompt, morningDigestPrompt, PLAYBOOKS } from "./playbooks.ts";
import { saveLatestBrief, type ToolContext } from "./tools.ts";
import { DIGEST_TARGET_KV_KEY, parseDigestTarget, digestTargetFromEnv } from "./lib/digest-target.ts";
import { loadChannelMap } from "./lib/channel-map.ts";
import { postOps } from "./lib/ops.ts";
import { loadScoringConfig } from "./lib/scoring.ts";

export function startSchedules(args: { app: App; store: DurableStore; zi: ZoomInfoMcp }): Cron[] {
  const { app, store, zi } = args;
  const jobs: Cron[] = [];

  const ops = async (kind: "failure" | "auth_error" | "heartbeat" | "info" | "zero_results", title: string, detail?: string) => {
    await postOps(async () => app.client as never, kind, title, detail).catch(() => undefined);
  };

  async function runScheduled(kind: "morning-digest" | "weekly-brief"): Promise<void> {
    const target = parseDigestTarget(await store.get(DIGEST_TARGET_KV_KEY)) ?? digestTargetFromEnv();
    const weeklyChannel = (process.env.SCOUT_CHANNEL_WEEKLY ?? "").trim();
    const channelId = kind === "weekly-brief" && weeklyChannel ? weeklyChannel : target?.channelId;

    if (!channelId) {
      await ops("info", `${kind} skipped — no destination`, "Say `send morning digests here` in Slack or set SCOUT_DIGEST_CHANNEL_ID.");
      return;
    }

    const slot = await claimRunSlot(store);
    if (!slot.ok) {
      await ops("info", `${kind} skipped — daily run cap reached`, `count=${slot.count}`);
      return;
    }

    const header =
      kind === "morning-digest"
        ? "Morning AHP digest — top signals for today (Slack only)."
        : "Weekly ranked AHP brief — North Carolina (Slack only).";

    const posted = await app.client.chat.postMessage({ channel: channelId, text: header });
    const threadTs = typeof posted.ts === "string" ? posted.ts : undefined;

    const ctx: ToolContext = {
      store,
      slack: app.client as unknown as ToolContext["slack"],
      channelId,
      threadTs,
      userId: target?.userId,
    };

    try {
      const result = await runBriefing({
        systemPrompt: systemPrompt(
          kind === "morning-digest" ? ["morning-digest", "three-feeds"] : ["weekly-brief", "three-feeds"],
        ),
        userPrompt: kind === "morning-digest" ? morningDigestPrompt() : PLAYBOOKS[6].prompt(""),
        ctx,
        zi,
      });
      await saveLatestBrief(store, result.text);
      await app.client.chat.postMessage({
        channel: channelId,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        text: (result.text || "No result returned.").slice(0, 38000),
      });
      if (/No AHP-grade facility moves today/i.test(result.text)) {
        await ops("zero_results", `${kind}: no AHP-grade moves today`, `tools=${result.toolCalls}`);
      }
      console.log(`[scout] schedule ${kind} ok tools=${result.toolCalls} tokens=${result.promptTokens}+${result.completionTokens}`);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await app.client.chat.postMessage({
        channel: channelId,
        ...(threadTs ? { thread_ts: threadTs } : {}),
        text: e instanceof ZoomInfoAuthError
          ? "ZoomInfo auth failed — no digest today. Ops has the detail; no signals were invented."
          : `Scout ${kind} failed: ${msg.slice(0, 300)}`,
      }).catch(() => undefined);
      await ops(e instanceof ZoomInfoAuthError ? "auth_error" : "failure", `${kind} failed`, msg.slice(0, 500));
    }
  }

  jobs.push(
    new Cron("0 11 * * *", { timezone: "Etc/UTC" }, async () => {
      try {
        const map = loadChannelMap();
        const target = parseDigestTarget(await store.get(DIGEST_TARGET_KV_KEY)) ?? digestTargetFromEnv();
        const scoring = loadScoringConfig();
        const ziHealth = await zi.health();
        await ops(
          "heartbeat",
          "Scout daily heartbeat — schedules alive",
          `digest_armed=${target !== null} · digest_channel=${map.digest ? "set" : "unset"} · hot=${map.hotLeads ? "set" : "unset"} · weekly=${map.weekly ? "set" : "unset"} · threshold=${scoring.threshold} · zoominfo=${ziHealth.ok ? "ok" : ziHealth.detail} · utc=${new Date().toISOString()}`,
        );
      } catch (e) {
        await ops("failure", "ops-heartbeat failed", e instanceof Error ? e.message : String(e));
      }
    }),
  );

  jobs.push(new Cron("0 12 * * 1-5", { timezone: "Etc/UTC" }, () => runScheduled("morning-digest")));
  jobs.push(new Cron("0 13 * * 1", { timezone: "Etc/UTC" }, () => runScheduled("weekly-brief")));

  console.log("[scout] schedules armed: heartbeat 11:00 UTC daily, digest Mon-Fri 12:00 UTC, weekly Mon 13:00 UTC");
  return jobs;
}
