#!/usr/bin/env bash
# Run from the repository root. Use a fully cached original checkpoint when available.
set -uo pipefail
export HF_HUB_OFFLINE=1
export HF_HUB_CACHE="$PWD/outputs/wilo-hf-cache"
export PYTORCH_ALLOC_CONF=expandable_segments:True
export PYTHONFAULTHANDLER=1
report_dir=results/wilo_finetune
mkdir -p "$report_dir"
failed=0
if [[ $# -eq 0 ]]; then
    set -- llama3.2-3b qwen3.5-2b qwen3.5-4b gemma4-e2b
fi
for model in "$@"; do
    case "$model" in
        llama3.2-3b|qwen3.5-2b|qwen3.5-4b|gemma4-e2b) ;;
        *) printf 'Unknown model %s\n' "$model" >&2; failed=1; continue ;;
    esac
    checkpoint=$(.venv/bin/python - "$model" <<'PY'
import json
import os
import sys
from pathlib import Path

sys.path.insert(0, "models")
from download import load_registry

original = load_registry()[sys.argv[1]]["original"]
snapshot = (
    Path(os.environ["HF_HUB_CACHE"]) / ("models--" + original["repo"].replace("/", "--"))
    / "snapshots" / original["revision"]
)
index = snapshot / "model.safetensors.index.json"
weights = set(json.loads(index.read_text())["weight_map"].values()) if index.is_file() else {"model.safetensors"}
if all((snapshot / name).is_file() for name in weights):
    print(snapshot)
PY
    )
    source=(--from-gguf)
    if [[ -n "$checkpoint" && ! -f "$report_dir/paired/$model/run.json" ]]; then
        source=(--checkpoint "$checkpoint")
    elif [[ -f "$report_dir/paired/$model/run.json" ]]; then
        saved_source=$(.venv/bin/python -c 'import json, sys; m = json.load(open(sys.argv[1])); print("" if "gguf_file" in m else m["source"])' "$report_dir/paired/$model/run.json")
        if [[ -n "$saved_source" ]]; then
            source=(--checkpoint "$saved_source")
        fi
    fi
    printf '%s starting %s\n' "$(date -Is)" "$model"
    if .venv/bin/python -u finetune/run_wilo.py "$model" "${source[@]}" --out "$report_dir/paired" >"$report_dir/$model.log" 2>&1; then
        printf '%s completed %s\n' "$(date -Is)" "$model"
    else
        printf '%s failed %s (see %s/%s.log)\n' "$(date -Is)" "$model" "$report_dir" "$model"
        failed=1
    fi
    .venv/bin/python finetune/summarize_wilo.py --partial || failed=1
done
exit "$failed"
