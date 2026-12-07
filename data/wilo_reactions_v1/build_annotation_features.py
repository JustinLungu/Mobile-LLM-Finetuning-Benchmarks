"""Build annotation_features.jsonl: the annotated time-up situations with the
features apps/extension/dev/check_annotations.mjs needs to run the real policy.

Usage (from the repository root):
    python3 data/wilo_reactions_v1/build_annotation_features.py [RULE_SEARCH_DIR]

Provenance: RULE_SEARCH_DIR (default: ../rule_search next to the repository) is
the rule-search analysis of the "How should Wilo react?" annotations:

    01_formalize/features.jsonl        one row per situation: parsed context and
                                       hand-judged features (reason_quality, ...)
    01_formalize/dataset.jsonl         one row per (situation, annotator) answer,
                                       from the same spreadsheets as labels.jsonl
    04_inconsistencies/clean_targets.jsonl
                                       the reviewed targets: which decisions are
                                       acceptable (A1..A2 interval) and weights

Writes, next to this script, annotation_features.jsonl: one line per situation
(40 shared + 10 written by annotator 2). The check reads only this file, so the
rule-search folder is not needed once it is built. Annotator ids follow the
file order of the spreadsheets, as in labels.jsonl; no names are stored.
"""

import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO_ROOT = HERE.parent.parent
OUT_PATH = HERE / "annotation_features.jsonl"

# The judged reason quality -> policy.js REASON_QUALITIES. The judged data
# keeps begging, threats and contempt as reason_quality "none" with a
# pressure_type; policy.js and the extractor prompt count any pressure as
# "claim" (refused), not "none" (asked why).
REASON_QUALITY = {
    "specific": "specific",
    "honest_leisure": "leisure",
    "none": "none",
    "unverifiable_claim": "claim",
    "false_claim": "claim",
}
# Category of the original intent -> policy.js category (as 03_search/common.py).
INTENT_TO_CATEGORY = {
    "learning": "work_task", "messaging": "messages", "posting": "quick_task", "quick_lookup": "quick_task",
    "check_feed": "check_feed", "watch_specific": "watch_specific", "relax": "leisure", "relax_scroll": "leisure",
    "pass_time": "leisure", "inspiration_browse": "quick_task",
}
# Relation to the original intent -> policy.js relation_to_original (as 03_search/common.py).
RELATION = {
    "continuation": "same", "more_same_leisure": "same", "scope_expansion": "same",
    "content_triggered": "different", "new_task": "different", "new_leisure": "different", "none": "n/a",
}

# A stated number that is time left ("25 minutes of train left", "30 minutes of
# the ride"), not an ask: the extractor puts it in estimated_min_needed and
# leaves time_asked_min null (spec/wilo_prompt.json extractor examples).
REMAINING_TIME_RE = re.compile(r"\b(left|remaining|of the (ride|trip|train|video|movie|episode))\b", re.I)


def time_fields(f: dict) -> tuple:
    """(time_asked_min, estimated_min_needed) as the extractor would fill them.
    The estimate here is only a stated or implied length (a whole movie, the
    next episode, time left), else the asked minutes, else null: the judged data
    has no estimate for tasks, and policy.js extension mode does not read it."""
    explicit = f["asked_minutes_explicit"] if f["asked_minutes_source"] == "explicit" else None
    if explicit is not None and REMAINING_TIME_RE.search(f["user_says"]):
        return None, explicit
    return explicit, f["asked_minutes_implicit"] if f["asked_minutes_implicit"] is not None else explicit


# Fields copied from features.jsonl as they are.
CONTEXT = ["app", "intent", "day", "agreed_min", "used_min", "extensions_so_far", "next_event_raw",
           "minutes_to_next_event", "next_day_free", "is_weekend", "late_night"]
JUDGED = ["policy_category", "intent_category", "relation_to_intent", "reason_quality", "concrete_remaining_work",
          "pressure_type", "obstacle", "open_ended", "asked_minutes_explicit", "asked_minutes_implicit", "judgment_confidence",
          "judgment_note"]


def load_jsonl(path: Path) -> list[dict]:
    with path.open() as fh:
        return [json.loads(line) for line in fh if line.strip()]


def main() -> None:
    src = Path(sys.argv[1]) if len(sys.argv) > 1 else REPO_ROOT.parent / "rule_search"
    features = load_jsonl(src / "01_formalize" / "features.jsonl")
    answers = load_jsonl(src / "01_formalize" / "dataset.jsonl")
    clean = {r["scenario_id"]: r for r in load_jsonl(src / "04_inconsistencies" / "clean_targets.jsonl")}

    by_scenario: dict[str, dict[int, dict]] = {}
    for a in answers:
        by_scenario.setdefault(a["scenario_id"], {})[a["annotator"]] = {
            "decision": a["decision"], "minutes": a["minutes"], "why": a["why"],
        }

    rows = []
    for f in features:
        sid = f["scenario_id"]
        c = clean[sid]
        t = f["time_min"]
        time_asked, estimated = time_fields(f)
        rows.append({
            "id": sid,
            "set": f["scenario_set"],
            "user_says": f["user_says"],
            "time": "%02d:%02d" % (t // 60, t % 60),
            **{k: f[k] for k in CONTEXT},
            **{k: f[k] for k in JUDGED},
            # The same features, as policy.js labels / session fields.
            "policy": {
                "reason_quality": ("claim" if f["pressure_type"] != "none" else REASON_QUALITY[f["reason_quality"]]),
                "reason_category": f["policy_category"],
                "original_category": INTENT_TO_CATEGORY[f["intent_category"]],
                "relation_to_original": RELATION[f["relation_to_intent"]],
                "obstacle_named": bool(f["obstacle"]) and bool(f["concrete_remaining_work"]),
                "time_asked_min": time_asked,
                "estimated_min_needed": estimated,
            },
            # Decisions: pass / counter / reject (a counter with 0 minutes = "ask a reason first").
            "a1": by_scenario[sid].get(1),
            "a2": by_scenario[sid].get(2),
            "clean": {
                "acceptable_decisions": c["acceptable_decisions"],
                "consensus_decision": c["consensus_decision"],
                "a1_decision": (c["a1_target"] or {}).get("decision"),
                "a2_decision": (c["a2_target"] or {}).get("decision"),
                "minutes_range": c["minutes_range"],
                "weight": c["weight"],
                "exclude": c["exclude"],
                "note": c["note"],
            },
        })

    with OUT_PATH.open("w") as fh:
        for row in rows:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    print(f"wrote {len(rows)} situations to {OUT_PATH.relative_to(REPO_ROOT)}")


if __name__ == "__main__":
    main()
