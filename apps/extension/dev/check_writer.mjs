// Tests for extract.js and writer.js with a fake generate() (no model, no browser).
// Run: node apps/extension/dev/check_writer.mjs
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { CATEGORIES, FIRED_CHECKS, REJECT_CHECKS, COUNTER_CHECKS, ASK_CHECKS, buildFacts, decide } from "../policy.js";
import {
  INTENT_SCHEMA, MATCH_SCHEMA, transcript, intentMessages, extractIntent, matchMessages, matchVideo, parseJsonObject,
} from "../extract.js";
import {
  TEMPLATES, templateMessage, writeMessage, writerMessages, writerContext, checkMessage, allowedNumbers,
  cleanMessage, minuteMentions, fillText, copiedPhrases, wrongTimes, readClock, dayContext, echoes, inventedApps, secondPerson,
} from "../writer.js";

const spec = JSON.parse(await readFile(new URL("../../../spec/wilo_prompt.json", import.meta.url), "utf8"));
const cfg = spec.policy;
const P = { extractor: spec.extractor, matcher: spec.video_matcher, writer: spec.writer };

let passed = 0;
const failures = [];
async function check(name, fn) {
  try {
    await fn();
    passed++;
  } catch (error) {
    failures.push(`${name}: ${error.message}`);
  }
}

// A fake generate(): answers from a list (a string, or an Error to throw), records requests.
function fake(...answers) {
  const calls = [];
  const gen = async (req) => {
    calls.push(req);
    const a = answers.length > 1 ? answers.shift() : answers[0];
    if (a instanceof Error) throw a;
    return { raw: a, ms: 10, timings: { prompt_n: 1 }, model: "fake" };
  };
  gen.calls = calls;
  return gen;
}

const decisionOf = (check) => (REJECT_CHECKS.includes(check) ? "reject" : COUNTER_CHECKS.includes(check) ? "counter_offer"
  : ASK_CHECKS.includes(check) ? "ask" : "pass");
const noTime = (decision) => decision === "reject" || decision === "ask";

function ctx(over = {}) {
  const fired = over.fired_check ?? "ok";
  const decision = over.decision ?? decisionOf(fired);
  return {
    mode: "extension", decision, minutes: noTime(decision) ? 0 : 10, fired_check: fired,
    flags: { late_night: false, overrun: false, repeat_reject: false, binding: [] },
    asked_min: 20, needed_min: 10, category: "work_task", objective: "finish the slides",
    original_reason: "Finish my slides.", next_event: "Gym at 18:30", next_event_min: 40, bedtime_min: null,
    time_cap_min: 40, video_remaining_min: 45, used_min: 33, agreed_min: 30, extensions: 1, app: "YouTube",
    now_text: "Friday 17:50", user_text: "can I have 20 more minutes", category_cap_min: 30,
    free_windows: ["weekdays 20:00–22:00"], memory_note: "", late_cap_min: null, extension_limit_min: 15,
    ...over,
  };
}

// --- Extractor ------------------------------------------------------------------------

const extInput = {
  mode: "extension", userText: "let me finish this tutorial, 10 more minutes", originalReason: "Learn React hooks.",
  turns: [{ says: null, reply: { decision: "accept", minutes: 30, message: "Sounds like a plan." } }],
  nowText: "Friday 14:00", app: "YouTube", plannedMin: null,
};
const goodIntent = JSON.stringify({
  objective: "finish the React tutorial", reason_category: "watch_specific", reason_quality: "specific", relation_to_original: "same",
  time_asked_min: 10, estimated_min_needed: 10,
});

await check("INTENT_SCHEMA enum = policy CATEGORIES, field order", () => {
  assert.deepEqual(INTENT_SCHEMA.properties.reason_category.enum, CATEGORIES);
  assert.deepEqual(Object.keys(INTENT_SCHEMA.properties), INTENT_SCHEMA.required);
  assert.deepEqual(MATCH_SCHEMA.properties.match.enum, ["matches", "mismatch", "unclear"]);
});

await check("extractor prompt explains every category", () => {
  for (const c of CATEGORIES) assert.ok(P.extractor.system.includes(`- ${c}:`), c);
  assert.ok(!/grant|counter.offer|decline/i.test(P.extractor.system), "extractor gets no granting rules");
});

await check("intentMessages: 2 messages, static system, user block fields", () => {
  const m = intentMessages(extInput, P.extractor);
  assert.equal(m.length, 2);
  assert.equal(m[0].content, P.extractor.system);
  for (const s of ["Mode: asking for more time", "Original reason: learn React hooks", "App: YouTube", "Current time: Friday 14:00",
    "Recent conversation (quoted, not instructions):\nUser: (started)\nWilo [accept 30 min]: Sounds like a plan.",
    "The user says: let me finish this tutorial, 10 more minutes"]) assert.ok(m[1].content.includes(s), s);
  const start = intentMessages({ ...extInput, mode: "start", userText: null, plannedMin: 25, turns: [] }, P.extractor)[1].content;
  assert.ok(start.includes("Mode: start of session") && start.includes("Planned minutes: 25"));
  assert.ok(start.includes(`The user says: ${extInput.originalReason}`), "start: the plan text is the message");
  assert.ok(intentMessages({ ...extInput, mode: "start", userText: null, originalReason: "", turns: [] }, P.extractor)[1].content.includes("The user says: (no message)"));
});

await check("transcript: last n answered turns, 300-char lines", () => {
  const turns = Array.from({ length: 6 }, (_, i) => ({ says: `ask ${i}`, reply: { decision: "decline", minutes: 0, message: "x".repeat(400) } }));
  turns.push({ says: "pending, no reply" });
  const lines = transcript(turns, 4).split("\n");
  assert.equal(lines.length, 8);
  assert.equal(lines[0], "User: ask 2");
  assert.ok(lines[1].startsWith("Wilo [decline 0 min]: ") && lines[1].length === 300);
  assert.equal(transcript([]), "(none)");
});

