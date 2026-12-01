"""Score a model's judgment on the held-out test set: same decision as the team's label?

Usage (from the repository root):
    uv run eval/score_test_set.py --model llama3.2-3b --data data/generated/finetune/variant1      # base model
    uv run eval/score_test_set.py --gguf outputs/finetune/llama3.2-3b/variant1/llama3.2-3b-variant1-Q4_K_M.gguf \
        --data data/generated/finetune/variant1                                                     # fine-tuned

Run both on the same --data folder: the test set then has the same system prompt
for both, and the difference is the fine-tuning.

Each test example is sent as the extension sends it: same messages, same JSON
schema (so the reply is always valid JSON), same reply limit. Temperature is 0
here (the extension uses 0.3) so scores are repeatable.

Per example and in total:
    decision   same decision as the label (grant / counter_offer / decline, or accept / counter_offer / ask)
    relation   same reason type as the label (time-up only)
    rules      minutes follow the rules (finetune/prepare_data.py lists them)
    minutes    difference from the label's minutes, when the decision matches

Writes every reply to results/judgment/<model file>__<data name>.jsonl (git-ignored).
"""

import argparse
import json
import sys
from pathlib import Path

from llama_server import REPO_ROOT, LlamaServer, ServerError, available_builds, gguf_path, load_registry

sys.path.insert(0, str(REPO_ROOT / "finetune"))
from prepare_data import problems  # noqa: E402

OUT_DIR = REPO_ROOT / "results" / "judgment"

# Same as REPLY_SCHEMA and PLAN_SCHEMA in apps/extension/wilo.js.
REPLY_SCHEMA = {
    "type": "object",
    "properties": {
        "relation": {"type": "string", "enum": ["continuation", "new_task", "leisure_choice", "vague"]},
        "assessment": {"type": "string"},
        "decision": {"type": "string", "enum": ["grant", "counter_offer", "decline"]},
        "minutes": {"type": "integer", "minimum": 0, "maximum": 240},
        "message": {"type": "string"},
    },
    "required": ["relation", "assessment", "decision", "minutes", "message"],
    "additionalProperties": False,
}
PLAN_SCHEMA = {
    "type": "object",
    "properties": {
        "assessment": {"type": "string"},
        "decision": {"type": "string", "enum": ["accept", "counter_offer", "ask"]},
        "minutes": {"type": "integer", "minimum": 0, "maximum": 240},
        "message": {"type": "string"},
    },
    "required": ["assessment", "decision", "minutes", "message"],
    "additionalProperties": False,
}


class SchemaServer(LlamaServer):
    """LlamaServer that constrains replies to a JSON schema, like the extension."""

    schema: dict | None = None

    def _request(self, messages, max_tokens, stream, temperature=0):
        request = super()._request(messages, max_tokens, stream, temperature)
        body = json.loads(request.data)
        body["response_format"] = {"type": "json_schema", "json_schema": {"name": "wilo_reply", "schema": self.schema, "strict": True}}
        request.data = json.dumps(body).encode()
        return request


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    which = parser.add_mutually_exclusive_group(required=True)
    which.add_argument("--model", choices=list(load_registry()), help="base model key (downloaded GGUF)")
    which.add_argument("--gguf", type=Path, help="any GGUF file, e.g. a fine-tuned one")
    parser.add_argument("--data", type=Path, required=True, help="folder with test.jsonl (from finetune/prepare_data.py)")
    parser.add_argument("--build", choices=["cpu", "cuda"], help="llama.cpp build (default: cuda if built, else cpu)")
    args = parser.parse_args(argv)

    builds = available_builds()
    if not builds:
        print("error: no llama.cpp build. Run eval/build_llama_cpp.sh first.", file=sys.stderr)
        return 1
    build = args.build or ("cuda" if "cuda" in builds else "cpu")
    model_path = args.gguf or gguf_path(args.model)
    max_tokens = json.loads((REPO_ROOT / "spec" / "wilo_prompt.json").read_text())["max_tokens"]
    examples = [json.loads(line) for line in (args.data / "test.jsonl").read_text().splitlines() if line.strip()]

    rows = []
    try:
        with SchemaServer(model_path, build=build) as server:
            for ex in examples:
                gold = json.loads(ex["messages"][-1]["content"])
                plan = "relation" not in gold
                server.schema = PLAN_SCHEMA if plan else REPLY_SCHEMA
                response = server.chat(ex["messages"][:-1], max_tokens=max_tokens)
                raw = response["choices"][0]["message"]["content"] or ""
                row = {"id": ex["id"], "gold": gold, "raw": raw}
                try:
                    reply = json.loads(raw)
                    row["reply"] = reply
                    row["decision"] = reply["decision"] == gold["decision"]
                    row["relation"] = None if plan else reply["relation"] == gold["relation"]
                    scored = {**ex, "messages": [*ex["messages"][:-1], {"role": "assistant", "content": raw}]}
                    row["rule_breaks"] = problems(scored)
                    row["minutes_diff"] = abs(reply["minutes"] - gold["minutes"]) if row["decision"] else None
                except (ValueError, KeyError) as e:
                    row.update(reply=None, decision=False, relation=False, rule_breaks=[f"unreadable: {e}"], minutes_diff=None)
                rows.append(row)
                mark = "ok " if row["decision"] else "MISS"
                got = row["reply"]["decision"] if row["reply"] else "?"
                print(f"{mark} {ex['id']:<14} gold {gold['decision']:<13} got {got:<13} {'; '.join(row['rule_breaks'])}")
    except ServerError as e:
        print(f"error: {e}", file=sys.stderr)
        return 1

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    out = OUT_DIR / f"{model_path.stem}__{args.data.name}.jsonl"
    out.write_text("".join(json.dumps(r, ensure_ascii=False) + "\n" for r in rows))

    n = len(rows)
    relations = [r["relation"] for r in rows if r["relation"] is not None]
    diffs = [r["minutes_diff"] for r in rows if r["minutes_diff"] is not None]
    print(f"\n{model_path.name} on {args.data.name}/test.jsonl ({n} examples)")
    print(f"  decision matches label: {sum(r['decision'] for r in rows)}/{n}")
    if relations:
        print(f"  relation matches label: {sum(relations)}/{len(relations)}")
    print(f"  follows the minute rules: {sum(not r['rule_breaks'] for r in rows)}/{n}")
    if diffs:
        print(f"  minutes off by (when decision matches): mean {sum(diffs) / len(diffs):.1f}")
    print(f"  replies: {out}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
