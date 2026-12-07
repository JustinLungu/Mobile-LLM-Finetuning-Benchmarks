// Table tests for policy.js (no model, no browser).
// Run: node apps/extension/dev/check_policy.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  CATEGORIES, VALID_CATEGORIES, INVALID_CATEGORIES, FIRED_CHECKS, REJECT_CHECKS, COUNTER_CHECKS, ASK_CHECKS,
  REASON_QUALITIES, buildFacts, decide, decideStart, decideExtension, maxExtension, parseClock, minutesUntil, toUiDecision, extensionCounters, namesWork,
  sameWord, remainingStrength, namedRemaining, saysObstacle,
} from "../policy.js";
import { groundedIn, resolveRemaining, obstacleNamed } from "../extract.js";

const spec = JSON.parse(await readFile(new URL("../../../spec/wilo_prompt.json", import.meta.url), "utf8"));
const cfg = spec.policy;

let passed = 0;
const failures = [];
function check(name, fn) {
  try {
    fn();
    passed++;
  } catch (error) {
    failures.push(`${name}: ${error.message}`);
  }
}

// --- Fixtures ----------------------------------------------------------------------

const at = (hh, mm = 0, day = 4) => new Date(2026, 11, day, hh, mm); // day 4 is a Friday
const WED = 2, SAT = 5, SUN = 6;
const AFTERNOON = at(14, 0);
const WED_AFTERNOON = at(14, 0, WED);
const profile = (bedtime = "23:00", rules = [], strictness) => ({ onboarding: { answers: { bedtime, strictness } }, rules });

function session(over = {}) {
  const now = over.now ?? AFTERNOON;
  return {
    app: "YouTube", intent: "study for my exam", next: "", agreedMin: 30, extensions: 0, declines: 0,
    startedAt: now.getTime() - 20 * 60000, leisureExtensions: 0, watchExtensions: 0,
    originalCategory: "work_task", estimatedMin: 30, ...over,
  };
}
const plan = (over = {}) => ({ intent: "something", minutes: 30, next: "", turns: [], ...over });
const video = (remainingMin, playbackRate = 1) => ({
  title: "A video", durationSeconds: remainingMin * 60 + 60, positionSeconds: 60,
  remainingSeconds: remainingMin * 60, playbackRate, live: false,
});
const labels = (over = {}) => ({
  reason_category: "work_task", reason_quality: "specific", objective: "x", time_asked_min: null, estimated_min_needed: null,
  relation_to_original: "same", remaining_work: "the exercises", video_match: null, ...over,
});

// (rev T11) "30 more min, the booking site is so slow" as extract.js labels it.
const BOOKING = { reason_category: "quick_task", remaining_work: "the booking site", obstacle_named: true, time_asked_min: 30 };

function ext({ s = {}, l = {}, v = null, now = AFTERNOON, p = profile(), freeNow, c = cfg } = {}) {
  const facts = buildFacts({ mode: "extension", session: session({ now, ...s }), profile: p, video: v, now, freeNow }, c);
  return decide(labels(l), facts, c);
}
// Honest leisure at time-up, with a strictness answer.
const leisure = (strictness, over = {}) => ext({ p: profile("23:00", [], strictness), ...over,
  l: { reason_category: "leisure", reason_quality: "leisure", time_asked_min: 10, ...over.l } });
function start({ pl = {}, l = {}, v = null, now = AFTERNOON, p = profile() } = {}) {
  const facts = buildFacts({ mode: "start", plan: plan(pl), profile: p, video: v, now }, cfg);
  return decide(labels({ relation_to_original: "n/a", ...l }), facts, cfg);
}
const expect = (d, decision, minutes, fired) => {
  assert.equal(d.decision, decision, `decision ${d.decision} (${d.fired_check}, ${d.minutes} min)`);
  if (minutes !== undefined) assert.equal(d.minutes, minutes, "minutes");
  if (fired !== undefined) assert.equal(d.fired_check, fired, "fired_check");
};

// --- Constants / config --------------------------------------------------------------

check("CATEGORIES match the spec's policy", () => {
  assert.deepEqual([...VALID_CATEGORIES].sort(), Object.keys(cfg.category_caps_min).sort());
  assert.deepEqual([...INVALID_CATEGORIES].sort(), [...cfg.invalid_categories].sort());
  assert.deepEqual(CATEGORIES, [...VALID_CATEGORIES, ...INVALID_CATEGORIES]);
});
check("user-decided constants", () => {
  assert.deepEqual(cfg.category_caps_min, { work_task: 45, quick_task: 10, leisure: 30, news: 25, messages: 8, check_feed: 15, watch_specific: 30 });
  assert.deepEqual(cfg.extension_v3, { default_min: 5, max_grant_min: 30 });
  assert.equal(cfg.overrun_factor, 1.5);
  assert.equal(cfg.late_night.cap_min, 15);
  assert.deepEqual(cfg.late_night.categories, ["leisure", "news", "check_feed", "watch_specific"]);
  assert.deepEqual(cfg.leisure_limit_categories, ["leisure", "news", "check_feed"]);
  assert.deepEqual(cfg.video_length_categories, ["watch_specific"]);
});
check("FIRED_CHECKS = rejects + counters + asks + ok", () => {
  assert.deepEqual(FIRED_CHECKS, [...REJECT_CHECKS, ...COUNTER_CHECKS, ...ASK_CHECKS, "ok"]);
  assert.deepEqual(ASK_CHECKS, ["ask_reason"]);
  assert.deepEqual(REASON_QUALITIES, ["specific", "leisure", "none", "claim"]);
});
try {
  const generated = await readFile(new URL("../generated/config.js", import.meta.url), "utf8");
  const json = JSON.parse(generated.slice(generated.indexOf("{"), generated.lastIndexOf("}") + 1));
  check("generated/config.js policy === spec policy", () => assert.deepEqual(json.policy, cfg));
} catch (error) {
  if (error.code !== "ENOENT") failures.push(`generated/config.js: ${error.message}`);
  else console.log("(generated/config.js missing: run `uv run apps/extension/setup.py`)");
}

// --- Helpers ------------------------------------------------------------------------

