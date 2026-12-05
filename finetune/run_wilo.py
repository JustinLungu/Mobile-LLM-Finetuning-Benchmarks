"""Train one Wilo QLoRA adapter and replay the same workbook with it disabled and enabled."""

import argparse
import hashlib
import json
import os
import sys
from pathlib import Path
from statistics import mean

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "eval"))
from validate_wilo_workbooks import (  # noqa: E402
    DEFAULT_DATA, DIAGNOSTICS, grade, read_jsonl, replay_cases, report, write_jsonl,
)
from llama_server import gguf_path, load_registry  # noqa: E402


def render(tokenizer, messages, generation_prompt):
    return tokenizer.apply_chat_template(
        messages, tokenize=False, add_generation_prompt=generation_prompt, enable_thinking=False,
    )


def enclose_target(tokenizer, messages):
    target = messages[-1]["content"]
    prefix = render(tokenizer, messages[:-1], True)
    full = render(tokenizer, messages, False)
    start = full.rfind(target)
    if start < 0 or not full.startswith(prefix.split("<think>")[0]):
        raise ValueError("Chat template altered or misplaced the assistant target")
    prompt = tokenizer.encode(prefix, add_special_tokens=False)
    completion = tokenizer.encode(full[start:], add_special_tokens=False)
    if not completion or tokenizer.eos_token_id not in completion:
        if tokenizer.eos_token_id is None:
            raise ValueError("No end-of-turn token in template or tokenizer")
        completion.append(tokenizer.eos_token_id)
    return {"input_ids": prompt + completion, "labels": [-100] * len(prompt) + completion}


def json_prefix_factory(tokenizer, vocab_size, schema):
    from lmformatenforcer import JsonSchemaParser, TokenEnforcer, TokenEnforcerTokenizerData

    special = set(tokenizer.all_special_ids)
    ids = sorted(set(tokenizer.get_vocab().values()) - special)
    ids = [token for token in ids if token < vocab_size]
    zero = tokenizer.encode("0", add_special_tokens=False)[0]
    regular = []
    for start in range(0, len(ids), 4096):
        group = ids[start:start + 4096]
        plain = tokenizer.batch_decode([[token] for token in group], clean_up_tokenization_spaces=False)
        after_zero = tokenizer.batch_decode([[zero, token] for token in group], clean_up_tokenization_spaces=False)
        for token, decoded, continued in zip(group, plain, after_zero, strict=True):
            text = continued[1:]
            regular.append((token, text, len(text) > len(decoded)))

    def decode(tokens):
        return tokenizer.decode(tokens, clean_up_tokenization_spaces=False).rstrip("�")

    token_data = TokenEnforcerTokenizerData(regular, decode, tokenizer.eos_token_id, False, vocab_size)

    def factory():
        enforcer = TokenEnforcer(token_data, JsonSchemaParser(schema))

        def allowed(_batch_id, input_ids):
            return enforcer.get_allowed_tokens(input_ids.tolist()).allowed_tokens

        return allowed

    return factory


def replay(model, tokenizer, cases, path, limit, torch, prefix_factory=None):
    completed = read_jsonl(path) if path.exists() else []
    if [r["id"] for r in completed] != [r["id"] for r in cases[:len(completed)]]:
        raise ValueError(f"Saved responses do not match replay order in {path}")
    model.eval()
    with path.open("a", encoding="utf-8") as file, torch.inference_mode():
        for i, case in enumerate(cases[len(completed):], start=len(completed) + 1):
            prompt = render(tokenizer, case["messages"], True)
            inputs = tokenizer(prompt, add_special_tokens=False, return_tensors="pt").to(model.device)
            generation_options = {}
            if prefix_factory:
                generation_options["prefix_allowed_tokens_fn"] = prefix_factory()
                generation_options["eos_token_id"] = tokenizer.eos_token_id
            generated = model.generate(
                **inputs, **generation_options, max_new_tokens=limit, do_sample=False,
                pad_token_id=tokenizer.pad_token_id, use_cache=True,
            )
            raw = tokenizer.decode(generated[0, inputs.input_ids.shape[-1]:], skip_special_tokens=True).strip()
            file.write(json.dumps({"id": case["id"], "raw": raw}, ensure_ascii=False) + "\n")
            file.flush()
            if i % 5 == 0:
                print(f"{path.stem}: {i}/{len(cases)}", flush=True)


