# Gold-MSI General and Emotion scales

This module contains 23 unique items: the 18 General musical sophistication
items and all six Emotion items. EM_04 belongs to both scales and is asked once.
BI_01, ST_01, and AP_01 are excluded. It uses no new runtime
dependency and does not import the external scorer into the participant survey.

## Sources and wording

English questions, response categories, and negative keys come from the
study-owner-provided `GMSI_general_emotion.xlsx` (Sheet1, A1:D24), which extends
the earlier `GMSI_items.csv` selection with EM_01, EM_02, EM_03, EM_05, and EM_06.
All 23 English prompts are preserved
verbatim, including the blanks in the three numerical questions. Agreement
labels preserve their original spelling/capitalization; the leading 1–7 codes
are stored as numerical positions rather than repeated in the displayed labels.

Korean questions and response labels are transcribed from the three supplied
images headed "Gold-MSI-K 최종 개발 문항". The selected item numbers in spreadsheet
order are 1, 3, 15, 24, 2, 9, 16, 19, 20, 31, 32, 33, 14, 37, 27, 12, 23,
4, 7, 10, 17, 25, 29. The five additions use appendix items 2, 9, 16, 20, and 31.
For Korean items 32, 33, and 37, the inline alternatives are displayed as the
seven response labels below the sentence, with `___` marking their position.
The complete original sentence with inline alternatives remains in `source_text`.
No question or choice is machine-translated at runtime.

Both JSON datasets use the same IDs, order, scales, negative keys, and category
positions. `lang = "eng"` loads `en.json`; `lang = "kor"` loads `ko.json`.
Selected-language failures stop startup; there is no language substitution.
The questionnaire ID is `gold_msi_general_emotion_23` and its version is
`gold_msi_general_emotion_23_v1`. The 1–7 coding version is unchanged.

Gold-MSI references:
- https://www.gold.ac.uk/music-mind-brain/gold-msi/
- https://shiny.gold-msi.org/gmsiscorer/

These sources are distinct from Big Five. Its upstream MIT notice is not a
license for the Gold-MSI material.

## Presentation and raw data

There are exactly two pages of 12 and 11 required items, in supplied spreadsheet order,
with no default selection and no randomization. GMSI and Big Five share the
same application styling and the existing pinned survey-likert plugin.
GMSI runs once before Big Five after listening, or after demographics when
`skipSessionsForVerification` is enabled. Participants receive no score report.

Page 1 contains AE_01, AE_02, AE_05, AE_07, EM_01–EM_06, MT_01, and MT_02.
Page 2 contains MT_03, MT_06, MT_07, PA_04, PA_08, and SA_01–SA_06.
Display, decoding, and export validation share the same page boundaries.

Each jsPsych page retains its original 0–6 `response` indexes. `gmsi_answers`
also records item/source wording, Korean source number, scale, negative key,
selected index, unreversed `response_1_to_7`, and selected response text.
The full JSON retains both pages, language/version metadata, per-item response
labels, and page timing. The experiment and procedural CSVs omit questionnaires;
the dedicated GMSI CSV contains their selected-position codes. Exporting never
modifies live rows.

## Scorer input export

The separate `CCM_<experiment_version>_<session_id>_gmsi.csv` contains one row
with exactly `session_id` followed by the 23 canonical item IDs in spreadsheet
order (24 columns total):

```csv
session_id,AE_01,AE_02,AE_05,AE_07,EM_01,EM_02,EM_03,EM_04,EM_05,EM_06,MT_01,MT_02,MT_03,MT_06,MT_07,PA_04,PA_08,SA_01,SA_02,SA_03,SA_04,SA_05,SA_06
```

It uses UTF-8, commas, double-quoted cells, and CRLF row separators.
Every item value is an integer code from 1 to 7, representing the selected
category position; negative items are not reversed in this file.

| Code | MT_01: years | MT_02: hours/day | MT_06: instruments |
| --- | --- | --- | --- |
| 1 | 0 | 0 | 0 |
| 2 | 1 | 0.5 | 1 |
| 3 | 2 | 1 | 2 |
| 4 | 3 | 1.5 | 3 |
| 5 | 4-5 | 2 | 4 |
| 6 | 6-9 | 3-4 | 5 |
| 7 | 10 or more | 5 or more | 6 or more |

Korean categories correspond position-for-position, including 30 minutes for
0.5 hours and 1 hour 30 minutes for 1.5 hours. Agreement items use their selected
1–7 position. EM_02, MT_03, MT_07, PA_08, SA_04, and SA_05 are negatively keyed.

Scorer settings: ID variable `session_id`, Header checked, Comma separator,
Double Quote, and Reverse Negative Items checked. External scorer updates and
verification of the expanded 23-item import are handled by the study owner.
No aggregate totals, norms, or interpretations are calculated in this module.
General uses the original 18 items; Emotion uses EM_01–EM_06, reusing EM_04.
These are separate scales, not a combined 23-item total. Other subscales remain
incomplete. Historical 18-item records cannot supply a complete Emotion score;
when combining datasets, leave the five uncollected responses missing, never
zero-filled or inferred. Old datasets are not accepted by this questionnaire.

All five study files are prepared and validated before upload. Completion
requires explicit confirmation for every file, including GMSI. Failures retain
the existing participant session-ID display, retry behavior, and recovery ZIP,
which contains the same expanded GMSI CSV. No automatic submission to the
external scoring app occurs.
