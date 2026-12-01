# finetune

LoRA fine-tuning of the candidate models on Wilo's labelled replies. Runs on an Apple Silicon Mac (MLX) or an NVIDIA GPU (PyTorch); the data steps run anywhere with Python 3.10+.

## Steps

From the repository root:

```bash
# 1. Extension logs -> review sheet -> reviewed examples (see data/wilo_logs_v1/)
python3 data/wilo_logs_v1/build_from_logs.py data/generated/logs
#    fill data/generated/wilo_logs/review.csv (use = yes/no), then run the same command again

# 2. Merge all labelled data, apply one system prompt, check labels against the rules
python3 finetune/prepare_data.py --rules spec/system_prompt_variants/variant1.txt

# 3a. Mac (Apple Silicon, 16 GB+): train, fuse, quantize and score in one go
finetune/mac_mlx.sh

# 3b. Or on an NVIDIA GPU (EPFL cluster, Colab): train, then merge and quantize, then score
uv run --with torch --with "transformers>=4.56" --with "peft>=0.17" --with accelerate \
    finetune/train_lora.py llama3.2-3b --data data/generated/finetune/variant1
uv run --with torch --with "transformers>=4.56" --with "peft>=0.17" --with sentencepiece --with numpy --with protobuf \
    convert/merge_and_quantize.py outputs/finetune/llama3.2-3b/variant1
uv run eval/score_test_set.py --gguf outputs/finetune/llama3.2-3b/variant1/llama3.2-3b-variant1-Q4_K_M.gguf \
    --data data/generated/finetune/variant1
```

Llama 3.2 is gated: request access on its Hugging Face page and log in (`hf auth login`) before the first run.

## Things to know

- **Same prompt in training and in the extension.** `prepare_data.py --rules X` bakes rules X into every example. The extension sends the rules in `spec/wilo_prompt.json`, so put the same text there before shipping the model.
- **Only the final reply is trained on.** Earlier assistant turns in logged conversations are what the model said at the time, some of them wrong; they stay as context.
- **Rule-breaking labels are left out by default** (minutes above the agreed or planned time, accept with a different time, and so on; the list is at the top of `prepare_data.py`). `--keep-rule-breaks` keeps them.
- **Defaults:** LoRA rank 16 on all linear layers, 4 epochs, batch 1 (Mac) or effective batch 4 (GPU). With a few dozen examples, watch the validation loss per epoch: if it rises while the training loss falls, use fewer epochs (`EPOCHS=2 finetune/mac_mlx.sh`, or `--epochs 2`).
- **Fair comparison on the Mac:** `mac_mlx.sh` quantizes the base model itself from the same original weights, so base and fine-tuned files differ only by the fine-tuning.
- Qwen 3.5 and Gemma 4 also contain vision parts. Only the Llama path has been checked against its chat template so far.