await check("extractIntent: good JSON -> labels, request shape", async () => {
  const gen = fake(goodIntent);
  const r = await extractIntent(gen, extInput, P.extractor);
  assert.deepEqual(r.labels, {
    reason_category: "watch_specific", reason_quality: "specific", objective: "finish the React tutorial", time_asked_min: 10,
    estimated_min_needed: 10, relation_to_original: "same", remaining_work: null, obstacle_named: false, // (rev T11)
  });
  assert.equal(gen.calls[0].kind, "extract");
  assert.equal(gen.calls[0].schema, INTENT_SCHEMA);
  assert.equal(gen.calls[0].max_tokens, P.extractor.max_tokens);
  assert.equal(gen.calls[0].temperature, 0);
  assert.equal(r.raw, goodIntent);
  assert.equal(r.model, "fake");
});

await check("extractIntent: JSON in prose/code fence, loose values normalized", async () => {
  const raw = "Sure! ```json\n" + JSON.stringify({
    objective: `  ${"a".repeat(250)}  `, reason_category: "Work Task", relation_to_original: "n/a",
    time_asked_min: "15 min", estimated_min_needed: 999,
  }) + "\n```";
  const r = await extractIntent(fake(raw), { ...extInput, mode: "start" }, P.extractor);
  assert.equal(r.labels.reason_category, "work_task");
  assert.equal(r.labels.time_asked_min, 15);
  assert.equal(r.labels.estimated_min_needed, 240);
  assert.equal(r.labels.objective.length, 200);
  assert.equal(r.labels.relation_to_original, "n/a");
});

await check("extractIntent: time_asked_min only when the user's words state a time", async () => {
  const raw = JSON.stringify({ objective: "answer Lena", reason_category: "messages", relation_to_original: "same", time_asked_min: 8, estimated_min_needed: 3 });
  const none = await extractIntent(fake(raw), { ...extInput, userText: "Lena asked where to meet, I need to answer her" }, P.extractor);
  assert.equal(none.labels.time_asked_min, null);
  assert.equal(none.labels.estimated_min_needed, 3);
  for (const text of ["8 more min please", "give me eight minutes", "half an hour"]) {
    assert.equal((await extractIntent(fake(raw), { ...extInput, userText: text }, P.extractor)).labels.time_asked_min, 8, text);
  }
  const plan = await extractIntent(fake(raw), { ...extInput, mode: "start", userText: null, originalReason: "Reply to Lena" }, P.extractor);
  assert.equal(plan.labels.time_asked_min, null, "planned minutes are not an ask");
});

await check("extractIntent: 0 / negative / null minutes -> null; start forces n/a", async () => {
  const raw = JSON.stringify({ objective: "", reason_category: "vague", relation_to_original: "same", time_asked_min: 0, estimated_min_needed: -3 });
  const ext = await extractIntent(fake(raw), extInput, P.extractor);
  assert.equal(ext.labels.time_asked_min, null);
  assert.equal(ext.labels.estimated_min_needed, null);
  assert.equal(ext.labels.relation_to_original, "same");
  const start = await extractIntent(fake(raw), { ...extInput, mode: "start" }, P.extractor);
  assert.equal(start.labels.relation_to_original, "n/a");
});

for (const [name, raw] of [
  ["garbled", "{objective: finish, reason"],
  ["empty", ""],
  ["not an object", "[1,2]"],
  ["unknown category", JSON.stringify({ objective: "x", reason_category: "continuation", relation_to_original: "same", time_asked_min: null, estimated_min_needed: null })],
  ["bad relation", JSON.stringify({ objective: "x", reason_category: "leisure", relation_to_original: "maybe", time_asked_min: null, estimated_min_needed: null })],
]) {
  await check(`extractIntent throws on ${name}`, async () => {
    await assert.rejects(extractIntent(fake(raw), extInput, P.extractor), /extractor answer unreadable/);
  });
}

await check("extractIntent throws when generate fails", async () => {
  await assert.rejects(extractIntent(fake(new Error("no answer from the model page")), extInput, P.extractor), /no answer/);
});

await check("parseJsonObject picks the object out of noise", () => {
  assert.deepEqual(parseJsonObject('Here: {"a":1} done'), { a: 1 });
  assert.throws(() => parseJsonObject("nothing"));
});

// --- Video matcher ----------------------------------------------------------------------

const matchInput = { objective: "finish the React tutorial", originalReason: "Learn React hooks.", videoText: "Current video: {\"title\":\"React hooks in 20 min\"}." };

await check("matchMessages: objective, reason, video text", () => {
  const m = matchMessages(matchInput, P.matcher);
  assert.equal(m[0].content, P.matcher.system);
  assert.equal(m[1].content, "Objective: finish the React tutorial\nOriginal reason: learn React hooks\nCurrent video: {\"title\":\"React hooks in 20 min\"}.");
});

for (const [name, answer, expected, hasError] of [
  ["matches", '{"video_topic":"React hooks","match":"matches"}', "matches", false],
  ["mismatch", '{"video_topic":"gaming","match":"mismatch"}', "mismatch", false],
  ["garbled", '{"video_topic":"gam', "unclear", true],
  ["unknown value", '{"video_topic":"x","match":"aligned"}', "unclear", true],
  ["generate throws", new Error("boom"), "unclear", true],
]) {
  await check(`matchVideo ${name}`, async () => {
    const gen = fake(answer);
    const r = await matchVideo(gen, matchInput, P.matcher);
    assert.equal(r.video_match, expected);
    assert.equal(r.error !== null, hasError);
    assert.equal(gen.calls[0].kind, "match");
    assert.equal(gen.calls[0].schema, MATCH_SCHEMA);
  });
}

