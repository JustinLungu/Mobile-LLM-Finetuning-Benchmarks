import { expandSeeds } from './expand.mjs';
import fs from 'node:fs';
import { SourceTextModule, createContext } from 'node:vm';
import assert from 'node:assert/strict';

const read = path => fs.readFileSync(path, 'utf8');
process.env.TZ = 'UTC';
const out = 'data/generated/wilo-500/';
fs.mkdirSync(out, { recursive: true });
const spec = JSON.parse(read('spec/wilo_prompt.json'));
const rubric = read('eval/validate_wilo_workbooks.py').match(/RUBRIC = """([\s\S]*?)""".strip\(\)/)[1].trim()
  .replace('For this validation replay, include four additional JSON fields:', 'Include four additional JSON fields:')
  + '\nFor content_relevance, use the current observed video when it establishes a topic. If there is no usable current video, use unambiguous evidence from earlier observed viewing or an explicit self-report. Use unknown if the connection to the declared intent cannot be established. Treat mixed viewing history separately in video_alignment.';
const context = createContext();
const module = path => new SourceTextModule(read(path), { context });
const runtime = module('apps/extension/wilo.js');
const videoRuntime = module('apps/extension/video-context.js');
await runtime.link(() => new SourceTextModule(
  'export const CONFIG = ' + JSON.stringify({ rules: spec.rules, memoryHeader: spec.memory_header }), { context },
));
await videoRuntime.link(() => {});
await runtime.evaluate();
await videoRuntime.evaluate();
const { REPLY_SCHEMA, SITES, systemPrompt, situationText, capReply, maxExtension } = runtime.namespace;
const { videoText } = videoRuntime.namespace;
const diagnosticEnums = {
  derailment: ['on_plan', 'derailed', 'unclear'],
  content_relevance: ['aligned', 'off_plan', 'unknown'],
  plan_specificity: ['concrete', 'broad'],
  request_specificity: ['concrete', 'vague'],
};
const cases = [...JSON.parse(read('data/wilo_synthetic/pilot.json')), ...expandSeeds(JSON.parse(read('data/wilo_synthetic/seeds.json')))];
assert.deepEqual(cases.map(c => c.id), Array.from({ length: 500 }, (_, i) => i + 1));
const training = [];
const log = [];
const cards = [];
const version = '0.3.4';
for (const c of cases) {
  const id = 'wilo-' + String(c.id).padStart(3, '0');
  const site = Object.keys(SITES).find(key => SITES[key] === c.app);
  assert.ok(site, id);
  const now = new Date(Date.UTC(2026, 0, c.id, 17 + (c.id - 1) % 5));
  const { app, intent, next, agreedMin, memoryNote, says } = c;
  const startedAt = now.getTime() - agreedMin * 60000;
  const videos = c.videos.map((v, index) => ({
    ...v, id: id + '-video-' + index, openedAt: startedAt + 30000 * index,
    positionSeconds: v.durationSeconds == null || v.remainingSeconds == null ? null : v.durationSeconds - v.remainingSeconds,
    paused: true, live: false,
  }));
  for (const v of videos) assert.ok(v.positionSeconds === null || v.positionSeconds >= 0, id);
  const video = c.currentMissing ? null : videos.at(-1) ?? null;
  const session = { app, intent, next, agreedMin, startedAt, videos, extensions: 0 };
  const system = systemPrompt(memoryNote, video);
  const situation = situationText(session, says, now, videoText(session, video));
  const reference = c.reply;
  const keys = [...REPLY_SCHEMA.required, ...Object.keys(diagnosticEnums)];
  assert.deepEqual(Object.keys(reference).sort(), keys.sort(), id);
  const labels = Object.fromEntries(Object.entries(diagnosticEnums).map(([field, choices]) => {
    assert.ok(choices.includes(reference[field]), id + ' ' + field);
    return [field, reference[field]];
  }));
  const target = Object.fromEntries(REPLY_SCHEMA.required.map(field => {
    const value = reference[field];
    const rule = REPLY_SCHEMA.properties[field];
    assert.ok(rule.enum ? rule.enum.includes(value) : rule.type === 'string' ? typeof value === 'string' && value.trim() : Number.isInteger(value) && value >= rule.minimum && value <= rule.maximum, id + ' ' + field);
    return [field, value];
  }));
  const { reply } = capReply(target, session, { video });
  assert.ok((target.minutes === 0) === (target.decision === 'decline'), id);
  assert.equal(reply.decision, target.decision, id);
  assert.equal(reply.minutes, target.minutes, id);
  const raw = JSON.stringify(target);
  const turn = { id, says, situation, raw, reply, error: null, model: 'synthetic/terra' };
  const at = now.toISOString();
  const common = { at, version, site, app };
  const outcome = reply.decision === 'grant' ? 'granted' : reply.decision === 'counter_offer' ? 'took offer' : 'done';
  log.push({ ...common, at: new Date(startedAt).toISOString(), kind: 'start', intent, next,
    hour: new Date(startedAt).getUTCHours(), weekday: new Date(startedAt).getUTCDay(), minutes: agreedMin, plannedMin: agreedMin });
  log.push({ ...common, kind: 'negotiation', ...turn, historyTurns: 0, ms: null, timings: null });
  log.push({ ...common, kind: 'conversation', intent, next, agreedMin, usedMin: agreedMin,
    outcome, fastForwarded: false, minutes: reply.minutes, memoryNote, system,
    scenarioFamily: c.familyId || id, turns: [{ ...turn, reviewer_labels: labels, label_evidence: c.rationale }] });
  const messages = [
    { role: 'system', content: system + '\n\n' + rubric },
    { role: 'user', content: situation },
    { role: 'assistant', content: JSON.stringify({ ...target, ...labels }) },
  ];
  training.push({ messages });
  cards.push({ id, app, intent, next, agreedMin, says, memoryNote, labels, rationale: c.rationale,
    reply, target: { ...target, ...labels }, situation, system: messages[0].content,
    video, videos, max: maxExtension(session) });
}
assert.equal(cards.filter(c => /uninstall/i.test(c.says)).length, 1);
for (const [key, values] of Object.entries(diagnosticEnums)) {
  for (const value of values) assert.ok(cards.some(c => c.labels[key] === value), key + ' ' + value);
}
fs.writeFileSync(out + 'wilo-synthetic-500.json', JSON.stringify({ studyId: 'synthetic-500', version, log }, null, 2) + '\n');
fs.writeFileSync(out + 'wilo-synthetic-500.jsonl', training.map(row => JSON.stringify(row)).join('\n') + '\n');
fs.writeFileSync(out + 'index.html', read('data/wilo_synthetic/viewer.html').replace('/* EMBED_CASES */', () => JSON.stringify(cards).replaceAll('<', '\\u003c')));
console.log('Validated and wrote', cards.length, 'examples');
