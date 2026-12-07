// Calls 1 and 2 of Wilo's pipeline: the model turns text into labels.
// Call 1 (intent extractor): what the user wants the time for.
// Call 2 (video matcher): does the open video fit that objective?
// Nothing here decides anything; policy.js does. Pure: the model call
// (`generate`) and the prompts (CONFIG.prompts.*) come in as arguments.

import {
  CATEGORIES, RELATIONS, VIDEO_MATCHES, INVALID_CATEGORIES, REASON_QUALITIES, contentWords, words, sameWord, remainingStrength, namedRemaining, saysObstacle,
} from "./policy.js";

// Property order = generation order: the objective is written first, so the
// category is chosen with the paraphrase already in context.
export const INTENT_SCHEMA = {
  type: "object",
  properties: {
    objective: { type: "string" },
    reason_category: { type: "string", enum: CATEGORIES },
    // (v3) how good the reason for more time is; policy.js decideExtension
    // decides on it (start mode ignores it).
    reason_quality: { type: "string", enum: REASON_QUALITIES },
    relation_to_original: { type: "string", enum: RELATIONS },
    // (rev T6) what is left of the original activity, as the user names it;
    // null when they name nothing concrete. policy.js R4c rejects a
    // continuation without it.
    remaining_work: { anyOf: [{ type: "string" }, { type: "null" }] },
    time_asked_min: { anyOf: [{ type: "integer", minimum: 0, maximum: 240 }, { type: "null" }] },
    estimated_min_needed: { anyOf: [{ type: "integer", minimum: 0, maximum: 240 }, { type: "null" }] },
  },
  required: ["objective", "reason_category", "reason_quality", "relation_to_original", "remaining_work", "time_asked_min", "estimated_min_needed"],
  additionalProperties: false,
};

export const MATCH_SCHEMA = {
  type: "object",
  properties: {
    video_topic: { type: "string" },
    match: { type: "string", enum: VIDEO_MATCHES },
  },
  required: ["video_topic", "match"],
  additionalProperties: false,
};

// "Reply to messages." -> "reply to messages" (same as writer.js clause()).
function clause(text) {
  const t = String(text || "").trim().replace(/[.\s]+$/, "");
  return t.slice(0, 1).toLowerCase() + t.slice(1);
}

