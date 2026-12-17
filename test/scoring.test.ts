import { test } from "node:test";
import assert from "node:assert/strict";
import { scoreLead, loadScoringConfig } from "../src/lib/scoring.ts";
import { whyNowFromScore } from "../src/lib/why-now.ts";
import { MemoryStore } from "../src/store.ts";
import { claimEvent, claimRunSlot } from "../src/guard.ts";
import { loadWatchlist, saveWatchlist } from "../src/lib/watchlist.ts";
import { loadMuteList } from "../src/lib/mute-list.ts";
import { ensureSuppressionSeed, isSuppressed } from "../src/lib/suppression.ts";
import { checkAlertDedup, recordAlert } from "../src/lib/alert-dedup.ts";
import { claimLead } from "../src/lib/lead-state.ts";
import { routeText, isMenuAsk } from "../src/playbooks.ts";

test("scoring: facility expansion + named site + RTP clears threshold", () => {
  const s = scoreLead({ factors: { facility_expansion: true, named_site: true, rtp_geo: true } });
  assert.equal(s.total, 55);
  assert.equal(s.clearsThreshold, true);
  assert.equal(s.signalType, "facility_expansion");
  assert.match(whyNowFromScore(s).whyNow, /Facility expansion/);
});

test("scoring: bare intent alone does not clear", () => {
  const s = scoreLead({ factors: { intent_paired: true } });
  assert.equal(s.clearsThreshold, false);
});

test("scoring config loads from YAML", () => {
  const cfg = loadScoringConfig(true);
  assert.equal(cfg.threshold, 50);
  assert.equal(cfg.weights.facility_expansion, 40);
});

test("guard: event dedupe and daily cap", async () => {
  const store = new MemoryStore();
  assert.equal(await claimEvent(store, "Ev123"), true);
  assert.equal(await claimEvent(store, "Ev123"), false);
  const slot = await claimRunSlot(store);
  assert.equal(slot.ok, true);
});

test("watchlist/mute persist through store", async () => {
  const store = new MemoryStore();
  const wl = await loadWatchlist(store);
  wl.priority.push("Fujifilm Holly Springs");
  await saveWatchlist(store, wl);
  assert.deepEqual((await loadWatchlist(store)).priority, ["Fujifilm Holly Springs"]);
  assert.deepEqual((await loadMuteList(store)).terms, ["clinical trials", "earnings", "restaurants"]);
});

test("suppression seed suppresses Merz intent_hq", async () => {
  const store = new MemoryStore();
  await ensureSuppressionSeed(store);
  const r = await isSuppressed(store, "Merz Aesthetics", "intent_hq");
  assert.equal(r.suppressed, true);
});

test("alert dedup: cooldown then score-jump realert", async () => {
  const store = new MemoryStore();
  await recordAlert(store, "Acme Bio", "facility_expansion", 55);
  const inCooldown = await checkAlertDedup(store, "Acme Bio", "facility_expansion", 60);
  assert.equal(inCooldown.shouldAlert, false);
  const jump = await checkAlertDedup(store, "Acme Bio", "facility_expansion", 75);
  assert.equal(jump.shouldAlert, true);
  assert.equal(jump.reason, "score_jump");
});

test("lead claim is idempotent for same owner", async () => {
  const store = new MemoryStore();
  const a = await claimLead(store, { company: "Acme Bio", signalType: "facility_expansion", ownerSlackId: "U1" });
  assert.equal(a.ok, true);
  const b = await claimLead(store, { company: "Acme Bio", signalType: "facility_expansion", ownerSlackId: "U1" });
  assert.equal(b.idempotent, true);
  const c = await claimLead(store, { company: "Acme Bio", signalType: "facility_expansion", ownerSlackId: "U2" });
  assert.equal(c.ok, false);
  assert.equal(c.reason, "owned_by_other");
});

test("routing: menu numbers, prep, weekly, digest", () => {
  assert.deepEqual(routeText("1"), { playbook: 1, extra: "" });
  assert.equal(routeText("prep Fujifilm Holly Springs")?.playbook, 5);
  assert.equal(routeText("weekly brief")?.playbook, 6);
  assert.equal(routeText("morning digest")?.playbook, 0);
  // Plain-language questions route to Ask mode (null), not a playbook.
  assert.equal(routeText("which companies in Durham are hiring QA managers?"), null);
  assert.equal(routeText("any facility expansions in RTP this month?"), null);
  assert.equal(routeText("show me intent spikes for sterile manufacturing"), null);
  assert.equal(isMenuAsk("help"), true);
  assert.equal(isMenuAsk("prep Acme"), false);
});
