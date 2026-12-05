# data

Synthetic dataset generator (user profiles → sessions → extension requests) and the held-out, team-labelled test set.

Generated output goes to `data/generated/` (git-ignored). Only the generator and the small labelled set are committed.

## Wilo synthetic extension requests

Rebuild the 500-case batch and local reviewer with
`node --experimental-vm-modules data/wilo_synthetic/build.mjs` from the repo root.
The batch has 20 individually drafted cases and 480 examples generated from 48
Terra-authored topics. Each topic varies the observations, user request, and
decision across a group of 10 related cases. Keep those groups together if
splitting the data. The training recipe uses all 500 and validates against the
separate human workbook replay.

The generated study JSON uses the extension's start, negotiation and conversation
entries. The JSONL contains one chat training record per conversation. Its
assistant target includes the original reply and four independent diagnostic
labels. The HTML review links to both files and displays the evidence for each
label.

## Wilo multi-turn training batch

Run `node --experimental-vm-modules data/wilo_multiturn/build.mjs` from the repo
root. It writes 1,000 examples, an extension-style study export, and a local
conversation viewer under `data/generated/wilo-multiturn-1000/`.

Each JSONL row has two to six exchanges from a synthetic session. The earlier
messages use the extension’s history renderer, including the compact history
record for longer sessions. The final assistant message is the supervised
target and carries the four independent diagnostic labels. The study export
also includes the earlier labels and decisions. Some sessions span an accepted
extension and a later time-up, with separate conversation logs for each.

This is a separate training batch from the 500-example batch. It reuses 48
topic seeds and adds 52. Keep topic families together if constructing validation
splits, and keep the human workbook evaluation separate.
