"""Merge a LoRA adapter into its base model and quantize it to a 4-bit GGUF file.

Usage (from the repository root):
    eval/fetch_llama_cpp.sh && eval/build_llama_cpp.sh     # once: pinned llama.cpp
    uv run --with torch --with "transformers>=4.56" --with "peft>=0.17" \
        --with sentencepiece --with numpy --with protobuf \
        convert/merge_and_quantize.py outputs/finetune/llama3.2-3b/variant1

Steps:
    1. merge the adapter into the original weights (models/registry.yaml revision)
    2. convert to a 16-bit GGUF with llama.cpp's convert_hf_to_gguf.py
    3. quantize to Q4_K_M with llama-quantize, the same type as the base GGUF files

Uses the llama.cpp version pinned in eval/llama_cpp.env, so the file loads in
the benchmarks and on the phones. Runs on a CPU; merging a 3B model needs about
8 GB of free memory in 16-bit.

Writes, next to the adapter (git-ignored):
    merged/                       the merged model in Hugging Face format
    <model>-<data>-F16.gguf       intermediate, deleted unless --keep-f16
    <model>-<data>-Q4_K_M.gguf    the file to benchmark and ship
"""

import argparse
import json
import os
import subprocess
import sys
from pathlib import Path

import torch
from peft import PeftModel
from transformers import AutoTokenizer

REPO_ROOT = Path(__file__).resolve().parent.parent
LLAMA_CPP = REPO_ROOT / "third_party" / "llama.cpp"
QUANT = "Q4_K_M"

sys.path.insert(0, str(REPO_ROOT / "finetune"))
from train_lora import load_model  # noqa: E402


def run(cmd: list[str], **kw) -> None:
    print("$", " ".join(str(c) for c in cmd))
    subprocess.run([str(c) for c in cmd], check=True, **kw)


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("run_dir", type=Path, help="folder from finetune/train_lora.py (has adapter/ and run.json)")
    parser.add_argument("--keep-f16", action="store_true", help="keep the 16-bit GGUF file")
    args = parser.parse_args(argv)

    run_info = json.loads((args.run_dir / "run.json").read_text())
    name = f"{run_info['model']}-{Path(run_info['data']).name}"
    merged = args.run_dir / "merged"
    f16 = args.run_dir / f"{name}-F16.gguf"
    q4 = args.run_dir / f"{name}-{QUANT}.gguf"

    convert_script = LLAMA_CPP / "convert_hf_to_gguf.py"
    if not convert_script.exists():
        print("error: llama.cpp not found. Run eval/fetch_llama_cpp.sh and eval/build_llama_cpp.sh first.", file=sys.stderr)
        return 1

    # 1. Merge, in 16-bit (the precision the original weights are published in).
    print(f"Merging {args.run_dir / 'adapter'} into {run_info['repo']}@{run_info['revision'][:8]}...")
    base = load_model(run_info["repo"], run_info["revision"], torch.bfloat16)
    model = PeftModel.from_pretrained(base, args.run_dir / "adapter").merge_and_unload()
    model.save_pretrained(merged, safe_serialization=True)
    # The tokenizer and its chat template go into the GGUF file: take them from the original.
    AutoTokenizer.from_pretrained(run_info["repo"], revision=run_info["revision"]).save_pretrained(merged)
    del model, base

    # 2. Convert, with the gguf Python package from the same llama.cpp checkout.
    env = {**os.environ, "PYTHONPATH": f"{LLAMA_CPP / 'gguf-py'}{os.pathsep}{os.environ.get('PYTHONPATH', '')}"}
    run([sys.executable, convert_script, merged, "--outtype", "f16", "--outfile", f16], env=env)

    # 3. Quantize. build_llama_cpp.sh doesn't build llama-quantize, so build it here.
    build = LLAMA_CPP / "build-cpu"
    if not (build / "CMakeCache.txt").exists():
        print("error: no CPU build of llama.cpp. Run eval/build_llama_cpp.sh first.", file=sys.stderr)
        return 1
    run(["cmake", "--build", build, "--config", "Release", "--target", "llama-quantize", "-j", str(os.cpu_count() or 4)])
    run([build / "bin" / "llama-quantize", f16, q4, QUANT])
    if not args.keep_f16:
        f16.unlink()

    print(f"\n{q4} ({q4.stat().st_size / 1e9:.2f} GB)")
    print(f"Score it: uv run eval/score_test_set.py --gguf {q4} --data {run_info['data']}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
