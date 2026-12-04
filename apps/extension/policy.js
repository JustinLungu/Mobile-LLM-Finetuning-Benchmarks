// Wilo's decisions, made by code. The model only labels what the user wants
// (extract.js) and writes the reply (writer.js); this file decides pass /
// counter-offer / reject and the minutes. Pure: no imports, no chrome.*, no
// globals. `cfg` is the `policy` object of spec/wilo_prompt.json (CONFIG.policy).

export const VALID_CATEGORIES = ["work_task", "quick_task", "leisure", "news", "messages", "check_feed", "watch_specific"];
export const INVALID_CATEGORIES = ["vague", "none", "pressure", "laziness"];
// The extractor's enum (extract.js imports it).
export const CATEGORIES = [...VALID_CATEGORIES, ...INVALID_CATEGORIES];
export const RELATIONS = ["same", "different", "n/a"];
export const VIDEO_MATCHES = ["matches", "mismatch", "unclear"];

export const REJECT_CHECKS = [
  "invalid_category", "leisure_repeat", "different_task", "video_mismatch",
  "watch_repeat", "continuation_unspecified", "video_too_long", "no_time_left",
];
export const COUNTER_CHECKS = [
  "cap_category", "cap_continuation", "cap_video_length", "cap_extension_limit",
  "cap_next_event", "cap_bedtime", "cap_late_night",
];
export const FIRED_CHECKS = [...REJECT_CHECKS, ...COUNTER_CHECKS, "ok"];

const isNum = (v) => typeof v === "number" && Number.isFinite(v);
const minOf = (values) => {
  const nums = values.filter(isNum);
  return nums.length ? Math.min(...nums) : null;
};

// --- Clock helpers -------------------------------------------------------------

// Minutes after midnight of the first clock time in free text, or null.
// "18:30", "9:05", "18h30", "18h", "7pm", "7:30 am". Bare numbers and "Later" -> null.
export function parseClock(text) {
  if (typeof text !== "string") return null;
  const re = /\b(\d{1,2})(?::(\d{2})|h(\d{2})?)?\s*(am|pm)?\b/gi;
  for (const [match, hh, colonMin, hMin, ampm] of text.matchAll(re)) {
    const hasSep = colonMin !== undefined || /^\d{1,2}h/i.test(match);
    if (!hasSep && !ampm) continue; // a bare number
    let h = Number(hh);
    const min = Number(colonMin ?? hMin ?? 0);
    if (min > 59) continue;
    if (ampm) {
      if (h < 1 || h > 12) continue;
      h = (h % 12) + (ampm.toLowerCase() === "pm" ? 12 : 0);
    } else if (h > 23) continue;
    return h * 60 + min;
  }
  return null;
}

export function minutesUntil(clockMin, now) {
  return (clockMin - (now.getHours() * 60 + now.getMinutes()) + 1440) % 1440;
}

// --- Limits ----------------------------------------------------------------------

// The first extension is at most the agreed time (counted as base_min..base_max),
// each further one half of the previous limit, never under floor_min.
export function maxExtension(session, cfg) {
  const { base_min = 5, base_max = 30, floor_min = 2 } = cfg?.extension || {};
  const agreed = isNum(session.agreedMin) ? session.agreedMin : base_min;
  const base = Math.max(base_min, Math.min(base_max, agreed));
  return Math.max(floor_min, Math.round(base / 2 ** (session.extensions || 0)));
}

// A free-time rule from the profile (memory.js), as text: "weekdays 17:00–19:00".
export function describeFreeWindow(rule) {
  return `${rule.days || "every day"} ${rule.from}–${rule.to}`;
}

// Is `nowMin` inside [from, to] on a 24 h clock that wraps at midnight?
function inWindow(nowMin, from, to) {
  const f = ((from % 1440) + 1440) % 1440;
  const t = ((to % 1440) + 1440) % 1440;
  return f <= t ? nowMin >= f && nowMin <= t : nowMin >= f || nowMin <= t;
}

