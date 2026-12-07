// The real policy (buildFacts + decide) on the annotated time-up situations of
// data/wilo_reactions_v1 ("How should Wilo react?"): how often it makes the
// annotators' decision. Annotator 1 is the strict one (profile strictness
// Strict), annotator 2 the lenient one (Balanced). The labels the extractor
// would give (reason_quality, category, relation, asked minutes) are hand-judged
// features: this checks the policy, not the model.
// Data: annotation_features.jsonl (build_annotation_features.py).
// Run: node apps/extension/dev/check_annotations.mjs     Fails if pooled accuracy < 0.75.
import { readFile } from "node:fs/promises";
import { buildFacts, decide } from "../policy.js";

const spec = JSON.parse(await readFile(new URL("../../../spec/wilo_prompt.json", import.meta.url), "utf8"));
const cfg = spec.policy;
const rows = (await readFile(new URL("../../../data/wilo_reactions_v1/annotation_features.jsonl", import.meta.url), "utf8"))
  .split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));

// 0.75, not 0.80: Wilo asks once for a reason whenever none is given (a product
// decision, 2026-12-07), while the annotators refused outright on "idk", "just a
// bit more" and the like; those asks cost ~0.10 pooled (0.88 with ask scored as a refusal).
const MIN_POOLED = 0.75;
// The annotation data has no bedtime; 23:00 as in the rule search (rule_search/03_search/common.py).
const BEDTIME = process.argv.includes("--no-bedtime") ? "" : "23:00";
const PROFILES = { 1: "Strict", 2: "Balanced" };

// A date on the situation's weekday and clock time (2026-12-07 is a Monday).
const DAYS = ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"];
function nowOf(row) {
  const [hh, mm] = row.time.split(":").map(Number);
  return new Date(2026, 11, 7 + DAYS.indexOf(row.day), hh, mm);
}

// policy.js decision -> annotation vocabulary. An "ask" (what do you need the
// time for?) is what the annotators wrote as a counter-offer of 0 minutes.
const CLASS = { pass: "pass", counter_offer: "counter", ask: "counter", reject: "reject" };

function run(row, strictness) {
  const now = nowOf(row);
  const p = row.policy;
  // What earlier extensions were for is not in the data: count them as the original
  // activity's, as the rule search did.
  const ext = row.extensions_so_far;
  const session = {
    app: row.app, intent: row.intent, next: row.next_event_raw, agreedMin: row.agreed_min, extensions: ext,
    startedAt: now.getTime() - row.used_min * 60000, declines: 0, reasonAsks: 0, obstacleOverrides: 0,
    leisureExtensions: (cfg.leisure_limit_categories || []).includes(p.original_category) ? ext : 0,
    watchExtensions: (cfg.video_length_categories || []).includes(p.original_category) ? ext : 0,
    originalCategory: p.original_category, estimatedMin: null,
  };
  const profile = { onboarding: { answers: { bedtime: BEDTIME, strictness } }, rules: [] };
  const facts = buildFacts({ mode: "extension", session, profile, video: null, now, freeNow: false }, cfg);
  const labels = {
    reason_category: p.reason_category, reason_quality: p.reason_quality, objective: row.intent,
    time_asked_min: p.time_asked_min, estimated_min_needed: p.estimated_min_needed, relation_to_original: p.relation_to_original,
    remaining_work: null, obstacle_named: p.obstacle_named, video_match: null,
  };
  const d = decide(labels, facts, cfg);
  // A specific reason with no stated ask gets the default minutes (extension_v3.default_min).
  const byDefault = p.reason_quality === "specific" && d.decision !== "reject" && d.decision !== "ask" && d.asked_min === null
    && d.needed_min === (cfg.extension_v3?.default_min ?? 5);
  return { cls: CLASS[d.decision], minutes: d.minutes, fired: d.fired_check, byDefault };
}

