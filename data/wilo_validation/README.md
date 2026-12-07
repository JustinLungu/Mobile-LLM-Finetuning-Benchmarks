# Wilo workbook validation

`human_cases.jsonl` combines the two human-filled workbooks. It contains the
40 shared scenarios once each, both independent ratings for those scenarios,
and 10 additional scenarios with one rating each. Workbook order defines
anonymous annotator IDs. The reference decision, minutes, answer and rationale
are stored as supplied, with blank minutes for declines represented as zero.
Disagreements are retained.

The four `reviewer_labels` fields were assigned from the scenario text for
diagnostic comparison. They should be reviewed by the team before becoming
ground truth. `derailment` describes an evidenced or requested change in task.
`content_relevance` uses explicit reports of already-watched content. The
workbooks contain no video metadata and proposals to watch a new video carry
no viewing label. Plan and request specificity are assessed separately.

This set has overlap with the repository's older training split. Keep it as a
replay and review dataset. For a held-out fine-tuning test, collect new
scenarios and exclude overlaps with every training source.

Decision agreement uses every scenario. Minute credit uses only comparisons
where both the model and the human grant or offer positive time. Credit halves
after a shortfall of 1.5 minutes or a surplus of 3 minutes. The model-to-human minute ratio reports the
direction and size of the difference. The report lists eligible case and
rating counts because those can differ by model.

## Run locally

From the repository root:

```bash
# Rebuild the checked-in normalized data from the same two workbooks if needed.
uv run eval/validate_wilo_workbooks.py import FIRST.xlsx SECOND.xlsx

# Snapshot the current extension prompt and produce blinded replay messages.
uv run eval/validate_wilo_workbooks.py prepare --out results/workbook_validation

# Run the three base GGUFs on the existing local CPU build.
uv run eval/validate_wilo_workbooks.py run --out results/workbook_validation

# For a pinned Vulkan build pass --vulkan-server /path/to/llama-server instead.
# --models can select registry entries explicitly.

uv run eval/validate_wilo_workbooks.py score --out results/workbook_validation \
  results/workbook_validation/qwen3.5-2b.jsonl \
  results/workbook_validation/llama3.2-3b.jsonl \
  results/workbook_validation/gemma4-e2b.jsonl \
  results/workbook_validation/luna.jsonl
```

To add a Luna comparison, use the messages in `replay.jsonl` and the schema
in `contract.json`. Replay each scenario independently. Save one UTF-8 JSONL
record per scenario with its `id` and the exact serialized model output under
`raw`. The evaluator rejects missing, duplicate, or unexpected cases.

To compare Variant 1 against the extension prompt, prepare a separate output
directory with `--rules spec/system_prompt_variants/variant1.txt`. Run and score
the same models there, then compare the scored runs:

```bash
uv run eval/validate_wilo_workbooks.py compare \
  --baseline results/workbook_validation --out results/workbook_validation_variant1
```

The comparison includes a minute score restricted to rating pairs that were
eligible under both prompts for each model.

## Wilo v2 (code decides, the model extracts and writes)

`prepare` and `run` above expect the single-prompt extension (`systemPrompt`
in `wilo.js`). For Wilo v2, `eval/replay_wilo_v2.mjs` runs the extension's own
`background.js` pipeline (extract → policy → write) with a fake Chrome and a
real model behind llama-server. Each case: the plan is reviewed, then accepted
with the agreed minutes; the extension count is set; the clock moves by the
used minutes; then the user asks for more time. `eval/score_wilo_v2.py` grades
the replies with the scorer above. v2 has no diagnostic labels, so the report's
judgment diagnostics section does not apply.

```bash
# llama.cpp (needs cmake) and the base GGUFs
eval/build_llama_cpp.sh
uv run --with pyyaml --with huggingface_hub python models/download.py llama3.2-3b qwen3.5-2b gemma4-e2b

# One server per model, thinking off
third_party/llama.cpp/build-cpu/bin/llama-server -m models/llama3.2-3b/Llama-3.2-3B-Instruct-Q4_K_M.gguf \
  --host 127.0.0.1 --port 18431 -c 16384 -ngl 99 --jinja --reasoning off

node --experimental-vm-modules eval/replay_wilo_v2.mjs data/wilo_validation/human_cases.jsonl \
  http://127.0.0.1:18431 results/v2/llama3.2-3b.jsonl

uv run --with openpyxl python eval/score_wilo_v2.py results/v2/scored results/v2/llama3.2-3b.jsonl
```

The replay files also keep the extractor labels, the fired policy check and
the raw model outputs of each case.