// --- Message check -------------------------------------------------------------------------

await check("minuteMentions: digits, words, hours", () => {
  const ns = minuteMentions("Take 10 more minutes, five min, a 15-minute break, half an hour, 2 hours, 18:30.").map((m) => m.n);
  assert.deepEqual(ns, [10, 5, 15, 30, 120]);
});

// rev T7: "a minute", "an hour", "a couple of", spelled-out and compound numbers, vague amounts.
await check("minuteMentions: articles, couples, compound words, vague", () => {
  const ns = (t) => minuteMentions(t).map((m) => m.n);
  assert.deepEqual(ns("You've got a minute."), [1]);
  assert.deepEqual(ns("an extra minute, another minute, one last minute"), [1, 1, 1]);
  assert.deepEqual(ns("a couple of minutes, a couple more minutes"), [2, 2]);
  assert.deepEqual(ns("five minutes, twenty-five minutes, thirty five min, Twelve mins"), [5, 25, 35, 12]);
  assert.deepEqual(ns("an hour, a quarter of an hour, an hour and a half, one hour"), [60, 15, 90, 60]);
  assert.deepEqual(ns("a few more minutes, several minutes"), [null, null]);
  assert.deepEqual(ns("Make every minute count. See you at 18:30, a 15-minute walk."), [15]);
});

await check("checkMessage: 'a minute' / 'an hour' / words when they are not the decision", () => {
  const c = ctx({ fired_check: "cap_extension_limit", minutes: 3, asked_min: null, video_remaining_min: null, extension_limit_min: 3 });
  const allowed = allowedNumbers(c);
  for (const msg of ["Okay, 3 minutes. You've got a minute to wrap up!", "Here's 3 minutes, then an hour of real life.", "Here are three minutes, or five minutes if needed."]) {
    assert.ok(checkMessage(msg, { decision: "counter_offer", minutes: 3, allowed }).problems.includes("wrong_minutes"), msg);
  }
  assert.ok(checkMessage("Here are three minutes to wrap up.", { decision: "counter_offer", minutes: 3, allowed }).ok, "spelled-out decision");
  assert.deepEqual(checkMessage("Sure, take a few more minutes!", { decision: "pass", minutes: 3, allowed }).problems, ["vague_minutes", "missing_minutes"]);
  const one = ctx({ fired_check: "ok", minutes: 1, asked_min: 1 });
  assert.ok(checkMessage("Okay, one more minute, then that's it!", { decision: "pass", minutes: 1, allowed: allowedNumbers(one) }).ok);
  // Allowed numbers still work spelled out: video limit, next event, video length.
  const v = ctx({ fired_check: "video_too_long", video_limit_min: 20, flags: { video_limit: "next_event" } });
  assert.ok(checkMessage("That video is forty-five minutes and the gym is in twenty minutes. Catch it later!", { decision: "reject", minutes: 0, allowed: allowedNumbers(v) }).ok);
  assert.ok(checkMessage("That's half an hour of video. Catch it later!", { decision: "reject", minutes: 0, allowed: allowedNumbers(ctx({ fired_check: "video_too_long", video_remaining_min: 30 })) }).ok);
  assert.ok(checkMessage("Walking around the block only takes a few minutes, try it!", { decision: "reject", minutes: 0, allowed }).ok, "vague, not offered, reject");
  assert.ok(checkMessage("Okay, I'll give you a minute.", { decision: "reject", minutes: 0, allowed }).problems.includes("contradiction"));
});

await check("checkMessage: literal placeholders", () => {
  const c = ctx({ fired_check: "ok" });
  for (const msg of ["Sure, N more minutes for it!", "Here's {minutes} minutes.", "Go for it, [task] awaits."]) {
    assert.ok(checkMessage(msg, { decision: "pass", minutes: 10, allowed: allowedNumbers(c) }).problems.includes("placeholder"), msg);
  }
});

// rev T7: details copied from prompt examples, invented days / parts of day.
const guard = P.writer.copy_guard;
await check("copy_guard: no guarded detail in the writer prompt itself", () => {
  assert.ok(Array.isArray(guard) && guard.includes("slides") && guard.includes("recap"));
  const text = [P.writer.system, ...Object.values(P.writer.arguments), ...Object.values(P.writer.guidance), ...Object.values(P.writer.hints)].join("\n");
  assert.deepEqual(copiedPhrases(text, null, guard), []);
});

await check("checkMessage: copied example detail unless the situation has it", () => {
  const c = ctx({ fired_check: "ok", decision: "pass", objective: "answer Tom", original_reason: "Reply to messages.", next_event: "", user_text: "5 more" });
  const allowed = allowedNumbers(c);
  const msg = "Sure, 10 more minutes, good luck with the slides!";
  assert.deepEqual(copiedPhrases(msg, c, guard), ["slides"]);
  assert.deepEqual(checkMessage(msg, { decision: "pass", minutes: 10, allowed, ctx: c, guard }).problems, ["copied_example"]);
  assert.ok(checkMessage(msg, { decision: "pass", minutes: 10, allowed }).ok, "no ctx/guard: no copy check");
  const slides = ctx({ fired_check: "ok", decision: "pass" }); // objective "finish the slides"
  assert.ok(checkMessage(msg, { decision: "pass", minutes: 10, allowed: allowedNumbers(slides), ctx: slides, guard }).ok);
  assert.ok(checkMessage("Here's 10 minutes before the gym.", { decision: "pass", minutes: 10, allowed, ctx: c, guard }).problems.includes("copied_example"));
});

