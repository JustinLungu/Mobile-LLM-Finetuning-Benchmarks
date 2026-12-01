"""Turn Wilo extension log exports into fine-tuning examples, through a review sheet.

Usage (from the repository root):
    uv run data/wilo_logs_v1/build_from_logs.py data/generated/logs

Put each person's exports in their own folder, data/generated/logs/<name>/;
every .json file under the folder given is read.

Every reply the model gave (plan reviews and time-up negotiations) becomes one
row of a review sheet. A reviewer marks which rows to use and, for bad replies,
writes the reply Wilo should have given. Running the script again (with the
same or more log files) keeps the answers already in the sheet, adds new rows,
and rebuilds the training file from the rows marked `use = yes`.

Writes to data/generated/wilo_logs/ (git-ignored: logs hold participants' own words):

    turns.jsonl   every model call, rebuilt exactly as the model saw it
                  (system prompt with memory note, earlier turns, situation)
    review.csv    one row per model reply, for the reviewer (kept between runs)
    train.jsonl   chat examples for fine-tuning, same format as
                  data/wilo_reactions_v1/train.jsonl, from rows marked use = yes

Log exports come in two shapes, both accepted: the participant export
{"studyId": ..., "log": [...]} and the plain list from the popup. The same
entry in several exports (they grow over time) is counted once.

Review columns to fill:
    use         yes = train on this row, no = skip it, empty = not reviewed yet
    relation    time-up only: continuation, new_task, leisure_choice or vague
    assessment, decision, minutes, message
                the reply Wilo should give. Prefilled with the model's reply
                when the user rated it good.
    note        free text, not used for training
"""

import argparse
import csv
import json
import sys
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent.parent
OUT_DIR = REPO_ROOT / "data" / "generated" / "wilo_logs"

TURN_KINDS = {"plan-review": "plan", "negotiation": "time-up"}
DECISIONS = {
    "plan": {"accept", "counter_offer", "ask"},
    "time-up": {"grant", "counter_offer", "decline"},
}
RELATIONS = {"continuation", "new_task", "leisure_choice", "vague"}
NEW_USER_NOTE = "Nothing yet: this is a new user."  # what the extension sends without a note

REVIEW_COLUMNS = [
    "id", "kind", "user", "at", "feedback", "history", "situation", "model_reply",
    "use", "relation", "assessment", "decision", "minutes", "message", "note",
]
FILLED_COLUMNS = ["use", "relation", "assessment", "decision", "minutes", "message", "note"]


def log_files(paths: list[Path]) -> list[Path]:
    """The .json files given, and every .json file inside the folders given."""
    files = []
    for p in paths:
        files += sorted(p.rglob("*.json")) if p.is_dir() else [p]
    return files


def read_exports(paths: list[Path]) -> list[dict]:
    """All log entries, each tagged with its user, without duplicates.

    The user is the export's studyId. Plain popup exports have none: there the
    user is the folder the file is in, so keep one folder per person
    (logs/anna/*.json, logs/ben/*.json). Files loose in one shared folder count
    as one person each.
    """
    entries, seen = [], set()
    for path in log_files(paths):
        data = json.loads(path.read_text())
        loose = path.parent.name in ("logs", "")
        fallback = path.stem if loose else path.parent.name
        if isinstance(data, dict):
            user, log = data.get("studyId") or fallback, data["log"]
        else:
            user, log = fallback, data
        for e in log:
            # The same entry in several exports (they grow over time) counts once.
            key = (e.get("kind"), e.get("id"), e.get("at"), json.dumps(e, sort_keys=True) if not e.get("id") else "")
            if key in seen:
                continue
            seen.add(key)
            entries.append({**e, "_user": user})
    entries.sort(key=lambda e: (e["_user"], e["at"]))
    return entries


def rebuild_turns(entries: list[dict]) -> list[dict]:
    """Every model call with the exact messages the model received.

    Follows background.js: a session's history is its plan-review turns, then
    its time-up turns; only turns with a model reply count; a plan without
    `says` starts a new plan; a session end closes the session. Negotiations
    log how many earlier exchanges they sent (historyTurns), which is checked.
    """
    # The full system prompt (rules + memory note) is logged on the
    # conversation entry that holds each turn.
    system_by_turn = {}
    for e in entries:
        if e.get("kind") == "conversation" and e.get("system"):
            for t in e.get("turns", []):
                system_by_turn[t["id"]] = e["system"]
    feedback = {e["id"]: e["good"] for e in entries if e.get("kind") == "feedback"}

    history: dict[tuple, list[dict]] = {}  # (user, site) -> turns sent as history
    last_system: dict[str, str] = {}
    turns = []
    for e in entries:
        stream = (e["_user"], e.get("site"))
        if e.get("kind") == "session-end":
            history[stream] = []
            continue
        kind = TURN_KINDS.get(e.get("kind"))
        if not kind:
            continue
        if not e.get("id"):
            # The earliest extension versions logged replies without an id: they
            # can't be matched to their prompt or rating.
            print(f"note: {e['_user']} {e['at']}: {e.get('model')} reply without an id; skipped", file=sys.stderr)
            continue
        if kind == "plan" and not e.get("says"):
            history[stream] = []  # a new plan starts a new conversation
        earlier = [t for t in history.get(stream, []) if t["raw"]]
        if kind == "time-up":
            sent = e.get("historyTurns", len(earlier))
            if sent > len(earlier):
                print(f"warning: {e['id']} sent {sent} earlier turns, only {len(earlier)} found in the logs", file=sys.stderr)
            earlier = earlier[len(earlier) - sent:] if sent else []

        system = system_by_turn.get(e["id"]) or last_system.get(e["_user"])
        if system is None:
            print(f"warning: no system prompt logged for {e['id']}; skipped", file=sys.stderr)
            continue
        last_system[e["_user"]] = system
        messages = [{"role": "system", "content": system}]
        for t in earlier:
            messages += [{"role": "user", "content": t["situation"]}, {"role": "assistant", "content": t["raw"]}]
        messages.append({"role": "user", "content": e["situation"]})

        turn = {
            "id": e["id"],
            "kind": kind,
            "user": e["_user"],
            "at": e["at"],
            "model": e.get("model"),
            "feedback": {True: "good", False: "bad"}.get(feedback.get(e["id"]), ""),
            "messages": messages,
            "raw": e.get("raw"),
            "reply": e.get("reply"),
            "error": e.get("error"),
        }
        turns.append(turn)
        # Discarded replies (came too late) never joined the session's history.
        if not e.get("discarded"):
            history.setdefault(stream, []).append({"situation": e["situation"], "raw": e.get("raw")})
    return turns


