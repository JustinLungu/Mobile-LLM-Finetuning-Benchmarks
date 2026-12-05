"""Interleave the single-turn and multi-turn Wilo batches for joint training."""

import hashlib
import json
from pathlib import Path
import random

ROOT = Path(__file__).resolve().parents[1]
GENERATED = ROOT / "data" / "generated"
SOURCES = (
    (GENERATED / "wilo-500" / "wilo-synthetic-500.jsonl", 500),
    (GENERATED / "wilo-multiturn-1000" / "wilo-multiturn-1000.jsonl", 1000),
)
OUTPUT = GENERATED / "wilo-mixed-1500"


def main():
    rows = []
    sources = []
    for path, count in SOURCES:
        data = path.read_bytes()
        batch = [json.loads(line) for line in data.splitlines() if line.strip()]
        if len(batch) != count:
            raise ValueError(f"Expected {count} rows in {path}")
        for row in batch:
            messages = row["messages"]
            if [m["role"] for m in messages] != ["system"] + ["user", "assistant"] * ((len(messages) - 1) // 2):
                raise ValueError(f"Unexpected message sequence in {path}")
            if (len(messages) > 3) != (count == 1000):
                raise ValueError(f"Unexpected conversation length in {path}")
        rows.extend(batch)
        sources.append({"path": str(path.relative_to(ROOT)), "rows": count, "sha256": hashlib.sha256(data).hexdigest()})

    # Keep the prompt contract consistent even though the two releases
    # describe the final diagnostic rubric paragraph slightly differently.
    multi_rubric = rows[-1]["messages"][0]["content"].rsplit("\n", 1)[1]
    for row in rows:
        system = row["messages"][0]
        prefix, old_rubric = system["content"].rsplit("\n", 1)
        if not old_rubric.startswith(("For content_relevance,", "Use prior turns")):
            raise ValueError("Unrecognized diagnostic rubric")
        system["content"] = prefix + "\n" + multi_rubric.strip()
    if len({json.dumps(row["messages"][:-1], sort_keys=True) for row in rows}) != len(rows):
        raise ValueError("Duplicate training contexts")

    seed = 23
    random.Random(seed).shuffle(rows)
    OUTPUT.mkdir(parents=True, exist_ok=True)
    destination = OUTPUT / "wilo-mixed-1500.jsonl"
    destination.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows), encoding="utf-8")
    (OUTPUT / "manifest.json").write_text(json.dumps({
        "seed": seed, "rows": len(rows), "sources": sources,
        "sha256": hashlib.sha256(destination.read_bytes()).hexdigest(),
    }, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {len(rows)} rows to {destination.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