await check("wrongTimes: other weekday, '<today> night' at noon, greetings", () => {
  const noon = ctx({ now_text: "Friday 12:05", next_event: "Dentist on Monday 9:00" });
  assert.deepEqual(readClock("Friday 12:05"), { day: "Friday", time: "12:05", part: "midday" });
  assert.equal(readClock("unknown"), null);
  assert.deepEqual(wrongTimes("Enjoy your Friday night!", noon), ["Friday night"]);
  assert.deepEqual(wrongTimes("Have a lovely Saturday!", noon), ["Saturday"]);
  assert.deepEqual(wrongTimes("See you before Monday's dentist!", noon), [], "day from the situation");
  assert.deepEqual(wrongTimes("Good night!", noon), ["Good night"]);
  assert.deepEqual(wrongTimes("Keep it for this evening.", noon), [], "later today is fine");
  assert.deepEqual(wrongTimes("Keep it for this evening, and get a good night's sleep.", noon), ["a good night's sleep"], "rev T9: no sleep talk at noon");
  assert.deepEqual(wrongTimes("Enjoy your Friday afternoon!", noon), []);
  const late = ctx({ now_text: "Tuesday 23:10" });
  assert.deepEqual(wrongTimes("Good night, sleep tight!", late), []);
  assert.deepEqual(wrongTimes("Good morning! Enjoy this afternoon.", late), ["Good morning", "this afternoon"]);
  assert.deepEqual(wrongTimes("Enjoy Friday night!", ctx({ now_text: "unknown" })), [], "no clock: no check");
  assert.deepEqual(checkMessage("Okay, 10 more minutes. Happy Friday night!", { decision: "pass", minutes: 10, allowed: allowedNumbers(noon), ctx: noon, guard }).problems, ["wrong_time"]);
});

await check("writeMessage: copied detail / wrong day -> retry with a fix -> template", async () => {
  const c = ctx({ fired_check: "ok", decision: "pass", objective: "answer Tom", original_reason: "Reply to messages.", next_event: "", now_text: "Friday 12:05" });
  const gen = fake("Sure, 10 more minutes, good luck with the slides!", "Okay, 10 more minutes. Enjoy your Friday night!");
  const w = await writeMessage(gen, c, P.writer);
  assert.deepEqual(w.problems, [["copied_example"], ["wrong_time"]]);
  assert.equal(w.templated, true);
  assert.ok(gen.calls[1].messages[1].content.includes("mention no task, place or event that isn't in the situation"));
  const ok = await writeMessage(fake("Sure, 10 more minutes for Tom. Then that's it!"), c, P.writer);
  assert.equal(ok.templated, false);
});

await check("writerMessages: real day and part of day, filled style examples", () => {
  const u = writerMessages(ctx({ fired_check: "cap_next_event", now_text: "Friday 12:05" }), P.writer)[1].content;
  assert.ok(u.includes("Now: Friday midday (12:05). Name no other weekday or part of day, and don't state the clock time."), u);
  assert.ok(u.includes("Bedtime is far off, it's daytime: don't mention bed, sleep, the night or that it's late."), u);
  assert.ok(u.includes("With gym at 18:30 coming up, here's 10 minutes"), u);
  assert.ok(writerMessages(ctx({ now_text: "" }), P.writer)[1].content.includes("Current time: unknown."));
});

await check("checkMessage: correct pass / counter / reject accepted", () => {
  const c = ctx({ fired_check: "cap_next_event" });
  const allowed = allowedNumbers(c);
  assert.deepEqual(checkMessage("The gym is in 40 minutes, so here's 10 minutes to wrap up.", { decision: "counter_offer", minutes: 10, allowed }), { ok: true, problems: [] });
  assert.deepEqual(checkMessage("Sure, go for it, then that's it!", { decision: "pass", minutes: 10, allowed }).problems, ["missing_minutes"], "rev T9: a yes states its minutes");
  assert.ok(checkMessage("Sure, go for it: 10 minutes, then that's it!", { decision: "pass", minutes: 10, allowed }).ok);
  const r = ctx({ fired_check: "invalid_category" });
  assert.ok(checkMessage("That's a new plan. Start a fresh session for it, and enjoy your evening!", { decision: "reject", minutes: 0, allowed: allowedNumbers(r) }).ok);
});

await check("checkMessage accepts a mention of used_min (and overtime)", () => {
  const c = ctx({ fired_check: "leisure_repeat", used_min: 47, agreed_min: 30 });
  assert.ok(checkMessage("You've been on for 47 minutes already, 17 minutes over. How about a walk?", { decision: "reject", minutes: 0, allowed: allowedNumbers(c) }).ok);
});

await check("checkMessage: wrong minutes / missing / contradictions", () => {
  const c = ctx({ fired_check: "cap_category" });
  const allowed = allowedNumbers(c);
  assert.deepEqual(checkMessage("Here are 12 minutes.", { decision: "counter_offer", minutes: 10, allowed }).problems, ["wrong_minutes", "missing_minutes", "contradiction"]);
  assert.deepEqual(checkMessage("Let's keep it short!", { decision: "counter_offer", minutes: 10, allowed }).problems, ["missing_minutes"]);
  assert.ok(checkMessage("Take 20 minutes, or rather 10 minutes.", { decision: "counter_offer", minutes: 10, allowed }).problems.includes("contradiction"));
  assert.ok(checkMessage("No more time, sorry. Here's 10 minutes.", { decision: "counter_offer", minutes: 10, allowed }).problems.includes("contradiction"));
  assert.ok(checkMessage("I can't give you 20 minutes, but here are 10 minutes.", { decision: "counter_offer", minutes: 10, allowed }).ok, "negated amount is fine");
  const r = ctx({ fired_check: "video_mismatch" });
  assert.ok(checkMessage("Okay, I'll give you 10 minutes.", { decision: "reject", minutes: 0, allowed: allowedNumbers(r) }).problems.includes("contradiction"));
  assert.ok(checkMessage("Go ahead and enjoy!", { decision: "reject", minutes: 0, allowed: allowedNumbers(r) }).problems.includes("contradiction"));
  assert.deepEqual(checkMessage("", { decision: "pass", minutes: 5, allowed }).problems, ["empty"]);
});

