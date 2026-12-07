"""Score Wilo v2 replays (eval/replay_wilo_v2.mjs) with the workbook validation scorer.

v2 has no diagnostic fields, so they are filled with "not_assessed" and the
diagnostics section of the report is not meaningful.
Usage: python eval/score_wilo_v2.py OUT_DIR RESPONSES.jsonl [...]
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import validate_wilo_workbooks as v  # noqa: E402

out = Path(sys.argv[1])
out.mkdir(parents=True, exist_ok=True)
schema = {
    "type": "object",
    "properties": {
        "decision": {"type": "string", "enum": ["grant", "counter_offer", "decline"]},
        "minutes": {"type": "integer", "minimum": 0, "maximum": 240},
        "message": {"type": "string"},
        **{k: {"type": "string", "enum": ["not_assessed"]} for k in v.DIAGNOSTICS},
    },
}
schema["required"] = list(schema["properties"])
contract = {"system": "Wilo v2 pipeline (extract -> policy -> write), see spec/wilo_prompt.json", "schema": schema}
(out / "contract.json").write_text(json.dumps(contract, indent=2) + "\n")

paths = []
for src in map(Path, sys.argv[2:]):
    rows = []
    for row in v.read_jsonl(src):
        raw = json.loads(row["raw"])
        raw.update({k: "not_assessed" for k in v.DIAGNOSTICS})
        rows.append({"id": row["id"], "raw": json.dumps(raw, ensure_ascii=False)})
    dst = out / src.name
    if dst.resolve() != src.resolve():
        v.write_jsonl(dst, rows)
    paths.append(dst)

cases = v.read_jsonl(v.DEFAULT_DATA)
v.report(cases, v.grade(cases, contract, paths, out), out,
         run_description="Wilo v2 (ariane-dev): the extension's background.js pipeline replayed with a local llama-server; "
                         "plan reviewed then accepted with the agreed minutes, extensions count set, then the time-up request.")
