import { fitConversation } from "./conversation.js";
// Runs the model with wllama (llama.cpp compiled to WebAssembly).
// Offscreen pages can only use chrome.runtime, so the background script tells
// this page what to load and what to answer.

import { Wllama } from "./vendor/index.js";

let wllama = null;
let loading = null; // Promise while a model loads
let current = null; // { key, url } of the loaded model
let maxTokens = 128; // default reply length, from load; a request may ask for another
// Test only (settings.noSchema, check_extension.py --no-schema): answer
// without forcing the JSON format, to measure what forcing it costs. Replies
// then often can't be read, so Wilo falls back to its default answers.
let noSchema = false;

// --- Downloading the model ---------------------------------------------------
// wllama can download by itself, but in one long stream: on a slow or flaky
// connection (we measured 0.7 MB/s, ~30 minutes for 1.3 GB) one dropped
// connection loses everything. Instead we save the file in 32 MB parts in the
// browser's private storage (OPFS): a failed part is retried, and a download
// interrupted by closing Chrome resumes where it stopped.

const PART_BYTES = 32 * 1024 * 1024;
const MAX_FAILURES = 8; // in a row, without any new part saved

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const partName = (i) => `part-${String(i).padStart(4, "0")}`;

async function folderFor(url) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(url)));
  const id = [...hash.slice(0, 8)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const root = await navigator.storage.getDirectory();
  const models = await root.getDirectoryHandle("wilo-models", { create: true });
  // Keep only the model in use: others take 1-3 GB each.
  for await (const name of models.keys()) {
    if (name !== id) await models.removeEntry(name, { recursive: true }).catch(() => {});
  }
  return models.getDirectoryHandle(id, { create: true });
}

async function fileSize(dir, url, known) {
  if (known) return known;
  const cachedSize = await dir.getFileHandle("size").then((handle) => handle.getFile()).then((file) => file.text(), () => "");
  const bytes = Number(cachedSize);
  if (Number.isSafeInteger(bytes) && bytes > 0) return bytes;
  const head = await fetch(url, { method: "HEAD" });
  const size = Number(head.headers.get("content-length"));
  if (!head.ok || !Number.isSafeInteger(size) || size <= 0) throw new Error(`can't read the model's size (HTTP ${head.status})`);
  const writable = await (await dir.getFileHandle("size", { create: true })).createWritable();
  await writable.write(String(size));
  await writable.close();
  return size;
}

async function downloadModel(model, onProgress) {
  const dir = await folderFor(model.url);
  const total = await fileSize(dir, model.url, model.sizeBytes);
  const nParts = Math.ceil(total / PART_BYTES);
  const sizeOf = (i) => Math.min(PART_BYTES, total - i * PART_BYTES);

  const done = [];
  for (let i = 0; i < nParts; i++) {
    const file = await dir.getFileHandle(partName(i)).then((h) => h.getFile(), () => null);
    done.push(!!file && file.size === sizeOf(i));
  }
  const savedBytes = () => done.reduce((sum, d, i) => sum + (d ? sizeOf(i) : 0), 0);
  const needsDownload = done.includes(false);
  if (needsDownload) onProgress(savedBytes(), total);

  let failures = 0;
  while (done.includes(false)) {
    const first = done.indexOf(false);
    try {
      // Ask for everything from the first missing part. Servers that ignore
      // Range (status 200) send the whole file; parts we have are skipped.
      const res = await fetch(model.url, { headers: { Range: `bytes=${first * PART_BYTES}-` } });
      if (res.status !== 206 && res.status !== 200) throw new Error(`HTTP ${res.status}`);
      let part = res.status === 206 ? first : 0;
      let chunks = [];
      let filled = 0;
      let lastReport = 0;
      const reader = res.body.getReader();
      while (part < nParts) {
        const { value, done: ended } = await reader.read();
        if (ended) throw new Error("connection closed early");
        let offset = 0;
        while (offset < value.length && part < nParts) {
          const take = Math.min(value.length - offset, sizeOf(part) - filled);
          if (!done[part]) chunks.push(value.subarray(offset, offset + take));
          filled += take;
          offset += take;
          if (filled === sizeOf(part)) {
            if (!done[part]) {
              const writable = await (await dir.getFileHandle(partName(part), { create: true })).createWritable();
              await writable.write(new Blob(chunks));
              await writable.close();
              done[part] = true;
              failures = 0;
            }
            chunks = [];
            filled = 0;
            part++;
          }
        }
        if (Date.now() - lastReport > 250) {
          lastReport = Date.now();
          onProgress(savedBytes() + (done[part] ? 0 : filled), total);
        }
      }
      reader.cancel().catch(() => {});
    } catch (e) {
      if (++failures > MAX_FAILURES) throw new Error(`download failed: ${e.message || e}`);
      onProgress(savedBytes(), total, `connection problem, retrying (${failures}/${MAX_FAILURES})`);
      await sleep(Math.min(30000, 1000 * 2 ** failures));
    }
  }
  if (needsDownload) onProgress(total, total);
  const files = [];
  for (let i = 0; i < nParts; i++) files.push(await (await dir.getFileHandle(partName(i))).getFile());
  // One Blob made of the parts; Chrome reads it from disk as needed.
  return new Blob(files);
}

