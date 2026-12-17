# Scout v2 — rebuild today, autonomous & always online

What changed vs v1 (the version that died):
- **No Cursor account, no Agent SDK hosting, no personal OAuth.** ZoomInfo connects headless with a service account (Client Credentials).
- **No high-reasoning agent per message.** Direct capped LLM calls: max 15 tool calls/run, 180s timeout, 30 runs/day cap, event dedupe. The burn loop is structurally impossible.
- **State in Postgres**, not ephemeral files/host.kv. Watchlist, mutes, suppressions, lead claims survive every deploy.
- **Always-on process** on Railway (Hobby plan). Schedules fire from inside the process — laptop closed, still runs.
- Core salvaged verbatim from `ssssssxzzzz/scout`: instructions/playbooks, scoring, suppression, dedup, lead-state, act cards, lane routing. Only the 3 glue files were rewritten.

---

## Your exact steps today (~45 min total, in order)

### 1. Slack app (5 min) — one-paste manifest
api.slack.com/apps → **Create New App → From a manifest** → pick Agile's workspace → paste `slack-manifest.yaml` (in this repo) → Create. The manifest sets Socket Mode, interactivity, events (`app_mention`, `message.im`), and all 8 bot scopes in one shot.
- **App-Level Token:** Basic Information → App-Level Tokens → Generate, scope `connections:write` → copy the `xapp-…` token.
- **Install to workspace** (OAuth & Permissions → Install) → copy the `xoxb-…` Bot User OAuth Token.
- Create channels `#scout-digest`, `#scout-hot`, `#scout-facility`, `#scout-lab-moves`, `#scout-ops` (skip any lane you don't want yet) and **invite the bot to each** (`/invite @Scout`). Channel ID: right-click channel → View details → copy ID at the bottom.

### 2. ZoomInfo service account (10 min + possible admin wait)
- Go to **developer.zoominfo.com** (or ZoomInfo app → API/MCP tab) → create app → **MCP App** (not API App) → Create. Internal-use apps approve immediately.
- Copy **Client ID** and **Client Secret**.
- If you can't create an app: a ZoomInfo admin must assign DevPortal/API access first (Admin Portal → Users → User Management → API Access toggle for your user). Account owner on file: mbwasik@agilelabservices.com.
- **Same-day fallback while waiting:** on the app detail page use **Generate Bearer Token** and set it as `ZOOMINFO_BEARER_TOKEN` — short-lived, fine for today's test, replace with client credentials after.

### 3. LLM key (5 min)
- xAI console (console.x.ai) → API key → set `LLM_BASE_URL=https://api.x.ai/v1`, `LLM_MODEL=` the current Grok model id shown in the console.
- Or OpenAI: `LLM_BASE_URL=https://api.openai.com/v1` + an OpenAI key/model. Either works — same code path.
- Set a spend limit in that console. Scout's own caps (30 runs/day) sit under it.

### 4. Railway deploy (15 min) — railway.com → New Project
- Plan: **Hobby ($5/mo)** — required for always-on (Free sleeps after 5–10 min idle, which kills Socket Mode + schedules). Expect ~$5–12/mo total with Postgres.
- **Deploy from GitHub:** push this `scout-v2` folder to a new GitHub repo (or a `v2` branch), then Railway → New → GitHub Repo → select it. Railway detects the Dockerfile.
- **Add Postgres:** project → New → Database → PostgreSQL. Railway injects `DATABASE_URL` automatically.
- **Variables** (service → Variables): paste every name from `.env.example` with your values:
  `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `ZOOMINFO_CLIENT_ID`, `ZOOMINFO_CLIENT_SECRET`, `LLM_BASE_URL`, `LLM_API_KEY`, `LLM_MODEL`, `SCOUT_DIGEST_CHANNEL_ID`, `SCOUT_OPS_CHANNEL_ID`, lane channel IDs.
- **Replicas = 1** (service → Settings). Two replicas would double-fire schedules.
- Deploy. Watch logs for: `store=postgres`, `zoominfo: OK`, `Slack Socket Mode connected`, `schedules armed`.

### 5. Verify in Slack (5 min) — in this order, don't skip
1. DM the bot `help` → menu with buttons appears. (Tests Slack only.)
2. Tap **Digests here** in your digest channel → confirms the weekday schedule is armed.
3. DM `prep Fujifilm Holly Springs` → one capped run, real ZoomInfo data, act cards with Claim/Contacted buttons. (Tests ZoomInfo + LLM + scoring.)
4. Tap **Claim** on a card → card updates in place. (Tests Postgres state.)
5. Check `#scout-ops` tomorrow ~6am ET for the heartbeat. Digest fires weekdays ≈7am ET, weekly Mondays ≈8am ET.

If step 3 says "ZoomInfo auth failed": the ops channel has the exact error. Usual causes: client secret copied wrong, MCP App created as API App, or API Access toggle off for the account. Fix the variable, redeploy — no code change.

---

## Guardrails (already in code)
- Event dedupe: a Slack retry of the same event never runs twice.
- Daily cap: `SCOUT_MAX_RUNS_PER_DAY` (default 30). Per run: 15 tool calls, 180s timeout, 4000 output tokens.
- ZoomInfo auth failure = one clean Slack line + ops alert. No retries, no invented scoops.
- Scoring threshold 50, 14-day cooldown, suppression + mute lists — all from your v1 core, in `config/scoring.yaml`.

## Costs to expect
- Railway Hobby: ~$5–12/mo (app + Postgres).
- LLM: a digest run is a few thousand tokens; 30 capped runs/day is small change on either xAI or OpenAI pricing. ZoomInfo credits draw from your existing ZoomInfo pool.
- Cursor: $0 — Cursor is no longer in the runtime path at all.

## Local dev (optional)
`cp .env.example .env` → fill values → `npm install` → `npm run dev` · tests: `npm test` · typecheck: `npm run typecheck`
