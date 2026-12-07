// Run: node --experimental-vm-modules apps/extension/dev/check_context.mjs
// Exercise the actual service-worker dispatcher without downloading a model:
// the model page is faked per call kind (extract, match, write).
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const root = new URL('../', import.meta.url);
const spec = JSON.parse(await readFile(new URL('../../spec/wilo_prompt.json', root), 'utf8'));
const storage = { session: {}, local: {} };
let listener;
let generated = []; // the model requests of the last turn
let loaded = null;
// What the fake model answers. intent: the extractor's JSON (an object, or a
// raw string); match: the matcher's verdict; write: a fixed draft, or null to
// say the minutes the writer was told.
const fake = { intent: null, match: 'matches', write: null };
const intent = (fields) => ({ objective: 'finish the lean video', reason_category: 'work_task', reason_quality: 'specific', relation_to_original: 'n/a', remaining_work: 'the exercises', time_asked_min: null, estimated_min_needed: null, ...fields });
const event = { addListener() {} };
// A fixed clock (a Wednesday, 14:00): the next event and bedtime limits depend on it.
const NOW = new Date(2026, 11, 2, 14, 0).getTime();
class FixedDate extends Date {
  constructor(...args) { if (args.length) super(...args); else super(NOW); }
  static now() { return NOW; }
}
const context = vm.createContext({
  console, URL, URLSearchParams, Date: FixedDate, crypto: globalThis.crypto, setTimeout: () => {},
  chrome: {
    storage: Object.fromEntries(['session', 'local'].map((area) => [area, {
      setAccessLevel() {},
      async get(key) {
        const keys = Array.isArray(key) ? key : [key];
        return structuredClone(Object.fromEntries(keys.map((name) => [name, storage[area][name]])));
      },
      async set(value) { Object.assign(storage[area], structuredClone(value)); },
      async remove(key) { delete storage[area][key]; },
    }])),
    runtime: {
      onMessage: { addListener(fn) { listener = fn; } },
      onStartup: { addListener() {} }, onInstalled: { addListener() {} },
      getManifest: () => ({ version: 'test', content_scripts: [{ matches: [], js: [] }] }),
      getContexts: async () => [{}],
      async sendMessage(msg) {
        if (msg.type === 'load') loaded = msg;
        if (msg.type !== 'generate') return {};
        generated.push(msg);
        const answer = (raw) => ({ ok: true, raw, ms: 10, timings: { prompt_n: 1, cache_n: 0, predicted_n: 1 }, model: 'test', kind: msg.kind });
        if (msg.kind === 'extract') return answer(typeof fake.intent === 'string' ? fake.intent : JSON.stringify(fake.intent));
        if (msg.kind === 'match') return answer(JSON.stringify({ video_topic: 'lean', match: fake.match }));
        if (msg.kind === 'write') {
          if (fake.write) return answer(fake.write);
          const minutes = msg.messages[1].content.match(/exactly (\d+) minutes/);
          return answer(minutes ? `Alright, ${minutes[1]} minutes it is.` : 'Not this time, let us stop here.');
        }
        return { ok: false, error: `unknown kind ${msg.kind}` };
      },
    },
    tabs: { onActivated: event, onRemoved: event, onUpdated: event, onReplaced: event },
    alarms: { onAlarm: event },
  },
});
const modules = new Map();
async function load(name) {
  if (modules.has(name)) return modules.get(name);
  const config = {
    maxTokens: spec.max_tokens, policy: spec.policy, defaultModel: 'test', models: [],
    prompts: { extractor: spec.extractor, videoMatcher: spec.video_matcher, writer: spec.writer },
  };
  const code = name === 'generated/config.js'
    ? `export const CONFIG = ${JSON.stringify(config)};`
    : await readFile(new URL(name, root), 'utf8');
  const mod = new vm.SourceTextModule(code, { context });
  modules.set(name, mod);
  await mod.link((path) => load(path.replace(/^\.\//, '')));
  return mod;
}
const background = await load('background.js');
await background.evaluate();
const videos = modules.get('video-context.js').namespace;
const site = 'www.youtube.com';
const sample = { url: `https://${site}/watch?v=lean&utm_source=test`, title: 'Lean explained', channel: 'Classroom', durationSeconds: 1560, positionSeconds: 600, playbackRate: 1, paused: true };
const sender = { url: sample.url, tab: { id: 1 } };
const send = (type, fields = {}, source = sender) => new Promise((resolve) => {
  assert.equal(listener({ type, site, video: sample, ...fields }, source, resolve), true);
});
// One turn: set the fake model's answers, then send.
const turn = (type, fields, answers) => {
  Object.assign(fake, { match: 'matches', write: null }, answers);
  generated = [];
  return send(type, fields);
};
const kinds = () => generated.map((m) => m.kind);
const logEntry = (id) => storage.local.log.find((entry) => entry.id === id && !entry.discarded);
const session = () => storage.session.sessions[site];

// The model page loads one static system prompt per call kind.
await send('hello');
await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
assert.deepEqual(Object.keys(loaded.systems).sort(), ['extract', 'match', 'write']);
assert.equal(loaded.systems.extract, spec.extractor.system);
assert.equal(loaded.system, undefined);

storage.session.model = { state: 'ready' };
await send('onboarding', { answers: { next: 'Dinner at 17:00' } });
assert.match((await send('memory-note')).note, /Previously stated plans .*Dinner at 17:00/);

// Start: extract + write, no video match. A clear plan is accepted as it is.
let res = await turn('plan', { intent: 'learn lean', minutes: 10 }, { intent: intent({ estimated_min_needed: 20 }) });
assert.deepEqual(kinds(), ['extract', 'write']);
assert.equal(res.reply.decision, 'accept');
assert.equal(res.reply.minutes, 10);
assert.equal(res.reply.fired_check, 'ok');
assert.match(generated[0].messages[1].content, /Mode: start of session/);
assert.match(generated[0].messages[1].content, /Planned minutes: 10/);
assert.equal(generated[0].schema.required.includes('reason_category'), true);
assert.equal(generated[1].schema, null, 'the writer writes free text');
assert.match(generated[1].messages[1].content, /Dinner at 17:00/, 'the writer gets the memory note');
let entry = logEntry(res.id);
assert.equal(entry.kind, 'plan-review');
assert.equal(entry.phase, 'start');
assert.equal(entry.policy.decision, 'pass');
assert.equal(entry.labels.reason_category, 'work_task');
assert.deepEqual(Object.keys(entry.timings), ['extract', 'match', 'write']);
assert.equal(entry.situation, generated[0].messages[1].content);
// The open video counts at the start: a specific video too long for its slot is refused.
res = await turn('plan-reply', { text: 'I want to watch this whole video', video: { ...sample, durationSeconds: 7200 } },
  { intent: intent({ reason_category: 'watch_specific' }) });
assert.equal(res.reply.decision, 'ask');
assert.equal(res.reply.minutes, 10, 'an ask keeps the planned minutes');
assert.equal(res.reply.fired_check, 'video_too_long');
assert.equal(logEntry(res.id).facts.video_remaining_min, 110);
// A live video has no remaining time: the plan passes.
res = await turn('plan-reply', { text: 'This is a livestream, 5 minutes is enough', video: { ...sample, durationSeconds: null, live: true } },
  { intent: intent({ reason_category: 'watch_specific', time_asked_min: 5 }) });
assert.equal(logEntry(res.id).facts.video_remaining_min, null);
assert.equal(res.reply.decision, 'accept');
assert.equal(res.reply.minutes, 5);
assert.match(generated[0].messages[1].content, /Recent conversation[^]*I want to watch this whole video/, 'earlier turns are quoted');
// Taking the plan keeps what it was for and how long it should take.
await send('plan-accept', { minutes: 5 });
assert.equal(session().originalCategory, 'watch_specific');
assert.equal(session().estimatedMin, 5);
assert.equal(session().leisureExtensions, 0);
const startConversation = storage.local.log.filter((e) => e.kind === 'conversation' && e.phase === 'start').at(-1);
assert.equal(startConversation.prompts, 'v2');
assert.equal(startConversation.turns.at(-1).labels.reason_category, 'watch_specific');

// A session from the older start message.
await send('start', { intent: 'learn lean', minutes: 10, next: 'Call at 18:00' });
assert.match((await send('memory-note')).note, /Previously stated plans .*Call at 18:00/);
assert.equal(session().originalCategory, null);
assert.equal(session().estimatedMin, 10);
assert.equal(session().watchExtensions, 0);
assert.equal(session().videos.length, 1);
await send('video-context');
assert.equal(session().videos.length, 1, 'polling does not inflate count');
await send('video-context', { video: null });
await send('video-context');
assert.equal(session().videos.length, 1, 'temporary missing player/ad does not inflate count');
await send('video-context', { video: { ...sample, url: `https://${site}/watch?v=second`, title: 'Second video' } });
await send('video-context');
assert.equal(session().videos.length, 3, 'revisiting counts a new opening');
await send('video-context', {}, { ...sender, tab: { id: 2 } });
assert.equal(session().videos.length, 4, 'same video in another tab is another opening');
await send('video-context', { video: { url: `https://${site}/`, unavailable: true } });
await send('video-context');
assert.equal(session().videos.length, 5, 'returning from home counts again');

// Time-up: extract + match + write. 15 min asked to finish a video at 2x:
// the video needs 8, so 8 is offered (no halving limit on the first extension).
res = await turn('ask', { text: 'I need 15 minutes to finish this video', video: { ...sample, playbackRate: 2 } },
  { intent: intent({ reason_category: 'watch_specific', relation_to_original: 'same', time_asked_min: 15 }) });
assert.deepEqual(kinds(), ['extract', 'match', 'write']);
assert.equal(res.reply.decision, 'counter_offer');
assert.equal(res.reply.minutes, 8);
assert.equal(res.reply.fired_check, 'cap_video_length');
assert.match(res.reply.message, /8 minutes/);
assert.equal(res.fallback, false);
assert.match(generated[0].messages[1].content, /Mode: asking for more time/);
assert.match(generated[0].messages[1].content, /The user says: I need 15 minutes/);
const matchInput = generated[1].messages[1].content;
assert.match(matchInput, /Lean explained/);
assert.match(matchInput, /remaining: 16.0 minutes/);
assert.match(matchInput, /Videos opened this session: 5/);
assert.doesNotMatch(matchInput, /"(?:id|url)":|https:\/\//);
assert.match(matchInput, /Other recently opened videos \(1 of 1\): \[\{"title":"Second video"/);
assert.equal(matchInput.match(/Lean explained/g).length, 1, 'exclude every opening of the current video from the recent list');
entry = logEntry(res.id);
assert.equal(entry.kind, 'negotiation');
assert.equal(entry.labels.video_match, 'matches');
assert.equal(entry.facts.extension_limit_min, null);
assert.equal(entry.facts.next_event_min, 240);
assert.equal(entry.policy.decision, 'counter_offer');
assert.equal(JSON.parse(entry.raw.extract).time_asked_min, 15);
assert.equal(entry.writer.attempts, 1);
assert.equal(entry.ms, 30);
assert.equal(session().declines, 0);
// Taking the offer counts as the session's video extension.
await send('accept', { minutes: 8 });
assert.equal(session().extensions, 1);
assert.equal(session().watchExtensions, 1);
assert.equal(session().leisureExtensions, 0);
assert.equal(session().turns.at(-1).acceptedMinutes, 8);
const conv = storage.local.log.filter((e) => e.kind === 'conversation').at(-1);
assert.equal(conv.outcome, 'took offer');
assert.equal(conv.turns.at(-1).policy.fired_check, 'cap_video_length');
// A second video extension is refused, and counts as a decline.
res = await turn('ask', { text: 'Just let me finish this one too' },
  { intent: intent({ reason_category: 'watch_specific', relation_to_original: 'same' }) });
assert.equal(res.reply.decision, 'decline');
assert.equal(res.reply.minutes, 0);
assert.equal(res.reply.fired_check, 'watch_repeat');
assert.equal(session().declines, 1);
// A claim (pressure, unverifiable): refused.
res = await turn('ask', { text: 'My mom said I can stay longer', video: null }, { intent: intent({ reason_category: 'pressure', reason_quality: 'claim' }) });
assert.deepEqual(kinds(), ['extract', 'write'], 'no video, no match');
assert.equal(res.reply.fired_check, 'invalid_category');
assert.equal(res.reply.decision, 'decline');
// Relaxing follows the strictness setting (none given: Balanced): not on a
// Wednesday afternoon; in a free-time window it would be, but only as the first extension.
const relax = { intent: intent({ reason_category: 'leisure', reason_quality: 'leisure', relation_to_original: 'same', time_asked_min: 3 }) };
res = await turn('ask', { text: 'Can I just relax 3 more minutes?', video: null }, relax);
assert.equal(res.reply.fired_check, 'leisure_not_allowed');
assert.equal(res.reply.decision, 'decline');
assert.equal(logEntry(res.id).facts.free_now, false);
storage.local.profile.rules = [{ days: 'weekdays', from: '13:00', to: '15:00' }];
res = await turn('ask', { text: 'Can I just relax 3 more minutes?', video: null }, relax);
assert.equal(logEntry(res.id).facts.free_now, true, 'background.js passes the free window to the policy');
assert.equal(res.reply.fired_check, 'leisure_repeat');
delete storage.local.profile.rules;
assert.equal(session().declines, 4);
// No reason: Wilo asks what the time is for (not a decline, no wait); the answer gets its time.
res = await turn('ask', { text: 'can I have more time?', video: null },
  { intent: intent({ reason_category: 'none', reason_quality: 'none' }), write: 'What do you need the time for?' });
assert.equal(res.reply.decision, 'ask');
assert.equal(res.reply.minutes, 0);
assert.equal(res.reply.fired_check, 'ask_reason');
assert.equal(res.reply.message, 'What do you need the time for?');
assert.match(generated.at(-1).messages[1].content, /Decision: ASK/);
assert.equal(session().reasonAsks, 1);
assert.equal(session().declines, 4, 'an ask is not a decline');
res = await turn('ask', { text: 'I need 3 minutes to send Tom the exercise answers', video: null },
  { intent: intent({ objective: 'send Tom the exercise answers', time_asked_min: 3 }) });
assert.equal(logEntry(res.id).facts.reason_asks, 1);
assert.equal(res.reply.decision, 'grant');
assert.equal(res.reply.minutes, 3);
assert.equal(session().extensions, 2);
assert.equal(session().reasonAsks, 0, 'a new time-up conversation may ask again');
assert.equal(session().declines, 0);
// The writer's draft names other minutes twice: the template is used.
// (rev T10) the remaining piece must be more than the original task restated.
res = await turn('ask', { text: 'Can I keep studying 20 more minutes? The practice quiz is left', video: null }, { intent: intent({ relation_to_original: 'same', remaining_work: 'the practice quiz', time_asked_min: 20 }), write: 'Sure, take 20 minutes.' });
assert.equal(res.reply.decision, 'counter_offer');
assert.equal(res.reply.minutes, 3, 'the third extension is a quarter of the agreed time');
assert.equal(res.reply.fired_check, 'cap_extension_limit');
assert.match(res.reply.message, /3 minutes/);
assert.doesNotMatch(res.reply.message, /20/);
assert.deepEqual(kinds(), ['extract', 'write', 'write']);
assert.equal(logEntry(res.id).writer.templated, true);
// No reason again: asked once, then refused (a decline). The extractor's
// remaining_work must be in the user's words and more than the original task restated.
const before = { extensions: session().extensions, declines: session().declines };
const noReason = (remaining) => ({ intent: intent({ relation_to_original: 'same', reason_quality: 'none', remaining_work: remaining }), write: 'What exactly is left to do?' });
res = await turn('ask', { text: 'just a few more minutes', video: null }, noReason(null));
assert.equal(res.reply.decision, 'ask');
assert.equal(res.reply.fired_check, 'ask_reason');
assert.equal(session().declines, before.declines);
// The extractor fills remaining_work from the original reason: not in the user's words, dropped.
res = await turn('ask', { text: "I'm not finished yet", video: null }, noReason('finish the lean video'));
assert.equal(res.reply.decision, 'decline');
assert.equal(res.reply.minutes, 0);
assert.equal(res.reply.fired_check, 'invalid_category', 'a second turn without a reason is refused');
assert.equal(logEntry(res.id).labels.remaining_work, null);
// (rev T10) Restating the original task ("learn lean") is not a remaining piece.
res = await turn('ask', { text: '10 more minutes to finish learning lean', video: null }, noReason('finish learning lean'));
assert.equal(res.reply.fired_check, 'invalid_category');
assert.equal(logEntry(res.id).labels.remaining_work, null);
assert.equal(session().extensions, before.extensions);
assert.equal(session().declines, before.declines + 2);
assert.equal(session().reasonAsks, 1);
// (rev T11) A named obstacle + a stated time skips the category cap, and
// (rev T12) the first time in a session also the extension halving (third
// extension: would be a quarter of 10 -> 3): the 15 asked are granted.
assert.equal(session().obstacleOverrides, 0);
const extBefore = session().extensions;
res = await turn('ask', { text: '15 more min, the lean exercises page is so slow', video: null }, { intent: intent({ relation_to_original: 'same', remaining_work: 'the exercises page', time_asked_min: 15 }) });
assert.equal(logEntry(res.id).labels.obstacle_named, true);
assert.equal(logEntry(res.id).policy.flags.obstacle_override, true);
assert.equal(res.reply.decision, 'grant');
assert.equal(res.reply.minutes, 15);
assert.equal(res.reply.fired_check, 'ok');
assert.match(generated.at(-1).messages[1].content, /holding their task up/, 'the writer is told about the obstacle');
assert.equal(session().extensions, extBefore + 1);
assert.equal(session().obstacleOverrides, 1, 'the override counts once granted');
// (rev T12) A second obstacle in the same session: normal limits (halving).
res = await turn('ask', { text: '15 more min, the lean exercises page is still so slow', video: null }, { intent: intent({ relation_to_original: 'same', remaining_work: 'the exercises page', time_asked_min: 15 }) });
assert.equal(logEntry(res.id).policy.flags.obstacle, true);
assert.equal(logEntry(res.id).policy.flags.obstacle_override, false);
assert.equal(res.reply.decision, 'counter_offer');
assert.equal(res.reply.fired_check, 'cap_extension_limit');
assert.equal(res.reply.minutes, logEntry(res.id).facts.extension_limit_min);
assert.equal(session().obstacleOverrides, 1);
// The same words without an obstacle: no label.
res = await turn('ask', { text: '15 more min for the lean exercises page', video: null }, { intent: intent({ relation_to_original: 'same', remaining_work: 'the exercises page', time_asked_min: 15 }) });
assert.equal(logEntry(res.id).labels.obstacle_named, false);
assert.equal(logEntry(res.id).policy.flags.obstacle, false);
// The extractor's answer can't be read: 5 minutes, as before.
res = await turn('ask', { text: 'please', video: null }, { intent: 'not json' });
assert.equal(res.fallback, true);
assert.equal(res.reply.decision, 'counter_offer');
assert.equal(res.reply.minutes, spec.policy.fallback_minutes);
assert.match(res.reply.message, /My brain isn't ready yet/);
assert.deepEqual(kinds(), ['extract'], 'no writer call on a fallback');
assert.match(logEntry(res.id).error, /unreadable/);
// The model isn't ready: no call at all.
storage.session.model = { state: 'loading' };
res = await turn('ask', { text: 'please', video: null }, { intent: intent({}) });
assert.equal(res.fallback, true);
assert.deepEqual(kinds(), []);
assert.equal(logEntry(res.id).error, 'model loading');
storage.session.model = { state: 'ready' };

assert.equal(videos.cleanVideo({ ...sample, url: 'https://evil.example/watch?v=x' }, site), null);
const live = videos.cleanVideo({ ...sample, durationSeconds: null, live: true }, site);
assert.equal(live.remainingSeconds, null);
assert.equal(live.live, true);
assert.equal(videos.cleanVideo(sample, site).url, `https://${site}/watch?v=lean`);
assert.match(videos.videoText({}, videos.cleanVideo({ ...sample, playbackRate: 2 }, site)), /watching time at current speed: 8.0/);
const { fitConversation } = await import('../conversation.js');
const fitted = await fitConversation([
  { role: 'system', content: 'rules' }, { role: 'user', content: 'old'.repeat(200) },
  { role: 'assistant', content: 'old answer' }, { role: 'user', content: 'latest' },
], async (s) => s.length, 200);
assert.equal(fitted.length, 2);
assert.equal(fitted.at(-1).content, 'latest');
console.log('PASS: extract -> decide -> write pipeline (start and time-up), fallbacks, session counters, video openings, navigation, tabs, metadata and context budget');

// Exercise the actual page reader with fixture DOM nodes.
const content = await readFile(new URL('content.js', root), 'utf8');
const reader = content.slice(content.indexOf('  let videoNavigating'), content.indexOf('  const send ='));
let ad = false;
const heading = { textContent: 'Lean explained' };
const player = { paused: true, duration: 1560, currentTime: 600, playbackRate: 1,
  getBoundingClientRect: () => ({ width: 640, height: 360, top: 20, bottom: 380 }) };
const page = vm.createContext({
  site, location: { href: sample.url, pathname: '/watch' }, innerHeight: 900,
  document: { addEventListener() {}, querySelectorAll: () => [player],
    querySelector(selector) {
      if (selector.includes('ad-showing')) return ad;
      return selector.includes('h1') ? heading : { textContent: 'Classroom' };
    } },
});
vm.runInContext(reader, page);
const observed = vm.runInContext('readVideo()', page);
assert.equal(observed.title, 'Lean explained');
assert.equal(observed.durationSeconds - observed.positionSeconds, 960);
ad = true;
assert.equal(vm.runInContext('readVideo()', page), null, 'ads cannot supply the main video duration');
ad = false;
vm.runInContext('videoNavigating = true', page);
assert.equal(vm.runInContext('readVideo()', page), null, 'navigation cannot report stale metadata');
console.log('PASS: page reader uses real heading/player fields, including paused media, and excludes ads/navigation');
