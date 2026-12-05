"""Prepare the Wilo extension for desktop browsers.

Usage (from the repository root):
    uv run apps/extension/setup.py

Does two things:
1. Downloads wllama (llama.cpp compiled to WebAssembly) at a pinned version,
   checks it against its published checksum, and copies the two files the
   extension needs into vendor/.
2. Writes generated/config.js: Wilo's rules (from spec/wilo_prompt.json) and
   the model download links (from models/registry.yaml), so the extension uses
   exactly the same prompt and model files as the benchmarks and training data.

Both folders are git-ignored; re-run this after changing either source file.

    uv run apps/extension/setup.py --zip

also packs the ready-to-load extension into dist/wilo-extension.zip,
the file testers get: the `wilo-extension` folder to load in Chrome, and
"Wilo tester guide.html" (guide/tester-guide.html with its pictures built in).

Use --browser firefox, --browser safari, or --browser all to also build
browser-specific extension folders in dist/.
"""

import argparse
import ast
import base64
import hashlib
import io
import json
import re
import shutil
import tarfile
import urllib.request
import zipfile
from pathlib import Path

import yaml

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent.parent

WLLAMA_VERSION = "3.13.0"
WLLAMA_URL = f"https://registry.npmjs.org/@wllama/wllama/-/wllama-{WLLAMA_VERSION}.tgz"
# The npm registry's published SHA-512 of the tarball.
WLLAMA_SHA512 = "ZvoRdQAn+E+18EvQ9qS036gudiI9rbZRBJgG/qNICPPwrA0Y6SMMdbziz/j7K/0WxcbJlhaRraVIYsnEy732NA=="
WLLAMA_FILES = {"package/esm/index.js": "index.js", "package/esm/wasm/wllama.wasm": "wllama.wasm"}



WLLAMA_COMPAT_URL = f"https://registry.npmjs.org/@wllama/wllama-compat/-/wllama-compat-{WLLAMA_VERSION}.tgz"
WLLAMA_COMPAT_SHA512 = "MSWwyzVXpwkstvIGzOsQ9jlRm8kY5S5J0Gdw4E6M9mXqhgO/5tj+YNfxSoqN1GvsAOwui95JPtwX3hO6VZkbzg=="
WLLAMA_COMPAT_FILES = {"package/wasm/wllama.js": "wllama.js", "package/wasm/wllama.wasm": "wllama.wasm"}


def fetch_runtime(vendor: Path, url: str, checksum: str, files: dict) -> None:
    stamp = vendor / "VERSION"
    if stamp.is_file() and stamp.read_text().strip() == WLLAMA_VERSION and all(
        (vendor / name).is_file() for name in files.values()
    ):
        print(f"wllama {WLLAMA_VERSION}: already in {vendor.relative_to(HERE)}")
        return
    print(f"Downloading wllama {WLLAMA_VERSION} for {vendor.relative_to(HERE)}...")
    with urllib.request.urlopen(url, timeout=120) as response:
        data = response.read()
    digest = base64.b64encode(hashlib.sha512(data).digest()).decode()
    if digest != checksum:
        raise SystemExit(f"error: wllama checksum mismatch (got {digest})")
    vendor.mkdir(parents=True, exist_ok=True)
    with tarfile.open(fileobj=io.BytesIO(data)) as tar:
        for member, name in files.items():
            (vendor / name).write_bytes(tar.extractfile(member).read())
    stamp.write_text(WLLAMA_VERSION + "\n")
    print(f"wllama: checksum OK, files in {vendor.relative_to(HERE)}")


UPLOAD_LINK = HERE / "upload-link.txt"


def upload_target() -> dict | None:
    """The SWITCHdrive upload-only share from upload-link.txt (committed; the link is public by design).

    The file holds one line, the share link, e.g. https://drive.switch.ch/index.php/s/AbC123.
    Testers' extensions upload to it with Nextcloud's public WebDAV.
    """
    if not UPLOAD_LINK.exists():
        return None
    link = UPLOAD_LINK.read_text().strip()
    match = re.fullmatch(r"(https://[^/]+)(?:/index\.php)?/s/([A-Za-z0-9]+)/?", link)
    if not match:
        raise SystemExit(f"error: {UPLOAD_LINK.name} should hold a share link like https://drive.switch.ch/index.php/s/AbC123, got {link!r}")
    return {"base": match.group(1), "token": match.group(2)}