// --- Facts -----------------------------------------------------------------------

export function buildFacts({ mode, session = null, plan = null, profile = null, video = null, now }, cfg) {
  const ext = mode === "extension";
  const s = session || {};
  const p = plan || {};

  const nextText = ext ? s.next : p.next;
  const nextClock = parseClock(nextText);
  let nextEventMin = nextClock === null ? null : minutesUntil(nextClock, now);
  if (nextEventMin !== null && nextEventMin > 720) nextEventMin = null; // already passed

  const bedClock = parseClock(profile?.onboarding?.answers?.bedtime);
  let bedtimeMin = bedClock === null ? null : minutesUntil(bedClock, now);
  if (bedtimeMin !== null && bedtimeMin > 720) bedtimeMin = null; // bedtime has passed

  const nowMin = now.getHours() * 60 + now.getMinutes();
  const ln = cfg.late_night || {};
  const lateNight = bedClock !== null &&
    inWindow(nowMin, bedClock - (ln.before_bedtime_min ?? 60), bedClock + (ln.after_bedtime_min ?? 360));

  const extensionLimitMin = ext ? maxExtension(s, cfg) : null;
  // On ties: next_event, then bedtime, then extension_limit.
  let timeCapMin = null;
  let timeCapSource = null;
  for (const [source, value] of [["next_event", nextEventMin], ["bedtime", bedtimeMin], ["extension_limit", extensionLimitMin]]) {
    if (isNum(value) && (timeCapMin === null || value < timeCapMin)) {
      timeCapMin = value;
      timeCapSource = source;
    }
  }

  let videoRemainingMin = null;
  if (video && !video.live && isNum(video.remainingSeconds)) {
    const rate = isNum(video.playbackRate) && video.playbackRate > 0 ? video.playbackRate : 1;
    videoRemainingMin = Math.ceil(video.remainingSeconds / rate / 60);
  }

  const usedMin = ext && isNum(s.startedAt) ? Math.max(0, Math.round((now.getTime() - s.startedAt) / 60000)) : 0;
  const agreedMin = ext && isNum(s.agreedMin) ? s.agreedMin : null;
  const estimatedMin = isNum(s.estimatedMin) ? s.estimatedMin : null;
  const overrunBase = estimatedMin ?? agreedMin;

  return {
    mode: ext ? "extension" : "start",
    plan_min: ext ? null : (isNum(p.minutes) ? p.minutes : null),
    agreed_min: agreedMin,
    used_min: usedMin,
    extensions: ext ? s.extensions || 0 : 0,
    leisure_extensions: ext ? s.leisureExtensions ?? 0 : 0,
    watch_extensions: ext ? s.watchExtensions ?? 0 : 0,
    obstacle_overrides: ext ? s.obstacleOverrides ?? 0 : 0, // (rev T12)
    declines: ext ? s.declines || 0 : (p.turns || []).filter((t) => t?.reply?.decision === "ask").length,
    original_reason: (ext ? s.intent : p.intent) || "",
    original_category: ext ? s.originalCategory ?? null : null,
    estimated_min: ext ? estimatedMin : null,
    extension_limit_min: extensionLimitMin,
    next_event_min: nextEventMin,
    bedtime_min: bedtimeMin,
    time_cap_min: timeCapMin,
    time_cap_source: timeCapSource,
    video_remaining_min: videoRemainingMin,
    late_night: lateNight,
    overrun: ext && isNum(overrunBase) ? usedMin > (cfg.overrun_factor ?? 1.5) * overrunBase : false,
    free_windows: (profile?.rules || []).map(describeFreeWindow),
  };
}

// --- Remaining work --------------------------------------------------------------

