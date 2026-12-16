# finetune

LoRA fine-tuning configs and scripts, one config per candidate model. Runs on a GPU (local, EPFL cluster or Colab).

## Wilo QLoRA experiment

The runner uses the original checkpoint pinned in the registry or imports the
registered local GGUF. It trains on the 500 synthetic extension requests with
assistant-only loss, rank-8 attention adapters, and one epoch by default. The run writes the adapter, raw
before and after workbook replies, the existing evaluator's report, and
`constrained/comparison.md` with paired changes. Replay uses greedy decoding
with thinking disabled and the workbook JSON schema enforced by LM Format Enforcer. Both sides use the same base and decoding settings. Original
checkpoints use NF4. The GGUF fallback uses dequantized BF16 weights.

Prepare the workbook replay if the saved contract is unavailable.

```bash
node --experimental-vm-modules data/wilo_synthetic/build.mjs
.venv/bin/python eval/validate_wilo_workbooks.py prepare --out results/workbook_validation
```

On the CUDA training host, install PyTorch with CUDA support alongside
Transformers, PEFT, bitsandbytes, Accelerate and `lm-format-enforcer` in the
project environment.
Run one registry key per GPU process.

```bash
HF_HUB_CACHE="$PWD/outputs/wilo-hf-cache" .venv/bin/python finetune/run_wilo.py qwen3.5-2b --out results/wilo_finetune/paired
```

Set `--checkpoint` if the pinned weights are already in a local directory.
Llama 3.2 3B's original checkpoint requires a Hugging Face account with approved
access. Use the same output and settings to resume an interrupted run.

For the local batch, `bash finetune/run_wilo_batch.sh` runs the four models
sequentially. It prefers complete original checkpoints cached under
`outputs/wilo-hf-cache`, with the registered GGUF as a fallback. The fallback
requires `gguf`. The Gemma GGUF import uses the pinned original text configuration
and tokenizer from the same cache.
