#!/usr/bin/env bash
# Fine-tune Wilo's model on an Apple Silicon Mac with MLX, end to end:
# set up -> download base weights -> LoRA training -> fuse -> 4-bit GGUF -> score.
#
# Usage (from the repository root, after finetune/prepare_data.py):
#     finetune/mac_mlx.sh
#     MODEL=llama3.2-3b DATA=data/generated/finetune/variant1 EPOCHS=3 finetune/mac_mlx.sh
#
# Settings (environment variables):
#     MODEL    model key from models/registry.yaml       (default: llama3.2-3b)
#     DATA     folder with train.jsonl and test.jsonl     (default: data/generated/finetune/variant1)
#     EPOCHS   passes over the training set               (default: 4)
#     LR       learning rate                              (default: 2e-5, with LoRA scale 20)
#     RANK     LoRA rank                                  (default: 16)
#
# Every step is skipped if its output already exists, so re-running after a
# failure continues where it stopped. To retrain, delete outputs/mlx/<model>/<data>/.
#
# Downloads, once: the original weights (~6.4 GB for Llama 3.2 3B, needs approved
# access on Hugging Face and `hf auth login`), Python packages (~1 GB), llama.cpp source.
# The base model is quantized here from the same weights, so base and fine-tuned
# models are compared with the identical conversion (and no extra GGUF download).
#
# Output in outputs/mlx/<model>/<data>/ (git-ignored):
#     adapters/                      LoRA adapter, one checkpoint per epoch
#     train.log                      training and validation loss
#     <model>-wilo-<data>-Q4_K_M.gguf  the fine-tuned model for the extension and phones
# and outputs/mlx/<model>/<model>-base-Q4_K_M.gguf, the base model, same conversion.

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

MODEL="${MODEL:-llama3.2-3b}"
DATA="${DATA:-data/generated/finetune/variant1}"
EPOCHS="${EPOCHS:-4}"
LR="${LR:-2e-5}"
RANK="${RANK:-16}"
NAME="$(basename "$DATA")"

VENV="$REPO_ROOT/.venv-mlx"
BASE="$REPO_ROOT/models/$MODEL/original"
OUT="$REPO_ROOT/outputs/mlx/$MODEL"
RUN="$OUT/$NAME"
LLAMA_CPP="$REPO_ROOT/third_party/llama.cpp"
BASE_GGUF="$OUT/$MODEL-base-Q4_K_M.gguf"
FT_GGUF="$RUN/$MODEL-wilo-$NAME-Q4_K_M.gguf"

step() { echo; echo "=== $* ==="; }

if [[ "$(uname -s)-$(uname -m)" != "Darwin-arm64" ]]; then
    echo "error: this script is for Apple Silicon Macs. On an NVIDIA GPU use finetune/train_lora.py." >&2
    exit 1
fi
for f in train.jsonl test.jsonl; do
    [[ -f "$DATA/$f" ]] || { echo "error: $DATA/$f not found. Run finetune/prepare_data.py first." >&2; exit 1; }
done

# --- 1. Python environment ---------------------------------------------------
step "1/7 Python environment ($VENV)"
if [[ ! -x "$VENV/bin/python" ]]; then
    PYTHON="${PYTHON:-python3}"
    # The repo's scripts need 3.10+; MLX needs a native Apple Silicon Python.
    if ! "$PYTHON" -c 'import platform, sys; sys.exit(not (sys.version_info >= (3, 10) and platform.machine() == "arm64"))'; then
        echo "error: $("$PYTHON" -c 'import platform,sys;print(sys.version.split()[0], platform.machine())') found;" \
             "need Python 3.10+ for arm64. Install 3.12 from python.org, then run with" \
             "PYTHON=/usr/local/bin/python3.12 finetune/mac_mlx.sh" >&2
        exit 1
    fi
    "$PYTHON" -m venv "$VENV"
fi
# shellcheck source=/dev/null
source "$VENV/bin/activate"
if ! python -c "import mlx_lm, torch, transformers, sentencepiece, yaml, huggingface_hub" 2>/dev/null \
    || ! command -v cmake >/dev/null; then
    pip install --quiet --upgrade pip
    # mlx-lm: training. torch, transformers, sentencepiece, protobuf, numpy:
    # llama.cpp's GGUF converter. cmake: building llama.cpp without Homebrew.
    pip install --quiet "mlx-lm[train]" torch transformers sentencepiece protobuf numpy safetensors \
        cmake pyyaml jsonschema huggingface_hub openpyxl
fi
python -c "import mlx_lm; print('mlx-lm', mlx_lm.__version__)"

# --- 2. Original weights -----------------------------------------------------
step "2/7 Original weights ($BASE)"
if [[ ! -f "$BASE/config.json" ]]; then
    if ! hf auth whoami >/dev/null 2>&1; then
        echo "Not logged in to Hugging Face. Run:  source .venv-mlx/bin/activate && hf auth login" >&2
        exit 1
    fi
    python models/download.py "$MODEL" --original
fi

