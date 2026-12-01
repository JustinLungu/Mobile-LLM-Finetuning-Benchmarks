"""LoRA fine-tuning of one candidate model on the Wilo chat examples.

Usage (from the repository root, on a machine with an NVIDIA GPU):
    uv run --with torch --with "transformers>=4.56" --with "peft>=0.17" --with accelerate \
        finetune/train_lora.py llama3.2-3b --data data/generated/finetune/variant1

Input: train.jsonl and test.jsonl from finetune/prepare_data.py. Each example
is a chat (system prompt, earlier turns, situation, Wilo's reply).

Only the last reply of each example is trained on. Earlier assistant turns are
what the model said at the time (logged replies, some of them wrong), so they
are context, not targets.

The prompt is rendered with the model's own chat template, the same one
llama.cpp reads from the GGUF file, so training and the extension see the same
text. Thinking is switched off for models that support it, as in the extension.

Writes outputs/finetune/<model>/<data name>/ (git-ignored):
    adapter/       the LoRA adapter (for convert/merge_and_quantize.py)
    run.json       settings, data files and losses, to reproduce the run
"""

import argparse
import hashlib
import json
import random
import sys
from pathlib import Path

import torch
from peft import LoraConfig, get_peft_model
from transformers import AutoModelForCausalLM, AutoTokenizer, Trainer, TrainingArguments

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "models"))
from download import load_registry  # noqa: E402

SENTINEL = "WILO_SENTINEL_REPLY"


def load_model(repo: str, revision: str, dtype: torch.dtype):
    """The text model. Qwen 3.5 and Gemma 4 also have vision parts; those load through the multimodal class."""
    try:
        return AutoModelForCausalLM.from_pretrained(repo, revision=revision, dtype=dtype)
    except ValueError:
        from transformers import AutoModelForImageTextToText
        return AutoModelForImageTextToText.from_pretrained(repo, revision=revision, dtype=dtype)


def template_kwargs(thinking_model: bool) -> dict:
    return {"enable_thinking": False} if thinking_model else {}


def reply_suffix(tok, kwargs: dict) -> str:
    """What the chat template writes after an assistant reply (e.g. <|eot_id|>)."""
    text = tok.apply_chat_template(
        [{"role": "user", "content": "x"}, {"role": "assistant", "content": SENTINEL}], tokenize=False, **kwargs
    )
    return text.split(SENTINEL, 1)[1]


def encode(example: dict, tok, kwargs: dict, suffix: str) -> dict:
    """Token ids, with labels only on the final reply (and its end-of-turn token)."""
    messages = example["messages"]
    assert messages[-1]["role"] == "assistant"
    prompt = tok.apply_chat_template(messages[:-1], tokenize=False, add_generation_prompt=True, **kwargs)
    prompt_ids = tok(prompt, add_special_tokens=False)["input_ids"]
    reply_ids = tok(messages[-1]["content"] + suffix, add_special_tokens=False)["input_ids"]
    return {
        "id": example["id"],
        "input_ids": prompt_ids + reply_ids,
        "labels": [-100] * len(prompt_ids) + reply_ids,
    }


def read_set(path: Path, tok, kwargs: dict, suffix: str, max_length: int) -> list[dict]:
    items = []
    for line in path.read_text().splitlines():
        item = encode(json.loads(line), tok, kwargs, suffix)
        if len(item["input_ids"]) > max_length:
            print(f"warning: {item['id']} has {len(item['input_ids'])} tokens, over {max_length}; skipped")
            continue
        items.append(item)
    return items


