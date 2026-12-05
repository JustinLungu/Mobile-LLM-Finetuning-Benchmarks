import { fitConversation } from "./conversation.js";
import { modelCache } from "./model-cache.js";
// Runs the model with wllama (llama.cpp compiled to WebAssembly).
// Offscreen pages can only use chrome.runtime, so the background script tells
// this page what to load and what to answer.

import { Wllama } from "./vendor/index.js";

const chrome = globalThis.browser ?? globalThis.chrome;

const engineId = location.hash.slice(1);
let wllama = null;
let loading = null; // Promise while a model loads
let current = null; // { key, url } of the loaded model
let maxTokens = 128;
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

async function fileSize(dir, url, known) {
  if (known) return known;
  const cachedSize = await (await dir.get("size"))?.text();
  const bytes = Number(cachedSize);
  if (Number.isSafeInteger(bytes) && bytes > 0) return bytes;
  const head = await fetch(url, { method: "HEAD" });
  const size = Number(head.headers.get("content-length"));
  if (!head.ok || !Number.isSafeInteger(size) || size <= 0) throw new Error(`can't read the model's size (HTTP ${head.status})`);
  await dir.put("size", new Blob([String(size)]));
  return size;
}

async function downloadModel(model, onProgress) {
  const dir = await modelCache(model.url);
  try {
    return await downloadParts(dir, model, onProgress);
  } finally {
    dir.close();
  }
}

async function downloadParts(dir, model, onProgress) {
  const total = await fileSize(dir, model.url, model.sizeBytes);
  const nParts = Math.ceil(total / PART_BYTES);
  const sizeOf = (i) => Math.min(PART_BYTES, total - i * PART_BYTES);

  const done = [];
  for (let i = 0; i < nParts; i++) {
    const file = await dir.get(partName(i));
    done.push(!!file && file.size === sizeOf(i));
  }
  const savedBytes = () => done.reduce((sum, d, i) => sum + (d ? sizeOf(i) : 0), 0);
  const needsDownload = done.includes(false);
  if (needsDownload) onProgress(savedBytes(), total);

  let failures = 0;
  while (done.includes(false)) {
    const first = done.indexOf(false);
    let reader;
    try {
      // Ask for everything from the first missing part. Servers that ignore
      // Range (status 200) send the whole file; parts we have are skipped.
      const res = await fetch(model.url, { headers: { Range: `bytes=${first * PART_BYTES}-` } });
      if (res.status !== 206 && res.status !== 200) throw new Error(`HTTP ${res.status}`);
      let part = res.status === 206 ? first : 0;
      let chunks = [];
      let filled = 0;
      let lastReport = 0;
      reader = res.body.getReader();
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
              await dir.put(partName(part), new Blob(chunks));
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
    } catch (e) {
      if (e.name === "QuotaExceededError") throw new Error("Browser storage is full or Wilo reached its storage quota");
      if (++failures > MAX_FAILURES) throw new Error(`download failed: ${e.message || e}`);
      onProgress(savedBytes(), total, `connection problem, retrying (${failures}/${MAX_FAILURES})`);
      await sleep(Math.min(30000, 1000 * 2 ** failures));
    } finally {
      reader?.cancel().catch(() => {});
    }
  }
  if (needsDownload) onProgress(total, total);
  const files = [];
  for (let i = 0; i < nParts; i++) files.push(await dir.get(partName(i)));
  // One Blob backed by the saved parts.
  return new Blob(files);
}

function status(fields) {
  console.log("[wilo]", JSON.stringify(fields));
  const progress = document.getElementById("model-progress");
  if (progress && engineId) {
    const { state, loaded, total, note, error } = fields;
    progress.textContent = state === "downloading" && total
      ? `Downloading model · ${Math.round(loaded / total * 100)}%`
      : error || note || (state === "ready" ? "Wilo is ready." : "Starting the model…");
  }
  chrome.runtime.sendMessage({ from: "offscreen", type: "model-status", engineId, ...fields }).catch(() => {});
}

