/**
 * Scout v2 entrypoint — always-on autonomous Slack + ZoomInfo briefing bot.
 *
 * Boot order (fail loud, never silent):
 *  1. Validate required env (Slack tokens). Missing = exit with a clear log line.
 *  2. Store: Postgres when DATABASE_URL set, else in-memory with a loud warning.
 *  3. Seed suppressions (idempotent).
 *  4. ZoomInfo health check (logged + ops heartbeat carries it; bot still boots
 *     so Slack menu/buttons work while ZoomInfo auth is being fixed).
 *  5. Slack Socket Mode + schedules + /health HTTP endpoint.
 */
import { createServer } from "node:http";
import { createStore } from "./store.ts";
import { ZoomInfoMcp } from "./zoominfo.ts";
import { createSlackApp } from "./slack.ts";
import { startSchedules } from "./schedules.ts";
import { ensureSuppressionSeed } from "./lib/suppression.ts";
import { runsToday, MAX_RUNS_PER_DAY } from "./guard.ts";

function requireEnv(name: string): string {
  const v = (process.env[name] ?? "").trim();
  if (!v) {
    console.error(`[scout] FATAL: ${name} is not set. Set it in Railway Variables (see .env.example / README-DEPLOY.md).`);
    process.exit(1);
  }
  return v;
}

async function main(): Promise<void> {
  requireEnv("SLACK_BOT_TOKEN");
  requireEnv("SLACK_APP_TOKEN");
  if (!process.env.SLACK_BOT_TOKEN!.startsWith("xoxb-")) {
    console.error("[scout] FATAL: SLACK_BOT_TOKEN must start with xoxb- (Bot User OAuth Token).");
    process.exit(1);
  }
  if (!process.env.SLACK_APP_TOKEN!.startsWith("xapp-")) {
    console.error("[scout] FATAL: SLACK_APP_TOKEN must start with xapp- (app-level token, connections:write).");
    process.exit(1);
  }
  if (!(process.env.LLM_API_KEY ?? "").trim() || !(process.env.LLM_MODEL ?? "").trim()) {
    console.warn("[scout] WARNING: LLM_API_KEY / LLM_MODEL not set — menu works, briefings will report the missing key.");
  }

  const { store, kind } = createStore();
  console.log(`[scout] store=${kind}`);

  const seed = await ensureSuppressionSeed(store);
  console.log(`[scout] suppression seed: seeded=${seed.seeded} added=${seed.added}`);

  const zi = new ZoomInfoMcp();
  const ziHealth = await zi.health();
  console.log(`[scout] zoominfo: ${ziHealth.ok ? "OK" : "NOT READY"} — ${ziHealth.detail}`);

  const app = createSlackApp({ store, zi });

  const port = Number(process.env.PORT ?? 3000);
  const server = createServer(async (req, res) => {
    if (req.url === "/health") {
      const body = JSON.stringify({
        ok: true,
        service: "scout-v2",
        store: kind,
        zoominfo: ziHealth.ok ? "ok" : "not_ready",
        zoominfoDetail: ziHealth.detail,
        runsToday: await runsToday(store).catch(() => -1),
        maxRunsPerDay: MAX_RUNS_PER_DAY,
        utc: new Date().toISOString(),
      });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(body);
      return;
    }
    res.writeHead(404, { "Content-Type": "text/plain" });
    res.end("scout-v2: see /health");
  });
  server.listen(port, () => console.log(`[scout] health endpoint on :${port}/health`));

  await app.start();
  console.log("[scout] Slack Socket Mode connected");

  startSchedules({ app, store, zi });

  const shutdown = async (signal: string) => {
    console.log(`[scout] ${signal} — shutting down`);
    server.close();
    await app.stop().catch(() => undefined);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((e) => {
  console.error("[scout] FATAL boot error:", e);
  process.exit(1);
});