def write_config() -> None:
    # The memory note is per user: the extension adds the user's own note after
    # memory_header, in place of the training data's example.
    spec = json.loads((REPO_ROOT / "spec" / "wilo_prompt.json").read_text())
    registry = yaml.safe_load((REPO_ROOT / "models" / "registry.yaml").read_text())["models"]
    models = []
    for key, model in registry.items():
        gguf = model["gguf"]
        models.append({
            "key": key,
            "name": model["display_name"],
            "url": f"https://huggingface.co/{gguf['repo']}/resolve/{gguf['revision']}/{gguf['file']}",
            "sizeBytes": gguf["size_bytes"],
        })
    for model in list(models):
        key = model["key"]
        if (HERE / "generated" / "adapters" / f"{key}.gguf").is_file():
            models.append({
                **model,
                "key": f"{key}-wilo-lora",
                "name": f"{model['name']} · Wilo fine-tuned",
                "adapter": f"generated/adapters/{key}.gguf",
            })
    config = {
        "rules": spec["rules"],
        "memoryHeader": spec["memory_header"],
        "maxTokens": spec["max_tokens"],
        "models": models,
        # Best judgment of the base models in our browser tests (README).
        "defaultModel": "llama3.2-3b",
        # Where "Send my conversations" uploads to (None: it saves a file instead).
        "upload": upload_target(),
    }
    out = HERE / "generated"
    out.mkdir(exist_ok=True)
    (out / "config.js").write_text(
        "// Generated by apps/extension/setup.py from spec/wilo_prompt.json and\n"
        "// models/registry.yaml. Don't edit by hand: re-run the script.\n"
        f"export const CONFIG = {json.dumps(config, indent=2, ensure_ascii=False)};\n"
    )
    upload = config["upload"]
    where = f"uploads to {upload['base']}" if upload else f"no {UPLOAD_LINK.name}: conversations are saved as a file"
    print(f"generated/config.js written ({len(models)} models, {where})")


# Developer-only files that testers don't need.
NOT_SHIPPED = {"setup.py", "dev", "dist", ".gitignore", "README.md", "IMPROVEMENTS.md", "guide", "upload-link.txt"}
GUIDE = HERE / "guide" / "tester-guide.html"


def guide_single_file() -> str:
    """The tester guide with its pictures built in, so it's one file to send."""
    html = GUIDE.read_text()

    def inline(match):
        data = base64.b64encode((GUIDE.parent / match.group(1)).read_bytes()).decode()
        return f'src="data:image/png;base64,{data}"'

    return re.sub(r'src="(img/[^"]+\.png)"', inline, html)


def extension_files():
    for path in sorted(HERE.rglob("*")):
        rel = path.relative_to(HERE)
        if rel.parts[:2] == ("generated", "adapters") and len(rel.parts) != 3:
            continue  # the converter stages files in subdirectories before publishing them
        if path.is_file() and rel.parts[:2] != ("vendor", "compat") and rel.parts[0] not in NOT_SHIPPED and "__pycache__" not in rel.parts:
            yield path, rel


def enable_wllama_adapters(vendor: Path) -> None:
    """Put an adapter blob in the worker filesystem before llama.cpp loads it."""
    path = vendor / "index.js"
    source = path.read_text()
    marker = "      yield this.proxy.moduleInit(modelFiles.all);"
    if "params.wiloAdapterBlob" in source:
        return
    if source.count(marker) != 1:
        raise ValueError(f"Unexpected file loading path in wllama {WLLAMA_VERSION}")
    path.write_text(source.replace(marker, """      if (params.wiloAdapterBlob) {
        modelFiles.all.push({ blob: params.wiloAdapterBlob, name: "wilo-adapter.gguf" });
      }
""" + marker))


