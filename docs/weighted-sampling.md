# Running the 56 additional participants

Use the same Connect link throughout. The [lists folder](../data/sampling/additional-56-v1/lists/)
contains [all 56 lists](../data/sampling/additional-56-v1/lists/participant_lists.csv)
and [batch.json](../data/sampling/additional-56-v1/lists/batch.json).
Only `batch.json` changes between rounds. The first counter check consumed
**1**, so the original assignments use **2 through 57**. The replacement
check on 2026-12-16 at 20:14:15 KST consumed **64**, leaving **65 through 70**
for the six reissues. Initial setup is complete.
Do not run `--initial --activate` again or make test requests against the live counter.

## Before opening Connect

1. Keep recruitment paused. Check the DataPipe destination, the experiment ID
   and the Connect completion link in `index.html` against the intended project.
   Retire the earlier survey before sharing this counter. Verify that normal
   listening is enabled and the six existing uploads are accepted.
2. Keep [sequential assignment in DataPipe](https://pipe.jspsych.org/docs/experiments/conditions)
   set to **1,000**.
   This gives the survey a long sequence of numbers. The lists still define
   only two research conditions. Never change the setting during collection.
3. Publish the prepared survey and check the served `batch.json` directly
   against the local file before opening Connect. Loading the survey itself
   can consume a number. Do not run other tests against this DataPipe counter.
4. For example, open **48 places** on Connect first. This leaves eight extra
   starts for dropouts. Pause if the batch runs out sooner.

## Between rounds

1. Pause recruitment. Wait for ongoing attempts to finish or be confirmed
   returned or timed out. Resolve queued, partial or recovered uploads.
   A missing file alone cannot establish abandonment.
2. Collect the six original, unzipped files per valid completion from **every
   round of this additional study** in a private folder outside the repository.
   Keep the filenames. Exclude baseline and test data. Replace the example
   folder below with that directory and review the counts.

```powershell
python tools/prepare_next_batch.py --results 'C:\Study\additional-results'
```

3. Compare with Connect and the storage folder. Resolve discrepancies before
   continuing. The tool checks session files, consent, completion, the main
   response tasks and order, and duplicate participants or lists. It cannot
   detect a submission missing all six files or see who is still participating.
4. With all attempts accounted for, prepare the next batch.

```powershell
python tools/prepare_next_batch.py --results 'C:\Study\additional-results' --activate
```

5. Publish just the updated `batch.json` and check the served file. Recruit
   up to the reported number remaining. Repeat until **28 valid completions in
   each condition**. At 56, the same command produces an empty, closed batch
   without contacting DataPipe. Keep Connect closed.

## How assignment works

The first batch keeps the original slots 2–57. Its optional `reissue_lists`
array begins at `reissue_start_number`. Slots 58–64 are closed in this
configuration. Each list determines the research condition. Counters 69
and 70 both use condition 2 to cover all four remaining condition 2 lists.

| DataPipe counter | Condition | List | Original counter |
| --- | --- | --- | --- |
| 65 | 2 | 11 | 37 |
| 66 | 1 | 10 | 54 |
| 67 | 2 | 23 | 11 |
| 68 | 1 | 5 | 40 |
| 69 | 2 | 4 | 25 |
| 70 | 2 | 10 | 43 |

Appending reissues preserves the original same-tab assignment key.
Publish the updated `index.html` and `batch.json` together. Check the served
files before opening replacements. Any further condition request consumes
a slot, including a test or an incomplete attempt.
Exclude rejected exports when reconciling valid completions in later rounds.

The first batch alternates conditions 1 and 2. Within each condition the
prepared list IDs are shuffled once using `20261215:<condition>:distribution`.
Each DataPipe request advances the counter, even if the participant quits.
For a nonempty batch, `--activate` reads and consumes one counter number and
sets the local starting number to the next one. During initial setup it may
consume up to three numbers to detect the old 0, 1 cycle. It does not publish
the file or change the dashboard settings. A failed request may still consume
a number. Keep recruitment paused and recheck the settings before retrying.

The tool continues alternating while both conditions still need participants.
Within each condition, unissued lists come first. If only one condition is
short, the remaining participants all receive that condition. For example,
51 starts and 48 valid completions leave five unused lists and three to reissue.
An out-of-range number stops the survey. Avoid any counter wraparound or
unrelated use of this experiment during recruitment.

Reloading in the same tab after assignment keeps the same list for that Connect
ID and batch. It restarts the survey and loses unsaved answers. A fresh tab,
browser or device can consume a new number. The survey has no shared
participant registry. The existing six files are unchanged. The exact order
of the 30 main stimulus IDs in the raw JSON identifies the completed list.
The review tool reads participant identifiers locally and writes only the
batch configuration, with no identifiers or responses.

## Verified baseline

The supplied `survey_raw_integrated.zip` contains 190 distinct completed
`ccm_draft_13` sessions, 95 per condition. Each has 30 distinct main clips,
recorded consent, an acknowledged debrief, `sessions_completed: 1`, a completion
timestamp, and `verification_skip_sessions: false`.

One evaluation is counted per session and clip, from `phase: main` and
`task: free_response` for Condition 1 or `task: dimensional_rating` for Condition 2.
Practice, listening, familiarity, and questionnaire rows do not add evaluations.
The matching listening and familiarity clip sets are checked independently.
Duplicate sessions or repeated main session-clip evaluations fail validation.

The `Condition 1` and `Condition 2` sheets of the supplied `study_results.xlsx`
match the raw JSON on every session-clip pair and work ID. There are 2,850
evaluations per condition. The workbook and raw archive are read without
modification or extraction into the repository.

The metadata covers `0001` through `0600`, including all 100 Cowen control clips
(`0501` through `0600`). All 600 numbered audio files exist. No control-specific
quota is imposed. Initially, 6 clips have zero evaluations in Condition 1 and
3 in Condition 2. Cowen clips have 459 baseline evaluations per condition.

## Frozen quota inputs

- `baseline_counts.csv` contains 600 rows with `stimulus_id`,
  `condition_1_count`, and `condition_2_count`, including zero counts.
- `response_quotas.csv` contains 600 rows with each condition's additional
  response quota and projected total. A zero quota keeps the clip in the pool
  but schedules no additional evaluation in that condition.
- `plan.json` records version `ccm-additional-56-v1`, seed, generator,
  source and output SHA-256 hashes, baseline checks, and aggregate distributions.

CSV stimulus IDs are four-digit text. Import `stimulus_id` as text when opening
the files in spreadsheet software so leading zeroes remain visible.

The master seed is **20261215**. Each condition uses its own Python
`random.Random` instance, seeded with the exact UTF-8 string
`20261215:condition_1` or `20261215:condition_2` using seed version 2 (MT19937).
The producing Python version is recorded in `plan.json`.

For each condition, start with the baseline counts. For each of the 840 new
evaluations, find the lowest projected count, sort tied clips by ID, choose
one with `random.choice`, then increment its quota and projected count by one.
Seeded tie-breaking changes which clips receive the final increments, while
the projected count histogram is determined by the baseline and response budget.

Both conditions receive exactly 840 new evaluations, or 28 participants × 30
distinct main clips. Individual quotas range from 0 to 6, below the limit of
28 imposed by distinct clips per participant. With this seed, Cowen clips
receive 154 new evaluations in Condition 1 and 150 in Condition 2.

| Projected responses per clip | Condition 1 | Condition 2 |
| --- | ---: | ---: |
| 5 | 129 | 151 |
| 6 | 357 | 328 |
| 7 or more | 114 | 121 |
| Total evaluations | 3,690 | 3,690 |
| Average per clip | 6.15 | 6.15 |

These projections exactly match the requested acceptance distribution. They
assume all 28 lists in each condition are completed.

## Generated participant lists

The original three quota-stage files, including `plan.json`, remain unchanged.
The new `lists/list_generation.json` records the completed list-generation stage,
hashes of its inputs and outputs, and checks for each condition.

`lists/participant_lists.json` contains 28 lists per condition.

- `list_id` identifies one schedule, for example `ccm-additional-56-v1-c1-01`.
- `condition` and `list_number` record the condition and generation number.
- `main_selection_order` preserves the order of the 30 main draws.
- `main_stimulus_ids` gives the independently shuffled playback order.
- `practice_stimulus_ids` lists 3 clips drawn uniformly from the other 570
  clips, in practice order. Practice does not consume main quotas.

The top-level sampling-plan version is `ccm-additional-56-v1`, and the
list-generation algorithm version is `weighted-lists-v1`. IDs remain four-digit
strings. Their audio paths are `audio/<stimulus_id>.mp3`.

`lists/participant_lists.csv` provides the same playback schedules in a flat
review table with one clip per row, including plan version, list ID, condition, phase,
playback position, and stimulus ID. It contains 1,680 main rows and 168 practice
rows. Positions restart at 1 for each phase of each list.

For each condition, generation starts with its frozen quotas. Before creating
a list, include every clip whose remaining quota equals the number of lists
left **including the current list**. Fill the other places without replacement,
weighting each draw by remaining quota. Draw an integer ticket with
`randrange(total_weight)` over candidates in ascending ID order, then select
the cumulative-weight interval containing that ticket. Decrement quotas once
for each selected main clip after the list is complete.

The remaining budget and maximum quota are checked before every list. An
impossible quota configuration fails rather than restarting with another method.
Generation ends only when every main quota is exactly exhausted.

The JSON records the seed for each independent random stream.

| Operation | Seed string |
| --- | --- |
| Main membership, one stream per condition | `20261215:<condition>:main-selection` |
| Main playback, one stream per list | `20261215:<list_id>:main-playback` |
| Practice selection/order, one stream per list | `20261215:<list_id>:practice` |

Each stream uses Python `random.Random` (MT19937, seed version 2). Main playback
uses `shuffle`. Practice uses `sample` without replacement. Changing playback
randomization leaves main membership and practice selection intact. The survey
plays the saved arrays in their stored order.

| Verified list property | Condition 1 | Condition 2 |
| --- | ---: | ---: |
| Lists | 28 | 28 |
| Distinct main clips per list | 30 | 30 |
| Practice clips per list, all outside its main list | 3 | 3 |
| Main quota responses scheduled | 840 | 840 |
| Remaining main quota | 0 | 0 |
| Mandatory main inclusions across generation | 35 | 32 |
| Cowen main evaluations scheduled | 154 | 150 |

## Reproduce and verify

The preparation tool uses only the Python standard library. It reads raw-session
completion and clip metadata without using response text or questionnaire values,
and does not read Connect linkage CSVs. From the repository root, run it with the
source paths and a **new, nonexistent** output directory.

```powershell
python tools/prepare_sampling_plan.py --raw-archive '..\06. 자료 분석\01_full_integrated_190_600\survey_raw_integrated.zip' --workbook '..\06. 자료 분석\01_full_integrated_190_600\study_results.xlsx' --metadata audio/Cowen_metadata.csv --output-dir data/sampling/additional-56-v1-check --seed 20261215 --plan-version ccm-additional-56-v1
```

The tool refuses to overwrite an existing output directory and stops on invalid
inputs or source disagreement. It checks source hashes again before writing.
Only the aggregate CSVs and plan metadata are written, with no participant IDs,
responses, or questionnaire data. Do not regenerate or change the frozen quotas
after recruitment starts under the same plan version.

To reproduce list generation, use the frozen aggregate files and another
**new, nonexistent** output directory. No raw archive or baseline workbook is
needed for this step.

```powershell
python tools/generate_sampling_lists.py --plan-dir data/sampling/additional-56-v1 --output-dir data/sampling/additional-56-v1/lists-check
```

The generator verifies the recorded aggregate-table hashes and refuses to
overwrite existing lists. The generator uses the frozen seed and quotas.
Repeated runs produce identical files
with the recorded Python version.

Run the offline checks for the baseline, quotas, generated lists and replacements.

```powershell
python -m unittest discover -s tests -p "test_sampling*.py" -v
```
