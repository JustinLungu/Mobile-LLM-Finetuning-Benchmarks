"""Prepare the Wilo extension for desktop browsers.

Usage (from the repository root):
    uv run apps/extension/setup.py

Does two things:
1. Downloads wllama (llama.cpp compiled to WebAssembly) at a pinned version,
   checks it against its published checksums, and prepares local workers in vendor/.
2. Writes generated/config.js: Wilo's rules (from spec/wilo_prompt.json) and
   the model download links (from models/registry.yaml), so the extension uses
   exactly the same prompt and model files as the benchmarks and training data.

Both folders are git-ignored; re-run this after changing either source file.

    uv run apps/extension/setup.py --zip

also packs the ready-to-load extension into dist/wilo-extension.zip,
the file testers get: the `wilo-extension` folder to load in Chrome, and
"Wilo tester guide.html" (guide/tester-guide.html with its pictures built in).

Use --browser brave, --browser firefox, --browser safari, or --browser all to
build browser-specific extension folders in dist/.
"""

import argparse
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

WLLAMA_VERSION = "4.0.0"
WLLAMA_URL = f"https://registry.npmjs.org/@wllama/wllama/-/wllama-{WLLAMA_VERSION}.tgz"
# The npm registry's published SHA-512 of the tarball.
WLLAMA_SHA512 = "fIDWRlHPT9J+kLQouL0PPSVYfrnNz3WkKRA2QvJCW+gd8Fk50MNfe1tj/per7EG60CQwd8gFvaK/DoHHzttnJA=="
WLLAMA_FILES = {"package/esm/index.js": "index.upstream.js", "package/esm/wasm/wllama.wasm": "wllama.wasm"}



WLLAMA_COMPAT_URL = f"https://registry.npmjs.org/@wllama/wllama-compat/-/wllama-compat-{WLLAMA_VERSION}.tgz"
WLLAMA_COMPAT_SHA512 = "bE6VOBRrDhpU11gfMfQ2Xsf7DJSWtiqJeRPt1mZq0EAov4LoJ0Z3ZnYP9eRFMAIcDo6BJW6ek0vAMtUE6QjVIQ=="
WLLAMA_COMPAT_FILES = {"package/wasm/wllama.wasm": "wllama.wasm"}


def fetch_runtime(vendor: Path, url: str, checksum: str, files: dict) -> None:
    stamp = vendor / "VERSION"
    if stamp.is_file() and stamp.read_text(encoding="utf-8").strip() == WLLAMA_VERSION and all(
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
    stamp.write_text(WLLAMA_VERSION + "\n", encoding="utf-8")
    print(f"wllama: checksum OK, files in {vendor.relative_to(HERE)}")


UPLOAD_LINK = HERE / "upload-link.txt"


def upload_target() -> dict | None:
    """The SWITCHdrive upload-only share from upload-link.txt (committed; the link is public by design).

    The file holds one line, the share link, e.g. https://drive.switch.ch/index.php/s/AbC123.
    Testers' extensions upload to it with Nextcloud's public WebDAV.
    """
    if not UPLOAD_LINK.exists():
        return None
    link = UPLOAD_LINK.read_text(encoding="utf-8").strip()
    match = re.fullmatch(r"(https://[^/]+)(?:/index\.php)?/s/([A-Za-z0-9]+)/?", link)
    if not match:
        raise SystemExit(f"error: {UPLOAD_LINK.name} should hold a share link like https://drive.switch.ch/index.php/s/AbC123, got {link!r}")
    return {"base": match.group(1), "token": match.group(2)}


def write_config() -> None:
    # The memory note is per user: the extension adds the user's own note after
    # memory_header, in place of the training data's example.
    spec = json.loads((REPO_ROOT / "spec" / "wilo_prompt.json").read_text(encoding="utf-8"))
    registry = yaml.safe_load((REPO_ROOT / "models" / "registry.yaml").read_text(encoding="utf-8"))["models"]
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
        f"export const CONFIG = {json.dumps(config, indent=2, ensure_ascii=False)};\n",
        encoding="utf-8",
    )
    upload = config["upload"]
    where = f"uploads to {upload['base']}" if upload else f"no {UPLOAD_LINK.name}: conversations are saved as a file"
    print(f"generated/config.js written ({len(models)} models, {where})")


