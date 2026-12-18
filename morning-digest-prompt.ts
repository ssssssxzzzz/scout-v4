/** Shared prompt body for the weekday morning digest schedule. */
export const MORNING_DIGEST_PROMPT = `Weekday morning AHP digest for Jacob (Agile Lab Services).

Run skill \`morning-digest\` now. Slack-only boss UX — never send anyone to the ZoomInfo website.

## Hard quality bar (do not pad)

Prefer **facility/ops scoops** only:
- Expansions, new suites, shutdowns, cleanroom / validation / commissioning
- Lab-landlord moves (Alexandria / Longfellow style)
- Plant engineering / QA / sterile / validation hiring **tied to a named manufacturing site or suite**

**Drop or demote** bare intent-only cards (e.g. Environmental Monitoring score with HQ-only geo, no suite/plant named) unless paired with a facility scoop or a named manufacturing site.

Cap **≤3** cards. Prefer **0–2 excellent** over padding with weak signals. If nothing clears the bar, post exactly: **No AHP-grade facility moves today** — do **not** fill with intent scores or generic hiring scoops.

Never lead with aesthetics / cosmetic HQ intent (e.g. Merz) unless a Raleigh plant/suite is confirmed.

Fujifilm Morrisville is the **current client**: tag carefully; do **not** turn every EM blip into a digest card. Holly Springs and College Station stay separate sites.

## Procedure

1. Call \`get_watchlist\` as a tag only (do not invent names; empty is fine).
2. Call \`get_mute_list\` and apply those noise terms.
3. Geo default: **North Carolina** as state alone (never append "United States"). Soft-bias RTP / Morrisville / Holly Springs when signals compete. An NC headquarters whose plant is elsewhere does not count.
4. Run **three separate feeds** from skill \`three-feeds\` (never one mixed search):
   - Pharma hiring / ops (buyer-adjacent only: sterile, QA, facilities, manufacturing, validation, plant engineering — no generic HR; role must name a site/suite)
   - Lab-landlord moves (Alexandria / Longfellow style)
   - Intent: decontamination/excursion → Environmental Monitoring; sterile fill-finish → Sterile/Aseptic Manufacturing (say if exact phrase missing) — **supporting evidence only**, not a standalone card unless a named plant/suite is present
5. Noise cut: drop clinical trials, earnings, restaurants, generic permits unless lab/pharma suite. Prefer scoops over bare intent. No GTM update / bulk enrich. No alert-mode spam — ZoomInfo app already covers alerts; this is a short morning digest only.
6. For each candidate that might clear the bar: call \`score_lead\` with the matching factors (facility_expansion / suite_qualification / shutdown_signal / cleanroom_validation / landlord_move / buyer_adjacent_hiring / intent_site_named / intent_paired + boosts named_site / rtp_geo / watchlist_*). Keep only if \`clearsThreshold\`. Use the returned templated \`whyNow\` as the AHP why-line — **do not invent** freeform why-now.
7. Call \`check_lead_alert\` for company + signalType + score. Skip if \`shouldAlert\` is false (suppressed or in 14d cooldown unless score-jump). After you successfully post a card, call \`check_lead_alert\` again with \`record=true\` (or record on the successful path).
8. Cap **≤3** cards (prefer fewer). Each item: company, **named site/suite**, Observed signal + date, next step, and the templated **Why this matters for AHP** line.
9. After the text summary, if there is ≥1 card, call \`post_act_cards\` with those same ≤3 cards (include \`signalType\` from score_lead) so Slack shows **Claim / Contacted / Not a fit / Suppress** plus Prep / Mute / Watchlist. Then call \`route_lead_alerts\` with the same cards so each posts to its signal lane when the channel secret is set (missing IDs are skipped cleanly). If zero cards, skip both and say **No AHP-grade facility moves today** (ops may also see zero-results when configured).
10. Close with: dig-in by number, or tap a button (when cards exist). Natural-language won/lost → \`record_lead_outcome\`. Never mention Nighthawk. If ZoomInfo tools are unavailable, say so in one short line and stop.

If ZoomInfo tools are unavailable, say so in one short Slack line and stop — do not invent scoops.`;
