# Wilo Chrome extension

The Wilo prototype: a Chrome extension that asks what you're opening Instagram (or YouTube, TikTok, X, Reddit, Facebook) for and for how long. When time is up, you can ask Wilo for more. Wilo's replies come from a small language model that runs **on your computer, inside Chrome**, not on a server. Conversations stay on the computer. The final app will be fully local; this test version adds one exception, the **Send my conversations** button, which uploads the tester's conversations to the team, only when clicked.

## For testers: install Wilo

You get a file called `wilo-extension.zip`. Use **Google Chrome** (Edge and Brave should work too; Safari and Firefox don't), with 8 GB of RAM or more and good Wi-Fi for the first start.

1. Unzip it. You get a folder `wilo-extension`. Keep it somewhere permanent (e.g. Documents): Chrome loads Wilo from this folder every time.
2. In Chrome, open `chrome://extensions`.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and pick the `wilo-extension` folder.
5. Click the puzzle icon in the toolbar and pin **Wilo**. Click it: the first time, Wilo downloads its model (2 GB). This takes a few minutes. If you close Chrome, it continues where it stopped. Wait for **✅ Wilo is ready**.
6. Open instagram.com (or YouTube, TikTok, X, Reddit, Facebook) and use it as usual.

**What happens:**
- **When you open one of these sites,** Wilo asks what you're there for and for how long, then takes a quick look at your plan: it may say OK, suggest less time, or ask you something. The first time, it offers 5 quick questions to get to know you; you can skip them.
- **When your time is up,** you can ask Wilo for more. Tell it why, as you would tell a friend. It may say yes, offer less, ask what the time is for, or say no. You can always explain more, or click **I'm done**.
- **Now and then,** Wilo asks one optional question on the start screen, to get to know you better.
- **Free time:** under **Set up free time** on the start screen, choose times when you can scroll freely, without Wilo asking anything.

**Please:**
- Use it normally for a few days, on the sites you actually use.
- Rate Wilo's replies with 👍 or 👎. That tells us which answers to teach it.
- Expect Wilo to take 5–25 seconds to answer, depending on your computer. It's thinking on your computer, not in the cloud.

**Sending us your results:** your conversations are saved on your computer as you go; nothing leaves it until you send them. **Comments are welcome:** anytime, click the Wilo icon → **For the study**, write anything you'd like to tell us (a bug, what you liked or didn't) and click **Add comment**. Add as many as you like; each is saved with its date and can't be edited afterwards (just add another one). Text you typed but didn't add yet is added when you click Send. At the end of the study (or whenever you want, or we ask), click the Wilo icon → **For the study** → **Send my conversations to the Wilo team**. They go straight to the team's private SWITCHdrive folder; there's nothing else to do. If sending fails, Wilo saves a file to your Downloads folder instead: please email it to us. What's sent: what you told Wilo and what it answered, your ratings, your comments, your answers to its questions and free-time settings, and when you used which site, for how long and how you left it (closed the tab or window, went to another site, or quit Chrome; never which site you went to), plus Wilo's version, which model answered and how long it took, with a random study ID instead of your name. The export also includes observed video metadata, such as titles, channels, URLs, playback timing and video-opening history. Wilo reads this locally from visible players and collects no video footage, audio, comments or page descriptions. To read the data first, click **Save a copy on this computer**. **Delete my conversations** deletes them from your computer, including what you said in a conversation still open (the session itself goes on); to have what you already sent deleted, email us with your study ID (shown under the Send button).

**What Wilo can access** (shown in Chrome as its permissions): the six sites above, to show its screen and read visible-player metadata; Hugging Face, to download its model; and `drive.switch.ch`, used only when you click Send. It stores your conversations, settings and its model inside Chrome on your computer.

**Updating to a new version:** first send your conversations (see above), to be safe. Then unzip the new file and replace the contents of your existing `wilo-extension` folder with the new `wilo-extension` folder's contents, keeping the folder in the same place. In `chrome://extensions`, click the reload icon on the Wilo card. Your conversations and the downloaded model are kept.

**If something goes wrong:** open `chrome://extensions`, click the reload icon on the Wilo card, and tell us what happened (a screenshot helps).

## For the team: build and test

```bash
uv run apps/extension/setup.py          # downloads wllama, writes generated/config.js
uv run apps/extension/setup.py --zip    # also makes dist/wilo-extension.zip for testers
node --experimental-vm-modules apps/extension/dev/check_context.mjs  # metadata and conversation regressions; no model needed
node apps/extension/dev/check_annotations.mjs  # time-up policy vs the 50 annotated situations; fails below 0.75 pooled; no model needed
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

`setup.py` takes Wilo's prompts and policy limits from `spec/wilo_prompt.json` and the model links from `models/registry.yaml`, so the extension uses the same model files as the benchmarks. (The old single-prompt `rules` in that file are kept for the training data; the extension no longer reads them.) To load your working copy, use **Load unpacked** on `apps/extension/` itself. After editing files, click the reload icon on `chrome://extensions`.

The check needs the GGUF files from `models/download.py`. It serves them locally, opens Instagram, goes through the start screen, jumps to time-up, asks Wilo for more time, and prints the reply and the log entry. Options: `--model llama3.2-3b`, `--say "come on"` (repeat `--say` for a conversation), `--intent`, `--next`, `--dark`, `--flaky-mb 200` (the test server drops the download every 200 MB, to check resuming) and `--from-hf` (download from Hugging Face like testers).

