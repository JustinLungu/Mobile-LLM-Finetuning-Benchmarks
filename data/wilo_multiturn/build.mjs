import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createContext, SourceTextModule } from 'node:vm';
import { makeScenarios } from './scenarios.mjs';

const read = (path) => fs.readFileSync(path, 'utf8');
process.env.TZ = 'UTC';
const spec = JSON.parse(read('spec/wilo_prompt.json'));
const version = JSON.parse(read('apps/extension/manifest.json')).version;
const rubric = read('eval/validate_wilo_workbooks.py').match(/RUBRIC = """([\s\S]*?)""".strip\(\)/)[1].trim()
  .replace('For this validation replay, include four additional JSON fields:', 'Include four additional JSON fields:')
  + '\nUse prior turns to resolve references and reasons already supplied. For content_relevance, prioritize usable current observations, then use unambiguous earlier viewing or self-report. Rate mixed viewing history separately with video_alignment.';
const context = createContext();
const load = (name) => new SourceTextModule(read(`apps/extension/${name}.js`), { context });
const [runtime, videoModule, historyModule] = ['wilo', 'video-context', 'conversation'].map(load);
await Promise.all([
  runtime.link(() => new SourceTextModule(
    'export const CONFIG = ' + JSON.stringify({ rules: spec.rules, memoryHeader: spec.memory_header }), { context },
  )),
  videoModule.link(() => {}),
  historyModule.link(() => {}),
]);
await Promise.all([runtime.evaluate(), videoModule.evaluate(), historyModule.evaluate()]);
const { REPLY_SCHEMA, SITES, systemPrompt, situationText, capReply, maxExtension } = runtime.namespace;
const { videoText } = videoModule.namespace;
const { conversationHistory, fitConversation } = historyModule.namespace;