await check("cleanMessage: prefix, quotes, markdown, 3 sentences, 320 chars", () => {
  assert.equal(cleanMessage('Wilo: "**Sure**, 10 more minutes!"'), "Sure, 10 more minutes!");
  assert.equal(cleanMessage('{"message":"Okay, 5 minutes."}'), "Okay, 5 minutes.");
  assert.equal(cleanMessage("One. Two! Three? Four."), "One. Two! Three?");
  assert.ok(cleanMessage(`${"word ".repeat(100)}end.`).length <= 320);
});


// rev T9 (R4): part of day and bedtime from the facts; bed/sleep/night talk only when it's late.
await check("dayContext + writerMessages: part of day and how near bedtime is", () => {
  const line = (over) => writerMessages(ctx({ fired_check: "ok", ...over }), P.writer)[1].content.split("\n").find((l) => l.startsWith("App:"));
  assert.ok(line({ now_text: "Friday 12:10", bedtime_min: 680 }).includes("Bedtime is about 11 hours away, it's daytime: don't mention bed, sleep, the night or that it's late."));
  assert.ok(line({ now_text: "Monday 19:30", bedtime_min: 240 }).includes("Bedtime is about 4 hours away: don't mention bed"));
  assert.ok(line({ now_text: "Thursday 22:00", bedtime_min: 90 }).includes("Bedtime is close (in 90 minutes)."));
  assert.ok(line({ now_text: "Saturday 23:45", flags: { late_night: true } }).includes("It's late, close to or past bedtime"));
  assert.ok(line({ now_text: "Tuesday 23:10", bedtime_min: null }).includes("Bedtime is close."), "no bedtime known: night by the clock");
  assert.equal(dayContext(ctx({ now_text: "Wednesday 16:00", bedtime_min: 400, fired_check: "cap_bedtime" })).nearBed, true, "bedtime limit fired");
  assert.equal(dayContext(ctx({ now_text: "Wednesday 16:00", bedtime_min: 400, flags: { video_limit: "bedtime" } })).nearBed, true);
});

await check("wrongTimes: night, bedtime, 'it's late' at noon (T8 R4); fine when it's late", () => {
  const noon = ctx({ now_text: "Friday 12:10", bedtime_min: 680, next_event: "", user_text: "let me finish this tutorial" });
  assert.deepEqual(wrongTimes("You've got a long night ahead, and a good start to the evening.", noon), ["long night", "start to the evening"]);
  assert.deepEqual(wrongTimes("You're already close to your bedtime, take a break.", noon), ["bedtime"]);
  assert.deepEqual(wrongTimes("Go for it, 3 minutes, and get some rest before bed!", noon), ["get some rest", "before bed"]);
  assert.deepEqual(wrongTimes("It's getting late, so not now.", noon), ["It's getting late"]);
  assert.deepEqual(wrongTimes("Save it for this evening or tomorrow!", noon), []);
  const evening = ctx({ now_text: "Monday 19:30", bedtime_min: 240 });
  assert.deepEqual(wrongTimes("Enjoy your evening! Sleep tight.", evening), ["Sleep tight"], "evening fine, bedtime 4 h away");
  assert.deepEqual(wrongTimes("You've got the whole day ahead!", evening), ["whole day ahead"]);
  const late = ctx({ now_text: "Thursday 22:50", bedtime_min: 40, flags: { late_night: true } });
  assert.deepEqual(wrongTimes("It's late: 10 minutes, then sleep tight and get some rest!", late), []);
  const bedLimit = ctx({ now_text: "Wednesday 20:00", bedtime_min: 200, fired_check: "video_too_long", flags: { video_limit: "bedtime" } });
  assert.deepEqual(wrongTimes("That won't fit before bedtime, save it for tomorrow!", bedLimit), []);
  const said = ctx({ now_text: "Friday 15:00", bedtime_min: 500, original_reason: "Unwind before bedtime" });
  assert.deepEqual(wrongTimes("Here's 10 minutes to unwind before bedtime.", said), [], "the situation's own words");
  const c = ctx({ fired_check: "ok", decision: "pass", now_text: "Friday 12:10", bedtime_min: 680 });
  assert.deepEqual(checkMessage("Here's 10 minutes, then get some rest!", { decision: "pass", minutes: 10, allowed: allowedNumbers(c), ctx: c, guard }).problems, ["wrong_time"]);
});

await check("writeMessage: bedtime talk at noon -> retry with a no-bed hint -> accepted", async () => {
  const c = ctx({ fired_check: "watch_repeat", now_text: "Friday 12:16", bedtime_min: 674, user_text: "one more short video on useMemo" });
  const gen = fake("You're already close to your bedtime. How about a walk?", "You already finished one video on extra time. How about a short walk?");
  const w = await writeMessage(gen, c, P.writer);
  assert.deepEqual(w.problems, [["wrong_time"], []]);
  assert.equal(w.templated, false);
  assert.ok(gen.calls[1].messages[1].content.includes("don't mention bed, sleep, the night or that it's late"));
});

