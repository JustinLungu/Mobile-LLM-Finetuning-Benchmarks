#!/usr/bin/env bash
# Run from the repository root after creating the mixed training file.
set -uo pipefail
export HF_HUB_OFFLINE=1
export HF_HUB_CACHE="$PWD/outputs/wilo-hf-cache"
export PYTORCH_ALLOC_CONF=expandable_segments:True
export PYTHONFAULTHANDLER=1
output=results/wilo_finetune_mixed
train=data/generated/wilo-mixed-1500/wilo-mixed-1500.jsonl
mkdir -p "$output"
failed=0
if [[ "${1:-}" == "--wait-for-gpu" ]]; then
    shift
    while ! .venv/bin/python -c 'import sys, torch; free, _ = torch.cuda.mem_get_info(); print(f"Free GPU memory: {free / 2**30:.2f} GiB", flush=True); sys.exit(free < 9.5 * 2**30)'; do
        printf '%s waiting for 9.5 GiB of free GPU memory\n' "$(date -Is)"
        sleep 60
    done
fi
if [[ $# -eq 0 ]]; then
    set -- qwen3.5-2b llama3.2-3b qwen3.5-4b
fi
# Keep the exact base weights from the first experiment. Gemma was stopped
# after a system-memory failure on this host.
for model in "$@"; do
    case "$model" in
        qwen3.5-2b|llama3.2-3b|qwen3.5-4b) ;;
        *) printf 'Unknown model %s\n' "$model" >&2; exit 2 ;;
    esac
    printf '%s starting %s\n' "$(date -Is)" "$model"
    if .venv/bin/python -u finetune/run_wilo.py "$model" --from-gguf --train "$train" \
        --out "$output/paired" >>"$output/$model.log" 2>&1; then
        printf '%s completed %s\n' "$(date -Is)" "$model"
    else
        printf '%s failed %s\n' "$(date -Is)" "$model"
        failed=1
    fi
    .venv/bin/python finetune/summarize_wilo.py --mixed --partial || failed=1
done
exit "$failed"