def paired_report(scores, output, precision="NF4", constrained=False):
    def field_match(row, field):
        try:
            raw = json.loads(row["raw"])
        except (TypeError, ValueError):
            return False
        return isinstance(raw, dict) and raw.get(field) == row["reviewer_labels"][field]

    fields = [
        ("Schema-valid replies", lambda r: r["reply"] is not None),
        ("Give-time agreement", lambda r: r["give_time_agreement"]),
        ("Exact decision agreement", lambda r: r["decision_agreement"]),
        ("Timing rule violations", lambda r: bool(r["rule_breaks"])),
        *((field.replace("_", " ").capitalize(), lambda r, field=field: field_match(r, field))
          for field in DIAGNOSTICS if field != "content_relevance"),
    ]
    before, after = ([r for r in scores if r["model"] == stage] for stage in ("before", "after"))
    if not before or [r["id"] for r in before] != [r["id"] for r in after]:
        raise ValueError("Comparison needs the same workbook cases before and after training")
    model_name = output.parent.name if constrained else output.name
    decoding = "greedy decoding under the workbook JSON schema" if constrained else "unconstrained greedy decoding"
    lines = [
        f"# Wilo LoRA validation · {model_name}", "",
        f"{len(before)} paired workbook scenarios. Both runs used the same {precision} base, prompts, token budget,",
        f"and {decoding}. The after run enabled the trained adapter. JSON was scored as generated.", "",
        "| Metric | Cases | Before | After | Change |", "|---|---:|---:|---:|---:|",
    ]

    def add(label, left, right):
        if left:
            a, b = mean(left), mean(right)
            lines.append(f"| {label} | {len(left)} | {a:.1%} | {b:.1%} | {(b-a)*100:+.1f} pp |")
        else:
            lines.append(f"| {label} | 0 | — | — | — |")

    for label, measure in fields:
        add(label, [measure(r) for r in before], [measure(r) for r in after])
    for label, known in (("Content relevance with viewing evidence", True), ("Unknown content handling", False)):
        add(label, *(
            [field_match(r, "content_relevance") for r in group
             if (r["reviewer_labels"]["content_relevance"] != "unknown") == known]
            for group in (before, after)
        ))
    matched_before, matched_after = [], []
    for old, new in zip(before, after, strict=True):
        credits = {p["annotator"]: p["credit"] for p in old["minute_comparisons"]}
        pairs = [(credits[p["annotator"]], p["credit"]) for p in new["minute_comparisons"] if p["annotator"] in credits]
        if pairs:
            matched_before.append(mean(pair[0] for pair in pairs))
            matched_after.append(mean(pair[1] for pair in pairs))
    add("Minute credit on matched positive-time ratings", matched_before, matched_after)
    lines.extend(["", "Minute credit uses the workbook scorer’s larger penalty for shortfalls.",
                  "Each diagnostic uses its own field in a parseable JSON object, even when another field fails schema validation.",
                  "The full workbook report also shows the official strict-schema scores.",
                  "The content relevance estimate is limited by the small number of workbook cases with viewing evidence.", ""])
    (output / "comparison.md").write_text("\n".join(lines), encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", choices=load_registry())
    parser.add_argument("--train", type=Path, default=ROOT / "data/generated/wilo-500/wilo-synthetic-500.jsonl")
    parser.add_argument("--validation", type=Path, default=DEFAULT_DATA)
    parser.add_argument("--contract", type=Path, default=ROOT / "results/workbook_validation/contract.json")
    parser.add_argument("--out", type=Path, required=True)
    source_options = parser.add_mutually_exclusive_group()
    source_options.add_argument("--checkpoint", type=Path, help="Use a local copy of the registered original weights")
    source_options.add_argument("--from-gguf", action="store_true", help="Train from the registered local GGUF instead")
    parser.add_argument("--epochs", type=float, default=1)
    parser.add_argument("--max-length", type=int, default=4096)
    parser.add_argument("--max-steps", type=int, default=-1)
    parser.add_argument("--unconstrained", action="store_true", help="Measure raw JSON output without a schema grammar")
    args = parser.parse_args()

    import torch
    from peft import LoraConfig, get_peft_model, prepare_model_for_kbit_training
    from transformers import (
        AutoModelForCausalLM, AutoModelForImageTextToText, AutoTokenizer,
        BitsAndBytesConfig, Gemma4TextConfig, GgufConfig, Trainer, TrainingArguments, set_seed,
    )
    from transformers.trainer_utils import get_last_checkpoint

    if not torch.cuda.is_available():
        raise RuntimeError("CUDA is unavailable. Run with access to the NVIDIA GPU.")
    os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")
    set_seed(23)
    original = load_registry()[args.model]["original"]
    source = str(args.checkpoint) if args.checkpoint else original["repo"]
    location = {} if args.checkpoint else {"revision": original["revision"]}
    if args.from_gguf:
        gguf = gguf_path(args.model)
        source, location = str(gguf.parent), {"gguf_file": gguf.name}
    dtype = torch.bfloat16 if torch.cuda.is_bf16_supported() else torch.float16
    config_options = {}
    if args.from_gguf and args.model == "gemma4-e2b":
        # The GGUF header stores one intermediate size per layer. The pinned
        # original text config expresses the same sizes via use_double_wide_mlp.
        from huggingface_hub import hf_hub_download

        config_path = hf_hub_download(original["repo"], "config.json", revision=original["revision"])
        text_config = json.loads(Path(config_path).read_text())["text_config"]
        text_config["eos_token_id"] = [1, 106, 50]
        config_options["config"] = Gemma4TextConfig.from_dict(text_config)
        tokenizer = AutoTokenizer.from_pretrained(original["repo"], revision=original["revision"])
    else:
        tokenizer = AutoTokenizer.from_pretrained(source, **location)
    model_type = AutoModelForCausalLM if args.model == "llama3.2-3b" or args.from_gguf else AutoModelForImageTextToText
    if tokenizer.pad_token_id is None:
        tokenizer.pad_token = tokenizer.eos_token

    training = read_jsonl(args.train)
    validation = read_jsonl(args.validation)
    contract = json.loads(args.contract.read_text(encoding="utf-8"))
    examples = [enclose_target(tokenizer, row["messages"]) for row in training]
    longest = max(len(row["input_ids"]) for row in examples)
    if longest > args.max_length:
        raise ValueError(f"Longest training example is {longest} tokens; limit is {args.max_length}")
    if len({json.dumps(row["messages"][:-1], sort_keys=True) for row in training}) != len(training):
        raise ValueError("Duplicate training inputs")
    print(f"{args.model}: {len(examples)} training rows, longest {longest} tokens", flush=True)

    output = args.out / args.model
    output.mkdir(parents=True, exist_ok=True)
    metadata = json.dumps({
        "model": args.model, "source": source, **location, "epochs": args.epochs, "maxSteps": args.max_steps,
        "precision": str(dtype),
        "inputs": {name: hashlib.sha256(path.read_bytes()).hexdigest() for name, path in
                   (("train", args.train), ("validation", args.validation), ("contract", args.contract))},
    }, indent=2) + "\n"
    manifest = output / "run.json"
    if manifest.exists() and manifest.read_text() != metadata:
        raise ValueError(f"Run settings changed for existing run {output}")
    manifest.write_text(metadata, encoding="utf-8")
    replays = list(replay_cases(validation, contract))
    write_jsonl(output / "replay.jsonl", replays)
    (output / "contract.json").write_bytes(args.contract.read_bytes())

    quantization = GgufConfig(dequantize=True) if args.from_gguf else BitsAndBytesConfig(
        load_in_4bit=True, bnb_4bit_quant_type="nf4", bnb_4bit_use_double_quant=True,
        bnb_4bit_compute_dtype=dtype,
    )
    base = model_type.from_pretrained(
        source, **location, **config_options, quantization_config=quantization, dtype=dtype, device_map={"": 0},
        attn_implementation="sdpa", use_kernels=False,
    )
    if args.from_gguf:
        # Dequantized GGUF tensors are ordinary parameters. Drop the import-only configuration.
        if any(not parameter.is_floating_point() for parameter in base.parameters()):
            raise ValueError("GGUF importer returned packed weights instead of dequantized tensors")
        base.hf_quantizer = None
        base.config._is_quantized = False
        if hasattr(base.config, "quantization_config"):
            del base.config.quantization_config
    else:
        base = prepare_model_for_kbit_training(base, gradient_checkpointing_kwargs={"use_reentrant": False})
    target = r".*\.layers\.\d+\.self_attn\.(q_proj|v_proj)" if args.model != "llama3.2-3b" else ["q_proj", "v_proj"]
    adapter = get_peft_model(base, LoraConfig(
        r=8, lora_alpha=16, lora_dropout=0.05, target_modules=target, task_type="CAUSAL_LM",
    ))
    adapter.print_trainable_parameters()

    class CompletionTrainer(Trainer):
        def compute_loss(self, model, inputs, return_outputs=False, num_items_in_batch=None):
            labels = inputs.pop("labels")
            # Batch size 1 allows computing vocabulary logits only for the target and preceding token.
            size = int((labels[0] != -100).sum().item())
            outputs = model(**inputs, logits_to_keep=size + 1, use_cache=False)
            logits = outputs.logits[:, :-1, :].contiguous()
            loss = torch.nn.functional.cross_entropy(logits.float().flatten(0, 1), labels[:, -size:].flatten())
            return (loss, outputs) if return_outputs else loss

    def collate(batch):
        return {key: torch.tensor([value], dtype=torch.long) for key, value in batch[0].items()}

    trainer_dir = output / "checkpoints"
    trainer = CompletionTrainer(
        model=adapter, train_dataset=examples, data_collator=collate,
        args=TrainingArguments(
            output_dir=str(trainer_dir), per_device_train_batch_size=1, gradient_accumulation_steps=8,
            num_train_epochs=args.epochs, max_steps=args.max_steps, learning_rate=1e-4,
            lr_scheduler_type="cosine", warmup_steps=4, logging_steps=2, save_steps=10,
            save_total_limit=2, bf16=dtype == torch.bfloat16, fp16=dtype == torch.float16,
            optim="adamw_torch" if args.from_gguf else "paged_adamw_8bit", report_to=[], seed=23, remove_unused_columns=False,
            gradient_checkpointing=True, gradient_checkpointing_kwargs={"use_reentrant": False},
        ),
    )
    trainer.model_accepts_loss_kwargs = False
    artifact = output / "adapter"
    finished = output / "adapter.complete"
    if finished.exists():
        from peft import load_peft_weights, set_peft_model_state_dict

        set_peft_model_state_dict(adapter, load_peft_weights(str(artifact)))
    else:
        outcome = trainer.train(resume_from_checkpoint=get_last_checkpoint(str(trainer_dir)))
        trainer.save_model(str(artifact))
        tokenizer.save_pretrained(artifact)
        (output / "training_metrics.json").write_text(json.dumps(outcome.metrics, indent=2) + "\n")
        finished.touch()

    constrained = not args.unconstrained
    eval_out = output / "constrained" if constrained else output
    eval_out.mkdir(exist_ok=True)
    before, after = eval_out / "before.jsonl", eval_out / "after.jsonl"
    prefix_factory = None
    if constrained:
        prefix_factory = json_prefix_factory(tokenizer, adapter.config.get_text_config().vocab_size, contract["schema"])

    with adapter.disable_adapter():
        replay(adapter, tokenizer, replays, before, contract["maxTokens"], torch, prefix_factory)
    replay(adapter, tokenizer, replays, after, contract["maxTokens"], torch, prefix_factory)
    scores = grade(validation, contract, [before, after], eval_out)
    precision = f"{dtype} dequantized GGUF" if args.from_gguf else "NF4"
    decoding = "schema-constrained greedy decoding" if constrained else "unconstrained greedy decoding"
    report(validation, scores, eval_out, run_description=(
        f"Both phases used the same {precision} base, workbook prompts, and {decoding}. "
        f"The after phase enabled the adapter trained on {len(examples)} synthetic examples."
    ))
    paired_report(scores, eval_out, precision, constrained)



if __name__ == "__main__":
    main()