class Collator:
    def __init__(self, pad_id: int):
        self.pad_id = pad_id

    def __call__(self, batch: list[dict]) -> dict:
        width = max(len(b["input_ids"]) for b in batch)
        ids, labels, mask = [], [], []
        for b in batch:
            pad = width - len(b["input_ids"])
            ids.append(b["input_ids"] + [self.pad_id] * pad)
            labels.append(b["labels"] + [-100] * pad)
            mask.append([1] * len(b["input_ids"]) + [0] * pad)
        return {"input_ids": torch.tensor(ids), "labels": torch.tensor(labels), "attention_mask": torch.tensor(mask)}


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def main(argv: list[str]) -> int:
    registry = load_registry()
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("model", choices=list(registry), help="model key from models/registry.yaml")
    parser.add_argument("--data", type=Path, required=True, help="folder with train.jsonl and test.jsonl")
    parser.add_argument("--epochs", type=float, default=4)
    parser.add_argument("--lr", type=float, default=2e-4)
    parser.add_argument("--rank", type=int, default=16, help="LoRA rank")
    parser.add_argument("--alpha", type=int, default=32, help="LoRA alpha")
    parser.add_argument("--dropout", type=float, default=0.05, help="LoRA dropout")
    parser.add_argument("--target-modules", default="all-linear", help="comma-separated, or all-linear")
    parser.add_argument("--batch-size", type=int, default=1)
    parser.add_argument("--grad-accum", type=int, default=4)
    parser.add_argument("--max-length", type=int, default=4096, help="the extension's context size")
    parser.add_argument("--seed", type=int, default=0)
    args = parser.parse_args(argv)

    if not torch.cuda.is_available():
        print("error: no CUDA GPU found. Run this on a GPU machine (EPFL cluster or Colab).", file=sys.stderr)
        return 1
    random.seed(args.seed)
    torch.manual_seed(args.seed)

    entry = registry[args.model]
    repo, revision = entry["original"]["repo"], entry["original"]["revision"]
    out_dir = REPO_ROOT / "outputs" / "finetune" / args.model / args.data.name
    out_dir.mkdir(parents=True, exist_ok=True)

    tok = AutoTokenizer.from_pretrained(repo, revision=revision)
    kwargs = template_kwargs(entry["supports_thinking"])
    suffix = reply_suffix(tok, kwargs)
    train = read_set(args.data / "train.jsonl", tok, kwargs, suffix, args.max_length)
    test = read_set(args.data / "test.jsonl", tok, kwargs, suffix, args.max_length)
    print(f"{len(train)} train, {len(test)} test examples; longest {max(len(x['input_ids']) for x in train)} tokens")
    for x in (train[0], test[0] if test else None):
        if x:  # show what is trained on, so a template problem is visible before training
            print("--- trained on:", repr(tok.decode([t for t in x["labels"] if t != -100])))

    bf16 = torch.cuda.is_bf16_supported()  # T4 GPUs (free Colab) have no bf16: use fp16 there
    model = load_model(repo, revision, torch.bfloat16 if bf16 else torch.float16)
    model.config.use_cache = False
    model.gradient_checkpointing_enable()
    model.enable_input_require_grads()
    targets = args.target_modules if args.target_modules == "all-linear" else args.target_modules.split(",")
    model = get_peft_model(model, LoraConfig(
        r=args.rank, lora_alpha=args.alpha, lora_dropout=args.dropout,
        target_modules=targets, task_type="CAUSAL_LM",
    ))
    model.print_trainable_parameters()

    pad_id = tok.pad_token_id if tok.pad_token_id is not None else tok.eos_token_id
    trainer = Trainer(
        model=model,
        args=TrainingArguments(
            output_dir=str(out_dir / "checkpoints"),
            num_train_epochs=args.epochs,
            learning_rate=args.lr,
            per_device_train_batch_size=args.batch_size,
            per_device_eval_batch_size=1,
            gradient_accumulation_steps=args.grad_accum,
            lr_scheduler_type="cosine",
            warmup_ratio=0.1,
            logging_steps=1,
            eval_strategy="epoch" if test else "no",
            save_strategy="no",
            bf16=bf16,
            fp16=not bf16,
            seed=args.seed,
            report_to=[],
            remove_unused_columns=False,
        ),
        train_dataset=[{k: v for k, v in x.items() if k != "id"} for x in train],
        eval_dataset=[{k: v for k, v in x.items() if k != "id"} for x in test] or None,
        data_collator=Collator(pad_id),
    )
    trainer.train()
    model.save_pretrained(out_dir / "adapter")
    tok.save_pretrained(out_dir / "adapter")

    run = {
        "model": args.model, "repo": repo, "revision": revision,
        "data": str(args.data), "train_sha256": sha256(args.data / "train.jsonl"),
        "test_sha256": sha256(args.data / "test.jsonl") if test else None,
        "examples": {"train": len(train), "test": len(test)},
        "settings": vars(args) | {"data": str(args.data), "bf16": bf16},
        "log": trainer.state.log_history,
    }
    (out_dir / "run.json").write_text(json.dumps(run, indent=2))
    print(f"adapter written to {out_dir / 'adapter'}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
