# convert

Merge LoRA adapters into the base model and quantize to 4-bit GGUF for llama.cpp. The same GGUF files are used on iOS and Android.

```bash
eval/fetch_llama_cpp.sh && eval/build_llama_cpp.sh   # once: llama.cpp at the pinned version
uv run --with torch --with "transformers>=4.56" --with "peft>=0.17" --with sentencepiece --with numpy --with protobuf \
    convert/merge_and_quantize.py outputs/finetune/llama3.2-3b/variant1
```

Output: `outputs/finetune/<model>/<data>/<model>-<data>-Q4_K_M.gguf`, the same quantization as the base files in `models/registry.yaml`. The conversion uses the pinned llama.cpp's own `convert_hf_to_gguf.py` and `gguf-py`, so the file loads in the benchmarks and the phone apps.