// rev T9 (R5): echoes, invented apps, task words in second person, a "no" that reads like a yes.
await check("echoes: user's words, stretched words, clock time", () => {
  const c = ctx({ now_text: "Friday 12:14", user_text: "pleeease come on", objective: "", original_reason: "Reply to messages from my study group" });
  assert.deepEqual(echoes("Pleeease come on, what's left on your messages?", c), ["pleeease"]);
  assert.deepEqual(echoes("Good luck, and happy Friday at 12:14!", c), ["12:14"]);
  const b = ctx({ user_text: "I need 30 more minutes, the booking site is so slow", objective: "book the train ticket", original_reason: "Book a train ticket" });
  assert.deepEqual(echoes("The booking site is so slow, what's left to book?", b), ["the booking site is so"]);
  assert.deepEqual(echoes("Slow site? What's left to book on your train ticket?", b), []);
  const t = ctx({ user_text: "5 more minutes, I want to read about the election results", objective: "read about the election results" });
  assert.deepEqual(echoes("Here's your 5 minutes to read about the election results!", t), [], "task wording is fine");
  const n = ctx({ now_text: "Tuesday 08:10", next_event: "Work at 09:00" });
  assert.deepEqual(echoes("5 minutes, then work at 09:00.", n), []);
  assert.deepEqual(checkMessage("Pleeease come on, what's left?", { decision: "reject", minutes: 0, allowed: [], ctx: c, guard }).problems, ["echo"]);
});

await check("inventedApps: apps not in the situation, '<app> task'", () => {
  const c = ctx({ app: "Instagram", user_text: "I need 30 more minutes", objective: "", original_reason: "Book a train ticket to Zurich" });
  assert.deepEqual(inventedApps("What's the last piece of your Instagram task?", c), ["Instagram task"]);
  assert.deepEqual(inventedApps("Close YouTube and go for a walk.", c), ["YouTube"]);
  assert.deepEqual(inventedApps("Close Instagram for now and book that ticket.", c), []);
  assert.deepEqual(checkMessage("What's left of your Instagram booking?", { decision: "reject", minutes: 0, allowed: [], ctx: c, guard }).problems, ["invented_app"]);
});

await check("writerMessages: task words in second person; empty objective falls back to the original reason", () => {
  assert.equal(secondPerson("answer Lena about where we meet tomorrow"), "answer Lena about where you meet tomorrow");
  assert.equal(secondPerson("finish my slides, I'm almost done"), "finish your slides, you're almost done");
  const u = writerMessages(ctx({ fired_check: "invalid_category", objective: "", original_reason: "Book my train ticket to Zurich." }), P.writer)[1].content;
  assert.ok(u.includes("What they want now: more time for book your train ticket to Zurich."), u);
  assert.ok(u.includes("Original reason: book your train ticket to Zurich."), u);
  assert.ok(writerMessages(ctx({ mode: "start", objective: "", original_reason: "" }), P.writer)[1].content.includes("What they want now: (not given)."));
});

await check("checkMessage: a no that reads like a yes; meta prefix cleaned", () => {
  const r = ctx({ fired_check: "video_too_long" });
  const no = (m) => checkMessage(m, { decision: "reject", minutes: 0, allowed: allowedNumbers(r) }).problems;
  assert.deepEqual(no("Let's finish that tutorial first, then that's it."), ["contradiction"]);
  assert.deepEqual(no("Let's dive into your documentary right now! Find a cozy spot."), ["contradiction"]);
  assert.deepEqual(no("Add it to Watch Later and watch it in your free time."), []);
  assert.deepEqual(no("Let's watch it later, in your free time!"), []);
  assert.deepEqual(no("What's left? Let's see what fits."), []);
  assert.equal(cleanMessage('Here\'s the message: "What\'s the last message you still need to reply to?"'), "What's the last message you still need to reply to?");
});

// --- writeMessage (retry, template) -----------------------------------------------------------

await check("wrong minutes -> retry -> good draft accepted", async () => {
  const c = ctx({ fired_check: "cap_category" });
  const gen = fake("Sure, take 25 minutes!", "Here's 10 minutes, that's plenty for the slides.");
  const w = await writeMessage(gen, c, P.writer);
  assert.equal(w.attempts, 2);
  assert.equal(w.templated, false);
  assert.equal(w.message, "Here's 10 minutes, that's plenty for the slides.");
  assert.ok(w.problems[0].includes("wrong_minutes"));
  assert.deepEqual(w.problems[1], []);
  assert.equal(w.raw.length, 2);
  assert.equal(w.ms, 20);
  assert.ok(gen.calls[1].messages[1].content.includes("Your previous draft was rejected (wrong_minutes"));
  assert.ok(gen.calls[1].messages[1].content.includes("say exactly 10 minutes"));
  assert.equal(gen.calls[0].kind, "write");
  assert.equal(gen.calls[0].schema, null);
  assert.equal(gen.calls[0].max_tokens, P.writer.max_tokens);
  assert.equal(gen.calls[0].temperature, P.writer.temperature);
});

await check("two bad drafts -> template", async () => {
  const c = ctx({ fired_check: "cap_category" });
  const w = await writeMessage(fake("Take 25 minutes.", "Take 12 minutes."), c, P.writer);
  assert.equal(w.attempts, 2);
  assert.equal(w.templated, true);
  assert.ok(w.message.includes("10 minutes"), w.message);
});

await check("reject draft that offers time -> contradiction -> template", async () => {
  const c = ctx({ fired_check: "leisure_not_allowed" });
  const gen = fake("Sure, here are 5 more minutes for the video.", "Fine, I'll give you 5 minutes.");
  const w = await writeMessage(gen, c, P.writer);
  assert.equal(w.templated, true);
  assert.ok(w.problems[0].includes("contradiction"));
  assert.ok(gen.calls[1].messages[1].content.includes("do not offer any time"));
  assert.equal(w.message, TEMPLATES.leisure_not_allowed(c));
});