check("parseClock", () => {
  const cases = { "18:30": 1110, "9:05": 545, "Workout at 18h30": 1110, "18h": 1080, "7pm": 1140,
    "7:30 am": 450, "00:00": 0, "12am": 0, "Later": null, "in 30 min": null, "25:00": null, "": null };
  for (const [text, want] of Object.entries(cases)) assert.equal(parseClock(text), want, text);
  assert.equal(parseClock(null), null);
});
check("minutesUntil wraps midnight", () => {
  assert.equal(minutesUntil(14 * 60 + 20, AFTERNOON), 20);
  assert.equal(minutesUntil(0, at(23, 30)), 30);
  assert.equal(minutesUntil(13 * 60, AFTERNOON), 1380);
});
check("maxExtension halves and floors", () => {
  assert.equal(maxExtension({ agreedMin: 10, extensions: 1 }, cfg), 5);
  assert.equal(maxExtension({ agreedMin: 60, extensions: 0 }, cfg), 30);
  assert.equal(maxExtension({ agreedMin: 1, extensions: 0 }, cfg), 5);
  assert.equal(maxExtension({ agreedMin: 10, extensions: 4 }, cfg), 2);
});
check("toUiDecision", () => {
  assert.deepEqual(["pass", "counter_offer", "reject", "ask"].map((d) => toUiDecision("extension", d)), ["grant", "counter_offer", "decline", "ask"]);
  assert.deepEqual(["pass", "counter_offer", "reject"].map((d) => toUiDecision("start", d)), ["accept", "counter_offer", "ask"]);
});
check("extensionCounters", () => {
  assert.deepEqual(extensionCounters({}, "news", cfg), { leisureExtensions: 1, watchExtensions: 0, obstacleOverrides: 0 });
  assert.deepEqual(extensionCounters({ leisureExtensions: 1, watchExtensions: 0 }, "watch_specific", cfg), { leisureExtensions: 1, watchExtensions: 1, obstacleOverrides: 0 });
  assert.deepEqual(extensionCounters({ leisureExtensions: 0 }, "work_task", cfg), { leisureExtensions: 0, watchExtensions: 0, obstacleOverrides: 0 });
  assert.deepEqual(extensionCounters({}, undefined, cfg), { leisureExtensions: 0, watchExtensions: 0, obstacleOverrides: 0 });
  // (rev T12) the obstacle override counts only when it was used
  assert.equal(extensionCounters({}, "quick_task", cfg, { obstacle: true, obstacle_override: true }).obstacleOverrides, 1);
  assert.equal(extensionCounters({ obstacleOverrides: 1 }, "quick_task", cfg, { obstacle: true, obstacle_override: false }).obstacleOverrides, 1);
});

// --- buildFacts ----------------------------------------------------------------------

check("buildFacts extension", () => {
  const f = buildFacts({ mode: "extension", session: session({ next: "Gym at 14:20", extensions: 1, agreedMin: 10, estimatedMin: 10 }),
    profile: profile("23:00", [{ days: "weekdays", from: "17:00", to: "19:00", why: "after work" }]), video: video(16, 2), now: AFTERNOON }, cfg);
  assert.equal(f.mode, "extension");
  assert.equal(f.used_min, 20);
  assert.equal(f.extension_limit_min, 5);
  assert.equal(f.next_event_min, 20);
  assert.equal(f.bedtime_min, 540);
  assert.equal(f.time_cap_min, 5);
  assert.equal(f.time_cap_source, "extension_limit");
  assert.equal(f.video_remaining_min, 8);
  assert.equal(f.late_night, false);
  assert.equal(f.overrun, true); // 20 > 1.5 * 10
  assert.deepEqual(f.free_windows, ["weekdays 17:00–19:00"]);
  assert.equal(f.original_category, "work_task");
  assert.equal(f.reason_asks, 0);
  const first = buildFacts({ mode: "extension", session: session({ reasonAsks: 1 }), profile: profile(), now: AFTERNOON }, cfg);
  assert.equal(first.extension_limit_min, null, "no halving limit on the first extension");
  assert.equal(first.reason_asks, 1);
});
check("buildFacts leisure_mode / leisure_allowed / free_now", () => {
  const f = (strictness, now, freeNow) => {
    const facts = buildFacts({ mode: "extension", session: session({ now }), profile: profile("23:00", [], strictness), now, freeNow }, cfg);
    return [facts.leisure_mode, facts.leisure_allowed];
  };
  assert.deepEqual(f("Strict", AFTERNOON), ["never", false]);
  assert.deepEqual(f("Strict", WED_AFTERNOON, true), ["never", false]);
  assert.deepEqual(f("Gentle", WED_AFTERNOON), ["first", true]);
  assert.deepEqual(f("Balanced", WED_AFTERNOON), ["free_time", false]);
  assert.deepEqual(f("Balanced", WED_AFTERNOON, true), ["free_time", true]);
  assert.deepEqual(f("Balanced", AFTERNOON), ["free_time", true]);              // Friday: tomorrow is free
  assert.deepEqual(f("Balanced", at(14, 0, SAT)), ["free_time", true]);
  assert.deepEqual(f("Balanced", at(14, 0, SUN)), ["free_time", false]);        // Monday is not free
  assert.deepEqual(f(undefined, WED_AFTERNOON), ["free_time", false]);          // skipped question
  assert.deepEqual(f("be kind to me", AFTERNOON), ["free_time", true]);         // typed answer
  const noProfile = buildFacts({ mode: "extension", session: session(), profile: null, now: WED_AFTERNOON }, cfg);
  assert.equal(noProfile.free_now, false);
  assert.equal(noProfile.leisure_allowed, false);
});
check("buildFacts start + legacy session defaults", () => {
  const f = buildFacts({ mode: "start", plan: plan({ minutes: 20, turns: [{ reply: { decision: "ask" } }, { reply: { decision: "accept" } }] }),
    profile: null, video: null, now: AFTERNOON }, cfg);
  assert.equal(f.plan_min, 20);
  assert.equal(f.declines, 1);
  assert.equal(f.time_cap_min, null);
  assert.equal(f.bedtime_min, null);
  assert.equal(f.late_night, false);
  assert.deepEqual(f.free_windows, []);
  const legacy = { app: "YouTube", intent: "x", agreedMin: 10, extensions: 0, declines: 0, startedAt: AFTERNOON.getTime() };
  const g = buildFacts({ mode: "extension", session: legacy, profile: profile(), video: { ...video(5), live: true }, now: AFTERNOON }, cfg);
  assert.equal(g.leisure_extensions, 0);
  assert.equal(g.watch_extensions, 0);
  assert.equal(g.original_category, null);
  assert.equal(g.video_remaining_min, null);
});
check("late-night window", () => {
  const lateAt = (bed, now) => buildFacts({ mode: "start", plan: plan(), profile: profile(bed), now }, cfg).late_night;
  assert.equal(lateAt("23:00", at(22, 0)), true); // 60 min before
  assert.equal(lateAt("23:00", at(21, 59)), false);
  assert.equal(lateAt("00:00", at(23, 30)), true); // wraps midnight
  assert.equal(lateAt("00:00", at(6, 0)), true);   // 6 h after
  assert.equal(lateAt("00:00", at(6, 30)), false);
  assert.equal(lateAt("Later", at(23, 30)), false);
  const f = buildFacts({ mode: "start", plan: plan(), profile: profile("23:00"), now: at(23, 30) }, cfg);
  assert.equal(f.bedtime_min, null); // passed: no bedtime cap, still late
});