To try another model or model file (e.g. our fine-tuned one): Wilo icon → **Advanced**, then pick a model or paste a link to a `.gguf` file, then click **Use this model**.

## How it works

| File | Role |
|---|---|
| `content.js` | The overlay on the watched sites: the start screen and the time-up chat. Pauses videos while it's shown |
| `background.js` | One session per site (intent, minutes, extensions), runs each turn (extract → decide → write), applies the decision, keeps the log |
| `offscreen.js` | A hidden page that downloads the model (in 32 MB parts, resumable) and runs it with [wllama](https://github.com/ngxson/wllama) (llama.cpp compiled to WebAssembly) |
| `extract.js` | Model calls 1 and 2: reads what the user wants (category, objective, minutes asked, at time-up how good the reason is) and whether the open video fits it, as JSON |
| `policy.js` | Code decides: pass, counter-offer, reject or (at time-up) ask, and the minutes, from the extracted labels and the facts. At the start: caps per category. At time-up: how good the reason is, the strictness setting, next event, bedtime, late night, extension limits, video length |
| `writer.js` | Model call 3: writes the message for the decision; code checks it (no other minutes, no contradiction), retries once, else uses a template |
| `wilo.js` | The watched sites, the clock text and the model list |
| `memory.js` | What Wilo knows about the user: onboarding answers, check-in questions and patterns learned from sessions, written as the memory note |
| `popup.*` | Model status, settings, the log, comments for the team |

- **Wilo reviews every plan before the session starts:** after Start, it accepts the plan (✅), offers less time (🤝) or asks something (❓, e.g. for "idk"). The user can answer, take the offer, or click "I'm done". It never gives more than asked. This conversation becomes the start of the session's history.
- **Code decides, the model reads and writes.** Each turn runs up to three calls of the same model, each with its own static system prompt (kept warm): the extractor turns the user's text, the original reason and the last four exchanges (quoted) into labels; at time-up with a video open, the video matcher says whether the video fits the objective; then `policy.js` decides and the writer phrases the message. The extractor and matcher answers are forced to a JSON schema. The prompts and the policy limits are in `spec/wilo_prompt.json` (`extractor`, `video_matcher`, `writer`, `policy`). If the model isn't ready or its reading can't be used, Wilo gives 5 minutes at time-up and accepts the plan at the start.
- **Video context:** each chat request reads playback facts from its own tab. YouTube watch pages and Shorts provide title and channel when their DOM exposes them; other sites provide visible-player timing and title attributes when available. Unknown fields stay unknown. Sessions count observed video openings across tabs (revisits count again, same-tab reloads do not) and keep their metadata. The prompt includes the current video and the six latest openings, with the total count. Ads and temporarily missing players do not reset video identity. The model can read this metadata; it cannot see the video contents.
- **Time-up rules** (`policy.js`, on the extractor's `reason_quality`): a specific reason (finish a named piece of work, a new bounded task, an obstacle, a train ride) gets its time. No reason: Wilo asks once what the time is for; a second turn without one is refused. Claims, pressure and begging are refused. Honest leisure follows the onboarding strictness answer: Strict never, Gentle as the first extension, Balanced (or skipped) on Friday and Saturday or inside a free-time window; never as a second extension. A video that doesn't fit the objective is refused, and only one extension per session is for finishing a video.
- **Minutes at time-up:** what the user asked, else the rest of the named video, else (specific reasons) the time they say is left, else 5. At most 30 (except a named video), and from the second extension half the agreed time (5–30), halving again each time, at least 2; a named obstacle can skip this halving once per session. Never past the next event or bedtime; leisure late at night gets at most 15. A specific video gets all its remaining time or nothing.
- **Each reply shows its decision** (✅ +10 min / 🤝 Offer: 5 min / ❓ Wilo asks / ✋ No extra time) and 👍/👎 buttons.
- **When a time-up conversation ends,** it's saved whole in the log with its outcome (granted, took offer, done, left) and the minutes given. These are ready-made fine-tuning examples.
- **Grant:** the session is extended.
- **Counter-offer:** the user can take it or explain more.
- **Ask:** the user answers in the reply box right away, with no wait; it doesn't count as a decline.
- **Decline:** the user can close the tab or ask again. Asking again is immediate after the first decline, then there's a wait that grows with each further decline (10 s, 20 s, …). There is no way around a "no": the only ways out are a real reason or "I'm done".
- **When a session ends:** after no tab of that site has been open for 2 minutes. The leave itself is logged at once (see *Leaving and coming back* above).

**What Wilo knows about the user** is written by Wilo itself, in the same layout as the training data's memory note (Schedule / Preferences / Typical sessions / Patterns). It comes from three sources:
- **Onboarding:** the first time, 5 optional questions (bedtime, how strict, what to help with, what they value, anything planned for later today). Users tap an answer or type their own. The strictness answer decides when Wilo gives more time just to relax (see *Time-up rules*).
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

Wilo uses the GPU (WebGPU) when Chrome offers one, which is much faster, the same way on Mac, Windows and Linux (Chrome offers WebGPU on more and more Linux computers: Intel Gen12+ graphics, and recent NVIDIA drivers on Wayland). It tries the GPU for up to 90 s and switches to the CPU if that fails. A failure is remembered, so the next starts go straight to the CPU, until Chrome is updated. The popup shows where Wilo runs and why. To try the GPU again before an update, run `chrome.storage.local.remove("gpuFailedOn").then(() => wilo.restartModel())` in the service worker console. Where Chrome has no GPU to offer, `chrome://extensions` may list a harmless "No available adapters" warning.
