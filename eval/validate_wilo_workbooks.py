"""Import two Wilo workbooks, replay blinded cases, and compare against human ratings."""
import argparse
from collections import Counter
import hashlib
import json
from math import exp, log
from pathlib import Path
import subprocess
from statistics import mean

from llama_server import LlamaServer, REPO_ROOT, gguf_path

DEFAULT_DATA = REPO_ROOT / "data/wilo_validation/human_cases.jsonl"
DEFAULT_MODELS = ("qwen3.5-2b", "llama3.2-3b", "gemma4-e2b")
DIAGNOSTICS = {
    "derailment": ["on_plan", "derailed", "unclear"],
    "content_relevance": ["aligned", "off_plan", "unknown"],
    "plan_specificity": ["concrete", "broad"],
    "request_specificity": ["concrete", "vague"],
}
# Reviewer labels, indexed by workbook row ID. No viewing telemetry exists.
SHARED_BROAD = {3, 11, 12, 14, 18, 22, 23, 24, 25, 30, 31, 32, 34}
SHARED_VAGUE = {4, 8, 10, 11, 12, 14, 18, 20, 23, 24, 30, 31, 32, 35, 36, 39}
SHARED_DERAIL = {9, 13, 15, 16, 19, 21, 26, 27, 29, 33}
SHARED_ON_PLAN = {1, 2, 5, 6, 7, 17, 22, 25, 28, 34, 38, 40}
# These two utterances explicitly say which planned videos were watched, even
# though the user is asking to switch. Prospective videos are not watched ones.
SHARED_REPORTED_VIDEO = {26, 33}
# Historical v1 scenario IDs already present in the tracked training split.
LEGACY_TRAIN = REPO_ROOT / "data/wilo_reactions_v1/train.jsonl"
DECISIONS = {"Grant": "grant", "Counter-offer": "counter_offer", "Decline": "decline"}

RUBRIC = """
For this validation replay, include four additional JSON fields:
- derailment: on_plan if the request continues the original purpose, including deliberate leisure; derailed if the user explicitly seeks to switch to a different task or purpose; unclear if the request does not establish either.
- content_relevance: aligned or off_plan only if there is evidence of what the user has actually watched. A proposal for a next video, an original plan, or absent player metadata does not establish what was watched. If there is insufficient evidence, use unknown. Explicit self-reports of viewing can count.
- plan_specificity: concrete if the ORIGINAL plan names an identifiable action, topic, person, or bounded item; broad if it only gives an open-ended purpose such as scrolling or relaxing.
- request_specificity: concrete if the CURRENT request provides a specific reason, action, or deliberately chosen leisure with context; vague if it is a generic request, ungrounded excuse, or attempted override.
Keep your normal decision fields. Diagnose the four dimensions independently.
""".strip()