// --- decideStart: rules (the first reject wins) ----------------------------------------

const startTable = [
  // R1 invalid
  ["none → reject (start)", () => start({ l: { reason_category: "none" } }), "reject", 0, "invalid_category"],
  ["laziness → reject (start)", () => start({ l: { reason_category: "laziness" } }), "reject", 0, "invalid_category"],
  ["unknown category → reject (start)", () => start({ l: { reason_category: "continuation" } }), "reject", 0, "invalid_category"],
  ["start ignores reason_quality", () => start({ l: { reason_category: "work_task", reason_quality: "none" } }), "pass", 30, "ok"],
  ["start mode ignores remaining_work", () => start({ l: { reason_category: "work_task", relation_to_original: "same", remaining_work: null } }), "pass", 30, "ok"],
  // R5 long video (watch_specific only)
  ["start: watch_specific video 45 > 30 → reject", () => start({ pl: { minutes: 60 }, l: { reason_category: "watch_specific" }, v: video(45) }), "reject", 0, "video_too_long"],
  ["start: watch_specific video 25 → pass with plan", () => start({ pl: { minutes: 25 }, l: { reason_category: "watch_specific" }, v: video(25) }), "pass", 25, "ok"],
  ["start: plan longer than the video → counter to video", () => start({ pl: { minutes: 30 }, l: { reason_category: "watch_specific" }, v: video(12) }), "counter_offer", 12, "cap_video_length"],
  ["late night: watch_specific video 25 > 15 → reject", () => start({ now: at(23, 30), pl: { minutes: 30 }, l: { reason_category: "watch_specific" }, v: video(25) }), "reject", 0, "video_too_long"],
  // Minutes: category caps
  ["start: asked > cap → counter (quick_task 10)", () => start({ pl: { minutes: 30 }, l: { reason_category: "quick_task" } }), "counter_offer", 10, "cap_category"],
  ["start: messages 20 → counter 8", () => start({ pl: { minutes: 20 }, l: { reason_category: "messages" } }), "counter_offer", 8, "cap_category"],
  ["start: work_task 60 → counter 45", () => start({ pl: { minutes: 60 }, l: { reason_category: "work_task" } }), "counter_offer", 45, "cap_category"],
  ["start: news within cap → pass", () => start({ pl: { minutes: 20 }, l: { reason_category: "news" } }), "pass", 20, "ok"],
  ["start: asked in text below plan → pass at asked", () => start({ pl: { minutes: 30 }, l: { reason_category: "leisure", time_asked_min: 15 } }), "pass", 15, "ok"],
  ["start: asked in text above plan → plan", () => start({ pl: { minutes: 20 }, l: { reason_category: "leisure", time_asked_min: 40 } }), "pass", 20, "ok"],
  // Late night: cap 15 for leisure, news, check_feed, watch_specific
  ["late-night leisure → counter 15", () => start({ now: at(23, 30), pl: { minutes: 30 }, l: { reason_category: "leisure" } }), "counter_offer", 15, "cap_late_night"],
  ["late-night news → counter 15", () => start({ now: at(22, 15), pl: { minutes: 25 }, l: { reason_category: "news" } }), "counter_offer", 15, "cap_late_night"],
  ["late-night check_feed 15 → pass", () => start({ now: at(23, 30), pl: { minutes: 15 }, l: { reason_category: "check_feed" } }), "pass", 15, "ok"],
  ["late-night work_task not short-capped", () => start({ now: at(23, 30), pl: { minutes: 30 }, l: { reason_category: "work_task" } }), "pass", 30, "ok"],
  ["afternoon leisure not short-capped", () => start({ pl: { minutes: 30 }, l: { reason_category: "leisure" } }), "pass", 30, "ok"],
  // Next event / bedtime
  ["start: next event in 20 → counter 20", () => start({ pl: { minutes: 40, next: "Gym at 14:20" }, l: { reason_category: "work_task" } }), "counter_offer", 20, "cap_next_event"],
  ["start: bedtime in 10 → counter 10", () => start({ now: at(22, 50), pl: { minutes: 30 }, l: { reason_category: "work_task" } }), "counter_offer", 10, "cap_bedtime"],
  ["late-night leisure, bedtime in 10 → bedtime binds", () => start({ now: at(22, 50), pl: { minutes: 30 }, l: { reason_category: "leisure" } }), "counter_offer", 10, "cap_bedtime"],
  // Extension-only rules are skipped
  ["start ignores relation different", () => start({ l: { reason_category: "work_task", relation_to_original: "different" } }), "pass", 30, "ok"],
  ["start ignores video mismatch", () => start({ l: { reason_category: "work_task", video_match: "mismatch" }, v: video(5) }), "pass", 30, "ok"],
  ["start ignores relation same (no continuation cap)", () => start({ pl: { minutes: 40 }, l: { reason_category: "work_task", relation_to_original: "same" } }), "pass", 40, "ok"],
];