def compact(raw: str | None) -> str:
    try:
        return json.dumps(json.loads(raw), ensure_ascii=False)
    except (TypeError, ValueError):
        return raw or ""


def review_row(turn: dict) -> dict:
    earlier = turn["messages"][1:-1]
    history = "\n---\n".join(
        f"{m['role'].upper()}: {m['content'] if m['role'] == 'user' else compact(m['content'])}" for m in earlier
    )
    row = {
        "id": turn["id"], "kind": turn["kind"], "user": turn["user"], "at": turn["at"],
        "feedback": turn["feedback"], "history": history,
        "situation": turn["messages"][-1]["content"], "model_reply": compact(turn["raw"]),
    }
    row.update({c: "" for c in FILLED_COLUMNS})
    # A reply the user rated good is the default answer; the reviewer can still change it.
    reply = turn["reply"] or {}
    if turn["feedback"] == "good" and turn["raw"]:
        model = json.loads(turn["raw"])  # what the model said, before the extension's caps
        row.update({k: model.get(k, "") for k in ("relation", "assessment", "decision", "minutes", "message")})
        row["use"] = "yes"
    elif not turn["raw"]:
        row["note"] = f"no model reply ({turn['error'] or reply.get('assessment', '')})"
    return row


def read_review(path: Path) -> dict[str, dict]:
    if not path.exists():
        return {}
    with path.open(newline="") as f:
        return {r["id"]: r for r in csv.DictReader(f)}


def write_review(path: Path, rows: list[dict]) -> None:
    with path.open("w", newline="") as f:
        writer = csv.DictWriter(f, fieldnames=REVIEW_COLUMNS)
        writer.writeheader()
        writer.writerows(rows)


def target(row: dict) -> dict:
    """The reply to train on, checked against Wilo's output format."""
    kind = row["kind"]
    decision = row["decision"].strip()
    if decision not in DECISIONS[kind]:
        raise ValueError(f"decision {decision!r} is not one of {sorted(DECISIONS[kind])}")
    minutes = int(row["minutes"])
    if not row["assessment"].strip() or not row["message"].strip():
        raise ValueError("assessment and message must not be empty")
    reply = {}
    if kind == "time-up":
        if row["relation"].strip() not in RELATIONS:
            raise ValueError(f"relation {row['relation']!r} is not one of {sorted(RELATIONS)}")
        reply["relation"] = row["relation"].strip()
    # Same field order as the extension's schema, which fixes the generation order.
    reply.update({
        "assessment": row["assessment"].strip(),
        "decision": decision,
        "minutes": minutes,
        "message": row["message"].strip(),
    })
    return reply


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("logs", nargs="+", type=Path, help="log exports (.json), or folders of them")
    parser.add_argument("--review", type=Path, default=OUT_DIR / "review.csv", help="review sheet (default: %(default)s)")
    args = parser.parse_args(argv)

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    turns = rebuild_turns(read_exports(args.logs))
    (OUT_DIR / "turns.jsonl").write_text("".join(json.dumps(t, ensure_ascii=False) + "\n" for t in turns))

    reviewed = read_review(args.review)
    rows = []
    for turn in turns:
        row = review_row(turn)
        if turn["id"] in reviewed:  # keep the reviewer's answers
            row.update({c: reviewed[turn["id"]].get(c, "") for c in FILLED_COLUMNS})
        rows.append(row)
    write_review(args.review, rows)

    examples, errors = [], 0
    by_id = {t["id"]: t for t in turns}
    for row in rows:
        if row["use"].strip().lower() != "yes":
            continue
        try:
            reply = target(row)
        except (ValueError, KeyError) as e:
            print(f"error: review row {row['id']}: {e}", file=sys.stderr)
            errors += 1
            continue
        examples.append({
            "id": f"log-{row['id']}",
            "kind": row["kind"],
            "messages": by_id[row["id"]]["messages"]
            + [{"role": "assistant", "content": json.dumps(reply, ensure_ascii=False)}],
        })
    (OUT_DIR / "train.jsonl").write_text("".join(json.dumps(x, ensure_ascii=False) + "\n" for x in examples))

    counts = {k: sum(r["kind"] == k for r in rows) for k in ("plan", "time-up")}
    pending = sum(not r["use"].strip() for r in rows)
    print(f"turns.jsonl: {len(turns)} model replies ({counts['plan']} plan reviews, {counts['time-up']} time-up)")
    print(f"review.csv:  {pending} rows still to review ({args.review})")
    print(f"train.jsonl: {len(examples)} examples")
    return 1 if errors else 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