// Words that say "more time" or "let me finish" without naming anything. A
// remaining_work made only of these (and numbers) names no concrete work:
// "a few more minutes", "finish it", "pleeease come on", "the rest of my work".
// (rev T10) Also pleading/intensifiers ("I really need it, it's important"),
// pronouns, generic obstacles without an object ("it's so slow", "I'm stuck")
// and generic task nouns ("my homework", "studying"): none of them says WHAT is
// left. Qualifier words (QUALIFIER_WORDS) are filler on their own too.
const FILLER_WORDS = new Set((
  "a an the some few couple bit little lot more extra other another time minute minutes min mins " +
  "second seconds sec secs moment while hour hours just only please pls plz come on ok okay yes " +
  "i im me my mine it its this that these those what which thing things stuff rest of to for and or " +
  "with in at up do doing done finish finishing finished complete completing continue continuing " +
  "keep keeps kept going go get still need needs want let almost nearly not yet was am is are be been " +
  "work working works task tasks job started remaining left over " +
  // (rev T10) pleading, intensifiers, pronouns, modal/aux verbs
  "you your yours we us our he him his she her they them their there here so very too really " +
  "actually seriously honestly literally promise swear important urgent quick quickly fast close " +
  "basically now right then again about when how why because since have has had got gonna wanna " +
  "can could would will should might must dont cant wont ive id ill youre thats lets sure wilo " +
  "fair unfair mean longer long " +
  // (rev T10) obstacles without an object, generic task nouns
  "slow slowly stuck loading crashing crashed broken lagging laggy frozen freezing hard difficult taking takes took " +
  "forever study studying learning homework assignment project message messages texts dms " +
  "one two three four five six seven eight nine ten first last final next half"
).split(" "));

// Qualifier words: filler on their own, but next to a content word they make
// it concrete. Quantities: "one more slide", "the last chapter" (even when the
// noun is the original task's: "slide" for "finish my slides"). Obstacles (USER
// DECISION R2): "the booking site is so slow", "the build keeps crashing".
// (rev T11) The obstacle words on their own: also used by saysObstacle().
export const OBSTACLE_WORDS = new Set((
  "slow slowly stuck loading crashing crashed crashes broken lagging laggy frozen freezing freezes froze " +
  "glitching glitchy buggy"
).split(" "));
export const QUALIFIER_WORDS = new Set([
  ..."one two three four five six seven eight nine ten first last final next".split(" "),
  ...OBSTACLE_WORDS,
]);
for (const w of OBSTACLE_WORDS) FILLER_WORDS.add(w);