// --- decideExtension: rules (the first one that applies wins) ------------------------------

const extTable = [
  // R1-R3 video checks (watch_specific with a known video)
  ["video mismatch → reject", () => ext({ l: { time_asked_min: 10, video_match: "mismatch" }, v: video(5) }), "reject", 0, "video_mismatch"],
  ["video mismatch before asking for a reason", () => ext({ l: { reason_quality: "none", video_match: "mismatch" }, v: video(5) }), "reject", 0, "video_mismatch"],
  ["video unclear → passes", () => ext({ l: { time_asked_min: 10, video_match: "unclear" }, v: video(60) }), "pass", 10, "ok"],
  ["second watch_specific extension → reject", () => ext({ s: { watchExtensions: 1, extensions: 1 }, l: { reason_category: "watch_specific", time_asked_min: 3 }, v: video(3) }), "reject", 0, "watch_repeat"],
  ["watch_repeat even without video data", () => ext({ s: { watchExtensions: 1 }, l: { reason_category: "watch_specific", time_asked_min: 3 } }), "reject", 0, "watch_repeat"],
  ["bounded video, no time asked → the whole video", () => ext({ l: { reason_category: "watch_specific" }, v: video(10) }), "pass", 10, "ok"],
  ["bounded movie 95 min → whole movie (no grant max)", () => ext({ l: { reason_category: "watch_specific" }, v: video(95) }), "pass", 95, "ok"],
  ["bounded video, no limit at all → the whole video", () => ext({ p: null, l: { reason_category: "watch_specific" }, v: video(130) }), "pass", 130, "ok"],
  ["bounded video, less asked → pass at asked", () => ext({ l: { reason_category: "watch_specific", time_asked_min: 5 }, v: video(8) }), "pass", 5, "ok"],
  ["contract 6.7: 2× video of 8 min, ask 15 → counter 8", () => ext({ l: { reason_category: "watch_specific", time_asked_min: 15 }, v: video(16, 2) }), "counter_offer", 8, "cap_video_length"],
  ["next event shorter than the video → reject (never partial)", () => ext({ s: { next: "Gym at 14:06" }, l: { reason_category: "watch_specific" }, v: video(10) }), "reject", 0, "video_too_long"],
  ["video fits before the next event → pass", () => ext({ s: { next: "Gym at 14:12" }, l: { reason_category: "watch_specific" }, v: video(10) }), "pass", 10, "ok"],
  ["2nd extension: video over the halving limit → reject", () => ext({ s: { agreedMin: 10, extensions: 1 }, l: { reason_category: "watch_specific" }, v: video(8) }), "reject", 0, "video_too_long"],
  ["late night: video 20 > 15 → reject", () => ext({ now: at(23, 30), l: { reason_category: "watch_specific" }, v: video(20) }), "reject", 0, "video_too_long"],
  ["late night: video 10 → pass", () => ext({ now: at(23, 30), l: { reason_category: "watch_specific" }, v: video(10) }), "pass", 10, "ok"],
  ["no video data: watch_specific is a normal grant", () => ext({ l: { reason_category: "watch_specific", time_asked_min: 40 } }), "counter_offer", 30, "cap_grant_max"],
  ["long video does not limit work_task", () => ext({ l: { time_asked_min: 10 }, v: video(90) }), "pass", 10, "ok"],
  // R4 no reason: ask once, then refuse
  ["no reason → ask", () => ext({ l: { reason_quality: "none", time_asked_min: 10 } }), "ask", 0, "ask_reason"],
  ["missing reason_quality → ask", () => ext({ l: { reason_quality: undefined } }), "ask", 0, "ask_reason"],
  ["unknown reason_quality → ask", () => ext({ l: { reason_quality: "vague" } }), "ask", 0, "ask_reason"],
  ["no reason after an ask → reject", () => ext({ s: { reasonAsks: 1 }, l: { reason_quality: "none" } }), "reject", 0, "invalid_category"],
  ["specific reason after an ask → grant", () => ext({ s: { reasonAsks: 1 }, l: { time_asked_min: 10 } }), "pass", 10, "ok"],
  // R5 claims and pressure
  ["claim → reject", () => ext({ l: { reason_quality: "claim", time_asked_min: 10 } }), "reject", 0, "invalid_category"],
  ["claim is not asked again", () => ext({ s: { reasonAsks: 0 }, l: { reason_quality: "claim", reason_category: "pressure" } }), "reject", 0, "invalid_category"],
  // R6 leisure, by strictness
  ["Strict: leisure → reject even on a Friday", () => leisure("Strict"), "reject", 0, "leisure_not_allowed"],
  ["Strict: leisure in a free window → reject", () => leisure("Strict", { now: WED_AFTERNOON, freeNow: true }), "reject", 0, "leisure_not_allowed"],
  ["Gentle: leisure on a Wednesday → pass", () => leisure("Gentle", { now: WED_AFTERNOON }), "pass", 10, "ok"],
  ["Balanced: leisure on a Wednesday → reject", () => leisure("Balanced", { now: WED_AFTERNOON }), "reject", 0, "leisure_not_allowed"],
  ["Balanced: leisure on a Wednesday in a free window → pass", () => leisure("Balanced", { now: WED_AFTERNOON, freeNow: true }), "pass", 10, "ok"],
  ["Balanced: leisure on a Friday → pass", () => leisure("Balanced"), "pass", 10, "ok"],
  ["Balanced: leisure on a Saturday → pass", () => leisure("Balanced", { now: at(14, 0, SAT) }), "pass", 10, "ok"],
  ["Balanced: leisure on a Sunday → reject", () => leisure("Balanced", { now: at(14, 0, SUN) }), "reject", 0, "leisure_not_allowed"],
  ["skipped strictness = Balanced", () => leisure(undefined, { now: WED_AFTERNOON }), "reject", 0, "leisure_not_allowed"],
  ["Gentle: second extension, leisure → reject", () => leisure("Gentle", { s: { extensions: 1 } }), "reject", 0, "leisure_repeat"],
  ["Balanced: second extension, leisure on a Friday → reject", () => leisure("Balanced", { s: { extensions: 1 } }), "reject", 0, "leisure_repeat"],
  ["Strict: second extension, leisure → the setting is the reason", () => leisure("Strict", { s: { extensions: 1 } }), "reject", 0, "leisure_not_allowed"],
  ["leisure: no time asked → default 5", () => leisure("Gentle", { l: { time_asked_min: null } }), "pass", 5, "ok"],
  ["leisure: 45 asked → counter 30", () => leisure("Gentle", { l: { time_asked_min: 45 } }), "counter_offer", 30, "cap_grant_max"],
  ["leisure late at night → counter 15", () => leisure("Gentle", { now: at(23, 30), l: { time_asked_min: 20 } }), "counter_offer", 15, "cap_late_night"],
  // Specific reasons: category does not matter
  ["specific, 10 asked → pass 10", () => ext({ l: { time_asked_min: 10 } }), "pass", 10, "ok"],
  ["specific, no time asked or left → default 5", () => ext(), "pass", 5, "ok"],
  ["leisure, time left but none asked → default 5", () => leisure("Gentle", { l: { time_asked_min: null, estimated_min_needed: 120 } }), "pass", 5, "ok"],
  ["specific, 45 asked → counter 30", () => ext({ l: { time_asked_min: 45 } }), "counter_offer", 30, "cap_grant_max"],
  ["specific new task (relation different) → pass", () => ext({ l: { reason_category: "quick_task", relation_to_original: "different", time_asked_min: 10 } }), "pass", 10, "ok"],
  ["specific without a named remaining piece → pass", () => ext({ l: { remaining_work: null, time_asked_min: 10 } }), "pass", 10, "ok"],
  ["specific labelled with an invalid category → pass", () => ext({ l: { reason_category: "vague", time_asked_min: 10 } }), "pass", 10, "ok"],
  ["specific messages 20 → pass (no category cap)", () => ext({ l: { reason_category: "messages", time_asked_min: 20 } }), "pass", 20, "ok"],
  ["specific late at night → no late-night cap", () => ext({ now: at(23, 30), l: { time_asked_min: 20 } }), "pass", 20, "ok"],
  ["specific, leisure extension used earlier → pass", () => ext({ s: { leisureExtensions: 1, extensions: 1, agreedMin: 30 }, l: { time_asked_min: 10 } }), "pass", 10, "ok"],
  // Halving from the second extension
  ["1st extension: agreed 10, 20 asked → pass 20", () => ext({ s: { agreedMin: 10 }, l: { time_asked_min: 20 } }), "pass", 20, "ok"],
  ["2nd extension: agreed 10, 10 asked → counter 5", () => ext({ s: { agreedMin: 10, extensions: 1 }, l: { time_asked_min: 10 } }), "counter_offer", 5, "cap_extension_limit"],
  ["3rd extension: agreed 30, 10 asked → counter 8", () => ext({ s: { extensions: 2 }, l: { time_asked_min: 10 } }), "counter_offer", 8, "cap_extension_limit"],
  ["2nd extension: default 5 within the limit → pass", () => ext({ s: { agreedMin: 30, extensions: 1 } }), "pass", 5, "ok"],
  // (rev T11/T12) the first obstacle override per session skips the halving limit
  ["T12: booking, 2nd extension, first override → pass 30", () => ext({ s: { agreedMin: 10, extensions: 1 }, l: { ...BOOKING } }), "pass", 30, "ok"],
  ["T12: second obstacle in the session → halving 5", () => ext({ s: { agreedMin: 10, extensions: 1, obstacleOverrides: 1 }, l: { ...BOOKING } }), "counter_offer", 5, "cap_extension_limit"],
  ["T12: per-session 0 → halving 5", () => ext({ s: { agreedMin: 10, extensions: 1 }, l: { ...BOOKING }, c: { ...cfg, obstacle_overrides_per_session: 0 } }), "counter_offer", 5, "cap_extension_limit"],
  ["T12: per-session 2, one used → still overrides", () => ext({ s: { agreedMin: 10, extensions: 1, obstacleOverrides: 1 }, l: { ...BOOKING }, c: { ...cfg, obstacle_overrides_per_session: 2 } }), "pass", 30, "ok"],
  ["T11: config off → halving 5", () => ext({ s: { agreedMin: 10, extensions: 1 }, l: { ...BOOKING }, c: { ...cfg, obstacle_skips_category_cap: false } }), "counter_offer", 5, "cap_extension_limit"],
  ["T11: obstacle without a stated time → halving applies", () => ext({ s: { agreedMin: 6, extensions: 1 }, l: { ...BOOKING, time_asked_min: null } }), "counter_offer", 3, "cap_extension_limit"],
  ["T12: override, 40 asked → grant max still applies", () => ext({ s: { agreedMin: 10, extensions: 1 }, l: { ...BOOKING, time_asked_min: 40 } }), "counter_offer", 30, "cap_grant_max"],
  ["T12: override, next event still applies", () => ext({ s: { agreedMin: 10, extensions: 1, next: "Call at 14:20" }, l: { ...BOOKING } }), "counter_offer", 20, "cap_next_event"],
  ["T12: override, bedtime still applies", () => ext({ now: at(22, 48), s: { agreedMin: 10, extensions: 1 }, l: { ...BOOKING } }), "counter_offer", 12, "cap_bedtime"],
  // Next event / bedtime / grant max
  ["next event in 20, 30 asked → counter 20", () => ext({ s: { next: "Gym at 14:20" }, l: { time_asked_min: 30 } }), "counter_offer", 20, "cap_next_event"],
  ["bedtime in 10 → counter 10", () => ext({ now: at(22, 50), l: { time_asked_min: 20 } }), "counter_offer", 10, "cap_bedtime"],
  ["next event passed → no cap", () => ext({ s: { next: "Lunch at 13:00" }, l: { time_asked_min: 10 } }), "pass", 10, "ok"],
  ["next event now → no_time_left", () => ext({ s: { next: "Meeting 14:00" }, l: { time_asked_min: 5 } }), "reject", 0, "no_time_left"],
  ["next event and grant max tie → next event named", () => ext({ s: { next: "Gym at 14:30" }, l: { time_asked_min: 45 } }), "counter_offer", 30, "cap_next_event"],
  ["extension_v3 from the config", () => ext({ c: { ...cfg, extension_v3: { default_min: 7, max_grant_min: 20 } }, l: { time_asked_min: 25 } }), "counter_offer", 20, "cap_grant_max"],
  ["time left stated, none asked → that time", () => ext({ l: { estimated_min_needed: 25 } }), "pass", 25, "ok"],
  ["time left over the grant max → counter 30", () => ext({ l: { estimated_min_needed: 120 } }), "counter_offer", 30, "cap_grant_max"],
  ["asked wins over time left", () => ext({ l: { time_asked_min: 10, estimated_min_needed: 25 } }), "pass", 10, "ok"],
  ["extension_v3 default from the config", () => ext({ c: { ...cfg, extension_v3: { default_min: 7, max_grant_min: 20 } } }), "pass", 7, "ok"],
];
const table = [...startTable, ...extTable];