# Developer-only files that testers don't need.
NOT_SHIPPED = {"setup.py", "dev", "dist", ".gitignore", "README.md", "IMPROVEMENTS.md", "guide", "upload-link.txt"}
GUIDE = HERE / "guide" / "tester-guide.html"
PACKAGED_GUIDE = "Wilo tester guide.html"


def guide_single_file() -> str:
    """The tester guide with its pictures built in, so it's one file to send."""
    html = GUIDE.read_text(encoding="utf-8")

    def inline(match):
        data = base64.b64encode((GUIDE.parent / match.group(1)).read_bytes()).decode()
        return f'src="data:image/png;base64,{data}"'

    return re.sub(r'src="(img/[^"]+\.png)"', inline, html)


def extension_files():
    for entry in sorted(HERE.iterdir()):
        if entry.name in NOT_SHIPPED | {"vendor", "__pycache__"}:
            continue
        for path in sorted(entry.rglob("*")) if entry.is_dir() else (entry,):
            rel = path.relative_to(HERE)
            if rel.parts[:2] == ("generated", "adapters") and len(rel.parts) != 3:
                continue  # the converter stages files in subdirectories before publishing them
            if path.is_file() and "__pycache__" not in rel.parts:
                yield path, rel
    for name in (
        "index.js", "wllama.wasm", "compat/wllama.wasm",
        "standard-worker.js", "standard-pthread.js", "compat-worker.js", "compat-pthread.js",
    ):
        rel = Path("vendor") / name
        yield HERE / rel, rel


def read_wasm_size(stream: io.BytesIO) -> int:
    """Read an unsigned LEB128 value from a WebAssembly section header."""
    size = 0
    for shift in range(0, 35, 7):
        value = stream.read(1)
        if not value:
            break
        byte = value[0]
        size |= (byte & 127) << shift
        if byte < 128:
            return size
    raise ValueError("Invalid WebAssembly section size")


def embedded_worker(wasm: Path) -> str:
    stream = io.BytesIO(wasm.read_bytes())
    if stream.read(8) != b"\x00asm\x01\x00\x00\x00":
        raise ValueError(f"Invalid WebAssembly header in {wasm}")
    while section := stream.read(1):
        end = read_wasm_size(stream) + stream.tell()
        if section == b"\x00" and stream.read(read_wasm_size(stream)) == b"wllama_js":
            return stream.read(end - stream.tell()).decode("utf-8")
        stream.seek(end)
    raise ValueError(f"Missing wllama_js section in {wasm}")