# --- 3. Data in MLX's layout ---------------------------------------------------
step "3/7 Training data"
mkdir -p "$RUN/data"
# MLX reads train.jsonl and valid.jsonl from one folder, each line {"messages": [...]}.
# The held-out test set doubles as the validation set: its loss is reported per epoch.
python - "$DATA" "$RUN/data" <<'PY'
import json, sys
from pathlib import Path
src, dst = Path(sys.argv[1]), Path(sys.argv[2])
for a, b in (("train.jsonl", "train.jsonl"), ("test.jsonl", "valid.jsonl")):
    rows = [json.loads(l) for l in (src / a).read_text().splitlines() if l.strip()]
    (dst / b).write_text("".join(json.dumps({"messages": r["messages"]}, ensure_ascii=False) + "\n" for r in rows))
    print(f"{b}: {len(rows)} examples")
PY
N_TRAIN=$(wc -l < "$RUN/data/train.jsonl" | tr -d ' ')
ITERS=$(( N_TRAIN * EPOCHS ))   # batch size 1: one step per example

# --- 4. LoRA training ----------------------------------------------------------
step "4/7 LoRA training: $N_TRAIN examples x $EPOCHS epochs = $ITERS steps"
if [[ ! -f "$RUN/adapters/adapters.safetensors" ]]; then
    # LoRA on every linear layer of every block. MLX's scale 20 with learning
    # rate 2e-5 gives about the same update size as alpha/rank 2 with 2e-4.
    cat > "$RUN/lora.yaml" <<YAML
lora_parameters:
  keys: ["self_attn.q_proj", "self_attn.k_proj", "self_attn.v_proj", "self_attn.o_proj",
         "mlp.gate_proj", "mlp.up_proj", "mlp.down_proj"]
  rank: $RANK
  scale: 20.0
  dropout: 0.05
YAML
    # --mask-prompt: loss only on the last assistant reply. Earlier replies in
    # logged conversations stay as context.
    # --grad-checkpoint and batch size 1 keep memory within 16 GB.
    mlx_lm.lora \
        --config "$RUN/lora.yaml" \
        --model "$BASE" \
        --train \
        --data "$RUN/data" \
        --fine-tune-type lora \
        --mask-prompt \
        --num-layers -1 \
        --batch-size 1 \
        --iters "$ITERS" \
        --learning-rate "$LR" \
        --max-seq-length 4096 \
        --grad-checkpoint \
        --steps-per-report 5 \
        --steps-per-eval "$N_TRAIN" \
        --val-batches -1 \
        --save-every "$N_TRAIN" \
        --seed 0 \
        --adapter-path "$RUN/adapters" \
        2>&1 | tee "$RUN/train.log"
fi
echo "Validation loss per epoch (rising while train loss falls = overfitting, use fewer EPOCHS):"
grep -i "val loss" "$RUN/train.log" || true

# --- 5. Fuse the adapter into the model ----------------------------------------
step "5/7 Fuse"
if [[ ! -f "$RUN/fused/config.json" ]]; then
    mlx_lm.fuse --model "$BASE" --adapter-path "$RUN/adapters" --save-path "$RUN/fused"
    # Tokenizer and chat template from the original repo: they go into the GGUF.
    for f in "$BASE"/tokenizer*.json "$BASE"/special_tokens_map.json "$BASE"/chat_template.jinja; do
        if [[ -f "$f" ]]; then cp "$f" "$RUN/fused/"; fi
    done
fi

# --- 6. llama.cpp (pinned) and 4-bit GGUF files --------------------------------
step "6/7 Build llama.cpp and convert to Q4_K_M"
if [[ ! -x "$LLAMA_CPP/build-cpu/bin/llama-server" ]]; then
    JOBS="$(sysctl -n hw.ncpu)" eval/build_llama_cpp.sh   # macOS has no nproc
fi
if [[ ! -x "$LLAMA_CPP/build-cpu/bin/llama-quantize" ]]; then
    cmake --build "$LLAMA_CPP/build-cpu" --config Release --target llama-quantize -j "$(sysctl -n hw.ncpu)"
fi

to_gguf() {  # <hf model folder> <output .gguf>
    local f16="${2%.gguf}-F16.gguf"
    PYTHONPATH="$LLAMA_CPP/gguf-py" python "$LLAMA_CPP/convert_hf_to_gguf.py" "$1" --outtype f16 --outfile "$f16"
    "$LLAMA_CPP/build-cpu/bin/llama-quantize" "$f16" "$2" Q4_K_M
    rm -f "$f16"
}
[[ -f "$BASE_GGUF" ]] || to_gguf "$BASE" "$BASE_GGUF"
[[ -f "$FT_GGUF" ]] || to_gguf "$RUN/fused" "$FT_GGUF"

# --- 7. Score base vs fine-tuned on the same test set --------------------------
step "7/7 Score on $DATA/test.jsonl"
for gguf in "$BASE_GGUF" "$FT_GGUF"; do
    python eval/score_test_set.py --gguf "$gguf" --data "$DATA" --build cpu | tail -6
done

echo
echo "Fine-tuned model: $FT_GGUF"
python - "$FT_GGUF" <<'PY'
import hashlib, sys
from pathlib import Path
p = Path(sys.argv[1]); h = hashlib.sha256()
with p.open("rb") as f:
    for chunk in iter(lambda: f.read(8 << 20), b""):
        h.update(chunk)
print(f"  size_bytes: {p.stat().st_size}\n  sha256: {h.hexdigest()}")
PY