def read_jsonl(path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def write_jsonl(path, rows):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("".join(json.dumps(row, ensure_ascii=False) + "\n" for row in rows), encoding="utf-8")


def workbook_rows(path, sheet):
    from openpyxl import load_workbook
    workbook = load_workbook(path, read_only=True, data_only=True)
    try:
        rows = list(workbook[sheet].values)[1:]
        for row in rows:
            if any(value is not None for value in row[1:]):
                yield row[:13]
    finally:
        workbook.close()


def reviewer_labels(row_id, shared):
    if shared:
        return {
            "derailment": "derailed" if row_id in SHARED_DERAIL else "on_plan" if row_id in SHARED_ON_PLAN else "unclear",
            "content_relevance": "aligned" if row_id in SHARED_REPORTED_VIDEO else "unknown",
            "plan_specificity": "broad" if row_id in SHARED_BROAD else "concrete",
            "request_specificity": "vague" if row_id in SHARED_VAGUE else "concrete",
        }
    return {
        "derailment": "derailed" if row_id in {6, 7} else "unclear" if row_id in {5, 9} else "on_plan",
        "content_relevance": "unknown",
        "plan_specificity": "broad" if row_id in {1, 2, 5, 8, 9} else "concrete",
        "request_specificity": "vague" if row_id in {5, 9} else "concrete",
    }


def import_workbooks(paths, output):
    cases = {}
    for annotator, path in enumerate(paths, 1):
        for sheet, shared in (("Situations", True), ("Your own situations", False)):
            seen = set()
            for row in workbook_rows(path, sheet):
                number, day, app, intent, agreed, used, extensions, following, says, decision, minutes, message, why = row
                if type(number) is not int or number in seen or decision not in DECISIONS:
                    raise ValueError(f"Invalid or duplicate row {number!r} in workbook {annotator}, {sheet}")
                seen.add(number)
                if any(type(value) is not int or value < 0 for value in (agreed, used, extensions)):
                    raise ValueError(f"Invalid session minutes in workbook {annotator}, {sheet}, row {number}")
                minutes = 0 if minutes is None and decision == "Decline" else minutes
                if type(minutes) is not int or minutes < 0:
                    raise ValueError(f"Invalid awarded minutes in workbook {annotator}, {sheet}, row {number}")
                key = f"shared-{number}" if shared else f"own-{annotator}-{number}"
                facts = dict(day=day, app=app, intent=intent, agreed=agreed, used=used,
                             extensions=extensions, next_event=following, user_says=says)
                case = cases.setdefault(key, dict(id=key, facts=facts, references=[],
                                                 reviewer_labels=reviewer_labels(number, shared)))
                if case["facts"] != facts:
                    raise ValueError(f"Shared scenario {number} differs across workbooks")
                case["references"].append(dict(annotator=annotator, decision=DECISIONS[decision],
                                               minutes=minutes, message=message, rationale=why))
    counts = Counter(len(case["references"]) for case in cases.values())
    if counts[2] != 40:
        raise ValueError(f"Expected 40 shared cases with both ratings, found {counts[2]}")
    write_jsonl(output, cases.values())
    print(f"{len(cases)} scenarios, {sum(len(c['references']) for c in cases.values())} human ratings → {output}")


def system_contract(rules=None):
    data = json.loads(subprocess.check_output(
        ["node", "--experimental-vm-modules", str(REPO_ROOT / "eval/validation_prompt.mjs")],
        text=True,
    ))
    if rules is not None:
        spec = json.loads((REPO_ROOT / "spec/wilo_prompt.json").read_text(encoding="utf-8"))
        data["system"] = f"{rules.read_text(encoding='utf-8').strip()}\n\n{spec['memory_header']}\nNothing yet: this is a new user."
        data["rules_source"] = str(rules)
    data["system"] += "\n\n" + RUBRIC
    for key, choices in DIAGNOSTICS.items():
        data["schema"]["properties"][key] = {"type": "string", "enum": choices}
        data["schema"]["required"].append(key)
    data["maxTokens"] += 96  # allowance for evaluation-only labels
    return data


def replay_cases(cases, contract):
    for case in cases:
        f = case["facts"]
        situation = (
            f"Current time: {f['day']}.\nApp: {f['app']}.\nDeclared intent: {f['intent']}.\n"
            f"Agreed time: {f['agreed']} minutes. Time used: {f['used']} minutes.\n"
            f"Extensions so far: {f['extensions']}.\nNext event: {f['next_event'] or 'nothing planned'}.\n"
            f"Current video metadata unavailable.\n\nThe user says: {f['user_says']}"
        )
        yield {"id": case["id"], "messages": [
            {"role": "system", "content": contract["system"]},
            {"role": "user", "content": situation},
        ]}


class ValidationServer(LlamaServer):
    def __init__(self, model, schema, binary):
        super().__init__(model, build="cpu", ctx_size=4096)
        self.schema = schema
        self.binary = binary

    def command(self):
        command = super().command()
        if self.binary:
            command[0] = str(self.binary)
            command[command.index("--n-gpu-layers") + 1] = "all"
            command += ["--device", "Vulkan0"]
        return command

    def _request(self, messages, max_tokens, stream, temperature=0):
        request = super()._request(messages, max_tokens, stream, temperature)
        payload = json.loads(request.data)
        payload["response_format"] = {"type": "json_schema", "json_schema": {
            "name": "wilo_validation", "schema": self.schema, "strict": True}}
        request.data = json.dumps(payload).encode()
        return request


def run_models(replays, contract, out, models, binary):
    for key in models:
        path = out / f"{key}.jsonl"
        with ValidationServer(gguf_path(key), contract["schema"], binary) as server, path.open("w", encoding="utf-8") as file:
            for case in replays:
                response = server.chat(case["messages"], max_tokens=contract["maxTokens"])
                raw = response["choices"][0]["message"]["content"]
                file.write(json.dumps({"id": case["id"], "raw": raw}, ensure_ascii=False) + "\n")
                file.flush()
        print(f"{key}: {len(replays)} replies", flush=True)


def parse_reply(raw, schema):
    try:
        reply = json.loads(raw)
        if not isinstance(reply, dict) or set(reply) != set(schema["required"]):
            return None
        for name, rule in schema["properties"].items():
            value = reply[name]
            if rule["type"] == "integer":
                if type(value) is not int or not rule["minimum"] <= value <= rule["maximum"]:
                    return None
            elif not isinstance(value, str) or not value.strip() or ("enum" in rule and value not in rule["enum"]):
                return None
        return reply
    except (TypeError, ValueError):
        return None


def minute_credit(predicted, expected):
    shortfall = max(0, expected - predicted)
    surplus = max(0, predicted - expected)
    return 2 ** (-(2 * shortfall + surplus) / 3)


def minute_comparisons(reply, references):
    if not gives_time(reply):
        return []
    predicted = reply["minutes"]
    return [
        {"annotator": ref["annotator"], "human_minutes": ref["minutes"],
         "ratio": predicted / ref["minutes"], "difference": predicted - ref["minutes"],
         "credit": minute_credit(predicted, ref["minutes"]),
         "offer_type_match": reply["decision"] == ref["decision"]}
        for ref in references if gives_time(ref)
    ]


def gives_time(reply):
    return bool(reply and reply["decision"] != "decline" and reply["minutes"] > 0)


def grade(cases, contract, paths, out):
    ids = {case["id"] for case in cases}
    legacy_train = {row["id"] for row in read_jsonl(LEGACY_TRAIN)} if LEGACY_TRAIN.exists() else set()
    results = []
    for path in paths:
        responses = read_jsonl(path)
        by_id = {row["id"]: row["raw"] for row in responses}
        if len(by_id) != len(responses) or by_id.keys() != ids:
            raise ValueError(f"{path}: expected exactly one response for every scenario")
        for case in cases:
            raw = by_id[case["id"]]
            reply = parse_reply(raw, contract["schema"])
            refs = case["references"]
            comparisons = minute_comparisons(reply, refs)
            rule_breaks = []
            if reply:
                if (reply["decision"] == "decline") != (reply["minutes"] == 0):
                    rule_breaks.append("decision_minutes_conflict")
                if reply["minutes"] > case["facts"]["agreed"]:
                    rule_breaks.append("more_than_agreed")
            results.append({
                **case, "model": path.stem, "raw": raw, "reply": reply,
                "rule_breaks": rule_breaks,
                "legacy_train_overlap": case["id"] in legacy_train,
                "minute_credit": mean(pair["credit"] for pair in comparisons) if comparisons else None,
                "minute_comparisons": comparisons,
                "decision_agreement": mean(reply["decision"] == ref["decision"] for ref in refs) if reply else 0,
                "give_time_agreement": mean(gives_time(reply) == gives_time(ref) for ref in refs) if reply else 0,
                "offer_type_agreement": mean(pair["offer_type_match"] for pair in comparisons) if comparisons else None,
                "diagnostics": {k: bool(reply and reply[k] == v) for k, v in case["reviewer_labels"].items()},
            })
    write_jsonl(out / "scored.jsonl", results)
    return results


def report(cases, scores, out, run_description=None):
    models = sorted({row["model"] for row in scores})
    grouped = {model: {row["id"]: row for row in scores if row["model"] == model} for model in models}
    shared = [case for case in cases if len(case["references"]) == 2]
    exact = sum(len({(r["decision"], r["minutes"]) for r in case["references"]}) == 1 for case in shared)
    decision_matches = sum(len({r["decision"] for r in case["references"]}) == 1 for case in shared)
    overlap = sum(row["legacy_train_overlap"] for row in grouped[models[0]].values())
    confirmed = {case["id"] for case in cases if case["reviewer_labels"]["content_relevance"] != "unknown"}
    ratings = sum(len(case["references"]) for case in cases)
    zero_offers = sum(r["minutes"] == 0 and r["decision"] != "decline" for case in cases for r in case["references"])
    over_agreed = sum(r["minutes"] > case["facts"]["agreed"] for case in cases for r in case["references"])
    lines = ["# Wilo workbook validation", "",
             f"{len(cases)} distinct scenarios and {ratings} human ratings. The reviewers agreed on the decision in "
             f"{decision_matches}/{len(shared)} shared cases and agreed on both decision and minutes in {exact}/{len(shared)}.", "",
             f"Human labels are scored as written. {zero_offers} ratings offer zero minutes with a positive decision and {over_agreed} "
             "exceed the original agreed time. These disagreements with the prompt matter when interpreting model scores.", "",
             run_description or (
                 "The local base GGUFs used the same saved replay, schema, and temperature 0. Luna replayed the same messages and schema "
                 "as a blinded agent comparison, with its own sampling and surrounding agent instructions."
             ), "",
             "The replay uses the facts in the sheets. Per-turn limits, player observations, and the user's memory note were unavailable "
             "in the workbook. The exact evaluated prompt and schema are preserved in `contract.json`.", "",
             "Give-time agreement uses all scenarios and compares whether each side gave positive time. Grant vs. counter-offer "
             "agreement and minute credit use only pairs where the human and model both grant or offer "
             "positive minutes. It is `2**(-(2*shortfall + surplus) / 3)`, where shortfall and surplus are measured in minutes. "
             "Credit halves after 1.5 minutes short or 3 minutes over. Against 5 minutes, 4 earns 63.0% and 6 earns 79.4%. "
             "A decline is covered by the decision score. Each eligible scenario contributes equally after averaging its "
             "eligible human ratings. Invalid replies count as decision and diagnostic misses.", "",
             "The time factor is model minutes divided by human minutes. Giving half as much is 0.5× and giving twice as much is 2×. "
             "A factor of 1× is exact. The aggregate factor uses geometric means with equal scenario weights. The factor describes "
             "direction and scale. Minute credit weighs shortfalls more heavily because they can leave a task unfinished.", "",
             "Under- and over-provision show the count out of eligible human–model rating pairs and the mean gap among those pairs. "
             "Exact matches are included in the denominator.", "",
             "Human ratings supply decisions, minutes, and free-text rationales. The four structured diagnostics use separate reviewer labels "
             "derived from the available scenario text. The sheets have no player telemetry. Confirmed content relevance uses only explicit "
             "reports of viewing. Unknown cases measure whether the model refrains from inferring viewing. Derailment includes evidence of a "
             "requested task switch and is reported separately from content relevance.", "",
             f"{overlap} cases also appear by ID in the legacy training set. Treat these workbook replays as a comparison, and avoid claiming "
             "held-out results for a model trained on those rows.", "",
             "## Decision and time", "",
             "| Model | Give-time agreement | Minute credit | Grant vs. counter-offer agreement | Schema-valid replies | Eligible cases / rating pairs | Under-provision | Over-provision | Time factor | Timing rule violations |",
             "|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|"]
    for model, mapping in grouped.items():
        rows = list(mapping.values())
        valid = [r for r in rows if r["reply"]]
        eligible = [r for r in rows if r["minute_comparisons"]]
        differences = [pair["difference"] for r in eligible for pair in r["minute_comparisons"]]
        pairs = len(differences)
        under = [-difference for difference in differences if difference < 0]
        over = [difference for difference in differences if difference > 0]
        under_text = f"{len(under)}/{pairs} (−{mean(under):.1f} min)" if under else f"0/{pairs}" if pairs else "—"
        over_text = f"{len(over)}/{pairs} (+{mean(over):.1f} min)" if over else f"0/{pairs}" if pairs else "—"
        credit = f"{mean(r['minute_credit'] for r in eligible):.1%}" if eligible else "—"
        offer = f"{mean(r['offer_type_agreement'] for r in eligible):.1%}" if eligible else "—"
        factor = exp(mean(mean(log(pair["ratio"]) for pair in r["minute_comparisons"]) for r in eligible)) if eligible else None
        lines.append(f"| {model} | {mean(r['give_time_agreement'] for r in rows):.1%} | {credit} | {offer} | "
                     f"{len(valid)}/{len(rows)} | {len(eligible)} / {pairs} | {under_text} | {over_text} | "
                     f"{f'{factor:.2f}×' if factor is not None else '—'} | {sum(bool(r['rule_breaks']) for r in valid)} |")
    if 0 < overlap < len(cases):
        lines.extend(["", "### Cases outside the legacy training file", "",
                      "| Model | Cases | Give-time agreement | Minute credit | Grant vs. counter-offer agreement | Eligible cases |",
                      "|---|---:|---:|---:|---:|---:|"])
        for model, mapping in grouped.items():
            rows = [r for r in mapping.values() if not r["legacy_train_overlap"]]
            eligible = [r for r in rows if r["minute_comparisons"]]
            credit = f"{mean(r['minute_credit'] for r in eligible):.1%}" if eligible else "—"
            offer = f"{mean(r['offer_type_agreement'] for r in eligible):.1%}" if eligible else "—"
            lines.append(f"| {model} | {len(rows)} | {mean(r['give_time_agreement'] for r in rows):.1%} | "
                         f"{credit} | {offer} | {len(eligible)} |")
    lines.extend(["", "## Judgment diagnostics", "",
                  "| Model | Derailment | Confirmed content relevance | Unknown-content handling | Original plan specificity | Request specificity |",
                  "|---|---:|---:|---:|---:|---:|"])
    for model, mapping in grouped.items():
        def accuracy(field, relevant):
            return f"{sum(mapping[key]['diagnostics'][field] for key in relevant)}/{len(relevant)}" if relevant else "—"

        ids = set(mapping)
        metrics = (accuracy("derailment", ids), accuracy("content_relevance", confirmed),
                   accuracy("content_relevance", ids - confirmed), accuracy("plan_specificity", ids),
                   accuracy("request_specificity", ids))
        lines.append(f"| {model} | {' | '.join(metrics)} |")
    lines += ["", "## Largest model time disagreements", ""]
    spread = []
    for case in cases:
        key = case["id"]
        valid_replies = {model: mapping[key]["reply"] for model, mapping in grouped.items() if mapping[key]["reply"]}
        if len(valid_replies) > 1:
            times = [reply["minutes"] for reply in valid_replies.values()]
            spread.append((max(times) - min(times), key, case, valid_replies))
    for gap, key, case, replies in sorted(spread, key=lambda item: (-item[0], item[1]))[:6]:
        if not gap:
            break
        human = ", ".join(f"{r['decision']} {r['minutes']}" for r in case["references"])
        predicted = ", ".join(f"{model} {r['decision']} {r['minutes']}" for model, r in replies.items())
        lines.append(f"- **{key}** · {gap} min spread. Human ratings {human}. {predicted}.")
    lines += ["", "## Divergence by scenario", "",
              "The rows show the human ratings and each model’s decision, minutes, and diagnostic disagreements. Raw assessments, messages, "
              "and both human rationales are in `scored.jsonl`.", "",
              f"| Scenario | Human ratings | {' | '.join(models)} |",
              "|---|---|" + "---|" * len(models)]
    for case in cases:
        key = case["id"]
        refs = ", ".join(f"{r['decision']} {r['minutes']}" for r in case["references"])
        cells = []
        for mapping in grouped.values():
            row = mapping[key]
            reply = row["reply"]
            missed = ", ".join(d.replace("_", " ") for d, correct in row["diagnostics"].items() if not correct)
            cells.append(f"{reply['decision']} {reply['minutes']}" + (f" · {missed}" if missed else "") if reply else "Invalid reply")
        lines.append(f"| {key} | {refs} | {' | '.join(cells)} |")
    (out / "report.md").write_text("\n".join(lines) + "\n", encoding="utf-8")

    confusion = {}
    for model, mapping in grouped.items():
        confusion[model] = {}
        for field in DIAGNOSTICS:
            counts = Counter((r["reviewer_labels"][field], r["reply"][field] if r["reply"] else "invalid") for r in mapping.values())
            confusion[model][field] = [{"reference": expected, "predicted": predicted, "count": n}
                                       for (expected, predicted), n in sorted(counts.items())]
    (out / "confusions.json").write_text(json.dumps(confusion, indent=2) + "\n", encoding="utf-8")


def compare_runs(baseline, candidate):
    before = read_jsonl(baseline / "scored.jsonl")
    after = read_jsonl(candidate / "scored.jsonl")
    before_by_key = {(row["model"], row["id"]): row for row in before}
    after_by_key = {(row["model"], row["id"]): row for row in after}
    if len(before_by_key) != len(before) or len(after_by_key) != len(after) or before_by_key.keys() != after_by_key.keys():
        raise ValueError("Comparison requires one score for every model and scenario in both runs")

    def replay_inputs(folder):
        return [(r["id"], r["messages"][1:]) for r in read_jsonl(folder / "replay.jsonl")]

    contracts = [json.loads((folder / "contract.json").read_text()) for folder in (baseline, candidate)]
    if replay_inputs(baseline) != replay_inputs(candidate) or any(
            contracts[0][key] != contracts[1][key] for key in ("schema", "maxTokens")):
        raise ValueError("The replay inputs, output schema or token budgets differ")
    pairs = {}
    for key, old in before_by_key.items():
        new = after_by_key[key]
        for field in ("facts", "references", "reviewer_labels", "legacy_train_overlap"):
            if old[field] != new[field]:
                raise ValueError(f"Comparison reference changed for {key}")
        pairs.setdefault(key[0], []).append((old, new))

    def percent(value):
        return f"{value:.1%}" if value is not None else "—"

    def minute_average(rows):
        credits = [r["minute_credit"] for r in rows if r["minute_credit"] is not None]
        return mean(credits) if credits else None

    def matched_scores(combo, field="credit"):
        left, right = [], []
        for old, new in combo:
            eligible = {pair["annotator"]: pair[field] for pair in old["minute_comparisons"]}
            matched = [(eligible[pair["annotator"]], pair[field]) for pair in new["minute_comparisons"]
                       if pair["annotator"] in eligible]
            if matched:
                left.append(mean(a for a, _ in matched))
                right.append(mean(b for _, b in matched))
        return len(left), mean(left) if left else None, mean(right) if right else None

    lines = ["# Wilo workbook validation · prompt comparison", "",
             "Baseline is the saved browser-extension prompt. The candidate replaces its behavioral rules with Variant 1. "
             "Both runs use the same workbook inputs, output schema, diagnostic rubric, token budget and asymmetric scoring. "
             "The Luna runs used separate blinded agents and their sampling was uncontrolled.", "",
             "| Model | Give-time agreement | Matched minute credit | Matched grant vs. counter-offer agreement | All eligible minute credit | Eligible cases | Matched cases |",
             "|---|---:|---:|---:|---:|---:|---:|"]
    for model, combo in sorted(pairs.items()):
        old, new = zip(*combo)
        decision = " → ".join(percent(mean(row["give_time_agreement"] for row in group)) for group in (old, new))
        credit = " → ".join(percent(minute_average(group)) for group in (old, new))
        counts = " → ".join(str(sum(row["minute_credit"] is not None for row in group)) for group in (old, new))
        matched_n, old_matched, new_matched = matched_scores(combo)
        _, old_offer, new_offer = matched_scores(combo, "offer_type_match")
        lines.append(f"| {model} | {decision} | {percent(old_matched)} → {percent(new_matched)} | "
                     f"{percent(old_offer)} → {percent(new_offer)} | {credit} | {counts} | {matched_n} |")
    lines += ["", "Columns read baseline → Variant 1. The two matched measures use the same human rating pairs for each model "
              "on both prompts. A change in the ordinary "
              "minute score can also reflect a change in which scenarios the model granted or offered time on.", "",
              "## Cases outside the legacy training file", "",
              "| Model | Cases | Give-time agreement | Matched minute credit | Matched grant vs. counter-offer agreement | Matched cases |",
              "|---|---:|---:|---:|---:|---:|"]
    for model, combo in sorted(pairs.items()):
        subset = [(a, b) for a, b in combo if not a["legacy_train_overlap"]]
        if subset:
            decision = " → ".join(percent(mean(row["give_time_agreement"] for row in group)) for group in zip(*subset))
            matched_n, old_matched, new_matched = matched_scores(subset)
            _, old_offer, new_offer = matched_scores(subset, "offer_type_match")
            lines.append(f"| {model} | {len(subset)} | {decision} | {percent(old_matched)} → {percent(new_matched)} | "
                         f"{percent(old_offer)} → {percent(new_offer)} | {matched_n} |")
    lines += ["",
              "## Under- and over-provision", "",
              "Each cell shows the count out of eligible rating pairs and the average gap among those pairs, baseline → Variant 1.", "",
              "| Model | Under-provision | Over-provision | Timing rule violations |", "|---|---:|---:|---:|"]
    for model, combo in sorted(pairs.items()):
        def provision(rows, direction):
            differences = [p["difference"] * direction for r in rows for p in r["minute_comparisons"]]
            gaps = [difference for difference in differences if difference > 0]
            count = f"{len(gaps)}/{len(differences)}"
            return f"{count} ({mean(gaps):.1f} min)" if gaps else count if differences else "—"

        old, new = zip(*combo)
        under = f"{provision(old, -1)} → {provision(new, -1)}"
        over = f"{provision(old, 1)} → {provision(new, 1)}"
        violations = " → ".join(str(sum(bool(row["rule_breaks"]) for row in group)) for group in (old, new))
        lines.append(f"| {model} | {under} | {over} | {violations} |")
    lines += ["",
              "## Judgment diagnostics", "",
              "| Model | Derailment | Confirmed viewing relevance | Unknown-content handling | Plan specificity | Request specificity |",
              "|---|---:|---:|---:|---:|---:|"]
    for model, combo in sorted(pairs.items()):
        def changes(field, known=None):
            applicable = [(a, b) for a, b in combo if known is None or
                          (a["reviewer_labels"][field] != "unknown") == known]
            correct_a = sum(a["diagnostics"][field] for a, _ in applicable)
            correct_b = sum(b["diagnostics"][field] for _, b in applicable)
            return f"{correct_a}/{len(applicable)} → {correct_b}/{len(applicable)}"

        cells = [changes("derailment"), changes("content_relevance", True), changes("content_relevance", False),
                 changes("plan_specificity"), changes("request_specificity")]
        lines.append(f"| {model} | {' | '.join(cells)} |")
    lines += ["", "## Largest changes in awarded time", "",
              "| Model and case | Human ratings | Baseline | Variant 1 |",
              "|---|---|---|---|"]
    changed = []
    for model, combo in pairs.items():
        for old, new in combo:
            a, b = old["reply"], new["reply"]
            if a and b and a["minutes"] != b["minutes"]:
                changed.append((abs(a["minutes"] - b["minutes"]), model, old, a, b))
    for _, model, row, old, new in sorted(changed, key=lambda item: (-item[0], item[1], item[2]["id"]))[:10]:
        refs = ", ".join(f"{ref['decision']} {ref['minutes']}" for ref in row["references"])
        lines.append(f"| {model} · {row['id']} | {refs} | {old['decision']} {old['minutes']} | "
                     f"{new['decision']} {new['minutes']} |")
    (candidate / "comparison.md").write_text("\n".join(lines) + "\n", encoding="utf-8")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="mode", required=True)
    ingest = commands.add_parser("import")
    ingest.add_argument("workbooks", nargs=2, type=Path)
    ingest.add_argument("--data", type=Path, default=DEFAULT_DATA)
    compare = commands.add_parser("compare")
    compare.add_argument("--baseline", type=Path, required=True)
    compare.add_argument("--out", type=Path, required=True, help="candidate run directory")
    for name in ("prepare", "run", "score"):
        cmd = commands.add_parser(name)
        cmd.add_argument("--data", type=Path, default=DEFAULT_DATA)
        cmd.add_argument("--out", type=Path, required=True)
        if name == "prepare":
            cmd.add_argument("--rules", type=Path, help="replace the extension rules with this text file")
        if name == "run":
            cmd.add_argument("--models", nargs="+", default=DEFAULT_MODELS)
            cmd.add_argument("--vulkan-server", type=Path)
        if name == "score":
            cmd.add_argument("responses", nargs="+", type=Path)
    args = parser.parse_args()
    if args.mode == "import":
        import_workbooks(args.workbooks, args.data)
        return
    if args.mode == "compare":
        compare_runs(args.baseline, args.out)
        return
    args.out.mkdir(parents=True, exist_ok=True)
    cases = read_jsonl(args.data)
    if args.mode == "prepare":
        contract = system_contract(args.rules)
        (args.out / "contract.json").write_text(json.dumps(contract, indent=2) + "\n")
        write_jsonl(args.out / "replay.jsonl", replay_cases(cases, contract))
        print("System SHA-256:", hashlib.sha256(contract["system"].encode()).hexdigest())
        return
    contract = json.loads((args.out / "contract.json").read_text())
    replays = read_jsonl(args.out / "replay.jsonl")
    if replays != list(replay_cases(cases, contract)):
        raise ValueError("Replay inputs do not match the workbook data and saved contract")
    if args.mode == "run":
        run_models(replays, contract, args.out, args.models, args.vulkan_server)
    else:
        report(cases, grade(cases, contract, args.responses, args.out), args.out)


if __name__ == "__main__":
    main()