def prepare_portable_workers(vendor: Path) -> None:
    """Emit the pinned runtime's inline workers as packaged extension scripts."""
    source = (vendor / "index.upstream.js").read_text(encoding="utf-8")

    def constant(name):
        match = re.search(rf'^var {name} = ("(?:[^"\\]|\\.)*");$', source, re.MULTILINE)
        if not match:
            raise ValueError(f"wllama {WLLAMA_VERSION} is missing {name}")
        return json.loads(match[1])

    def template(name):
        body = source.split(f"var {name} = `", 1)[1].split("`;", 1)[0]
        # These pinned templates only escape literal backslashes.
        if "\\" in body.replace("\\\\", ""):
            raise ValueError(f"Unexpected escape in wllama {WLLAMA_VERSION} {name}")
        return body.replace("\\\\", "\\")

    stub = template("JSPI_STUB")
    poll_patch = template("WEBGPU_POLL_PATCH_CODE")
    rpc = constant("RPC_TRANSPORT_WORKER_CODE")
    worker_logic = constant("LLAMA_CPP_WORKER_CODE")
    bootstrap = """const RUN_OPTIONS = JSON.parse(new URL(location.href).searchParams.get("options"));
if (RUN_OPTIONS.noWebGPU) {
  try {
    Object.defineProperty(WorkerNavigator.prototype, "gpu", { get: () => ({ requestAdapter: async () => null }) });
  } catch {}
}
"""
    for name, wasm in (("standard", vendor / "wllama.wasm"), ("compat", vendor / "compat" / "wllama.wasm")):
        runtime = stub + embedded_worker(wasm)
        main = runtime.replace("var Module", "var ___Module", 1)
        (vendor / f"{name}-worker.js").write_text(
            f"{bootstrap}\n{poll_patch}\nfunction wModuleInit() {{\n{main}\n; return Module; }}\n{rpc}\n{worker_logic}",
            encoding="utf-8",
        )
        (vendor / f"{name}-pthread.js").write_text(f"{bootstrap}\n{rpc}\n{runtime}", encoding="utf-8")

    start = source.index("      let wasmModule;", source.index("  moduleInit(ggufFiles, rpc)"))
    end = source.index("      this.worker.onmessage", start)
    source = source[:start] + """      const wasmModule = yield this.compileWasm();
      this.throwIfExited();
      const variant = this.resources.compat ? "compat" : "standard";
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
    source, replacements = re.subn(
        r'new Blob\(\[RPC_TRANSPORT_WORKER_CODE, ";\\n", moduleCode\], \{\s*type: "text/javascript"\s*\}\)',
        'workerPath("pthread")',
        source,
    )
    if replacements != 1:
        raise ValueError(f"Unexpected pthread worker layout in wllama {WLLAMA_VERSION}")
    # Firefox releases without JSPI need Asyncify for GPU access.
    source = source.replace(
        "if (isFirefox() ? !isSupportRelaxedSIMD() : needCompat()) {",
        "if (isFirefox() ? !isSupportJSPI() || !isSupportRelaxedSIMD() : needCompat()) {",
    ).replace("if (isFirefox() && !isSupportJSPI()) {", "if (isFirefox() && !workerResources.compat && !isSupportJSPI()) {")
    (vendor / "index.js").write_text(source, encoding="utf-8")


def build_browser(browser: str) -> Path:
    out = HERE / "dist" / f"wilo-{browser}"
    for path, rel in extension_files():
        destination = out / rel
        destination.parent.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(path, destination)
    if browser in ("firefox", "safari"):
        path = out / "manifest.json"
        manifest = json.loads(path.read_text(encoding="utf-8"))
        manifest.pop("key")
        manifest["permissions"].remove("offscreen")
        manifest["background"] = {"scripts": ["background.js"], "type": "module"}
        if browser == "firefox":
            manifest["browser_specific_settings"] = {
                "gecko": {
                    "id": "wilo@mobile-llm-finetuning-benchmarks",
                    "strict_min_version": "140.0",
                }
            }
        path.write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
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
        z.writestr(PACKAGED_GUIDE, guide_single_file())
    print(f"Packed {out.relative_to(REPO_ROOT)} ({out.stat().st_size / 1e6:.1f} MB)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Prepare the Wilo extension for desktop browsers.")
    parser.add_argument("--zip", action="store_true", help="also pack it into dist/ for testers")
    browsers = ("brave", "firefox", "safari")
    parser.add_argument("--browser", choices=("chrome", *browsers, "all"), default="chrome")
    args = parser.parse_args()
    fetch_runtime(HERE / "vendor", WLLAMA_URL, WLLAMA_SHA512, WLLAMA_FILES)
    fetch_runtime(HERE / "vendor" / "compat", WLLAMA_COMPAT_URL, WLLAMA_COMPAT_SHA512, WLLAMA_COMPAT_FILES)
    prepare_portable_workers(HERE / "vendor")
    write_config()
    if args.zip and args.browser in ("chrome", "all"):
        make_zip()
    for browser in browsers:
        if args.browser in (browser, "all"):
            folder = build_browser(browser)
            if args.zip:
                archive = folder.with_suffix(".zip")
                with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as z:
                    for _, rel in extension_files():
                        z.write(folder / rel, rel)
                    z.writestr(PACKAGED_GUIDE, guide_single_file())
                print(f"Packed {archive.relative_to(REPO_ROOT)}")