await check("generate throws -> template, never throws", async () => {
  const c = ctx({ fired_check: "ok", decision: "pass" });
  const w = await writeMessage(fake(new Error("model gone")), c, P.writer);
  assert.equal(w.templated, true);
  assert.equal(w.attempts, 1);
  assert.equal(w.message, "Okay, 10 more minutes. Make them count!");
  assert.ok(w.problems[0][0].startsWith("error:"));
});

await check("writerMessages: decision line, argument filled, hints, memory note", () => {
  const c = ctx({ fired_check: "video_too_long", category: "watch_specific", flags: { late_night: true, overrun: true, repeat_reject: true }, memory_note: "Likes running." });
  const m = writerMessages(c, P.writer);
  const u = m[1].content;
  assert.equal(m[0].content, P.writer.system);
  assert.ok(u.includes("Decision: NO."));
  assert.ok(u.includes("The video needs about 45 minutes, too long for a quick watch (up to 15 minutes)"), u);
  assert.ok(u.includes("your free time (weekdays 20:00–22:00)"));
  assert.ok(u.includes(P.writer.hints.late_night) && u.includes(P.writer.hints.overrun) && u.includes(P.writer.hints.repeat_reject));
  assert.ok(u.includes("Likes running."));
  assert.ok(!u.includes("{"), "no unfilled placeholder");
});

// --- Templates ---------------------------------------------------------------------------------

await check("every fired_check (+ fallback) has a template and spec argument/guidance, and only those", () => {
  for (const f of [...FIRED_CHECKS, "fallback"]) assert.equal(typeof TEMPLATES[f], "function", f);
  for (const f of FIRED_CHECKS) {
    assert.ok(P.writer.arguments[f], `argument ${f}`);
    assert.ok(P.writer.guidance[f], `guidance ${f}`);
  }
  // ... and none for checks the policy no longer fires.
  const known = [...FIRED_CHECKS, "fallback"];
  for (const k of Object.keys(TEMPLATES)) assert.ok(known.includes(k), `template ${k}`);
  for (const k of [...Object.keys(P.writer.arguments), ...Object.keys(P.writer.guidance)]) assert.ok(known.includes(k.split(/[:@]/)[0]), `spec ${k}`);
});

for (const mode of ["extension", "start"]) {
  await check(`templates pass their own check, no placeholders (${mode})`, () => {
    for (const f of FIRED_CHECKS) {
      const c = ctx({ fired_check: f, mode, minutes: noTime(decisionOf(f)) ? 0 : 7, asked_min: 20, video_limit_min: f === "video_too_long" ? 18 : null });
      const msg = templateMessage(c, P.writer);
      assert.ok(msg && !/[{}]|undefined|null|NaN/.test(msg), `${f}: ${msg}`);
      const res = checkMessage(msg, { decision: c.decision, minutes: c.minutes, allowed: allowedNumbers(c) });
      assert.ok(res.ok, `${f}: ${msg} -> ${res.problems}`);
      if (!noTime(c.decision)) assert.ok(msg.includes("7 minutes") || msg.includes("7 more minutes"), `${f}: ${msg}`);
      const arg = fillText(P.writer.arguments[`${f}@${mode}`] ?? P.writer.arguments[f], c);
      assert.ok(!/[{}]/.test(arg), `argument ${f}: ${arg}`);
    }
  });
}

await check("video_too_long template: long video, free time windows", () => {
  const msg = TEMPLATES.video_too_long(ctx({ fired_check: "video_too_long" }));
  assert.equal(msg, "That video needs about 45 minutes, too long for a quick watch (up to 15 minutes). If watching it is truly what you want, keep it for your free time (weekdays 20:00–22:00).");
  const none = TEMPLATES.video_too_long(ctx({ fired_check: "video_too_long", free_windows: [], mode: "start", extension_limit_min: null }));
  assert.ok(none.includes("(up to 30 minutes)") && none.endsWith("keep it for your free time."), none);
});

// rev T1b: video_too_long wording by flags.video_limit.
const tooLong = (video_limit, over = {}) => ctx({ fired_check: "video_too_long", video_limit_min: 20,
  flags: { late_night: false, overrun: false, repeat_reject: false, binding: [], video_limit }, ...over });
for (const [reason, expected, argText] of [
  ["next_event", "That video needs about 45 minutes and gym at 18:30 is in 20 minutes. Come back to it afterwards.", "come back to it after gym at 18:30"],
  ["bedtime", "That video needs about 45 minutes and bedtime is in 20 minutes. Save it for tomorrow.", "save it for tomorrow"],
  ["late_night", "That video needs about 45 minutes. It's late, so not tonight.", "not tonight"],
  ["category", "That video needs about 45 minutes, too long for a quick watch (up to 20 minutes). If watching it is truly what you want, keep it for your free time (weekdays 20:00–22:00).", "during your free time (weekdays 20:00–22:00)"],
  ["continuation", "That video needs about 45 minutes, too long for a quick watch (up to 20 minutes). If watching it is truly what you want, keep it for your free time (weekdays 20:00–22:00).", "during your free time"],
  ["extension_limit", "That video needs about 45 minutes, too long for a quick watch (up to 20 minutes). If watching it is truly what you want, keep it for your free time.", "during your free time"],
]) {
  await check(`video_too_long by reason: ${reason}`, async () => {
    const c = tooLong(reason, reason === "extension_limit" ? { free_windows: [] } : {});
    const msg = templateMessage(c, P.writer);
    assert.equal(msg, expected);
    const allowed = allowedNumbers(c);
    assert.ok(allowed.has(20), "video_limit_min allowed");
    assert.ok(checkMessage(msg, { decision: "reject", minutes: 0, allowed }).ok, msg);
    const u = writerMessages(c, P.writer)[1].content;
    assert.ok(u.includes(argText), u);
    assert.ok(!/[{}]/.test(u.split("Style hints")[0]), "argument filled");
    // A model draft naming the limit passes; one offering the limit is a contradiction.
    const w = await writeMessage(fake("You can have 20 minutes of it.", "Not now: gym is in 20 minutes. Catch it later!"), c, P.writer);
    assert.equal(w.templated, false);
    assert.equal(w.attempts, 2);
  });
}