function status(fields) {
  console.log("[wilo]", JSON.stringify(fields));
  chrome.runtime.sendMessage({ from: "offscreen", type: "model-status", ...fields }).catch(() => {});
}

// Chrome's major version, e.g. "144". A GPU that failed is tried again after
// a Chrome update, since an update is often what fixes it.
function chromeVersion() {
  const brand = navigator.userAgentData && navigator.userAgentData.brands.find((b) => /chrom/i.test(b.brand));
  return brand ? brand.version : (navigator.userAgent.match(/Chrome\/(\d+)/) || [])[1] || "";
}

// Whether to try the GPU, and why not, the same on every system: Mac,
// Windows and Linux (Chrome offers WebGPU on more and more Linux computers).
// Chrome can expose WebGPU (navigator.gpu) and still refuse to hand out a
// GPU, e.g. after a graphics driver hiccup until Chrome restarts; wllama
// then fails without returning, so we check ourselves first. Where Chrome
// has no GPU to offer, asking makes it log "No available adapters" in the
// extension's error list: harmless. `failedOn`: the Chrome version on which
// loading on the GPU failed before, so we don't wait for it again.
async function gpuCheck(failedOn) {
  if (failedOn && failedOn === chromeVersion()) {
    return { gpu: false, note: "the GPU failed on this computer before; Wilo tries it again after a Chrome update" };
  }
  if (!navigator.gpu) return { gpu: false, note: "this Chrome doesn't support WebGPU" };
  try {
    const adapter = await withTimeout(navigator.gpu.requestAdapter({ powerPreference: "high-performance" }), 5000, "WebGPU adapter check timed out");
    if (adapter && !adapter.features.has("shader-f16")) {
      return { gpu: false, note: "Chrome's WebGPU adapter does not expose shader-f16" };
    }
    if (adapter) return { gpu: true, note: "" };
  } catch {}
  return { gpu: false, note: "Chrome offers no GPU on this computer right now" };
}

async function withTimeout(promise, ms, message) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

// The system prompts to warm up, as [kind, prompt] pairs. Each reply is made by
// one of three model calls (extract, match, write), each with its own fixed
// system prompt. Warmed in the order write, match, extract, so that extract,
// the first call of each turn, is the most recently used. The legacy single
// `system` string is warmed as before.
function warmList(systems, system) {
  if (systems) {
    const list = ["write", "match", "extract"].filter((k) => systems[k]).map((k) => [k, systems[k]]);
    if (list.length) return list;
  }
  return [["system", system || ""]];
}

// Load the model and process each system prompt once (warm-up), on the GPU
// when possible. Keep a failed engine isolated from the fallback worker.
//
// Keeping one cached prompt per call kind: wllama 3.13 runs llama.cpp's server
// with several "slots" (n_parallel). Each slot keeps the tokens of the last
// request it ran, and a new request goes to the idle slot whose cached tokens
// share the longest start with it (or, if none is similar, the least recently
// used one). wllama has no way to choose the slot or to save and restore the
// cache, but this routing is enough: after the warm-up the three system
// prompts sit in three different slots, and each later call of a kind reuses
// its own system prompt instead of re-reading it. With kv_unified all slots
// share the one n_ctx pool; when a long request needs the room, the server
// clears idle slots, which then just re-read their system prompt once.
async function startEngine(file, prompts, useGpu, reportStage) {
  const engine = new Wllama({ default: chrome.runtime.getURL("vendor/wllama.wasm") }, { suppressNativeLog: !useGpu });
  const deadline = performance.now() + 90000;
  const runStage = async (stage, run) => {
    reportStage(stage);
    const start = performance.now();
    const operation = run();
    if (useGpu) await withTimeout(operation, Math.max(0, deadline - start), `${stage} exceeded the 90 s GPU startup limit`);
    else await operation;
    return Math.round(performance.now() - start);
  };
  const backend = useGpu ? "GPU" : "CPU";
  try {
    const loadMs = await runStage(`Loading model on the ${backend}`, () => engine.loadModel([file], {
      n_ctx: 16384, // rules, bounded conversation history, and live playback facts
      reasoning: false, // Qwen and Gemma would otherwise "think" first: slower, and not what we trained
      // One slot per call kind (extract, match, write) plus a spare; see above.
      n_parallel: 4,
      kv_unified: true,
      // Limit the amount of prompt work in one WebGPU dispatch batch.
      ...(useGpu ? { n_batch: 128, n_ubatch: 128 } : { n_gpu_layers: 0 }),
    }));
    // Cache each system prompt before the first real request. Generate just
    // one token to verify inference and leave room for the live context.
    const warmMsByKind = {};
    let warmMs = 0;
    for (const [kind, system] of prompts) {
      const stage = prompts.length > 1 ? `Warming up the model on the ${backend} (${kind})` : `Warming up the model on the ${backend}`;
      warmMsByKind[kind] = await runStage(stage, () => engine.createChatCompletion({
        messages: [
          { role: "system", content: system },
          { role: "user", content: "Hi" },
        ],
        max_tokens: 1,
        temperature: 0,
      }));
      warmMs += warmMsByKind[kind];
    }
    return { engine, loadMs, warmMs, warmMsByKind };
  } catch (error) {
    await engine.exit().catch(() => {});
    throw error;
  }
}

