"""Convert completed Wilo LoRA runs to compact GGUF adapters for the extension."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import sys
from tempfile import TemporaryDirectory

from gguf import GGUFReader
from transformers import AutoConfig

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "models"))
from download import load_registry  # noqa: E402

ARCHITECTURES = {
    "llama": "LlamaForCausalLM",
    "qwen3_5_text": "Qwen3_5TextModel",
    "gemma4_text": "Gemma4ForCausalLM",
}


def verify(adapter: Path, base: Path):
    base_reader = GGUFReader(base)
    adapter_reader = GGUFReader(adapter)
    for key, value in (("general.type", "adapter"), ("adapter.type", "lora")):
        if adapter_reader.get_field(key).contents() != value:
            raise ValueError(f"{adapter.name} has unexpected {key}")
    arch = "general.architecture"
    if adapter_reader.get_field(arch).contents() != base_reader.get_field(arch).contents():
        raise ValueError(f"{adapter.name} does not match the base architecture")
    targets = {tensor.name: tuple(tensor.shape) for tensor in base_reader.tensors}
    weights = {tensor.name: tuple(tensor.shape) for tensor in adapter_reader.tensors}
    pairs = {name.removesuffix(".lora_a") for name in weights if name.endswith(".lora_a")}
    if not pairs or len(weights) != 2 * len(pairs):
        raise ValueError(f"{adapter.name} does not contain complete LoRA pairs")
    for name in pairs:
        a = weights[name + ".lora_a"]
        b = weights[name + ".lora_b"]
        if (a[0], b[1]) != targets.get(name) or a[1] != b[0]:
            raise ValueError(f"{adapter.name} has incompatible dimensions for {name}")
    return len(pairs)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--runs", type=Path, default=ROOT / "results/wilo_finetune/paired")
    parser.add_argument("--llama-cpp", type=Path, default=ROOT / "third_party/llama.cpp")
    args = parser.parse_args()
    script = args.llama_cpp / "convert_lora_to_gguf.py"
    if not script.is_file():
        parser.error(f"llama.cpp conversion script missing at {script}")
    output = ROOT / "apps/extension/generated/adapters"
    output.mkdir(parents=True, exist_ok=True)
    for key, model in load_registry().items():
        run = args.runs / key
        if not (run / "adapter.complete").is_file():
            continue
        manifest = json.loads((run / "run.json").read_text())
        base = ROOT / "models" / key / model["gguf"]["file"]
        trained_base = Path(manifest["source"]) / manifest.get("gguf_file", "")
        if trained_base.resolve() != base.resolve():
            raise ValueError(f"{key} was trained on a different base checkpoint")
        config = AutoConfig.from_pretrained(base.parent, gguf_file=base.name, local_files_only=True)
        config.architectures = [ARCHITECTURES[config.model_type]]
        with TemporaryDirectory(dir=output) as scratch:
            directory = Path(scratch)
            config.to_json_file(directory / "config.json", use_diff=False)
            converted = directory / "adapter.gguf"
            subprocess.run([
                sys.executable, str(script), "--base", str(directory), "--outtype", "f16",
                "--outfile", str(converted), str(run / "adapter"),
            ], cwd=ROOT, env={**os.environ, "HF_HUB_OFFLINE": "1"}, check=True)
            pairs = verify(converted, base)
            converted.replace(output / f"{key}.gguf")
        print(f"{key}: {pairs} verified LoRA pairs", flush=True)


if __name__ == "__main__":
    main()
