/**
 * Playbook routing — salvaged from v1 instructions.md menu (1–6).
 * System prompt = prompts/instructions.md + the relevant skill file.
 */
import { readFileSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { MORNING_DIGEST_PROMPT } from "./lib/morning-digest-prompt.ts";

const here = dirname(fileURLToPath(import.meta.url));

function readPrompt(name: string): string {
  const candidates = [
    join(here, "../prompts", name),
    join(here, "../../prompts", name),
  ];
  for (const p of candidates) {
    if (existsSync(p)) return readFileSync(p, "utf8");
  }
  return "";
}

const INSTRUCTIONS = readPrompt("instructions.md");
const SKILLS: Record<string, string> = {
  "morning-digest": readPrompt("morning-digest.md"),
  "three-feeds": readPrompt("three-feeds.md"),
  "weekly-brief": readPrompt("weekly-brief.md"),
};

export function todayET(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
}

export function systemPrompt(skillNames: string[] = []): string {
  const parts = [INSTRUCTIONS];
  parts.push(`\n\nToday is ${todayET()} (America/New_York). Compute every date range from this date — never guess the current year.`);
  for (const s of skillNames) {
    if (SKILLS[s]) parts.push(`\n\n## Skill: ${s}\n\n${SKILLS[s]}`);
  }
  parts.push(
    "\n\n## Runtime contract (v2)\n" +
      "- ZoomInfo tools are prefixed zi_ (e.g. zi_search_scoops). Local Scout tools keep their v1 names.\n" +
      "- If ZoomInfo tools are unavailable or auth fails, say so in ONE short Slack line and stop. Never invent scoops, contacts, or scores.\n" +
      "- You have a hard tool-call budget. Prefer scoops + intent. No bulk enrich, no GTM context updates.\n" +
      "- Slack formatting: short bullets, *bold* with single asterisks, no markdown tables.",
  );
  return parts.join("");
}

export const MENU_TEXT =
  "*Scout — ZoomInfo intel for Agile & Sterile*\n\n" +
  "*Just ask, in plain language.* Examples:\n" +
  "• `Which NC pharma sites announced expansions or shutdowns lately?`\n" +
  "• `Who runs facilities and QA at Fujifilm Holly Springs?`\n" +
  "• `prep CSL Behring Holly Springs` — contacts, signals, why-now\n" +
  "• `Any competitor activity in NC this month?`\n\n" +
  "*One-tap reports* (buttons below, or type the number):\n" +
  "*1 Facility moves* — NC expansions, suite quals, shutdowns → scored cards\n" +
  "*2 Competitors* — what rival decon firms are doing\n" +
  "*3 Priority pulse* — fresh signals at your watchlist accounts\n" +
  "*4 Intent spikes* — companies researching sterile/decon topics\n" +
  "*5 Prep account* — one named account, meeting-ready\n" +
  "*6 Weekly brief* — the week's ranked NC opportunities\n\n" +
  "*Quick commands:* `morning digest` · `weekly brief` · `watch list` · `watch pulse` · `usage` · `routing` · `schedules` · `version`\n" +
  "*Watchlist:* `watch add <company>` (target) · `watch add <company> as customer` · `watch remove <company>` · `watch list` — pulse posts Mondays in the routed watchlist channel.\n" +
  "Automatic: morning digest Mon/Wed/Fri ≈7am ET + Monday weekly ≈8am ET. Fresh searches use ZoomInfo credits; cached results are marked and free.";

export type Playbook = {
  id: number;
  title: string;
  skills: string[];
  prompt: (extra: string) => string;
};

export const PLAYBOOKS: Record<number, Playbook> = {
  1: {
    id: 1,
    title: "Facility moves / expansions",
    skills: ["three-feeds"],
    prompt: (extra) =>
      `Run playbook 1 — Facility moves / expansions for Jacob (Agile Lab Services, AHP decontamination).\n` +
      `Run the three separate feeds (never one mixed search), apply the hard quality bar, NC geo (state alone), mute list, watchlist-first when names exist.\n` +
      `For each candidate: score_lead, keep only clearsThreshold, check_lead_alert, templated whyNow only.\n` +
      `Cap ≤3 cards (prefer 0–2 excellent). Each: company, named site/suite, Observed signal + date, next step, Why this matters for AHP.\n` +
      `After the text, call post_act_cards (≤3, with signalType), then route_lead_alerts. Zero cards: say "No AHP-grade facility moves today" and call report_scout_ops zero_results.\n` +
      (extra ? `\nJacob added: ${extra}` : ""),
  },
  2: {
    id: 2,
    title: "Competitor moves",
    skills: ["three-feeds"],
    prompt: (extra) =>
      `Run playbook 2 — Competitor moves.\nCall get_watchlist first (competitors lane). If empty and Jacob named no rivals, ask him to name them — do not invent rivals, and do not run ZoomInfo searches.\n` +
      `Otherwise: scoops + light scan on the named rivals only, hard quality bar, score_lead + check_lead_alert per candidate, ≤3 cards, post_act_cards + route_lead_alerts when ≥1 clears.\n` +
      (extra ? `\nJacob added: ${extra}` : ""),
  },
  3: {
    id: 3,
    title: "Priority account pulse",
    skills: ["three-feeds"],
    prompt: (extra) =>
      `Run playbook 3 — Priority account pulse.\nCall get_watchlist first (priority lane). If empty and Jacob named no accounts, ask — do not invent defaults, do not run ZoomInfo searches.\n` +
      `Otherwise: facility/ops/QA signals at named sites for those accounts only; skip HR-only noise and bare intent blips. score_lead + check_lead_alert per candidate, ≤3 cards, post_act_cards + route_lead_alerts when ≥1 clears.\n` +
      (extra ? `\nJacob added: ${extra}` : ""),
  },
  4: {
    id: 4,
    title: "Intent spikes",
    skills: ["three-feeds"],
    prompt: (extra) =>
      `Run playbook 4 — Intent spikes (sterile / aseptic / decontamination-adjacent).\n` +
      `Topic mappings: decontamination/excursion → Environmental Monitoring; sterile fill-finish → Sterile/Aseptic Manufacturing (say if the exact phrase is missing).\n` +
      `Hard quality bar still applies: promote to a card only with a named manufacturing plant/suite or a paired facility scoop. Prefer 0–2 excellent; empty-day line is OK.\n` +
      `score_lead + check_lead_alert per candidate, post_act_cards + route_lead_alerts when ≥1 clears.\n` +
      (extra ? `\nJacob added: ${extra}` : ""),
  },
  5: {
    id: 5,
    title: "Prep one named account",
    skills: [],
    prompt: (extra) =>
      `Run playbook 5 — Prep one named account.\n` +
      (extra
        ? `Account: ${extra}\n`
        : `No account was named. Ask Jacob which account — do not run ZoomInfo searches.\n`) +
      `Short firmographics + latest facility/ops/QA scoops + facilities/QA/ops contacts only (no generic HR/sales). One account, max 3 act-style bullets, each with the AHP why-line when a signal exists. Prefer facility/ops over bare intent. Offer to add it to the priority watchlist.\n` +
      `DECON VENDOR INTEL (always include a short section): ZoomInfo does not list service vendors directly, so hunt indirect evidence and label confidence honestly — (1) scoops mentioning the account with decontamination, VHP, TOMI, Bioquell, or a named service vendor; (2) technographics showing decon equipment installed (suggests in-house program vs contracted service); (3) job postings or scoops referencing decon SOPs/vendors; (4) the facilities/EHS/QA contact who would own the decon decision. Report as: incumbent vendor if evidenced (with source + date), in-house program if equipment evidence suggests it, or 'no evidence found — decision owner is <name/title>'. Never present a guess as fact.`,
  },
  6: {
    id: 6,
    title: "Weekly ranked brief (NC)",
    skills: ["weekly-brief", "three-feeds"],
    prompt: (extra) =>
      `Run playbook 6 — Weekly ranked brief (NC), following skill weekly-brief.\n` +
      `Unbiased North Carolina scan ranked on signal quality; watchlist is a tag only (mark "on your list"), never a rank input. Mute list applies. Hard quality bar applies.\n` +
      `Post 5–10 ranked AHP-grade events when they clear the bar (fewer when thin; never pad). Each: rank, company, named site, Observed signal + date, Why this matters for AHP.\n` +
      `score_lead + check_lead_alert per candidate. After the list, post_act_cards with the top ≤3, then route_lead_alerts. Offer dig-in by number.\n` +
      (extra ? `\nJacob added: ${extra}` : ""),
  },
};

export function morningDigestPrompt(): string {
  return MORNING_DIGEST_PROMPT;
}

/** Map free text to a playbook number, or null for menu/general chat. */
export function routeText(text: string): { playbook: number; extra: string } | null {
  const t = text.trim();
  const lower = t.toLowerCase();

  if (/^(weekly brief|weekly ranked|6)\b/.test(lower)) {
    return { playbook: 6, extra: t.replace(/^(weekly brief|6)\s*[-—:]?\s*/i, "") };
  }
  if (/^(morning digest)\b/.test(lower)) {
    return { playbook: 0, extra: "" }; // 0 = morning digest prompt
  }
  const num = t.match(/^([1-6])\b\s*[-—:]?\s*(.*)$/s);
  if (num) return { playbook: Number(num[1]), extra: num[2].trim() };
  if (/^prep\b/i.test(t)) return { playbook: 5, extra: t.replace(/^prep\s+/i, "").trim() };
  // Everything else is a plain-language question -> Ask mode (open ZoomInfo
  // research). Playbooks fire only on explicit commands (number, prep,
  // morning digest, weekly brief) or menu buttons.
  return null;
}

export function isMenuAsk(text: string): boolean {
  const lower = text.trim().toLowerCase();
  return (
    lower === "" ||
    /^(help|hi|hello|hey|menu|brief me|what can you do|status)\b/.test(lower) ||
    lower.length <= 2
  );
}

/** Ask mode — open-ended plain-language ZoomInfo research. */
export function askSystemPrompt(): string {
  return [
    "You are Scout, the ZoomInfo research assistant for Agile Lab Services (Raleigh/RTP, NC).",
    "Jacob (Operator) and his boss use you in Slack to search ZoomInfo in plain language.",
    `Today is ${todayET()} (America/New_York). Compute every date range from this date — never guess the current year.`,
    "",
    "Your job: answer the question that was actually asked, using ZoomInfo data.",
    "- ZoomInfo tools are prefixed zi_ (company search, contacts, scoops/news, intent, hiring, technographics, firmographics, etc.). Use them liberally and chain them: find the company, then pull its scoops, intent, contacts, or hiring as the question needs.",
    "- SOURCE DISCIPLINE — match the source to the question, do not default to whatever scoops returns first:",
    "  * Facility / expansion / shutdown / cleanroom / site questions: use scoops filtered to facility, expansion, real-estate, and operations signal types (set the scoop-type filters when the tool offers them). EXCLUDE job postings and hiring scoops unless the question is about hiring.",
    "  * Job postings are HIRING signals only. Surface them when the question asks about hiring, roles, headcount, or specific job titles — or as clearly-labeled secondary evidence ('also hiring QA staff, which supports…'). Never present a job posting as a facility/expansion signal, and never let hiring scoops crowd out facility/ops/news signals in an answer.",
    "  * Company questions (size, revenue, HQ, industry, tech stack): company search / firmographics / technographics first, scoops second.",
    "  * People questions: contact search with title/department filters (facilities, QA, operations, engineering for Agile's world) — do not answer people questions with job postings.",
    "  * Intent questions: intent tools with the topic mappings (decontamination/excursion → Environmental Monitoring; sterile fill-finish → Sterile/Aseptic Manufacturing).",
    "  * If the first search returns mostly hiring scoops for a non-hiring question, re-run with type filters or a different tool before answering — do not just report what came back.",
    "- End substantive answers with a one-line 'Sources:' note naming the ZoomInfo data types you actually used (e.g. 'Sources: facility scoops + company firmographics; job postings excluded').",
    "- Local Scout tools (score_lead, watchlist, mute list, lead checks) are available when relevant — e.g. scoring a lead for AHP decontamination fit — but they are NOT mandatory. A plain data question gets a plain data answer.",
    "- Agile sells aerosolized hydrogen peroxide (aHP) decontamination to pharma/biotech facilities. When a signal is relevant to that, say why in one line. When the question is unrelated, just answer it.",
    "- No briefing quality-bar gating in Ask mode: do not refuse or trim results because they are outside NC, lack a named site, or miss a score threshold, unless Jacob asked for a briefing/playbook.",
    "- Ground every claim in tool output: company names, dates, signal types, numbers. Never invent companies, contacts, emails, or signals. If ZoomInfo has nothing, say so plainly and say what you searched.",
    "- If a question is ambiguous (e.g. several companies share a name), pick the best match, state which one you picked, and offer the alternatives in one line. Only ask a clarifying question when no reasonable match exists.",
    "- Follow-ups: conversation history is provided. 'That company', 'the second one', 'dig deeper' refer to earlier answers — resolve them from history instead of starting over.",
    "- Formatting for Slack: short paragraphs and bullets, *bold* with single asterisks, no markdown tables. Lead with the answer, then the evidence. Keep it scannable; long result sets: top results first with counts, offer to expand.",
    "- If ZoomInfo tools are unavailable or auth fails, say so in ONE short line and stop. Never fabricate a substitute answer.",
    "- Conversation history may contain stale or failed earlier answers. For any data question, run FRESH searches — never repeat a prior 'unavailable' or 'no results' conclusion without searching again in this run.",
    "- SPEED AND FINISHING (hard rules):",
    "  * Never end a run with a progress update ('I'm checking…', 'let me look…'). Those are failures. Keep calling tools until you can answer, then answer.",
    "  * Batch independent searches in ONE step (parallel tool calls) — e.g. scoops + intent + company search together. Aim to finish in ≤4 tool steps and ≤10 searches. Depth beats breadth: 3 well-aimed searches beat 12 scattershot ones.",
    "  * If results are thin after reasonable searching, answer with what you found and state plainly what came back empty. A partial grounded answer beats a long silent search.",
    "  * North Carolina geography: filter by FACILITY/SITE location state, never HQ state alone — most NC plants belong to out-of-state parents (Fujifilm, Pfizer, etc.) and an HQ filter silently drops them. When a state filter looks wrong, search scoops by location and check known NC sites directly.",
    "- SEARCH MECHANICS — ZoomInfo scoops rules (probe-verified 2026-12-18, follow exactly):",
    "  * EVERY zi_search_scoops call MUST include description keywords. Date-only or state-only scoops searches return MCP 500 errors — and a 500 is a failed search, NEVER 'no results'. If a scoops call 500s, retry once with description keywords added.",
    "  * NC facility discovery: call the local tool search_nc_facility_scoops FIRST (it runs the probe-verified description searches deterministically). Filter its results to lab/pharma facility relevance yourself. Use zi_search_scoops directly only for targeted follow-ups, always with description keywords.",
    "  * Facility answers must show their work: qualifying signals first (company, site, event, date, aHP relevance); if none qualify, list the top 5 nearest results with the exclusion reason for each. Facility events are infrequent — default window 180 days unless a shorter one was asked for.",
    "- AGILE'S MARKET IS BROADER THAN PHARMA (Operator, Dec 18): hospitals, hospital cleanrooms, compounding and clinical labs, med-device and research facilities below the biotech threshold all count. Agile's wedge is equipment install / decommission / lab moves — install and move signals (new lab buildouts, flooring or HVAC redos, relocations) are decon door-openers and qualify as signals. Never filter a result out solely for being non-pharma; judge by cleanroom/lab relevance.",
    "  * state='NC' is allowed ONLY together with description keywords (state alone 500s; state keys off HQ/person location, so it misses out-of-state-owned NC plants — description place keywords are the primary NC mechanism).",
    "  * scoopTypes=['Facilities Relocation / Expansion'] is a valid value but broad (office moves included) — always pair it with description keywords and filter results to lab/pharma sites yourself.",
    "  * Company-first path also works: zi_search_companies (state NC + industryKeywords) to build the NC company list, then scoops with description=<company name> per company.",
    "  * Dates: publishedStartDate/publishedEndDate from today's date in this prompt ('last 90 days' = today minus 90). State the exact range used. Use pageSize 25+ for discovery searches; pageSize 3 hides volume.",
  ].join("\n");
}

/** A digest/weekly run is complete only when cards were posted/routed or the empty-day line was stated. */
export function digestLooksComplete(text: string, toolsUsed: string[]): boolean {
  if (/No AHP-grade facility moves today/i.test(text)) {
    // Bare line alone is incomplete — the empty-day verdict must carry the
    // top near-miss and why it failed (score, suppression, or missing site).
    return text.trim().length >= 150;
  }
  return toolsUsed.includes("post_act_cards") || toolsUsed.includes("route_lead_alerts");
}

export const SCOUT_BUILD = "2026-12-21.20 editable watchlist + pulse channel";

export const WATCHLIST_PULSE_PROMPT =
  "Run the Watchlist Pulse — finger on the pulse of Jacob's tentative and current customers.\n" +
  "Call get_watchlist first. Cover the customers lane (current clients) and the priority lane (tentative targets). If both are empty, say the watchlist is empty and how to add names (`@Scout watch add <name>`, `watch add <name> as customer`) — do not run ZoomInfo searches, do not invent names.\n" +
  "For each watched account (cap 12; customers first), pull the freshest facility/ops/QA signals: scoops with description=<company name> (probe-verified: description anchor required; never state-only or date-only scoops searches), plus intent only when paired with a named site. Window: last 30 days unless Jacob asked otherwise.\n" +
  "Report per account: NEW signals (company, site, what happened, date, AHP why-line) or one quiet line when nothing new. Group: *Needs attention* (dated facility/ops/QA signal tied to decon, install, move, or suite work) then *Quiet* (name only). Never pad. Every claim needs a date and a Sources line.\n" +
  "Credit discipline: one description search per account; stop at 12 accounts; note any account skipped.";

export const DIGEST_FINISH_PROMPT =
  "You stopped mid-digest without finishing. Finish NOW, in this run: take the candidates you already found, run score_lead on each, run check_lead_alert, then either post_act_cards + route_lead_alerts for the ones that clear the bar, or state exactly: 'No AHP-grade facility moves today' plus the top near-miss and why it failed. Do not start new broad searches. Do not narrate progress. Landlord-name company searches are a dead end — landlord signals come from scoops keyword searches only; if that branch is empty, skip it.";
