# Wilo browser extension

The Wilo prototype: a browser extension that asks what you're opening Instagram (or YouTube, TikTok, X, Reddit, Facebook, LinkedIn) for and for how long. When time is up, you can ask Wilo for more. Wilo's replies come from a small language model that runs **on your computer, inside your browser**, not on a server. Conversations stay on the computer. The final app will be fully local; this test version adds one exception, the **Send my conversations** button, which uploads the tester's conversations to the team, only when clicked.

## Install Wilo on Windows or macOS

Use a desktop browser with 8 GB of RAM or more and a stable connection for the first download. On Windows, right-click the ZIP and choose **Extract All**. On macOS, double-click it in Finder. Keep the extracted folder somewhere permanent. Each ZIP includes **Wilo tester guide.html** with pictures.

| Browser | ZIP | Install |
|---|---|---|
| Chrome | [`wilo-extension.zip`](https://github.com/JustinLungu/Mobile-LLM-Finetuning-Benchmarks/releases/latest/download/wilo-extension.zip) | Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked**, and select the inner `wilo-extension` folder containing `manifest.json`. |
| Brave | [`wilo-brave.zip`](https://github.com/JustinLungu/Mobile-LLM-Finetuning-Benchmarks/releases/latest/download/wilo-brave.zip) | Open `brave://extensions`, turn on **Developer mode**, click **Load unpacked**, and select the folder containing `manifest.json`. |
| Vivaldi | [`wilo-extension.zip`](https://github.com/JustinLungu/Mobile-LLM-Finetuning-Benchmarks/releases/latest/download/wilo-extension.zip) | Open `vivaldi://extensions`, turn on **Developer mode**, click **Load unpacked**, and select the inner `wilo-extension` folder. [Vivaldi help](https://help.vivaldi.com/desktop/appearance-customization/extensions/) |
| Opera | [`wilo-extension.zip`](https://github.com/JustinLungu/Mobile-LLM-Finetuning-Benchmarks/releases/latest/download/wilo-extension.zip) | Open `opera://extensions`, turn on **Developer mode**, click **Load Unpacked Extension**, and select the inner `wilo-extension` folder. [Opera help](https://help.opera.com/en/extensions/testing/) |
| Firefox 140 or newer | [`wilo-firefox.zip`](https://github.com/JustinLungu/Mobile-LLM-Finetuning-Benchmarks/releases/latest/download/wilo-firefox.zip) | Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on**, and select the extracted `manifest.json` file. Repeat after each Firefox restart. [Firefox’s temporary add-on instructions](https://firefox-source-docs.mozilla.org/devtools-user/about_colon_debugging/) |
| Safari 26 or newer on macOS | [`wilo-safari.zip`](https://github.com/JustinLungu/Mobile-LLM-Finetuning-Benchmarks/releases/latest/download/wilo-safari.zip) | In **Safari → Settings → Advanced**, enable **Show features for web developers**. Under **Developer**, click **Add Temporary Extension**, respond to Safari’s prompt, and select the extracted folder containing `manifest.json`. Enable Wilo in **Settings → Extensions** if needed. Add it again after quitting Safari or after 24 hours. [Apple’s temporary extension instructions](https://developer.apple.com/documentation/safariservices/running-your-safari-web-extension) |

Open Wilo from your browser’s toolbar or Extensions menu.

**Firefox and Safari setup step. Click the purple Open Wilo’s model tab button and leave the tab open while testing.**

The default model takes about 2 GB to download and can resume from saved progress. Wait for **✅ Wilo is ready**, then open a supported site and grant Wilo access if the browser prompts.

**What happens:**
- **When you open one of these sites,** Wilo asks what you're there for and for how long, then takes a quick look at your plan: it may say OK, suggest less time, or ask you something. The first time, it offers 4 quick questions to get to know you; you can skip them.
- **When your time is up,** you can ask Wilo for more. Tell it why, as you would tell a friend. It may say yes, offer less, or say no. You can always explain more, or click **I'm done**.
- **Now and then,** Wilo asks one optional question on the start screen, to get to know you better.
- **Free time:** under **Set up free time** on the start screen, choose times when you can scroll freely, without Wilo asking anything.

**Please:**
- Use it normally for a few days, on the sites you actually use.
- Rate Wilo's replies with 👍 or 👎. That tells us which answers to teach it.
- Expect Wilo to take 5–25 seconds to answer, depending on your computer. It's thinking on your computer, not in the cloud.

**Sending us your results:** your conversations are saved on your computer as you go; nothing leaves it until you send them. **Comments are welcome:** anytime, click the Wilo icon → **For the study**, write anything you'd like to tell us (a bug, what you liked or didn't) and click **Add comment**. Add as many as you like; each is saved with its date and can't be edited afterwards (just add another one). Text you typed but didn't add yet is added when you click Send. At the end of the study (or whenever you want, or we ask), click the Wilo icon → **For the study** → **Send my conversations to the Wilo team**. They go straight to the team's private SWITCHdrive folder; there's nothing else to do. If sending fails, Wilo saves a file to your Downloads folder instead: please email it to us. What's sent: what you told Wilo and what it answered, your ratings, your comments, your answers to its questions and free-time settings, and when you used which site, for how long and how you left it (closed the tab or window, went to another site, or quit Chrome; never which site you went to), plus Wilo's version, which model answered and how long it took, with a random study ID instead of your name. The export also includes observed video metadata, such as titles, channels, URLs, playback timing and video-opening history. Wilo reads this locally from visible players and collects no video footage, audio, comments or page descriptions. To read the data first, click **Save a copy on this computer**. **Delete my conversations** deletes them from your computer, including what you said in a conversation still open (the session itself goes on); to have what you already sent deleted, email us with your study ID (shown under the Send button).

**What Wilo can access** (shown in your browser’s extension permissions): the seven sites above, to show its screen and read visible-player metadata; Hugging Face, to download its model; and `drive.switch.ch`, used only when you click Send. It stores your conversations, settings and its model in your browser on your computer.

**Updating to a new version.** Save a copy of your conversations under **For the study** first. Extract the new ZIP for your browser, replace the files in your existing Wilo folder, then reload Wilo using the steps below.

### Troubleshooting

- **The browser can’t find the manifest.** Extract the ZIP first. Select the `manifest.json` file in Firefox or the folder containing it in the other browsers.
- **Wilo is missing or a site shows no Wilo screen.** Find Wilo on your browser’s extensions page and use **Reload** if available. Repeat the Firefox or Safari installation steps if the temporary installation disappeared. In those browsers, click **Open Wilo’s model tab** again. Refresh the site and check Wilo’s site access.
- **The download stalls or reports a storage error.** Check your connection and free disk space. Wilo retries automatically. If the error persists, reload the extension to resume, and reopen the model tab in Firefox or Safari if it closed.
- **Wilo says “Almost ready”.** The model is loading after the download. Give larger models up to four minutes for GPU startup and leave the model tab open if your browser uses one.
- **Wilo says “on the CPU”.** The popup shows why Wilo switched to the CPU. Testing can continue, with slower replies. If you expected GPU use, update your browser and graphics driver. In Chrome, Brave, Vivaldi, or Opera, check that graphics acceleration is enabled in Settings and restart. In Firefox or Safari, load Wilo again after restarting. [Chrome’s WebGPU troubleshooting](https://developer.chrome.com/docs/web-platform/webgpu/troubleshooting-tips)

If the issue persists, send the study team the browser name and version, the model name, and the exact popup error or a screenshot.

## Build for Chrome, Brave, Firefox, and Safari

With uv installed, run this from the `Mobile-LLM-Finetuning-Benchmarks` repository root. The same command works in Windows PowerShell.

```text
uv run apps/extension/setup.py --browser all --zip
```

- **Chrome on Windows.** Unzip `apps/extension/dist/wilo-extension.zip`, open `chrome://extensions`, turn on **Developer mode**, and use **Load unpacked** on the extracted `wilo-extension` folder.
- **Brave on Windows.** Open `brave://extensions`, turn on **Developer mode**, and use **Load unpacked** on `apps/extension/dist/wilo-brave`. If you received `wilo-brave.zip`, extract it first and select the folder containing `manifest.json`.
- **Firefox 140 or newer.** Open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `apps/extension/dist/wilo-firefox/manifest.json`. Allow access to the watched sites if Firefox prompts. A temporary add-on needs to be loaded again after a browser restart.
- **Safari 26 or newer on macOS.** Enable features for web developers in Safari settings. In **Safari → Settings → Developer → Add Temporary Extension**, select `apps/extension/dist/wilo-safari` or its ZIP. Allow Wilo to run on the sites you want it to watch. To package a macOS host app for distribution, run `xcrun safari-web-extension-packager apps/extension/dist/wilo-safari` on a Mac with Xcode. Older Xcode versions call the tool `safari-web-extension-converter`.

Firefox and Safari use a regular **Wilo’s local model** tab for on-device inference. Open it using **Open Wilo’s model tab** in the popup and leave it open while testing. The browser can use the GPU when it exposes a suitable WebGPU adapter, with CPU inference as a fallback. The model cache uses IndexedDB on Safari and browser-private files on Firefox and Chrome.

The browser ZIPs are for local testing. Firefox distribution requires add-on signing. On Safari versions without the temporary installer, use Apple’s Safari Web Extension packager from Xcode. Safari runtime validation requires access to a Mac. These builds target desktop browsers.

## For the team: build and test

```bash
uv run apps/extension/setup.py          # downloads wllama, writes generated/config.js
uv run apps/extension/setup.py --zip    # also makes dist/wilo-extension.zip for testers
node --experimental-vm-modules apps/extension/dev/check_context.mjs  # metadata and conversation regressions; no model needed
uv run apps/extension/dev/check_extension.py   # end-to-end check in headless Chrome
uv run apps/extension/dev/check_open_tabs.py   # Wilo in tabs open before an install or update
uv run apps/extension/dev/check_memory.py      # what Wilo learns, and its check-in questions
uv run apps/extension/dev/check_between_sessions.py  # welcome back after a session, free-time rules
uv run apps/extension/dev/check_leave.py       # logging when the user leaves a site (2-3 min)
```

**Extension ID.** `manifest.json` has a fixed `key`, so Wilo's ID is always `oogfgemnlcnibaheccinddobcfpbjgcg`, wherever the folder is. Its stored data (conversations, the cached model) belongs to that ID, so a tester who moves the folder or loads a new copy keeps everything. Don't change or remove the key. The matching private key isn't needed (it's only for packing a .crx) and wasn't kept.

**Receiving testers' conversations (SWITCHdrive).** The **Send** button uploads `wilo-<study id>-<time>.json` to an upload-only SWITCHdrive share. The share link is committed in `apps/extension/upload-link.txt`, and `setup.py` builds it into the extension. To use another share, replace the link there; if the file is missing, the button saves a file instead. The share must be **File drop (upload only)** with **no password**: the link is public (it's in this public repository and inside the extension), but with upload-only anyone can only add files, never read them. Each send holds the whole log, so the newest file per study ID is complete. The file is `{ "studyId", "version", "log": [...] }`; every log entry has `at`, `version` and `kind`. Testers' comments are entries with `kind: "comment"` and their `text`.

**Leaving and coming back.** When the user leaves a watched site on their own, Wilo logs right away `{ kind: "leave", site, app, how, stage, leftAt }`:
- `how`: `closed-tab`, `closed-window`, `navigated-away` (another site in the same tab; which one isn't recorded), `browser-closed` (quit Chrome, also from the start screen; written at the next start, with `approx: true` and `leftAt` = last time Wilo saw the site) or `unknown` (the site's tabs were closed while the extension was being updated or reloaded; also `approx: true`). A tab still showing the site after an update is not a leave, even if Chrome discarded it to save memory or it doesn't answer. Rarely, quitting Chrome right after a leave was logged gives a second, `browser-closed` leave for it at the next start (a duplicate is kept rather than risk a missing leave).
- `stage`: `start-screen` (no session or plan yet), `plan-review` (Wilo's review of the plan under way; adds `intent`, `plannedMin`, `planTurns`), `session` or `time-up` (add `intent`, `agreedMin`, `usedMin`, `minutesOver` at `time-up`, `inConversation`, `free`, `fastForwarded`).

Clicking **I'm done** is not a leave. Coming back within 2 minutes logs `{ kind: "return", site, app, awayS }` and the session continues. The return counts as soon as a tab shows the site again, also when the Back button restores the page from the browser's cache. Otherwise the session ends: an open time-up conversation or plan review is saved with `outcome: "left"`, and `session-end` has `reason: "left"`, `endedAt` = the time of leaving and `how` (as in `leave`; `unknown` if no leave was seen, `null` for `done`). A reply from Wilo that arrives after its plan or session ended (or after the session got more time, which closes its time-up conversation, e.g. an offer taken in another tab) is dropped, grant included, so it never lands in a newer one: its `negotiation` or `plan-review` entry is still logged, with `discarded: true`. One that arrives after **Delete my conversations** is dropped and not logged.

`setup.py` takes Wilo's rules from `spec/wilo_prompt.json` and the model links from `models/registry.yaml`, so the extension uses the same prompt and model files as the benchmarks and the training data. To load your working copy, use **Load unpacked** on `apps/extension/` itself. After editing files, click the reload icon on `chrome://extensions`.

The check needs the GGUF files from `models/download.py`. It serves them locally, opens Instagram, goes through the start screen, jumps to time-up, asks Wilo for more time, and prints the reply and the log entry. Options: `--model llama3.2-3b`, `--say "come on"` (repeat `--say` for a conversation), `--intent`, `--next`, `--dark`, `--flaky-mb 200` (the test server drops the download every 200 MB, to check resuming) and `--from-hf` (download from Hugging Face like testers).

To change models, open the Wilo popup → **Advanced**, pick a model or enter a custom GGUF URL, and click **Use this model**. If the package contains the trained adapters, the picker includes **Wilo fine-tuned** versions of Llama 3.2 3B, Qwen 3.5 2B, and Qwen 3.5 4B. Wilo applies the selected adapter on-device and reuses the corresponding base model download. Reloading keeps the selection in your browser storage.

## How it works

| File | Role |
|---|---|
| `content.js` | The overlay on the watched sites: the start screen and the time-up chat. Pauses videos while it's shown |
| `background.js` | One session per site (intent, minutes, extensions), builds Wilo's prompt, applies its decision, keeps the log |
| `offscreen.js` | A hidden page that downloads the model (in 32 MB parts, resumable) and runs it with [wllama](https://github.com/ngxson/wllama) (llama.cpp compiled to WebAssembly) |
| `wilo.js` | Wilo's prompt and reply format, identical to the training data |
| `memory.js` | What Wilo knows about the user: onboarding answers, check-in questions and patterns learned from sessions, written as the memory note |
| `popup.*` | Model status, settings, the log, comments for the team |

- **Wilo reviews every plan before the session starts:** after Start, it accepts the plan (✅), offers less time (🤝) or asks something (❓, e.g. for "idk"). The user can answer, take the offer, or click "I'm done". It never gives more than asked. This conversation becomes the start of the session's history.
- **Wilo receives compact conversation history**: the four latest exchanges plus an older conversation record bounded to 5,000 characters. It replays the replies actually shown (including capped minutes and fallbacks), rather than the model's unapplied JSON. Older details can still be omitted in very long conversations; the prompt labels this explicitly. The model uses an 16,384-token context window, with a conservative UTF-8 byte budget that removes older exchanges in pairs if needed. Each new user turn includes the current situation and the extension limit. Wilo's instructions are in `spec/wilo_prompt.json`, and its JSON reply is forced to the schema, so it can't be malformed.
- **Video context:** each chat request reads playback facts from its own tab. YouTube watch pages and Shorts provide title and channel when their DOM exposes them; other sites provide visible-player timing and title attributes when available. Unknown fields stay unknown. Sessions count observed video openings across tabs (revisits count again, same-tab reloads do not) and keep their metadata. The prompt includes the current video and the six latest openings, with the total count. Ads and temporarily missing players do not reset video identity. The model can read this metadata; it cannot see the video contents.
- **Time limits:** the existing extension cap still applies (first extension: agreed time, bounded to 5–30 minutes; later extensions halve the limit, with a 2-minute minimum). Wilo now sees that cap before replying and is instructed to explain when an offer is too short to finish a video.
- **Each reply shows its decision** (✅ +10 min / 🤝 Offer: 5 min / ✋ No extra time) and 👍/👎 buttons.
- **When a time-up conversation ends,** it's saved whole in the log with its outcome (granted, took offer, done, left) and the minutes given. These are ready-made fine-tuning examples.
- **Grant:** the session is extended.
- **Counter-offer:** the user can take it or explain more.
- **Decline:** the user can close the tab or ask again. Asking again is immediate after the first decline, then there's a wait that grows with each further decline (10 s, 20 s, …). There is no way around a "no": the only ways out are a real reason or "I'm done".
- **When a session ends:** after no tab of that site has been open for 2 minutes. The leave itself is logged at once (see *Leaving and coming back* above).

**What Wilo knows about the user** is written by Wilo itself, in the same layout as the training data's memory note (Schedule / Preferences / Typical sessions / Patterns). It comes from three sources:
- **Onboarding:** the first time, 4 optional questions (bedtime, how strict, what to help with, what they enjoy besides social media). Users tap an answer or type their own.
- **Check-in questions:** at most one a day, at the top of the start screen ("Let's get to know each other a bit"), each asked once and always skippable, with "Don't ask me questions" to stop them. Wilo asks when it notices something:
  - a usual time ("is that free time?")
  - an unusual time
  - a "next event" that keeps coming up ("is it a regular thing?")
  - being past bedtime
  - sessions that keep running long

  Otherwise about once a week it asks an open question about the week. Typed answers are kept in the user's own words.
- **Recently:** the last sessions of the past 3 hours (when they ended, what was planned, what came next, Wilo's last answer). Coming back soon after, the start screen says *"Welcome back. You left Instagram 1 min ago and said "Sleep" was next."*
- **Their rules:** free-time windows, set on the start screen ("Set up free time") or in the popup ("Your rules"), e.g. weekdays 17:00–19:00, with an optional "Anything Wilo should know about this time?" kept in the user's words. In a window there's no start screen, only a small note ("Free time until 19:00, enjoy! 📚 A few pages of your book would be nice too.", using the hobby from the onboarding). A session runs until the window ends, then the normal time-up.
- **Learned:** typical session length per app (median of at least 3 finished sessions), how often the user asks for more, and overruns, especially late at night.

You can read the note in the popup under **Advanced**.

**Models:** all four load. The model is saved in 32 MB parts and handed to wllama as pieces on disk, so the browser's 2 GB limit on a single file doesn't apply. The table shows the same conversation ("come on", then "please", then "pleeease, just a bit more") with the base models, on a laptop CPU with no GPU:

| Model | Download | Decisions | Reply time (CPU) |
|---|---|---|---|
| Qwen 3.5 2B | 1.28 GB | granted 10 min to "come on" ✗ | ~21 s |
| Llama 3.2 3B | 2.02 GB | offered 2 min, then 1 min, then declined ✓ | 12–15 s |
| Gemma 4 E2B | 3.11 GB | declined, declined ✓ | 17–29 s |
| Qwen 3.5 4B | 2.74 GB | offered 3, then 2, then 1 min; clearest messages, but never said no | 24–54 s |

Each model, including packaged LoRA variants, tries WebGPU at startup when the browser offers a hardware adapter with `shader-f16`. wllama can split work between the GPU and CPU when the model exceeds the GPU's memory. Wilo reports GPU use after the runtime confirms that it placed model weights on WebGPU and completes warm-up. GPU startup has a 90-second limit, with up to four minutes for model files of 2 GiB or larger. If WebGPU is unavailable or startup fails, Wilo uses the CPU and shows the reason in the popup. Switching models or restarting the extension gives WebGPU another try. For benchmark comparisons, check the popup after every model change to confirm which backend ran.