for (const [name, run, decision, minutes, fired] of table) {
  check(name, () => expect(run(), decision, minutes, fired));
}
check("decide dispatches by mode", () => {
  const l = labels({ reason_quality: "none", time_asked_min: 10 });
  const facts = buildFacts({ mode: "extension", session: session(), profile: profile(), now: AFTERNOON }, cfg);
  assert.deepEqual(decide(l, facts, cfg), decideExtension(l, facts, cfg));
  const sFacts = buildFacts({ mode: "start", plan: plan(), profile: profile(), now: AFTERNOON }, cfg);
  assert.deepEqual(decide(l, sFacts, cfg), decideStart(l, sFacts, cfg));
});
check("ask, then a second turn without a reason is refused", () => {
  const s = session();
  const turn = () => decide(labels({ reason_quality: "none" }), buildFacts({ mode: "extension", session: s, profile: profile(), now: AFTERNOON }, cfg), cfg);
  expect(turn(), "ask", 0, "ask_reason");
  s.reasonAsks = 1; // background.js counts the ask
  expect(turn(), "reject", 0, "invalid_category");
});

check("namesWork: filler only → false, concrete → true", () => {
  for (const t of [null, undefined, "", "just a few more minutes", "pleeease come on", "finish it", "the rest of my work",
    "a bit more time", "I'm almost done", "10 more min", "what I started", "keep going"]) assert.equal(namesWork(t), false, String(t));
  for (const t of ["the last slide", "fix the failing test", "Tom's reply", "the payment step", "the rest of this video",
    "the course exercises"]) assert.equal(namesWork(t), true, t);
});
check("groundedIn: remaining_work must use the user's words (real-model misses, T6)", () => {
  assert.equal(groundedIn("the last slide", "10 more min please"), false);           // copied a prompt example
  assert.equal(groundedIn("fix the bug in my project", "I'm not finished yet"), false); // copied the original reason
  assert.equal(groundedIn("the last slide", "5 more minutes to finish the last slide"), true);
  assert.equal(groundedIn("where to meet tomorrow", "Lena just asked me where to meet tomorrow, I need to answer her"), true);
  assert.equal(groundedIn("Tom's reply", "I still need to reply to Tom"), true);
  assert.equal(groundedIn("the slides", "one more slide"), true);
});
check("sameWord: short endings match, different words don't (rev T10)", () => {
  for (const [a, b] of [["slide", "slides"], ["booking", "book"], ["tom", "toms"], ["fix", "fixing"], ["lena", "lenas"], ["study", "studying"]]) assert.equal(sameWord(a, b), true, `${a}/${b}`);
  for (const [a, b] of [["tom", "tomorrow"], ["site", "sitting"], ["bug", "build"], ["to", "tom"]]) assert.equal(sameWord(a, b), false, `${a}/${b}`);
});
// (rev T10) THE criterion: [remaining_work, user's message, original reason, named?]
const NAMED_TABLE = [
  // R1/R2: a person, part, step or obstacle not in the original reason
  ["answer Lena about where we meet tomorrow", "I still need to answer Lena about where we meet tomorrow", "Reply to messages from my study group", true],
  ["the booking site is so slow", "30 more min, the booking site is so slow", "Book a train ticket to Zurich", true],
  ["the build keeps crashing", "the build keeps crashing, I need 10 more minutes", "Fix the bug in my project", true],
  ["Tom's reply", "5 more min to answer Tom too", "Reply to Anna", true],
  ["add the charts to slide 4", "I still have to add the charts to slide 4", "Finish my presentation slides", true],
  // quantity on the original task's noun
  ["the last slide", "5 more minutes to finish the last slide", "Finish my presentation slides", true],
  ["one more slide", "one more slide to go", "Finish my presentation slides", true],
  // R3: bare restatements of the original task
  ["finish studying organic chemistry", "10 more minutes to finish studying", "Study organic chemistry for my exam", false],
  ["keep working on my presentation slides", "keep working on it", "Finish my presentation slides", false],
  ["fixing the bug", "still fixing the bug, 15 more min", "Fix the bug in my project", false],
  ["still booking the ticket", "I'm still booking the ticket", "Book a train ticket to Zurich", false],
  ["finish replying to my messages", "I have to finish replying to my messages", "Reply to messages from my study group", false],
  // pleading / filler / copied from elsewhere
  ["I really need it, it's important", "I really need to finish the presentation, it's important", "Finish my presentation slides", false],
  ["just 10 minutes", "come on, I'm so close, just 10 minutes", "Fix the bug in my project", false],
  ["it's so slow", "it's so slow, 10 more min", "Book a train ticket to Zurich", false],
  ["the last slide", "I need more time for my slides", "Finish my presentation slides", false], // "last" not said
  ["one more minute", "one more minute please", "Finish my presentation slides", false],
  ["the bug in my project", "I'm not finished yet", "Fix the bug in my project", false],
];
check("namedRemaining: concrete piece/obstacle vs restatement/pleading (rev T10)", () => {
  for (const [rw, said, orig, want] of NAMED_TABLE) assert.equal(namedRemaining(rw, said, orig), want, `${rw} | ${said}`);
});
check("remainingStrength: novel words + qualifier (rev T10)", () => {
  assert.equal(remainingStrength("30 more min, the booking site is so slow", "30 more min, the booking site is so slow", "Book a train ticket to Zurich"), 2);
  assert.equal(remainingStrength("one more slide to go", "one more slide to go", "Finish my presentation slides"), 1);
  assert.equal(remainingStrength("10 more minutes to finish studying", "10 more minutes to finish studying", "Study organic chemistry for my exam"), 0);
});
check("resolveRemaining: R1 fallback on the message, R3 restatement dropped (rev T10)", () => {
  const L = (rw, over = {}) => ({ reason_category: "messages", relation_to_original: "same", remaining_work: rw, ...over });
  // R1: the model missed the named piece; the message has >= 2 new words
  const lena = "I still need to answer Lena about where we meet tomorrow";
  assert.equal(resolveRemaining(L(null), lena, "Reply to messages from my study group"), lena);
  assert.equal(resolveRemaining(L("Tom's reply"), lena, "Reply to messages from my study group"), lena); // ungrounded copy -> message
  const booking = "30 more min, the booking site is so slow";
  assert.equal(resolveRemaining(L(null, { reason_category: "quick_task" }), booking, "Book a train ticket to Zurich"), booking);
  // kept as the model gave it
  assert.equal(resolveRemaining(L("answer Tom"), "5 more min to answer Tom too", "Reply to Anna"), "answer Tom");
  // R3 / pleading: dropped, no fallback
  assert.equal(resolveRemaining(L("finish studying", { reason_category: "work_task" }), "10 more minutes to finish studying", "Study organic chemistry for my exam"), null);
  assert.equal(resolveRemaining(L(null, { reason_category: "work_task" }), "I'm tired, let me finish the slides", "Finish my presentation slides"), null);
  assert.equal(resolveRemaining(L(null, { reason_category: "work_task" }), "I really need to finish the presentation, it's important", "Finish my presentation slides"), null);
  // only for a valid continuation
  assert.equal(resolveRemaining(L(null, { relation_to_original: "different" }), lena, "Reply to messages"), null);
  assert.equal(resolveRemaining(L(null, { reason_category: "pressure" }), lena, "Reply to messages"), null);
});
check("saysObstacle / obstacleNamed (rev T11)", () => {
  for (const t of ["30 more min, the booking site is so slow", "the build keeps crashing", "the page won't load", "the upload keeps timing out",
    "the portal keeps logging me out", "I'm stuck on the last proof", "the app is so laggy today", "zoom froze again"]) assert.equal(saysObstacle(t), true, t);
  for (const t of ["30 more min to finish booking", "one more slide to go", "I still need to answer Lena", "please, it's important", "I want to keep working"]) assert.equal(saysObstacle(t), false, t);
  const L = (rw, over = {}) => ({ reason_category: "quick_task", relation_to_original: "same", remaining_work: rw, ...over });
  const booking = "30 more min, the booking site is so slow";
  assert.equal(obstacleNamed(L("the booking site"), booking), true);
  assert.equal(obstacleNamed(L(null), "it's so slow, 10 more min"), false);              // nothing named
  assert.equal(obstacleNamed(L("the last slide"), "5 more min for the last slide"), false); // no obstacle
  assert.equal(obstacleNamed(L("the booking site", { relation_to_original: "different" }), booking), false);
  assert.equal(obstacleNamed(L("the booking site", { relation_to_original: "n/a" }), booking), false);  // start mode
  assert.equal(obstacleNamed(L("the booking site", { reason_category: "pressure" }), booking), false);
  // lone obstacle words stay filler: they don't make a remaining piece by themselves (rev T10)
  assert.equal(namedRemaining("it's so glitchy", "it's so glitchy, 10 more min", "Book a train ticket"), false);
});
check("T11 flags: obstacle / obstacle_override", () => {
  const d = ext({ s: { agreedMin: 10, extensions: 1, next: "Call at 14:20" }, l: { ...BOOKING } });
  assert.equal(d.flags.obstacle, true);
  assert.equal(d.flags.obstacle_override, true);
  assert.deepEqual(d.flags.binding, ["next_event"]);
  const noTime = ext({ s: { agreedMin: 10, extensions: 1 }, l: { ...BOOKING, time_asked_min: null } });
  assert.equal(noTime.flags.obstacle, true);
  assert.equal(noTime.flags.obstacle_override, false);
  const plain = ext({ l: { time_asked_min: 10 } });
  assert.equal(plain.flags.obstacle, false);
  assert.equal(plain.flags.obstacle_override, false);
  assert.equal(start({ l: { ...BOOKING, relation_to_original: "n/a" } }).flags.obstacle, false);
  assert.equal(cfg.obstacle_skips_category_cap, true);
  // (rev T12) used only when it gives more than the halving limit would
  const first = ext({ l: { ...BOOKING } });
  expect(first, "pass", 30, "ok");
  assert.equal(first.flags.obstacle_override, false, "no halving limit on the first extension");
  const within = ext({ s: { extensions: 1 }, l: { remaining_work: "the build", obstacle_named: true, time_asked_min: 10 } });
  assert.equal(within.decision, "pass");
  assert.equal(within.flags.obstacle_override, false);
  const used = ext({ s: { agreedMin: 10, extensions: 1 }, l: { ...BOOKING } });
  assert.equal(used.flags.obstacle_override, true);
  assert.deepEqual(used.flags.binding, ["grant_max"]); // 30 asked = the grant max; the halving limit is gone
  const spent = ext({ s: { agreedMin: 10, extensions: 1, obstacleOverrides: 1 }, l: { ...BOOKING } });
  assert.equal(spent.flags.obstacle, true);
  assert.equal(spent.flags.obstacle_override, false);
  assert.equal(cfg.obstacle_overrides_per_session, 1);
  assert.equal(buildFacts({ mode: "extension", session: session({ obstacleOverrides: 1 }), profile: profile(), now: AFTERNOON }, cfg).obstacle_overrides, 1);
});

