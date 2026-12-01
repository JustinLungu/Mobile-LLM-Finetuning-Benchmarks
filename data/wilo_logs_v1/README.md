# wilo_logs_v1

Training examples from the Wilo extension's logs (participant exports and the popup's conversation export).

```bash
uv run data/wilo_logs_v1/build_from_logs.py data/generated/logs
```

1. Put each person's exported `.json` logs in their own folder, `data/generated/logs/<name>/` (git-ignored: they contain participants' own words). Exports with a `studyId` are matched by it; plain popup exports by their folder. Overlapping exports are fine; each entry is counted once.
2. The script rebuilds every model call exactly as the extension sent it (system prompt with that day's memory note, earlier turns of the session, situation) and writes one row per reply to `data/generated/wilo_logs/review.csv`.
3. In the sheet, set `use` to `yes` or `no`. For `yes`, the `relation / assessment / decision / minutes / message` columns are the reply Wilo should have given. Replies rated good in the extension are prefilled and marked `yes`.
4. Run the script again. It keeps your answers, adds rows from new logs, and writes `train.jsonl` from the `yes` rows. `finetune/prepare_data.py` picks it up.

Plan reviews (start of session) only come from here: `wilo_reactions_v1` covers time-up situations only.
