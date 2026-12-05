import json
import sys
from pathlib import Path
from statistics import mean

original = Path('results/wilo_finetune')
mixed = '--mixed' in sys.argv
root = Path('results/wilo_finetune_mixed') if mixed else original
models = {
    'llama3.2-3b': 'Llama 3.2 3B',
    'qwen3.5-2b': 'Qwen 3.5 2B',
    'qwen3.5-4b': 'Qwen 3.5 4B',
    'gemma4-e2b': 'Gemma 4 E2B',
}
def read_tables(directory):
    tables = {}
    for key in models:
        path = directory / 'paired' / key / 'constrained' / 'comparison.md'
        if path.exists():
            rows = [line.strip('| ').split(' | ') for line in path.read_text().splitlines() if line.startswith('| ')]
            tables[key] = {label: (n, before, after, change) for label, n, before, after, change in rows[1:]}
    return tables

if mixed:
    del models['gemma4-e2b']
tables = read_tables(root)
allow_partial = '--partial' in sys.argv
if not allow_partial and set(tables) != set(models):
    raise SystemExit('Missing paired reports for ' + ', '.join(models.keys() - tables.keys()))

lines = [
    '# Wilo fine-tuning results', '',
    *(['Each new adapter trained from the same registered base for one pass over 1,500 shuffled examples.',
       'The mix contains 500 single-turn examples and 1,000 multi-turn examples.']
      if mixed else
      ['Each completed model trained for one pass over 500 synthetic time-up requests. The batch contains',
       '20 individually drafted examples and 480 cases built from 48 Terra-authored topic families.']),
    '', '## Workbook comparison', '',
    'Both phases used the same base weights, prompt, token budget, and schema-constrained greedy decoding.',
    'The after phase enabled the trained LoRA adapter. These are paired model runs on the RTX 5070.',
    'All models used the same 50 workbook scenarios and 90 human ratings. No normalized plan and request',
    'pair from this workbook appears in the synthetic training data.', '',
]
if set(tables) != set(models):
    lines.extend(['Paired outcomes are still unavailable for ' + ', '.join(models[k] for k in models if k not in tables) + '.', ''])

def table(fields, include_cases=False):
    labels = [label for _, label in fields]
    lines.append('| Model | ' + ' | '.join(labels) + ' |')
    lines.append('|---|' + '---:|' * len(labels))
    for key, name in models.items():
        values = []
        for field, _ in fields:
            if key not in tables:
                values.append('—')
            else:
                n, before, after, _ = tables[key][field]
                suffix = f' ({n} cases)' if include_cases else ''
                values.append(f'{before} → {after}{suffix}')
        lines.append(f'| {name} | ' + ' | '.join(values) + ' |')
    lines.append('')

table([
    ('Derailment', 'Derailment · n=50'),
    ('Content relevance with viewing evidence', 'Content relevance · n=2'),
    ('Unknown content handling', 'Unknown content handling · n=48'),
    ('Plan specificity', 'Original plan specificity · n=50'),
    ('Request specificity', 'Request specificity · n=50'),
])
lines.extend([
    'Each diagnostic is scored independently. Content relevance has only two cases with viewing evidence',
    'and the workbook contains no player metadata. The unknown-content column measures when the model',
    'correctly reports that viewing evidence is unavailable.', '',
])
table([
    ('Schema-valid replies', 'Schema-valid replies'),
    ('Give-time agreement', 'Give-time agreement'),
    ('Exact decision agreement', 'Exact decision agreement'),
    ('Timing rule violations', 'Timing rule violations'),
])
table([('Minute credit on matched positive-time ratings', 'Matched minute credit')], include_cases=True)
lines.extend([
    'Matched minute credit compares only human ratings where both phases gave positive time. The',
    'workbook scorer penalizes a time shortfall twice as much as the same surplus.', '',
    '## Training artifacts and detailed scores', '',
    '| Model | Base used for paired run | Training time | Adapter | Workbook details |',
    '|---|---|---:|---|---|',
])
for key, name in models.items():
    if key not in tables:
        continue
    local = root / 'paired' / key
    meta = json.loads((local / 'run.json').read_text())
    timing = json.loads((local / 'training_metrics.json').read_text())
    base = 'Registered Q4_K_M GGUF, dequantized to BF16' if 'gguf_file' in meta else 'Original checkpoint, loaded in NF4'
    rel = f'paired/{key}'
    lines.append(f'| {name} | {base} | {timing["train_runtime"] / 60:.1f} min | [Adapter]({rel}/adapter/adapter_model.safetensors) | [Paired scores]({rel}/constrained/comparison.md) · [Scenario scores]({rel}/constrained/report.md) |')
if mixed:
    earlier = read_tables(original)
    fields = ['Give-time agreement', 'Exact decision agreement', 'Derailment', 'Content relevance with viewing evidence',
              'Unknown content handling', 'Plan specificity', 'Request specificity']
    lines.extend(['', '## 500-example adapter compared with the mixed adapter', '',
                  'These columns use the same workbook scenarios. The workbook measures single-turn judgment.',
                  'It provides no direct evidence of how well the new adapter handles follow-up turns.', '',
                  '| Model | ' + ' | '.join(fields) + ' |',
                  '|---|' + '---:|' * len(fields)])
    for key in models:
        if key not in tables or key not in earlier:
            continue
        changes = [f'{earlier[key][f][2]} → {tables[key][f][2]}' for f in fields]
        lines.append('| ' + ' | '.join([models[key], *changes]) + ' |')
    def after_scores(directory, key):
        path = directory / 'paired' / key / 'constrained' / 'scored.jsonl'
        rows = (json.loads(line) for line in path.read_text().splitlines())
        return {r['id']: r for r in rows if r['model'] == 'after'}

    lines.extend(['', '### Matched minute credit between adapters', '',
                  'Uses only human ratings where both adapters and the reviewer gave positive time.',
                  'Each included scenario has equal weight.', '',
                  '| Model | Cases | Ratings | 500 examples | 1,500 examples |',
                  '|---|---:|---:|---:|---:|'])
    for key in models:
        if key not in tables or key not in earlier:
            continue
        old, new = after_scores(original, key), after_scores(root, key)
        if old.keys() != new.keys():
            raise ValueError(f'Workbook case sets differ for {key}')
        matched = []
        for case, left in old.items():
            right = new[case]
            if any(left[field] != right[field] for field in ('facts', 'references', 'reviewer_labels')):
                raise ValueError(f'Workbook inputs or labels differ for {key}, {case}')
            credits = {entry['annotator']: entry['credit'] for entry in left['minute_comparisons']}
            pairs = [(credits[entry['annotator']], entry['credit']) for entry in right['minute_comparisons']
                     if entry['annotator'] in credits]
            if pairs:
                matched.append(pairs)
        averages = [f'{mean(mean(p[i] for p in group) for group in matched):.1%}' if matched else '—'
                    for i in (0, 1)]
        lines.append(f'| {models[key]} | {len(matched)} | {sum(map(len, matched))} | ' + ' | '.join(averages) + ' |')
    lines.extend(['', '[Original 500-example results](../wilo_finetune/report.md)', ''])
else:
    lines.extend(['', '[Browser-format baseline](gguf-baseline/report.md)', ''])
(root / 'report.md').write_text('\n'.join(lines), encoding='utf-8')
print('Wrote', root / 'report.md')