// Per annotator: their answers vs the prediction under their strictness.
const score = { 1: [0, 0], 2: [0, 0] };
let askAsReject = 0; // correct labels if an ask were a refusal (the rule-search rule sets have no ask)
const interval = { Strict: [0, 0], Balanced: [0, 0] };
const misses = [];
// Minutes, on labels where both the annotator and the policy give time: within 1.5x?
const minuteRows = [];
for (const row of rows) {
  const preds = { Strict: run(row, "Strict"), Balanced: run(row, "Balanced") };
  for (const a of [1, 2]) {
    const label = row[`a${a}`];
    if (!label) continue;
    const pred = preds[PROFILES[a]];
    const ok = pred.cls === label.decision;
    score[a][0] += ok ? 1 : 0;
    score[a][1] += 1;
    askAsReject += (pred.fired === "ask_reason" ? "reject" : pred.cls) === label.decision ? 1 : 0;
    if (!ok) misses.push({ row, a, label, pred });
    if (label.minutes > 0 && pred.minutes > 0) {
      const within = pred.minutes >= label.minutes / 1.5 && pred.minutes <= label.minutes * 1.5;
      minuteRows.push({ row, a, label, pred, within });
    }
  }
  // Consensus interval (weighted): correct if the decision is in the A1..A2 interval.
  if (!row.clean.exclude) {
    for (const [name, pred] of Object.entries(preds)) {
      interval[name][0] += row.clean.acceptable_decisions.includes(pred.cls) ? row.clean.weight : 0;
      interval[name][1] += row.clean.weight;
    }
  }
}

const acc = ([ok, n]) => (n ? ok / n : 0);
const f3 = (x) => x.toFixed(3);
const pooled = acc([score[1][0] + score[2][0], score[1][1] + score[2][1]]);
console.log(`Annotated time-up situations: ${rows.length} (bedtime ${BEDTIME || "none"})`);
console.log(`  A1 (Strict)    ${f3(acc(score[1]))}  (${score[1][0]}/${score[1][1]})`);
console.log(`  A2 (Balanced)  ${f3(acc(score[2]))}  (${score[2][0]}/${score[2][1]})`);
console.log(`  pooled         ${f3(pooled)}  (${score[1][0] + score[2][0]}/${score[1][1] + score[2][1]})`);
console.log(`  pooled if "ask" were a refusal: ${f3(askAsReject / (score[1][1] + score[2][1]))}`);
console.log(`  interval       Strict ${f3(acc(interval.Strict))}, Balanced ${f3(acc(interval.Balanced))} (weighted, A1..A2 consensus interval)`);
// Reference (rule_search/REPORT.md, same data and mapping): the policy before v3 (category
// based) scored A1 .675 / A2 .600 / pooled .633 / interval .728; the rule sets the v3 policy
// follows: RS-A .875/.820/.844/.941, RS-B knob 1 (Balanced) .825/.920/.878/.976.
console.log("  reference: old policy .675 / .600 / .633 / interval .728; RS-A .875 / .820 / .844 / .941");

const minOk = minuteRows.filter((m) => m.within).length;
const dflt = minuteRows.filter((m) => m.pred.byDefault);
console.log(`  minutes within 1.5x where both give time: ${minOk}/${minuteRows.length}; `
  + `specific reasons on the ${cfg.extension_v3?.default_min ?? 5}-min default: ${dflt.length} labels, ${dflt.filter((m) => !m.within).length} off by more`);
for (const { row, a, label, pred } of minuteRows.filter((m) => !m.within)) {
  console.log(`    minutes ${row.id.padEnd(9)} A${a} ${label.decision} ${label.minutes} vs policy ${pred.cls} ${pred.minutes}`
    + `${pred.byDefault ? " (default)" : ""} ${pred.fired} | ${row.user_says.slice(0, 50)}`);
}

console.log(`\nMisses (${misses.length}):`);
for (const { row, a, label, pred } of misses) {
  const says = row.user_says.length > 60 ? `${row.user_says.slice(0, 57)}...` : row.user_says;
  console.log(`  ${row.id.padEnd(9)} A${a} ${PROFILES[a].padEnd(8)} ${`${label.decision} ${label.minutes}`.padEnd(11)}`
    + ` policy ${`${pred.cls} ${pred.minutes}`.padEnd(11)} ${pred.fired.padEnd(20)} ${row.day.slice(0, 3)} ${row.time} | ${says}`);
}

if (pooled < MIN_POOLED) {
  console.error(`\nFAIL: pooled accuracy ${f3(pooled)} < ${MIN_POOLED}`);
  process.exit(1);
}
console.log(`\nOK: pooled accuracy ${f3(pooled)} >= ${MIN_POOLED}`);
