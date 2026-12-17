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

export function systemPrompt(skillNames: string[] = []): string {
  const parts = [INSTRUCTIONS];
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
  "What do you want?\n" +
  "1. Facility moves / expansions (lab RE, suite qualification, shutdowns)\n" +
  "2. Competitor moves\n" +
  "3. Priority account pulse\n" +
  "4. Intent spikes (sterile / aseptic / decontamination-adjacent)\n" +
  "5. Prep one named account (tell me which)\n" +
  "6. Weekly ranked brief (NC)\n\n" +
  "Schedules: weekday morning digest ≈7am ET (needs Digests here once) + Monday weekly ≈8am ET.";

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
      `Short firmographics + latest facility/ops/QA scoops + facilities/QA/ops contacts only (no generic HR/sales). One account, max 3 act-style bullets, each with the AHP why-line when a signal exists. Prefer facility/ops over bare intent. Offer to add it to the priority watchlist.`,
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
  if (/facility|expansion|shutdown|suite qualification/i.test(t) && t.length > 12) {
    return { playbook: 1, extra: t };
  }
  if (/competitor/i.test(t)) return { playbook: 2, extra: t };
  if (/priority|pulse/i.test(t)) return { playbook: 3, extra: t };
  if (/intent/i.test(t)) return { playbook: 4, extra: t };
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