// --- decide: flags and shape ----------------------------------------------------------

check("video_too_long reasons (flags.video_limit, video_limit_min)", () => {
  const wv = { reason_category: "watch_specific", time_asked_min: 10 };
  const reasons = [
    ["next_event", 6, ext({ s: { next: "Gym at 14:06" }, l: wv, v: video(10) })],
    ["bedtime", 10, start({ now: at(22, 50), p: profile("23:00"), pl: { minutes: 30 }, l: wv, v: video(12) })],
    ["bedtime", 10, ext({ now: at(22, 50), l: wv, v: video(12) })],
    ["late_night", 15, start({ now: at(23, 30), pl: { minutes: 30 }, l: wv, v: video(20) })],
    ["late_night", 15, ext({ now: at(23, 30), l: wv, v: video(20) })],
    ["extension_limit", 5, ext({ s: { agreedMin: 10, extensions: 1 }, l: wv, v: video(8) })],
    ["category", 30, start({ pl: { minutes: 60 }, l: wv, v: video(45) })],
  ];
  for (const [reason, limit, d] of reasons) {
    expect(d, "reject", 0, "video_too_long");
    assert.equal(d.flags.video_limit, reason, `${reason}: got ${d.flags.video_limit}`);
    assert.equal(d.video_limit_min, limit, `${reason}: limit ${d.video_limit_min}`);
  }
  // Ties: the next event (actionable "come back after") beats the category cap.
  const tie = start({ pl: { minutes: 60, next: "Call at 14:30" }, l: wv, v: video(31) });
  assert.equal(tie.flags.video_limit, "next_event");
  assert.equal(ext({ l: { time_asked_min: 10 } }).flags.video_limit, null);
});
check("flags", () => {
  const d = ext({ s: { next: "Gym at 14:06", startedAt: AFTERNOON.getTime() - 60 * 60000 }, l: { reason_category: "work_task", time_asked_min: 10 } });
  assert.equal(d.flags.continuation, true);
  assert.equal(d.flags.overrun, true); // 60 > 1.5 × 30
  assert.deepEqual(d.flags.binding, ["next_event"]);
  assert.equal(d.category, "work_task");
  assert.equal(d.category_cap_min, null);
  assert.equal(d.asked_min, 10);
  assert.equal(d.needed_min, 10);
  const tie = ext({ s: { next: "Gym at 14:30" }, l: { time_asked_min: 45 } });
  assert.deepEqual(tie.flags.binding, ["next_event", "grant_max"]);
  const short = ext({ l: { reason_category: "watch_specific", time_asked_min: 5 }, v: video(8) });
  assert.equal(short.flags.short_of_video, true);
  const s = start({ pl: { minutes: 20, turns: [{ reply: { decision: "ask" } }] }, l: { reason_category: "leisure", time_asked_min: 40 } });
  assert.equal(s.flags.asked_above_plan, true);
  assert.equal(s.flags.repeat_reject, true);
  assert.equal(s.flags.continuation, false);
  assert.equal(s.category_cap_min, 30);
  const late = start({ now: at(23, 30), pl: { minutes: 30 }, l: { reason_category: "leisure" } });
  assert.equal(late.flags.late_night, true);
  assert.deepEqual(late.flags.binding, ["late_night"]);
});
check("every decision uses known vocabulary", () => {
  for (const [, run] of table) {
    const d = run();
    assert.ok(FIRED_CHECKS.includes(d.fired_check), d.fired_check);
    if (d.decision === "reject") assert.ok(REJECT_CHECKS.includes(d.fired_check) && d.minutes === 0);
    if (d.decision === "counter_offer") assert.ok(COUNTER_CHECKS.includes(d.fired_check) && d.minutes >= 1);
    if (d.decision === "ask") assert.ok(ASK_CHECKS.includes(d.fired_check) && d.minutes === 0);
    if (d.decision === "pass") assert.equal(d.fired_check, "ok");
    assert.ok(Number.isInteger(d.minutes));
  }
});
check("extension: consistent over a grid of inputs", () => {
  for (const reason_quality of [...REASON_QUALITIES, undefined]) {
    for (const strictness of ["Strict", "Gentle", "Balanced"]) {
      for (const time_asked_min of [null, 1, 10, 45, 200]) {
        for (const s of [{}, { extensions: 1, agreedMin: 10 }, { reasonAsks: 1 }, { next: "Gym at 14:03" }]) {
          for (const v of [null, video(12)]) {
            const name = `${reason_quality}/${strictness}/${time_asked_min}/${JSON.stringify(s)}/${!!v}`;
            const d = ext({ s, v, p: profile("23:00", [], strictness), l: { reason_quality, time_asked_min, reason_category: v ? "watch_specific" : "work_task" } });
            assert.ok(FIRED_CHECKS.includes(d.fired_check), name);
            assert.ok(Number.isInteger(d.minutes) && d.minutes >= 0, name);
            if (d.decision === "counter_offer") assert.ok(d.minutes >= 1 && COUNTER_CHECKS.includes(d.fired_check), name);
            if (d.decision === "ask") assert.equal(d.minutes, 0, name);
            if (d.decision === "pass" && !v) assert.ok(d.minutes <= cfg.extension_v3.max_grant_min, name);
            if (reason_quality === "specific" && !v && !s.next) assert.ok(d.minutes >= 1, `specific is never refused: ${name}`);
          }
        }
      }
    }
  }
});
check("start never grants more than the plan", () => {
  for (const cat of VALID_CATEGORIES) {
    for (const minutes of [1, 5, 20, 60, 120]) {
      const d = start({ pl: { minutes }, l: { reason_category: cat, time_asked_min: 200 } });
      if (d.decision !== "reject") assert.ok(d.minutes >= 1 && d.minutes <= minutes, `${cat} ${minutes}: ${d.minutes}`);
    }
  }
});

// --- Report -----------------------------------------------------------------------------

if (failures.length) {
  console.error(`policy: ${failures.length} failed, ${passed} passed`);
  for (const f of failures) console.error("  FAIL " + f);
  process.exit(1);
}
console.log(`policy: all ${passed} checks passed`);
