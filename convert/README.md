# convert

Merge LoRA adapters into the base model and quantize to 4-bit GGUF for llama.cpp. The same GGUF files are used on iOS and Android.

## Package the trained Wilo adapters for the browser

The extension can apply GGUF LoRA adapters to the exact registered base GGUFs.
The browser build bundles the small adapters and downloads the base weights
through the existing model cache.

With the pinned llama.cpp checkout in `third_party/llama.cpp` and the fine-tuning
Python environment available, run from the repository root.

```bash
.venv/bin/python convert/browser_adapters.py
.venv/bin/python apps/extension/setup.py --browser all --zip
```

The converter checks each adapter's architecture and tensor dimensions against its
training base. The resulting model choices appear under **Advanced** in the Wilo
popup with a **Wilo fine-tuned** label.