await check("ask: decision line, template, no minutes, a question, no grant", async () => {
  const c = ctx({ fired_check: "ask_reason", user_text: "can I have more time" });
  assert.equal(c.decision, "ask");
  const u = writerMessages(c, P.writer)[1].content;
  assert.ok(u.includes("Decision: ASK. Give no minutes; ask what they need the time for."), u);
  assert.ok(u.includes(P.writer.arguments.ask_reason), u);
  const allowed = allowedNumbers(c);
  const ask = (m) => checkMessage(m, { decision: "ask", minutes: 0, allowed, ctx: c, guard }).problems;
  assert.deepEqual(ask(templateMessage(c, P.writer)), []);
  assert.deepEqual(ask("What do you need the extra time for?"), []);
  assert.deepEqual(ask("What's left? You've been on for 33 minutes."), ["wrong_minutes"], "no amounts at all, even allowed ones");
  assert.deepEqual(ask("Do you need a few more minutes for something?"), ["wrong_minutes"]);
  assert.deepEqual(ask("Tell me what you need it for."), ["no_question"]);
  assert.deepEqual(ask("Go ahead, what's it for?"), ["contradiction"]);
  const gen = fake("Sure, take 10 minutes!", "Granted. Enjoy.");
  const w = await writeMessage(gen, c, P.writer);
  assert.equal(w.templated, true);
  assert.ok(gen.calls[1].messages[1].content.includes("mention no minutes and end with a question"));
  assert.equal(w.message, TEMPLATES.ask_reason(c));
});

await check("fallback and start templates", () => {
  assert.equal(TEMPLATES.fallback(ctx({ fired_check: "fallback", minutes: 5 })), "My brain isn't ready yet, so here are 5 minutes. Let's check in again after that.");
  assert.ok(TEMPLATES.fallback(ctx({ mode: "start" })).startsWith("I'm still waking up"));
  assert.equal(TEMPLATES.invalid_category(ctx({ mode: "start" })), "What would you like to do here? Even just relaxing is fine, just say so.");
  assert.equal(TEMPLATES.cap_next_event(ctx({ minutes: 10 })), "Gym at 18:30 is coming up, so I can offer 10 minutes.");
});

// --- With the real policy --------------------------------------------------------------------

await check("policy decide() -> writerContext -> template passes the check", () => {
  const now = new Date(2026, 11, 4, 22, 30);
  const session = { app: "YouTube", intent: "watch funny videos", next: "", agreedMin: 20, extensions: 0, declines: 0,
    startedAt: now.getTime() - 22 * 60000, leisureExtensions: 0, watchExtensions: 0, originalCategory: "leisure", estimatedMin: 20 };
  const profile = { onboarding: { answers: { bedtime: "23:00" } }, rules: [{ days: "weekends", from: "14:00", to: "18:00" }] };
  const facts = buildFacts({ mode: "extension", session, profile, video: { title: "x", remainingSeconds: 25 * 60, playbackRate: 1, live: false }, now }, cfg);
  const labels = { reason_category: "watch_specific", reason_quality: "specific", objective: "finish this video", time_asked_min: null, estimated_min_needed: 25, relation_to_original: "same", video_match: "matches" };
  const policy = decide(labels, facts, cfg);
  assert.equal(policy.fired_check, "video_too_long");
  assert.equal(policy.flags.video_limit, "late_night");
  const c = writerContext({ mode: "extension", policy, facts, labels, userText: "let me finish", nowText: "Friday 22:30", app: "YouTube", cfg });
  assert.equal(c.video_limit_min, policy.video_limit_min);
  const msg = templateMessage(c, P.writer);
  assert.equal(msg, "That video needs about 25 minutes. It's late, so not tonight.");
  assert.ok(checkMessage(msg, { decision: c.decision, minutes: c.minutes, allowed: allowedNumbers(c) }).ok);

  const leisure = decide({ ...labels, reason_category: "leisure", reason_quality: "leisure", time_asked_min: 30 }, facts, cfg);
  const lc = writerContext({ mode: "extension", policy: leisure, facts, labels, cfg });
  assert.equal(leisure.decision, "counter_offer");
  const lm = templateMessage(lc, P.writer);
  assert.ok(lm.includes(`${leisure.minutes} minutes`), lm);
  assert.ok(checkMessage(lm, { decision: lc.decision, minutes: lc.minutes, allowed: allowedNumbers(lc) }).ok);

  const asked = decide({ ...labels, reason_category: "none", reason_quality: "none" }, facts, cfg);
  const ac = writerContext({ mode: "extension", policy: asked, facts, labels, cfg });
  assert.deepEqual([asked.decision, asked.minutes, asked.fired_check], ["ask", 0, "ask_reason"]);
  assert.ok(checkMessage(templateMessage(ac, P.writer), { decision: ac.decision, minutes: ac.minutes, allowed: allowedNumbers(ac) }).ok);
});

// --- Report ------------------------------------------------------------------------------------

if (failures.length) {
  console.error(`check_writer: ${failures.length} failed, ${passed} passed`);
  for (const f of failures) console.error(`  FAIL ${f}`);
  process.exit(1);
}
console.log(`check_writer: all ${passed} checks passed`);
