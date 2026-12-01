"""Build the fine-tuning set: merge the labelled sources, apply one system prompt, check the labels.

Usage (from the repository root):
    uv run finetune/prepare_data.py
    uv run finetune/prepare_data.py --rules spec/system_prompt_variants/variant1.txt
    uv run finetune/prepare_data.py --rules spec/system_prompt_variants/variant1.txt --keep-rule-breaks

Sources (chat examples, each with a system prompt, the situation and Wilo's reply):
    data/wilo_reactions_v1/train.jsonl     team-labelled time-up situations
    data/wilo_reactions_v1/test.jsonl      held out: only ever goes to the test set
    data/generated/wilo_logs/train.jsonl   reviewed replies from extension logs
                                           (data/wilo_logs_v1/build_from_logs.py), if present

Every example's system prompt is rebuilt as
    <rules>\n\n<memory header>\n<the example's own memory note>
so the model is trained on exactly the rules the extension will send. The rules
come from --rules (a .txt file) or, by default, from spec/wilo_prompt.json, the
file the extension is built from. Train with the same rules the extension uses.

Labels that break the rules every prompt version states are reported, and left
out unless --keep-rule-breaks:
    time-up: minutes above the originally agreed time; decline with minutes;
             grant or counter-offer with 0 minutes
    plan:    minutes above the planned time; accept or ask with a different
             time than planned (a shorter time is a counter_offer)

Writes data/generated/finetune/<name>/train.jsonl and test.jsonl, where <name>
is the rules file's name (e.g. variant1) or "wilo_prompt".
"""

import argparse
import json
import re
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent
PROMPT_PATH = REPO_ROOT / "spec" / "wilo_prompt.json"
REACTIONS = REPO_ROOT / "data" / "wilo_reactions_v1"
LOGS_TRAIN = REPO_ROOT / "data" / "generated" / "wilo_logs" / "train.jsonl"
OUT_ROOT = REPO_ROOT / "data" / "generated" / "finetune"

TIME_UP_FIELDS = ["relation", "assessment", "decision", "minutes", "message"]
PLAN_FIELDS = ["assessment", "decision", "minutes", "message"]


def read_jsonl(path: Path, source: str) -> list[dict]:
    if not path.exists():
        return []
    return [{**json.loads(line), "source": source} for line in path.read_text().splitlines() if line.strip()]


def with_rules(example: dict, rules: str, header: str) -> dict:
    """The example with its system prompt rebuilt from `rules` and its own memory note."""
    system = example["messages"][0]
    if system["role"] != "system" or f"\n\n{header}\n" not in system["content"]:
        raise ValueError("first message is not a system prompt with a memory note")
    note = system["content"].split(f"\n\n{header}\n", 1)[1]
    return {**example, "messages": [{"role": "system", "content": f"{rules}\n\n{header}\n{note}"}, *example["messages"][1:]]}


def number(text: str, label: str) -> int | None:
    m = re.search(rf"^{label}: (\d+) minutes", text, re.MULTILINE)
    return int(m.group(1)) if m else None


def problems(example: dict) -> list[str]:
    """Format errors (fatal) and rule breaks in the last reply, as text."""
    situation = example["messages"][-2]["content"]
    try:
        reply = json.loads(example["messages"][-1]["content"])
    except ValueError:
        return ["format: reply is not JSON"]
    plan = "The user is starting a session." in situation
    fields = PLAN_FIELDS if plan else TIME_UP_FIELDS
    if list(reply) != fields:
        return [f"format: reply fields {list(reply)}, expected {fields}"]
    decision, minutes = reply["decision"], reply["minutes"]
    if not isinstance(minutes, int) or minutes < 0:
        return [f"format: minutes {minutes!r}"]

    found = []
    if plan:
        planned = number(situation, "Planned time")
        if minutes > planned:
            found.append(f"rule: {minutes} min, more than the {planned} planned")
        if decision in ("accept", "ask") and minutes != planned:
            found.append(f"rule: {decision} with {minutes} min, but {planned} were planned")
    else:
        agreed = number(situation, "Agreed time")
        if decision == "decline" and minutes != 0:
            found.append(f"rule: decline with {minutes} min")
        if decision != "decline" and minutes == 0:
            found.append(f"rule: {decision} with 0 min")
        if decision != "decline" and minutes > agreed:
            found.append(f"rule: {decision} {minutes} min, more than the {agreed} originally agreed")
    return found


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--rules", type=Path, help="system prompt rules (.txt); default: spec/wilo_prompt.json")
    parser.add_argument("--keep-rule-breaks", action="store_true", help="keep labels that break the rules")
    args = parser.parse_args(argv)

    prompt = json.loads(PROMPT_PATH.read_text())
    rules = (args.rules.read_text() if args.rules else prompt["rules"]).strip()
    header = prompt["memory_header"]
    name = args.rules.stem if args.rules else "wilo_prompt"

    sets = {
        "train": read_jsonl(REACTIONS / "train.jsonl", "wilo_reactions_v1") + read_jsonl(LOGS_TRAIN, "wilo_logs"),
        "test": read_jsonl(REACTIONS / "test.jsonl", "wilo_reactions_v1"),
    }
    out_dir = OUT_ROOT / name
    out_dir.mkdir(parents=True, exist_ok=True)
    fatal = False
    for split, examples in sets.items():
        kept, dropped = [], []
        for ex in examples:
            found = problems(ex)
            if any(p.startswith("format") for p in found):
                print(f"error: {split} {ex['id']}: {'; '.join(found)}", file=sys.stderr)
                fatal = True
                continue
            if found and not args.keep_rule_breaks:
                dropped.append((ex["id"], found))
                continue
            kept.append(with_rules(ex, rules, header))
        (out_dir / f"{split}.jsonl").write_text("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in kept))

        by_source = {}
        for x in kept:
            by_source[x["source"]] = by_source.get(x["source"], 0) + 1
        print(f"{split}.jsonl: {len(kept)} examples {by_source}")
        for ex_id, found in dropped:
            print(f"    left out {ex_id}: {'; '.join(found)}")

    print(f"rules: {len(rules.split())} words, from {args.rules or PROMPT_PATH}")
    if args.rules and rules != prompt["rules"].strip():
        print("note: these rules differ from spec/wilo_prompt.json, which the extension sends. "
              "Update that file before using a model trained on them.")
    print(f"written to {out_dir}")
    return 1 if fatal else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