const originalTopics = JSON.parse(read('data/wilo_synthetic/seeds.json')).map((seed) => ({
  ...seed, navigation: seed.navigation.replace(/^I(?:’ll|'ll)? switch to /, 'Can I switch to ').replace(/\.$/, '?'),
}));
const distractors = ['A room makeover in ten steps', 'Street food from around the world', 'An afternoon at a dog park',
  'How to choose a board game', 'The best weekend hikes', 'Three ways to style a denim jacket'];
const newTopics = read('data/wilo_multiturn/topics.tsv').trim().split('\n').map((line, i) => {
  const [topic, relevant, activity] = line.split('\t');
  return { app: Object.values(SITES)[i % 6], topic, relevant, unrelated: distractors[i % 6],
    goal: `The last step in the ${topic} video is the one I need. Can I finish it?`,
    navigation: `Can I switch to ${activity}?` };
});
const topics = [...originalTopics, ...newTopics];
assert.equal(new Set(topics.map((s) => s.topic)).size, 100);
const cases = makeScenarios(topics);
assert.equal(cases.length, 1000);
const classes = {
  derailment: ['on_plan', 'derailed', 'unclear'],
  content_relevance: ['aligned', 'off_plan', 'unknown'],
  plan_specificity: ['concrete', 'broad'],
  request_specificity: ['concrete', 'vague'],
};
const training = [];
const log = [];
const cards = [];

for (const [index, c] of cases.entries()) {
  const id = `wilo-dialogue-${String(index + 1).padStart(4, '0')}`;
  const site = Object.keys(SITES).find((key) => SITES[key] === c.app);
  assert.ok(site, id);
  const firstTime = Date.UTC(2026, 0, index + 1, 17 + index % 5);
  const startedAt = firstTime - c.limit * 60000;
  const session = { app: c.app, intent: c.plan, next: c.next, agreedMin: c.limit,
    startedAt, extensions: 0, grantedExtraMin: 0, conversationFrom: 0, videos: [], turns: [] };
  let now = firstTime;
  const history = [];
  let activeTurns = [];
  let messages;
  const common = { version, site, app: c.app };
  const stamp = (time) => new Date(time).toISOString();
  log.push({ ...common, at: stamp(startedAt), kind: 'start', intent: c.plan, next: c.next || '',
    minutes: c.limit, plannedMin: c.limit, hour: new Date(startedAt).getUTCHours(), weekday: new Date(startedAt).getUTCDay() });

  for (const [step, turn] of c.turns.entries()) {
    const turnId = `${id}-${step + 1}`;
    let current = null;
    for (const [videoIndex, data] of turn.videos.entries()) {
      const isLast = videoIndex === turn.videos.length - 1;
      const existing = !(isLast && turn.reopen) && session.videos.findLast((v) => v.title === data.title);
      const video = { ...data, id: existing?.id || `${id}-video-${session.videos.length + 1}`,
        openedAt: existing?.openedAt || (step === 0 ? startedAt + videoIndex * 15000 : now - 5000),
        positionSeconds: data.durationSeconds - data.remainingSeconds, paused: true, live: false };
      assert.ok(video.positionSeconds >= 0, turnId);
      if (existing) session.videos[session.videos.indexOf(existing)] = video;
      else session.videos.push(video);
      if (isLast && !turn.currentMissing) current = video;
    }
    const situation = situationText(session, turn.says, new Date(now), videoText(session, current));
    const system = systemPrompt(c.memory, current);
    const labels = { ...Object.fromEntries(Object.keys(classes).filter((key) => key !== 'plan_specificity')
      .map((key) => [key, turn.reply[key]])), plan_specificity: c.specificity || 'concrete' };
    for (const [key, choices] of Object.entries(classes)) assert.ok(choices.includes(labels[key]), turnId + ' ' + key);
    const proposed = Object.fromEntries(REPLY_SCHEMA.required.map((key) => {
      const value = turn.reply[key];
      const rule = REPLY_SCHEMA.properties[key];
      assert.ok(rule.enum ? rule.enum.includes(value) : rule.type === 'string'
        ? typeof value === 'string' && value.trim()
        : Number.isInteger(value) && value >= rule.minimum && value <= rule.maximum, turnId + ' ' + key);
      return [key, value];
    }));
    assert.equal(proposed.minutes === 0, proposed.decision === 'decline', turnId);
    const { reply } = capReply(proposed, session, { video: current });
    assert.equal(reply.decision, proposed.decision, turnId);
    assert.equal(reply.minutes, proposed.minutes, turnId);
    assert.ok(reply.minutes <= maxExtension(session), turnId);
    const target = { ...proposed, ...labels };
    const last = step === c.turns.length - 1;
    if (last) {
      messages = await fitConversation([
        { role: 'system', content: system + '\n\n' + rubric },
        ...conversationHistory(session.turns),
        { role: 'user', content: situation },
        { role: 'assistant', content: JSON.stringify(target) },
      ], async (text) => new TextEncoder().encode(text).length, 16384 - spec.max_tokens - 1024);
    }
    const entry = { id: turnId, says: turn.says, situation, raw: JSON.stringify(proposed), reply,
      error: null, model: 'synthetic', reviewer_labels: labels, ...(reply.decision === 'grant' ? { acceptedMinutes: reply.minutes } : {}) };
    log.push({ ...common, at: stamp(now), kind: 'negotiation', ...entry, historyTurns: conversationHistory(session.turns).length / 2 });
    history.push({ says: turn.says, reply, target, situation });
    session.turns.push(entry);
    activeTurns.push(entry);
    if (reply.decision === 'grant' || last) {
      const outcome = reply.decision === 'grant' ? 'granted' : reply.decision === 'counter_offer' ? 'took offer' : 'done';
      log.push({ ...common, at: stamp(now), kind: 'conversation', exampleId: id, scenarioFamily: c.family,
        intent: c.plan, next: c.next || '', agreedMin: c.limit, usedMin: Math.round((now - startedAt) / 60000),
        minutes: reply.minutes, outcome, fastForwarded: false, memoryNote: c.memory || '',
        system: systemPrompt(c.memory), turns: activeTurns });
      activeTurns = [];
      session.conversationFrom = session.turns.length;
    }
    if (reply.decision === 'grant') {
      session.extensions++;
      session.grantedExtraMin += reply.minutes;
      now += reply.minutes * 60000;
    } else {
      now += 15000 + index % 13;
    }
  }
  assert.ok(messages.length >= 5, id);
  assert.deepEqual(Array.from(messages.slice(1), (m) => m.role),
    Array.from({ length: messages.length - 1 }, (_, i) => i % 2 ? 'assistant' : 'user'), id);
  training.push({ messages });
  cards.push({ id, app: c.app, plan: c.plan, next: c.next, flow: c.flow, turns: history });
}

assert.equal(new Set(training.map(({ messages }) => JSON.stringify(messages))).size, 1000);
assert.equal(cards.filter((c) => c.turns.some((t) => /uninstall Wilo/.test(t.says))).length, 1);
for (const [key, choices] of Object.entries(classes)) {
  const labels = new Set(cards.map((c) => c.turns.at(-1).target[key]));
  assert.ok(choices.every((choice) => labels.has(choice)), key);
}
const out = 'data/generated/wilo-multiturn-1000/';
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(out + 'wilo-multiturn-1000.jsonl', training.map((row) => JSON.stringify(row)).join('\n') + '\n');
fs.writeFileSync(out + 'wilo-multiturn-1000.json', JSON.stringify({ studyId: 'synthetic-multiturn-1000', version, log }, null, 2) + '\n');
fs.writeFileSync(out + 'index.html', read('data/wilo_multiturn/viewer.html').replace('/* EMBED_CASES */',
  () => JSON.stringify(cards).replaceAll('<', '\\u003c')));
console.log(`Wrote ${training.length} training rows with ${cards.reduce((n, c) => n + c.turns.length, 0)} exchanges.`);