// Chrome's major version, e.g. "144". A GPU that failed is tried again after
// a browser update, since an update is often what fixes it.
function browserVersion() {
  const brand = navigator.userAgentData && navigator.userAgentData.brands.find((b) => /chrom/i.test(b.brand));
  return brand ? brand.version : navigator.userAgent.match(/(?:Chrome|Firefox|Version)\/[\d.]+/)?.[0] || "";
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
  if (failedOn && failedOn === browserVersion()) {
    return { gpu: false, note: "the GPU failed on this computer before; Wilo tries it again after a browser update" };
  }
  if (!navigator.gpu) return { gpu: false, note: "this browser doesn't support WebGPU" };
  try {
    const adapter = await withTimeout(navigator.gpu.requestAdapter({ powerPreference: "high-performance" }), 5000, "WebGPU adapter check timed out");
    if (adapter && !adapter.features.has("shader-f16")) {
      return { gpu: false, note: "The browser’s WebGPU adapter does not expose shader-f16" };
    }
    if (adapter) return { gpu: true, note: "" };
  } catch {}
  return { gpu: false, note: "The browser offers no GPU on this computer right now" };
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

// Load the model and process Wilo's rules once (warm-up), on the GPU when
// possible. Keep a failed engine isolated from the fallback worker.
async function startEngine(file, adapter, system, useGpu, reportStage) {
  let workerFailure;
  const workerFailed = new Promise((resolve) => { workerFailure = resolve; });
  const logger = Object.create(console);
  logger.error = (...args) => {
    console.error(...args);
    if (args[0] instanceof Event && args[0].type === "error") {
      workerFailure(new Error(args[0].message || "The browser could not start Wilo's model worker"));
    }
  };
  const engine = new Wllama({ default: chrome.runtime.getURL("vendor/wllama.wasm") }, {
    suppressNativeLog: !useGpu, logger,
  });
  if (engineId) {
    engine.setCompat({
      worker: chrome.runtime.getURL("vendor/compat/wllama.js"),
      wasm: chrome.runtime.getURL("vendor/compat/wllama.wasm"),
    }, "firefox_safari");
  }
  const deadline = performance.now() + 90000;
  const runStage = async (stage, run) => {
    reportStage(stage);
    const start = performance.now();
    const operation = Promise.race([run(), workerFailed.then((error) => { throw error; })]);
    if (useGpu) await withTimeout(operation, Math.max(0, deadline - start), `${stage} exceeded the 90 s GPU startup limit`);
    else if (engineId) await withTimeout(operation, 120000, `${stage} timed out`);
    else await operation;
    return Math.round(performance.now() - start);
  };
  const backend = useGpu ? "GPU" : "CPU";
  try {
    const loadMs = await runStage(`Loading model on the ${backend}`, () => engine.loadModel([file], {
      n_ctx: 16384, // rules, bounded conversation history, and live playback facts
      ...(adapter ? {
        wiloAdapterBlob: adapter,
        lora_adapters: [{ path: "/models/wilo-adapter.gguf", scale: 1 }],
      } : {}),
      reasoning: false, // Qwen and Gemma would otherwise "think" first: slower, and not what we trained
      // Limit the amount of prompt work in one WebGPU dispatch batch.
      ...(useGpu ? { n_batch: 128, n_ubatch: 128 } : { n_gpu_layers: 0 }),
    }));
    // Verify inference with one token. Cache the full prompt on faster
    // backends. Omitting it from CPU warm-up keeps single-threaded startup short.
    const warmSystem = !useGpu && !engine.isMultithread() ? "You are Wilo." : system;
    const warmMs = await runStage(`Warming up the model on the ${backend}`, () => engine.createChatCompletion({
      messages: [
        { role: "system", content: warmSystem },
        { role: "user", content: "Hi" },
      ],
      max_tokens: 1,
      temperature: 0,
    }));
    return { engine, loadMs, warmMs };
  } catch (error) {
    await engine.exit().catch(() => {});
    throw error;
  }
}

async function load({ model, system, max_tokens, noSchema: skipSchema, gpuFailedOn }) {
  maxTokens = max_tokens || maxTokens;
  noSchema = !!skipSchema;
  if (current?.url === model.url && current.key === model.key) return;
  if (loading) return loading;
  loading = (async () => {
    try {
      status({ state: "checking-cache", key: model.key });
      let adapter;
      if (model.adapter) {
        const response = await fetch(chrome.runtime.getURL(model.adapter));
        if (!response.ok) throw new Error(`Could not load Wilo’s adapter (HTTP ${response.status})`);
        adapter = await response.blob();
      }
      const file = await downloadModel(model, (loaded, total, note) =>
        status({ state: "downloading", key: model.key, loaded, total, note }),
      );
      status({ state: "warming", key: model.key, note: "loading model from disk" });
      let { gpu, note: gpuNote } = await gpuCheck(gpuFailedOn);
      let failedNow = false;
      const reportStage = (note) => status({ state: "warming", key: model.key, note });
      let started;
      if (wllama) await wllama.exit().catch(() => {});
      if (gpu) {
        try {
          started = await startEngine(file, adapter, system, true, reportStage);
        } catch (e) {
          gpu = false;
          failedNow = true;
          gpuNote = `the GPU failed (${(e && e.message) || e}); Wilo tries it again after a browser update`;
        }
      }
      if (!gpu) started = await startEngine(file, adapter, system, false, reportStage);
      wllama = started.engine;
      current = { key: model.key, url: model.url };
      status({
        state: "ready",
        key: model.key,
        loadMs: started.loadMs,
        warmMs: started.warmMs,
        multithread: wllama.isMultithread(),
        gpu,
        gpuNote,
        // For the background script to remember: skip the GPU next time on
        // this Chrome version, or forget an old failure once it works.
        ...(failedNow ? { gpuFailedOn: browserVersion() } : gpu ? { gpuWorks: true } : {}),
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

async function generate({ messages, schema }) {
  if (loading) await loading;
  if (!current) throw new Error("model not loaded");
  const t0 = performance.now();
  // The pinned wllama release has no public tokenizer API. One UTF-8 byte
  // per token is a conservative bound for these byte-fallback tokenizers.
  messages = await fitConversation(messages, async (text) => new TextEncoder().encode(text).length, 16384 - maxTokens - 1024);
  const res = await wllama.createChatCompletion({
    messages,
    max_tokens: maxTokens,
    // Low but not zero: Wilo's wording varies a little between replies, while
    // its decisions stay stable.
    temperature: 0.3,
    ...(noSchema ? {} : { response_format: { type: "json_schema", json_schema: { name: "wilo_reply", schema, strict: true } } }),
  });
  const raw = res.choices[0].message.content || "";
  const ms = Math.round(performance.now() - t0);
  return { raw, ms, timings: withFirstWord(res.timings, raw, ms), model: current.key };
}

// When the user could start reading if the reply were shown as it's written:
// the total time minus the time spent writing from the start of the
// message's text onwards. An estimate: it assumes each character of the reply
// takes the same time to write.
function withFirstWord(timings, raw, ms) {
  if (!timings) return null;
  const start = raw.search(/"message"\s*:\s*"/);
  if (start < 0 || !raw.length) return timings;
  const textStart = raw.indexOf('"', raw.indexOf(":", start)) + 1;
  const after = (raw.length - textStart) / raw.length;
  return { ...timings, first_word_ms: Math.round(ms - timings.predicted_ms * after) };
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg.target !== "offscreen" || (msg.engineId || "") !== engineId) return false;
  if (msg.type === "ping") {
    sendResponse(true);
    return false;
  }
  const job = msg.type === "load" ? load(msg) : msg.type === "generate" ? generate(msg) : null;
  if (!job) return false;
  job.then(
    (result) => sendResponse({ ok: true, ...(result || {}) }),
    (e) => sendResponse({ ok: false, error: String((e && e.message) || e) }),
  );
  return true; // answer asynchronously
});

// Tell the background script this page is up; it replies with what to load.
chrome.runtime.sendMessage({ from: "offscreen", type: "hello", engineId }).catch(() => {});
