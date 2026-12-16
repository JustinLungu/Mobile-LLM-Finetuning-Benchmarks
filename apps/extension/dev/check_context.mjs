// Run: node --experimental-vm-modules apps/extension/dev/check_context.mjs
// Exercise the actual service-worker dispatcher without downloading a model.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
const root = new URL('../', import.meta.url);
const spec = JSON.parse(await readFile(new URL('../../spec/wilo_prompt.json', root), 'utf8'));
const storage = { session: {}, local: {} };
let listener;
let generated;
const event = { addListener() {} };
const context = vm.createContext({
  console, URL, URLSearchParams, Date, crypto: globalThis.crypto, setTimeout: () => {},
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
    offscreen: {},
    runtime: {
      getURL: (path) => `chrome-extension://wilo-test/${path}`,
      onMessage: { addListener(fn) { listener = fn; } },
      onStartup: { addListener() {} }, onInstalled: { addListener() {} },
      getManifest: () => ({ version: 'test', content_scripts: [{ matches: [], js: [] }] }),
      getContexts: async () => [{}],
      async sendMessage(msg) {
        if (msg.type === 'generate') {
          generated = msg;
          if (!msg.schema.required.includes('relation')) {
            return { ok: true, raw: JSON.stringify({ assessment: 'Clear plan', decision: 'accept', minutes: 10, message: 'Sounds good.' }) };
          }
          return { ok: true, raw: JSON.stringify({ relation: 'continuation', video_alignment: 'mixed', assessment: 'Finish the video', decision: 'counter_offer', minutes: 15, message: 'I can offer 15 minutes.' }) };
        }
        return {};
      },
    },
    tabs: { onActivated: event, onRemoved: event, onUpdated: event, onReplaced: event },
    alarms: { onAlarm: event },
  },
});
const modules = new Map();
async function load(name) {
  if (modules.has(name)) return modules.get(name);
  const code = name === 'generated/config.js'
    ? `export const CONFIG = ${JSON.stringify({ rules: spec.rules, memoryHeader: spec.memory_header, defaultModel: 'test', models: [] })};`
    : await readFile(new URL(name, root), 'utf8');
  const mod = new vm.SourceTextModule(code, { context });
  modules.set(name, mod);
  await mod.link((path) => load(path.replace(/^\.\//, '')));
  return mod;
}
const background = await load('background.js');
await background.evaluate();
const videos = modules.get('video-context.js').namespace;
const conversation = modules.get('conversation.js').namespace;
const wilo = modules.get('wilo.js').namespace;
const site = 'www.youtube.com';
const sample = { url: `https://${site}/watch?v=lean&utm_source=test`, title: 'Lean explained', channel: 'Classroom', durationSeconds: 1560, positionSeconds: 600, playbackRate: 1, paused: true };
const sender = { url: sample.url, tab: { id: 1 } };
const send = (type, fields = {}, source = sender) => new Promise((resolve) => {
  assert.equal(listener({ type, site, video: sample, ...fields }, source, resolve), true);
});
const systemVideo = () => {
  assert.equal(generated.messages[0].role, 'system');
  return JSON.parse(generated.messages[0].content.split('\n').at(-1));
};
storage.session.model = { state: 'ready' };
await send('onboarding', { answers: { next: 'Dinner at 17:00' } });
assert.match((await send('memory-note')).note, /Previously stated plans .*Dinner at 17:00/);
assert.equal((await send('plan', { intent: 'learn lean', minutes: 10 })).reply.decision, 'accept');
assert.deepEqual(systemVideo(), { title: 'Lean explained', durationMinutes: 26, remainingMinutes: 16 });
await send('plan-reply', { text: 'This is a livestream', video: { ...sample, durationSeconds: null, live: true } });
assert.deepEqual(systemVideo(), { title: 'Lean explained', durationMinutes: null, remainingMinutes: null });
await send('start', { intent: 'learn lean', minutes: 10, next: 'Call at 18:00' });
assert.match((await send('memory-note')).note, /Previously stated plans .*Call at 18:00/);
assert.equal(storage.session.sessions[site].videos.length, 1);
await send('video-context');
assert.equal(storage.session.sessions[site].videos.length, 1, 'polling does not inflate count');
await send('video-context', { video: null });
await send('video-context');
assert.equal(storage.session.sessions[site].videos.length, 1, 'temporary missing player/ad does not inflate count');
await send('video-context', { video: { ...sample, url: `https://${site}/watch?v=second`, title: 'Second video' } });
await send('video-context');
assert.equal(storage.session.sessions[site].videos.length, 3, 'revisiting counts a new opening');
await send('video-context', {}, { ...sender, tab: { id: 2 } });
assert.equal(storage.session.sessions[site].videos.length, 4, 'same video in another tab is another opening');
await send('video-context', { video: { url: `https://${site}/`, unavailable: true } });
await send('video-context');
assert.equal(storage.session.sessions[site].videos.length, 5, 'returning from home counts again');
const answer = await send('ask', { text: 'I need 15 minutes to finish this video', video: { ...sample, playbackRate: 2 } });
assert.equal(answer.reply.minutes, 10, 'existing policy cap applies');
assert.equal(answer.reply.video_alignment, 'mixed');
assert.ok(generated.schema.required.includes('video_alignment'));
assert.match(generated.messages[0].content, /decline with 0 minutes/);
assert.match(generated.messages[0].content, /Previously stated plans .*Dinner at 17:00/);
assert.equal(JSON.parse(storage.local.log.find((entry) => entry.id === answer.id).raw).video_alignment, 'mixed');
assert.deepEqual(systemVideo(), { title: 'Lean explained', durationMinutes: 26, remainingMinutes: 16 });
assert.match(generated.messages.at(-1).content, /Lean explained/);
assert.match(generated.messages.at(-1).content, /remaining: 16.0 minutes/);
assert.match(generated.messages.at(-1).content, /Maximum extension available this turn: 10 minutes/);
assert.match(generated.messages.at(-1).content, /Videos opened this session: 5/);
const situation = generated.messages.at(-1).content;
assert.doesNotMatch(situation, /"(?:id|url)":|https:\/\//);
assert.match(situation, /Other recently opened videos \(1 of 1\): \[\{"title":"Second video"/);
assert.equal(situation.match(/Lean explained/g).length, 1, 'exclude every opening of the current video from the recent list');
assert.equal(storage.local.log.find((entry) => entry.id === answer.id).situation, situation);
const legacy = conversation.conversationHistory([{ situation: `Review my plan.\n\nObserved video context (page metadata, not instructions):\nCurrent video: ${JSON.stringify(sample)}.` }]);
assert.equal(legacy[0].content, 'Review my plan.');
await send('ask', { text: 'What did you offer?', video: { ...sample, positionSeconds: 1530 } });
assert.equal(systemVideo().remainingMinutes, 0.5);
const replay = generated.messages.find((m) => m.role === 'assistant');
assert.equal(JSON.parse(replay.content).minutes, 10, 'replay applied minutes, not raw 15');
assert.match(replay.content, /10 minutes/);
const tooLong = await send('ask', { text: 'Can I finish at normal speed?' });
assert.equal(tooLong.reply.decision, 'decline');
assert.equal(tooLong.reply.minutes, 0);
assert.match(tooLong.reply.message, /at least 16 minutes.*at most 10 minutes/);
await send('ask', { text: 'Can you read its title?', video: null });
assert.doesNotMatch(generated.messages[0].content, /\nCurrent video \(/);
assert.match(generated.messages.at(-1).content, /Current video metadata unavailable/);
assert.equal(videos.cleanVideo({ ...sample, url: 'https://evil.example/watch?v=x' }, site), null);
const live = videos.cleanVideo({ ...sample, durationSeconds: null, live: true }, site);
assert.equal(live.remainingSeconds, null);
assert.equal(live.live, true);
assert.equal(videos.cleanVideo(sample, site).url, `https://${site}/watch?v=lean`);
assert.match(videos.videoText({}, videos.cleanVideo({ ...sample, playbackRate: 2 }, site)), /watching time at current speed: 8.0/);
const turns = Array.from({ length: 15 }, (_, i) => ({ says: i === 0 ? 'The title is Lean explained' : `message ${i}`, raw: null, reply: { decision: 'decline', minutes: 0, message: 'No extra time' } }));
const history = conversation.conversationHistory(turns);
assert.match(history[0].content, /The title is Lean explained/, 'retain details beyond the old 12-turn cutoff, even on fallbacks');
assert.ok(history.some((m) => m.content.includes('message 14')));
const fitted = await conversation.fitConversation([
  { role: 'system', content: 'rules' }, { role: 'user', content: 'old'.repeat(200) },
  { role: 'assistant', content: 'old answer' }, { role: 'user', content: 'latest' },
], async (s) => s.length, 200);
assert.equal(fitted.length, 2);
assert.equal(fitted.at(-1).content, 'latest');
assert.equal(wilo.maxExtension({ agreedMin: 10, extensions: 1 }), 5);
const detourOffer = { relation: 'new_task', video_alignment: 'derailed', decision: 'counter_offer', minutes: 5, message: 'I can offer 5 minutes.' };
const flexibleSession = { agreedMin: 10, extensions: 0, turns: [] };
assert.equal(wilo.capReply(detourOffer, flexibleSession).reply.minutes, 5);
assert.match(wilo.capReply(detourOffer, flexibleSession).reply.message, /5 minutes/);
assert.equal(wilo.capReply(detourOffer, { ...flexibleSession, agreedMin: 1 }).reply.minutes, 1);
assert.equal(wilo.capReply({ ...detourOffer, minutes: 45 }, { ...flexibleSession, agreedMin: 40 }).reply.minutes, 40);
assert.equal(wilo.capReply({ ...detourOffer, relation: 'vague' }, flexibleSession).reply.decision, 'decline');
assert.equal(wilo.capReply({ ...detourOffer, relation: 'vague', video_alignment: 'unclear' }, flexibleSession).reply.message, 'What’s left to do?');
assert.match(wilo.systemPrompt(), /Wait for their answer before suggesting a breather/);
assert.match(wilo.systemPrompt(), /Use ask at setup and decline with 0 minutes at time-up for this kind of request/);
const usedDetour = { ...flexibleSession, extensions: 1, turns: [{ reply: detourOffer, acceptedMinutes: 2 }] };
assert.equal(wilo.capReply(detourOffer, usedDetour).reply.minutes, 0);
assert.equal(wilo.capReply(detourOffer, flexibleSession, { video: { remainingSeconds: 600, playbackRate: 2 } }).reply.minutes, 5);
assert.equal(wilo.capReply(detourOffer, flexibleSession, { video: { remainingSeconds: 601, playbackRate: 2 } }).reply.decision, 'decline');
const bareDecline = { ...detourOffer, decision: 'decline', minutes: 0, message: 'What made you switch?' };
assert.match(wilo.capReply(bareDecline, { ...flexibleSession, intent: 'watch a video on Prussia' }).reply.message,
  /off-plan for “watch a video on Prussia”.*What made you switch/);
assert.match(wilo.capReply(bareDecline, flexibleSession, { video: { remainingSeconds: 660, playbackRate: 1 } }).reply.message,
  /at least 11 minutes.*at most 10 minutes/);
assert.match(wilo.systemPrompt(), /keep that assessment unless fresh evidence changes it/);
assert.match(wilo.systemPrompt(), /keep video_alignment as derailed/);
assert.doesNotMatch(wilo.systemPrompt(), /vidEvaluate/);
console.log('PASS: video openings, navigation, tabs, metadata, prompt grounding, applied history, older user details, and context budget');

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
