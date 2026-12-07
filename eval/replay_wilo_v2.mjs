// Replay the workbook validation cases through the Wilo v2 extension pipeline
// (extract -> policy -> write) with a real model behind llama-server.
// Usage: node --experimental-vm-modules eval/replay_wilo_v2.mjs CASES.jsonl SERVER_URL OUT.jsonl
// Each case: plan (Wilo reviews it) -> plan-accept with the agreed minutes ->
// `extensions` set on the session -> clock moved by `used` minutes -> ask.
import { readFile, writeFile, appendFile } from 'node:fs/promises';
import vm from 'node:vm';

const [casesPath, serverUrl, outPath] = process.argv.slice(2);
const root = new URL('../apps/extension/', import.meta.url);
const spec = JSON.parse(await readFile(new URL('../spec/wilo_prompt.json', import.meta.url), 'utf8'));
const cases = (await readFile(casesPath, 'utf8')).split('\n').filter(Boolean).map((l) => JSON.parse(l));

let storage;
let NOW = 0;
class FixedDate extends Date {
  constructor(...args) { if (args.length) super(...args); else super(NOW); }
  static now() { return NOW; }
}
let calls = [];
async function llm(msg) {
  const body = {
    messages: msg.messages,
    max_tokens: msg.max_tokens || spec.max_tokens,
    temperature: typeof msg.temperature === 'number' ? msg.temperature : 0.3,
    seed: 42,
    ...(msg.schema ? { response_format: { type: 'json_schema', json_schema: { name: 'wilo_reply', schema: msg.schema, strict: true } } } : {}),
  };
  const res = await fetch(`${serverUrl}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) return { ok: false, error: `HTTP ${res.status}: ${await res.text()}` };
  const json = await res.json();
  const raw = json.choices[0].message.content || '';
  calls.push({ kind: msg.kind, raw });
  return { ok: true, raw, ms: 0, timings: null, model: 'llama-server', kind: msg.kind };
}

let listener;
const event = { addListener() {} };
const context = vm.createContext({
  console, URL, URLSearchParams, Date: FixedDate, crypto: globalThis.crypto, setTimeout: () => {},
  TextEncoder, structuredClone,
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
      getManifest: () => ({ version: 'validation', content_scripts: [{ matches: [], js: [] }] }),
      getContexts: async () => [{}],
      async sendMessage(msg) { return msg.type === 'generate' ? llm(msg) : {}; },
    },
    tabs: { onActivated: event, onRemoved: event, onUpdated: event, onReplaced: event, query: async () => [] },
    alarms: { onAlarm: event, create() {}, clear: async () => {} },
  },
});
const modules = new Map();
async function load(name) {
  if (modules.has(name)) return modules.get(name);
  const config = {
    maxTokens: spec.max_tokens, policy: spec.policy, defaultModel: 'validation', models: [],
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
storage = { session: {}, local: {} };
await (await load('background.js')).evaluate();

const SITE = { Instagram: 'www.instagram.com', YouTube: 'www.youtube.com', TikTok: 'www.tiktok.com', Reddit: 'www.reddit.com', X: 'x.com', Facebook: 'www.facebook.com' };
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
// 2026-11-29 is a Sunday.
function clockAt(dayText) {
  const [day, hm] = dayText.split(' ');
  const [h, m] = hm.split(':').map(Number);
  return new Date(2026, 10, 29 + DAYS.indexOf(day), h, m).getTime();
}

await writeFile(outPath, '');
for (const c of cases) {
  const f = c.facts;
  const site = SITE[f.app];
  storage = { session: { model: { state: 'ready' } }, local: {} };
  const send = (type, fields = {}) => new Promise((resolve) => {
    listener({ type, site, video: null, ...fields }, { url: `https://${site}/`, tab: { id: 1 } }, resolve);
  });
  const askAt = clockAt(f.day);
  NOW = askAt - f.used * 60000;
  calls = [];
  const plan = await send('plan', { intent: f.intent, minutes: f.agreed, next: f.next_event });
  const planCalls = calls;
  await send('plan-accept', { minutes: f.agreed });
  storage.session.sessions[site].extensions = f.extensions;
  NOW = askAt;
  calls = [];
  const res = await send('ask', { text: f.user_says, video: null });
  const entry = storage.local.log.filter((e) => e.kind === 'negotiation').at(-1);
  const reply = res.reply || {};
  const out = {
    id: c.id,
    raw: JSON.stringify({ decision: reply.decision, minutes: reply.minutes, message: reply.message }),
    error: res.error || null, fallback: res.fallback ?? null,
    fired_check: reply.fired_check, category: reply.category,
    labels: entry?.labels ?? null, facts: entry?.facts ?? null,
    plan_review: plan.reply ? { decision: plan.reply.decision, minutes: plan.reply.minutes, fired_check: plan.reply.fired_check } : plan,
    original_category: storage.session.sessions[site].originalCategory,
    calls: { plan: planCalls, ask: calls },
  };
  await appendFile(outPath, JSON.stringify(out) + '\n');
  console.log(`${c.id}: ${reply.decision} ${reply.minutes} (${reply.fired_check})${res.error ? ' ERROR ' + res.error : ''}`);
}