// `systems`: {extract, match, write} system prompts, each warmed and kept
// cached; `system`: the older single prompt, used when `systems` is missing.
async function load({ model, system, systems, max_tokens, noSchema: skipSchema, gpuFailedOn }) {
  maxTokens = max_tokens || maxTokens;
  noSchema = !!skipSchema;
  if (current && current.url === model.url) return;
  if (loading) return loading;
  loading = (async () => {
    try {
      status({ state: "checking-cache", key: model.key });
      const file = await downloadModel(model, (loaded, total, note) =>
        status({ state: "downloading", key: model.key, loaded, total, note }),
      );
      status({ state: "warming", key: model.key, note: "loading model from disk" });
      let { gpu, note: gpuNote } = await gpuCheck(gpuFailedOn);
      let failedNow = false;
      const reportStage = (note) => status({ state: "warming", key: model.key, note });
      let started;
      const prompts = warmList(systems, system);
      if (wllama) await wllama.exit().catch(() => {});
      if (gpu) {
        try {
          started = await startEngine(file, prompts, true, reportStage);
        } catch (e) {
          gpu = false;
          failedNow = true;
          gpuNote = `the GPU failed (${(e && e.message) || e}); Wilo tries it again after a Chrome update`;
        }
      }
      if (!gpu) started = await startEngine(file, prompts, false, reportStage);
      wllama = started.engine;
      current = { key: model.key, url: model.url };
      status({
        state: "ready",
        key: model.key,
        loadMs: started.loadMs,
        warmMs: started.warmMs,
        warmMsByKind: started.warmMsByKind,
        multithread: wllama.isMultithread(),
        gpu,
        gpuNote,
        // For the background script to remember: skip the GPU next time on
        // this Chrome version, or forget an old failure once it works.
        ...(failedNow ? { gpuFailedOn: chromeVersion() } : gpu ? { gpuWorks: true } : {}),
      });
    } catch (e) {
      current = null;
      status({ state: "error", key: model.key, error: String((e && e.message) || e) });
      throw e;
    } finally {
      loading = null;
    }
  })();
  return loading;
}

// One model call. `kind` ("extract", "match" or "write") only labels the
// call: the slot routing above keeps each kind's system prompt cached.
// `schema`: the JSON format to force; null or missing for free text.
// `max_tokens` defaults to the load-time value, `temperature` to 0.3.
async function generate({ kind = null, messages, schema = null, max_tokens, temperature }) {
  if (loading) await loading;
  if (!current) throw new Error("model not loaded");
  const t0 = performance.now();
  const replyTokens = max_tokens || maxTokens;
  // The pinned wllama release has no public tokenizer API. One UTF-8 byte
  // per token is a conservative bound for these byte-fallback tokenizers.
  messages = await fitConversation(messages, async (text) => new TextEncoder().encode(text).length, 16384 - replyTokens - 1024);
  const res = await wllama.createChatCompletion({
    messages,
    max_tokens: replyTokens,
    // Low but not zero by default: Wilo's wording varies a little between
    // replies, while its decisions stay stable.
    temperature: typeof temperature === "number" ? temperature : 0.3,
    ...(schema && !noSchema ? { response_format: { type: "json_schema", json_schema: { name: "wilo_reply", schema, strict: true } } } : {}),
  });
  const raw = res.choices[0].message.content || "";
  const ms = Math.round(performance.now() - t0);
  return { raw, ms, timings: withFirstWord(res.timings, raw, ms, !schema), model: current.key, kind };
}

// When the user could start reading if the reply were shown as it's written:
// the total time minus the time spent writing from the start of the
// message's text onwards. An estimate: it assumes each character of the reply
// takes the same time to write. Free text (`plain`) is the message from its
// first character, so that is about the time spent reading the prompt.
function withFirstWord(timings, raw, ms, plain) {
  if (!timings) return null;
  if (plain) return { ...timings, first_word_ms: Math.max(0, Math.round(ms - (timings.predicted_ms || 0))) };
  const start = raw.search(/"message"\s*:\s*"/);
  if (start < 0 || !raw.length) return timings;
  const textStart = raw.indexOf('"', raw.indexOf(":", start)) + 1;
  const after = (raw.length - textStart) / raw.length;
  return { ...timings, first_word_ms: Math.round(ms - timings.predicted_ms * after) };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== "offscreen") return false;
  const job = msg.type === "load" ? load(msg) : msg.type === "generate" ? generate(msg) : null;
  if (!job) return false;
  job.then(
    (result) => sendResponse({ ok: true, ...(result || {}) }),
    (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }),
  );
  return true; // answer asynchronously
});

// Tell the background script this page is up; it replies with what to load.
chrome.runtime.sendMessage({ from: "offscreen", type: "hello" }).catch(() => {});