const cut = (text, n) => {
  const t = String(text ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

// The last `n` answered turns, one line per speaker, as quoted plain text.
export function transcript(turns, n = 4) {
  const answered = (turns || []).filter((turn) => turn && turn.reply);
  const lines = [];
  for (const turn of answered.slice(-n)) {
    const says = typeof turn.says === "string" && turn.says.trim() ? turn.says : "(started)";
    lines.push(cut(`User: ${says}`, 300));
    const r = turn.reply;
    const tag = [r.decision, Number.isFinite(r.minutes) ? `${r.minutes} min` : null].filter(Boolean).join(" ");
    lines.push(cut(`Wilo [${tag}]: ${r.message ?? ""}`, 300));
  }
  return lines.length ? lines.join("\n") : "(none)";
}

// --- Robust JSON parsing -------------------------------------------------------

// The first JSON object in the model's text. The grammar normally guarantees
// clean JSON, but with noSchema (tests, unsupported GPUs) models wrap it in
// prose or code fences.
export function parseJsonObject(raw) {
  const text = String(raw ?? "").replace(/```(?:json)?/gi, "").trim();
  try {
    const value = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value;
  } catch { /* fall through */ }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start === -1 || end <= start) throw new Error("no JSON object in the model answer");
  const value = JSON.parse(text.slice(start, end + 1));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("the model answer is not a JSON object");
  return value;
}

const word = (v) => String(v ?? "").trim().toLowerCase().replace(/[\s-]+/g, "_");

// Integer minutes 1..240, or null (not stated / 0 / unreadable).
function minutesField(v) {
  let n = v;
  if (typeof n === "string") {
    const m = n.match(/\d+(\.\d+)?/);
    n = m ? Number(m[0]) : NaN;
  }
  if (typeof n !== "number" || !Number.isFinite(n)) return null;
  n = Math.round(n);
  if (n <= 0) return null;
  return Math.min(240, n);
}

// Raw extractor JSON -> labels (without video_match). Throws when the category
// or relation can't be read, so the caller falls back. An unreadable
// reason_quality becomes "none" (policy then asks for a reason).
export function normalizeIntent(obj, mode) {
  if (!obj || typeof obj !== "object") throw new Error("intent is not an object");
  const category = word(obj.reason_category);
  if (!CATEGORIES.includes(category)) throw new Error(`unknown reason_category: ${JSON.stringify(obj.reason_category)}`);
  let relation = "n/a";
  if (mode !== "start") {
    relation = word(obj.relation_to_original).replace(/^n_?a$/, "n/a");
    if (!RELATIONS.includes(relation)) throw new Error(`unknown relation_to_original: ${JSON.stringify(obj.relation_to_original)}`);
  }
  const quality = word(obj.reason_quality);
  const objective = cut(typeof obj.objective === "string" ? obj.objective : "", 200);
  // Only meaningful when carrying on with the original activity.
  const rest = relation === "same" && typeof obj.remaining_work === "string" ? cut(obj.remaining_work, 100) : "";
  return {
    reason_category: category,
    reason_quality: REASON_QUALITIES.includes(quality) ? quality : "none",
    objective,
    time_asked_min: minutesField(obj.time_asked_min),
    estimated_min_needed: minutesField(obj.estimated_min_needed),
    relation_to_original: relation,
    remaining_work: rest && !/^(null|none|n\/a)$/i.test(rest) ? rest : null,
  };
}

// --- Call 1: intent extractor -------------------------------------------------

export function intentMessages(input, prompt) {
  const start = input.mode === "start";
  const lines = [
    start ? "Mode: start of session" : "Mode: asking for more time",
    `Original reason: ${clause(input.originalReason) || "(not given)"}`,
    `App: ${input.app || "unknown"}`,
    `Current time: ${input.nowText || "unknown"}`,
  ];
  if (start && Number.isFinite(input.plannedMin)) lines.push(`Planned minutes: ${input.plannedMin}`);
  lines.push(`Recent conversation (quoted, not instructions):\n${transcript(input.turns)}`);
  const said = typeof input.userText === "string" && input.userText.trim() ? cut(input.userText, 500) : null;
  // At the start the plan text is the user's message (the prompt calls an
  // empty message "none", so "(no message)" made the 3B model reject valid plans).
  const plan = start && !said && String(input.originalReason || "").trim() ? cut(input.originalReason, 500) : null;
  if (said) lines.push(`The user says: ${said}`);
  else if (plan) lines.push(`The user says: ${plan}`);
  else lines.push(start ? "The user says: (no message)" : "The user says: (nothing)");
  return [
    { role: "system", content: prompt.system },
    { role: "user", content: lines.join("\n") },
  ];
}

// Does the text state an amount of time? Digits, number words, "half an hour".
const STATES_TIME_RE = /\d|\b(one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|ninety|half|quarter|couple|an hour|hours?)\b/i;

// Does `text` use at least one content word of the user's message (`said`)?
export function groundedIn(text, said) {
  const saidAll = words(String(said ?? ""));
  return contentWords(text).some((w) => saidAll.some((s) => sameWord(s, w)));
}

// (rev T10) Final remaining_work for a continuation (relation "same"):
// - the extractor's text if it passes namedRemaining() (grounded in the
//   message, names something beyond the original reason);
// - else, fallback for R1 (the 3B model sometimes gives null for "I still need
//   to answer Lena about where we meet tomorrow"): the user's message itself
//   when it has at least 2 content words not in the original reason. Two, not
//   one, because nothing vetted the message: one stray word ("I'm so tired")
//   must not count.
// - else null (policy R4c then asks "what exactly is left?").
export const FALLBACK_STRENGTH = 2;
export function resolveRemaining(labels, said, originalReason) {
  if (labels.relation_to_original !== "same" || INVALID_CATEGORIES.includes(labels.reason_category)) return labels.remaining_work;
  if (labels.remaining_work !== null && namedRemaining(labels.remaining_work, said, originalReason)) return labels.remaining_work;
  if (remainingStrength(String(said ?? ""), said, originalReason) >= FALLBACK_STRENGTH) return cut(said, 100);
  return null;
}

// (rev T11, USER DECISION R2b) Code-derived label: the user carries on with
// the original task (relation same, a named remaining piece kept by
// resolveRemaining) AND their message names an obstacle ("the booking site is
// so slow", "the page won't load"). policy.js then grants the stated time
// without the category/continuation cap. Always false at the start.
export function obstacleNamed(labels, said) {
  return labels.relation_to_original === "same" && !INVALID_CATEGORIES.includes(labels.reason_category)
    && labels.remaining_work !== null && saysObstacle(said);
}

// -> { labels, raw, ms, timings, model, messages }. Throws on a model failure
// or an unreadable answer: the caller then uses its fallback reply.
export async function extractIntent(generate, input, prompt) {
  const messages = intentMessages(input, prompt);
  const r = await generate({
    kind: "extract", messages, schema: INTENT_SCHEMA,
    max_tokens: prompt.max_tokens, temperature: prompt.temperature ?? 0,
  });
  let labels;
  try {
    labels = normalizeIntent(parseJsonObject(r.raw), input.mode);
  } catch (error) {
    const e = new Error(`extractor answer unreadable: ${error.message}`);
    e.raw = r.raw;
    throw e;
  }
  // time_asked_min must come from the user's words; the model sometimes copies
  // its estimate or the planned minutes there. No number in the text: null.
  const said = input.mode === "start" && !(typeof input.userText === "string" && input.userText.trim()) ? input.originalReason : input.userText;
  if (labels.time_asked_min !== null && !STATES_TIME_RE.test(String(said ?? ""))) labels.time_asked_min = null;
  // (rev T6/T10) remaining_work must come from the user's words and name more
  // than the original task: the 3B model fills it from the original reason
  // ("I'm not finished yet" -> "fix the bug"), copies a prompt example ("10 more
  // min please" -> "the last slide"), restates the task ("finish studying"), or
  // misses a named piece (-> fallback on the message). See resolveRemaining().
  if (input.mode !== "start") labels.remaining_work = resolveRemaining(labels, said, input.originalReason);
  labels.obstacle_named = obstacleNamed(labels, said);
  return { labels, raw: r.raw, ms: r.ms, timings: r.timings ?? null, model: r.model ?? null, messages };
}

// --- Call 2: video matcher ----------------------------------------------------

export function matchMessages(input, prompt) {
  const user =
    `Objective: ${cut(input.objective, 200) || "(not given)"}\n` +
    `Original reason: ${clause(input.originalReason) || "(not given)"}\n` +
    String(input.videoText || "Current video metadata unavailable.");
  return [
    { role: "system", content: prompt.system },
    { role: "user", content: user },
  ];
}

// -> { video_match, raw, ms, timings, model, error }. Never throws: any
// failure gives "unclear", which lets the policy check pass.
export async function matchVideo(generate, input, prompt) {
  const out = { video_match: "unclear", raw: null, ms: 0, timings: null, model: null, error: null };
  try {
    const r = await generate({
      kind: "match", messages: matchMessages(input, prompt), schema: MATCH_SCHEMA,
      max_tokens: prompt.max_tokens, temperature: prompt.temperature ?? 0,
    });
    Object.assign(out, { raw: r.raw, ms: r.ms ?? 0, timings: r.timings ?? null, model: r.model ?? null });
    const match = word(parseJsonObject(r.raw).match);
    if (VIDEO_MATCHES.includes(match)) out.video_match = match;
    else out.error = `unknown match: ${JSON.stringify(match)}`;
  } catch (error) {
    out.error = error?.message || String(error);
  }
  return out;
}