// (rev T11) Obstacles said as a phrase: "won't load", "keeps logging me out".
const OBSTACLE_PHRASE_RE = /\b(?:won'?t|doesn'?t|does not|isn'?t|is not|not)\s+(?:load|loading|work|working|respond|responding|open|opening)\b|\b(?:timing|timed)\s+out\b|\b(?:logged|logging|logs|kicked|kicking|kicks)\s+me\s+out\b/i;

// (rev T11) Does the user's message name an obstacle (something that holds the
// task up)? "the booking site is so slow", "the build keeps crashing", "the
// page won't load". Used by extract.js for labels.obstacle_named, which also
// needs a named remaining piece (so a lone "it's so slow" is not enough).
export function saysObstacle(text) {
  const t = String(text ?? "");
  return words(t).some((w) => OBSTACLE_WORDS.has(w)) || OBSTACLE_PHRASE_RE.test(t.replace(/’/g, "'"));
}

// Lowercase letter-only words: "Tom's reply!" -> ["toms", "reply"].
export function words(text) {
  if (typeof text !== "string") return [];
  return text.toLowerCase().replace(/[’']/g, "").split(/[^a-z]+/).filter(Boolean);
}

// The words of `text` that are not filler: "add the charts to slide 4" -> ["add", "charts", "slide"].
export function contentWords(text) {
  return words(text).filter((w) => !FILLER_WORDS.has(w) && !/^ple+a*s+e*$/.test(w));
}

// Does `text` name a concrete piece of work ("the last slide", "Tom's reply")?
// Filler-only check; the full criterion (rev T10) is namedRemaining() below.
export function namesWork(text) {
  return contentWords(text).length > 0;
}

// (rev T10) Same word up to a short ending: "slide"/"slides", "booking"/"book",
// "tom"/"toms", "fix"/"fixing"; not "tom"/"tomorrow". Same first 4 letters, or
// the shorter word (3+ letters) starts the longer one, at most 3 letters shorter.
export function sameWord(a, b) {
  if (a === b) return true;
  if (a.length >= 4 && b.length >= 4) return a.slice(0, 4) === b.slice(0, 4);
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  return s.length >= 3 && l.startsWith(s) && l.length - s.length <= 3;
}
const hasWord = (list, w) => list.some((x) => sameWord(x, w));

// (rev T10) How concretely `text` names what is left of the original task:
// the number of content words not in the original reason, +1 if it also has a
// qualifier (quantity or obstacle word) next to some content word. Only words
// that also occur in the user's message `said` count (grounding: the 3B model
// copies the original reason or prompt examples).
//   "the booking site is so slow" (orig "book a train ticket") -> site + slow = 2
//   "one more slide" (orig "finish my slides")                 -> one = 1
//   "finish studying" (orig "study for my exam")                -> 0
export function remainingStrength(text, said, originalReason) {
  const saidAll = words(String(said ?? ""));
  const grounded = contentWords(text).filter((w) => hasWord(saidAll, w));
  const orig = contentWords(String(originalReason ?? ""));
  const novel = grounded.filter((w) => !hasWord(orig, w)).length;
  const qualifier = grounded.length > 0 && words(text).some((w) => QUALIFIER_WORDS.has(w) && saidAll.includes(w));
  return novel + (qualifier ? 1 : 0);
}

// (rev T10) THE criterion for the extractor's remaining_work: strength >= 1,
// i.e. it names, in the user's own words, (a) a part, step, person, thing or
// obstacle that is not in the original reason ("Lena", "the charts", "the
// booking SITE"), or (b) a quantity/obstacle on the task ("one more slide",
// "the last slide"). A bare restatement of the original task ("finish
// studying" for "study for my exam", "keep working on my slides") and pure
// pleading ("I really need it, it's important") are not named.
export function namedRemaining(text, said, originalReason) {
  return remainingStrength(text, said, originalReason) >= 1;
}

// Why a watch_specific video was rejected, on ties the first one wins.
export const VIDEO_LIMITS = ["next_event", "bedtime", "late_night", "category", "continuation", "extension_limit"];
const VIDEO_LIMIT_ORDER = VIDEO_LIMITS;

// Counter-offer reasons, most specific first (used on ties).
const BINDING_ORDER = ["late_night", "next_event", "bedtime", "extension_limit", "video_length", "continuation", "category"];

export function decide(labels, facts, cfg) {
  const ext = facts.mode === "extension";
  const cat = labels.reason_category;
  const caps = cfg.category_caps_min || {};
  const continuation = ext && labels.relation_to_original === "same";
  const flags = {
    late_night: !!facts.late_night,
    overrun: !!facts.overrun,
    repeat_reject: (facts.declines || 0) > 0,
    asked_above_plan: !ext && isNum(labels.time_asked_min) && isNum(facts.plan_min) && labels.time_asked_min > facts.plan_min,
    continuation,
    obstacle: continuation && labels.obstacle_named === true, // (rev T11) the user named what holds the task up
    obstacle_override: false,      // (rev T11/T12) ... the override was used: it grants more than the normal caps
    short_of_video: false,
    video_limit: null,             // video_too_long only: which limit the video does not fit (VIDEO_LIMIT_ORDER)
    binding: [],
  };
  const result = (decision, minutes, fired_check, extra = {}) => ({
    decision, minutes, fired_check, flags, category: cat,
    category_cap_min: null, video_limit_min: null, asked_min: null, needed_min: null, ...extra,
  });

  // R1: no valid reason.
  if ((cfg.invalid_categories || []).includes(cat) || !isNum(caps[cat])) {
    return result("reject", 0, "invalid_category");
  }

  let capCat = caps[cat];
  if (continuation) {
    const base = isNum(caps[facts.original_category]) ? caps[facts.original_category] : caps[cat];
    capCat = Math.max(1, Math.round((cfg.continuation_factor ?? 0.6) * base));
  }
  const ln = cfg.late_night || {};
  const lateCap = facts.late_night && (ln.categories || []).includes(cat) ? ln.cap_min : null;
  const isVideoCat = (cfg.video_length_categories || []).includes(cat);
  const known = { category_cap_min: capCat };
  const rwCats = cfg.remaining_work_categories || [];

  if (ext) {
    // R2: one relaxing extension per session (leisure, news, feeds share it).
    if ((cfg.leisure_limit_categories || []).includes(cat) && facts.leisure_extensions >= (cfg.leisure_extensions_max ?? 1)) {
      return result("reject", 0, "leisure_repeat", known);
    }
    // R3: a different task needs its own session.
    if (labels.relation_to_original === "different") return result("reject", 0, "different_task", known);
    // R4: the video doesn't fit the objective.
    if (labels.video_match === "mismatch") return result("reject", 0, "video_mismatch", known);
    // R4b: one extension to finish a video; another one means the user slid on.
    if (isVideoCat && facts.watch_extensions >= (cfg.watch_extensions_max ?? 1)) {
      return result("reject", 0, "watch_repeat", known);
    }
    // R4c (rev T6): carrying on with a task needs the user to say what is left.
    // "just a few more minutes" / "pleeease" at time-up gets labelled as the
    // original task + same; without a named remaining piece it is rejected
    // (the writer asks "what exactly is left?"). Placed after the stronger,
    // final refusals (R2-R4b), before the video length and minutes. Not for
    // leisure/news/feeds (nothing to finish; leisure_repeat bounds them), nor
    // for a video category when the video's remaining length is known (the
    // code already knows what is left).
    // (rev T10) also when the extractor gives a leisure-type category to a
    // continuation of a task ("let me keep studying" -> leisure/same): carrying
    // on with the original activity is judged by the original's category.
    if (continuation && (rwCats.includes(cat) || rwCats.includes(facts.original_category))
        && !(isVideoCat && isNum(facts.video_remaining_min)) && !namesWork(labels.remaining_work)) {
      return result("reject", 0, "continuation_unspecified", known);
    }
  }

  // R5: a specific video is watched whole or not at all (both modes). If the
  // remaining length does not fit within every limit, reject; the writer words
  // it by flags.video_limit ("come back after X", "not tonight", "free time").
  const video = facts.video_remaining_min;
  if (isVideoCat && isNum(video)) {
    const limits = {
      next_event: facts.next_event_min,
      bedtime: facts.bedtime_min,
      late_night: lateCap,
      extension_limit: ext ? facts.extension_limit_min : null,
      [continuation ? "continuation" : "category"]: capCat,
    };
    const videoLimit = minOf(Object.values(limits));
    if (video > videoLimit) {
      flags.video_limit = VIDEO_LIMIT_ORDER.find((name) => limits[name] === videoLimit);
      return result("reject", 0, "video_too_long", { ...known, video_limit_min: videoLimit });
    }
  }

  // Minutes.
  let asked;
  if (ext) asked = isNum(labels.time_asked_min) ? labels.time_asked_min : null;
  else if (isNum(facts.plan_min)) asked = isNum(labels.time_asked_min) ? Math.min(labels.time_asked_min, facts.plan_min) : facts.plan_min;
  else asked = isNum(labels.time_asked_min) ? labels.time_asked_min : null;

  // (rev T11, USER DECISION R2b) A named obstacle on the ongoing task ("30
  // more min, the booking site is so slow") with a stated time gets the time
  // asked: no category cap, no 60% continuation cap. Only for task-type
  // continuations (the same categories as R4c) without a known video length.
  // (rev T12, USER DECISION R2c) it also skips the extension halving limit,
  // but only obstacle_overrides_per_session times per session (default 1):
  // after that the override is fully off (normal caps and halving). Still
  // applied: next event, bedtime, late night, max_minutes; if one cuts it, it
  // is a counter-offer. The override is used (flags.obstacle_override, and the
  // session counter on grant) only when it gives more than the normal caps.
  const overrideAllowed = ext && flags.obstacle && cfg.obstacle_skips_category_cap === true && isNum(asked)
    && (rwCats.includes(cat) || rwCats.includes(facts.original_category)) && !(isVideoCat && isNum(video))
    && (facts.obstacle_overrides ?? 0) < (cfg.obstacle_overrides_per_session ?? 1);
  const maxMin = cfg.max_minutes ?? 240;

  let needed;
  let neededFrom; // "video" | "cap" | null
  if (isVideoCat && isNum(video)) {
    needed = video;
    neededFrom = "video";
  } else {
    const want = asked ?? (isNum(labels.estimated_min_needed) ? labels.estimated_min_needed : cfg.default_estimate_min ?? 10);
    needed = Math.min(want, capCat);
    neededFrom = capCat < want ? "cap" : null;
  }
  const requested = asked ?? needed;

  let granted = Math.min(Math.floor(minOf([requested, needed, facts.time_cap_min, lateCap])), maxMin);
  let extensionLimit = facts.extension_limit_min;
  if (overrideAllowed) {
    const overrideGranted = Math.min(Math.floor(minOf([asked, facts.next_event_min, facts.bedtime_min, lateCap])), maxMin);
    if (overrideGranted > granted) {
      flags.obstacle_override = true;
      granted = overrideGranted;
      needed = asked;
      neededFrom = null;
      extensionLimit = null;
    }
  }
  const extra = { ...known, asked_min: asked, needed_min: needed };

  if (granted < 1) return result("reject", 0, "no_time_left", extra);

  flags.short_of_video = isVideoCat && isNum(video) && granted < video;
  const limits = {
    late_night: lateCap,
    next_event: facts.next_event_min,
    bedtime: facts.bedtime_min,
    extension_limit: extensionLimit,
    video_length: neededFrom === "video" ? needed : null,
    [continuation ? "continuation" : "category"]: neededFrom === "cap" ? capCat : null,
  };
  flags.binding = BINDING_ORDER.filter((name) => isNum(limits[name]) && limits[name] === granted);

  if (granted === requested) return result("pass", granted, "ok", extra);
  return result("counter_offer", granted, `cap_${flags.binding[0] || "category"}`, extra);
}

// --- Bookkeeping -----------------------------------------------------------------

// The UI keeps its own words for each mode (content.js, memory.js).
export function toUiDecision(mode, decision) {
  const words = mode === "start"
    ? { pass: "accept", counter_offer: "counter_offer", reject: "ask" }
    : { pass: "grant", counter_offer: "counter_offer", reject: "decline" };
  return words[decision] ?? decision;
}

// The session counters after an extension of `category` is granted or accepted.
// `flags` are that turn's policy flags: (rev T12) an obstacle override used.
export function extensionCounters(session, category, cfg, flags = null) {
  return {
    leisureExtensions: (session?.leisureExtensions ?? 0) + ((cfg.leisure_limit_categories || []).includes(category) ? 1 : 0),
    watchExtensions: (session?.watchExtensions ?? 0) + ((cfg.video_length_categories || []).includes(category) ? 1 : 0),
    obstacleOverrides: (session?.obstacleOverrides ?? 0) + (flags?.obstacle_override === true ? 1 : 0),
  };
}
