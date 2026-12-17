# 510300 direction study (offline development only)

Run against a local `aby_data history` bundle with an explicitly pinned protocol:

```sh
./node_modules/.bin/tsx scripts/research-evaluate.ts --history /path/to/bundle --protocol /path/to/protocol.json
```

Example protocol shape (illustrative thresholds, not a preregistration):

```json
{
  "schemaVersion": 1,
  "trainingStart": "2020-01-01",
  "evaluation": { "start": "2024-01-01", "end": "2024-12-30" },
  "minTrain": 100,
  "ridge": 0.1,
  "delta": 0.01,
  "minPaired": 80,
  "minCoverage": 0.95,
  "designAlternative": 0.03,
  "bootstrap": { "blockLengths": [1, 5, 20], "replicates": 3000, "seed": 51 }
}
```

Both arms use the same expanding training rows and the same target sessions.
The target is strictly positive next-SSE-session open-to-close return; zero is
non-up. The CLI emits deterministic JSON to stdout and does not write results
or call data providers. The report records the verified bundle, the canonical
protocol hash, and a deterministic fingerprint of local implementation sources
plus the Node version. Those hashes identify inputs and code, not data authenticity.

The session's 15:30 Shanghai availability time is a **historical proxy**, not a
record of when market data were first published or first captured. The decision
is also at 15:30. V1 does **not** independently vary proxy latency (nor claim
robustness to it). A future sensitivity study should pin the decision clock
while delaying assumed availability for features and training labels separately,
then re-evaluate coverage and estimates on matched dates. Do not simulate this
by editing/re-hashing an imported bundle or by moving both clocks together.

Negative paired Brier loss differences favor the candidate. Block length 1 is a
diagnostic only; at least one valid block length above 1 is required for a
verdict. The standard error used for adequacy is the larger of analytical IID SE
and the maximum across nontrivial blocks. Effective paired sessions are capped
at the nominal number; the minimum paired threshold applies to both. MDE is a
rough normal-approximation design diagnostic, not a second hypothesis test or a
guarantee of statistical power. Favorable scores do not turn this proxy study
into confirmation, executable returns or investment advice.

## Daily range study (offline development only)

The same verified 510300 bundle can be used for the independent daily return
range study. Use a separate fixed protocol (see the command's `--help`):

```sh
./node_modules/.bin/tsx scripts/research-range-evaluate.ts --history /path/to/bundle --protocol /path/to/range-protocol.json
```

It compares an empirical historical distribution with a nonseasonal daily EWMA
challenger using paired CRPS. Coverage, width and the extreme-day slice are
separate diagnostics. This is not a joint intraday path forecast. See the
[v2 plan](../../docs/design/100x-research-plan-v2.md) for the actual pilot verdicts.

## Opt-in cache and engineering benchmark

The default evaluator does not read or write cache data. To opt in, pass
`--cache-dir` with an existing private directory outside generated data and the
history bundle. The bundle is still fully verified. Prediction keys include
the training/decision-window data and the next calendar session, but exclude
price data beyond the last decision. Settlement keys identify the exact
target inputs. Evaluation keys include the paired rows and scoring settings.
All stages conservatively invalidate when the implementation fingerprint changes.
`--cache-stats` emits timings and actual stage computation counts to stderr;
stdout retains the uncached report format.

```sh
./node_modules/.bin/tsx scripts/benchmark-research.ts --history /path/to/bundle \
  --protocol /path/to/protocol.json --source local --trials 3
```

Use `--source fixture` for synthetic verification. A separately verified
`--revised-history` bundle with matching sessions and unchanged normalized
model inputs except for a different final settled label adds the correction
case. Collection timestamps may differ. The ridge-change case exercises
upstream invalidation in a populated cache; a full reset uses a fresh namespace.
Each trial must match both arms and the corresponding uncached preflight report
byte for byte. Trial order alternates, and wall time includes process completion.
Application cold/warm state does not control the operating-system page cache.
Warmup work is reported separately: it is neither free nor multiplied into
extra research questions. Use a stable offline worktree and immutable input
bundles; do not edit code, protocol files or data during a run. The source
fingerprint is not protection against concurrent edits during module loading.
One protocol and its maintenance reruns count as one question. These results
do not provide a historical speedup or a full-sandbox comparison.