def prepare_portable_workers(vendor: Path) -> None:
    """Emit the pinned runtime's inline workers as packaged extension scripts."""
    path = vendor / "index.js"
    source = path.read_text()

    def constant(name):
        match = re.search(rf'^var {name} = ("(?:[^"\\]|\\.)*");$', source, re.MULTILINE)
        if not match:
            raise ValueError(f"wllama {WLLAMA_VERSION} is missing {name}")
        return json.loads(match[1])

    stub = source.split("var JSPI_STUB = `", 1)[1].split("`;", 1)[0]
    worker_logic = constant("LLAMA_CPP_WORKER_CODE")
    standard_literal = re.search(r"^var WLLAMA_EMSCRIPTEN_CODE = ('(?:[^'\\]|\\.)*');$", source, re.MULTILINE)
    if not standard_literal:
        raise ValueError(f"wllama {WLLAMA_VERSION} is missing its standard worker")
    standard = ast.literal_eval(standard_literal[1])
    compat = (vendor / "compat" / "wllama.js").read_text()
    bootstrap = """const RUN_OPTIONS = JSON.parse(new URL(location.href).searchParams.get("options"));
if (RUN_OPTIONS.noWebGPU) {
  try {
    Object.defineProperty(WorkerNavigator.prototype, "gpu", { get: () => ({ requestAdapter: async () => null }) });
  } catch {}
}
"""
    for name, native in (("standard", standard), ("compat", compat)):
        runtime = stub + native
        main = runtime.replace("var Module", "var ___Module", 1)
        (vendor / f"{name}-worker.js").write_text(
            bootstrap + "function wModuleInit() {\n" + main + "\n; return Module; }\n" + worker_logic
        )
        (vendor / f"{name}-pthread.js").write_text(bootstrap + runtime)

    start = source.index("      let moduleCode = JSPI_STUB")
    end = source.index("      this.worker.onmessage", start)
    source = source[:start] + """      const variant = this.resources.compat ? "compat" : "standard";
      const options = JSON.stringify({
        pathConfig: { "wllama.wasm": this.resources.wasmPath },
        nbThread: this.nbThread,
        compat: this.resources.compat,
        noWebGPU: this.resources.noWebGPU
      });
      const workerPath = (suffix) => {
        const url = new URL(`./${variant}-${suffix}.js`, import.meta.url);
        url.searchParams.set("options", options);
        return url.href;
      };
      this.worker = new Worker(workerPath("worker"), { type: "module" });
""" + source[end:]
    blob = 'new Blob([moduleCode], { type: "text/javascript" })'
    if source.count(blob) != 1:
        raise ValueError(f"Unexpected pthread worker layout in wllama {WLLAMA_VERSION}")
    path.write_text(source.replace(blob, 'workerPath("pthread")'))


def build_browser(browser: str) -> Path:
    out = HERE / "dist" / f"wilo-{browser}"
    for path, rel in extension_files():
        destination = out / rel
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, destination)
    shutil.copytree(HERE / "vendor" / "compat", out / "vendor" / "compat", dirs_exist_ok=True)
    prepare_portable_workers(out / "vendor")
    path = out / "manifest.json"
    manifest = json.loads(path.read_text())
    manifest.pop("key")
    manifest["permissions"].remove("offscreen")
    manifest["background"] = {"scripts": ["background.js"], "type": "module"}
    manifest["content_security_policy"]["extension_pages"] += "; worker-src 'self'"
    if browser == "firefox":
        manifest["browser_specific_settings"] = {
            "gecko": {
                "id": "wilo@mobile-llm-finetuning-benchmarks",
                "strict_min_version": "140.0",
            }
        }
    path.write_text(json.dumps(manifest, indent=2) + "\n")
    print(f"Prepared {out.relative_to(REPO_ROOT)}")
    return out


def make_zip() -> None:
    if not UPLOAD_LINK.exists():
        print(f"warning: no {UPLOAD_LINK.name}, so testers' conversations won't be sent automatically")
    out = HERE / "dist" / "wilo-extension.zip"
    out.parent.mkdir(exist_ok=True)
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for path, rel in extension_files():
            z.write(path, Path("wilo-extension") / rel)
        # The guide sits next to the folder, so testers see it right after unzipping.
        z.writestr("Wilo tester guide.html", guide_single_file())
    print(f"Packed {out.relative_to(REPO_ROOT)} ({out.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Prepare the Wilo extension for desktop browsers.")
    parser.add_argument("--zip", action="store_true", help="also pack it into dist/ for testers")
    parser.add_argument("--browser", choices=("chrome", "firefox", "safari", "all"), default="chrome")
    args = parser.parse_args()
    fetch_runtime(HERE / "vendor", WLLAMA_URL, WLLAMA_SHA512, WLLAMA_FILES)
    if args.browser != "chrome":
        fetch_runtime(HERE / "vendor" / "compat", WLLAMA_COMPAT_URL, WLLAMA_COMPAT_SHA512, WLLAMA_COMPAT_FILES)
    enable_wllama_adapters(HERE / "vendor")
    write_config()
    if args.zip and args.browser in ("chrome", "all"):
        make_zip()
    for browser in ("firefox", "safari"):
        if args.browser in (browser, "all"):
            folder = build_browser(browser)
            if args.zip:
                print(f"Packed {shutil.make_archive(str(folder), 'zip', root_dir=folder)}")
