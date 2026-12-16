# CCM-Online-Survey

Browser-based jsPsych experiment for evaluating emotions elicited by CCM.
Start with **[index.html](index.html)** for the website, configuration, and experiment timeline.

This branch uses **56 prepared lists, 28 per condition**. The first batch is
configured for DataPipe numbers **2 through 57**, with six reissues at
**65 through 70**. The counter check used **64**. Follow the
[batch instructions](docs/weighted-sampling.md) before opening Connect and between rounds.

Gold-MSI collects the General and Emotion scales as 23 unique items on pages
of 12 and 11, in English or Korean. Its separate CSV contains `session_id` and
23 unreversed item codes; aggregate scoring remains external.

## File structure

```text
CCM-Online-Survey/
|-- index.html                         Main website and experiment logic
|-- README.md                          Repository overview and common commands
|-- AGENTS.md                          Repository engineering instructions
|-- .gitignore                         Excludes generated clips and Python caches
|-- emotion/
|   |-- guided-emotion.js              Emotion suggestions and vocabulary loading
|   |-- guided-emotion.css             Emotion-input styles
|   |-- english_emotion_list.txt       English vocabulary
|   `-- korean_emotion_list.txt        Korean vocabulary
|-- data/
|   |-- sampling/additional-56-v1/     Aggregate counts, quotas, lists and batch
|   `-- metadata.csv                   Source-audio eligibility/work mapping
|-- docs/
|   |-- experiment.md                  Workflow, configuration, exports, and saving
|   |-- weighted-sampling.md           Batch setup and replacement instructions
|   |-- audio-clip-selector.md          Audio-preparation instructions
|   `-- reference/
|       |-- translation.txt            Dimensional-question translation reference
|       |-- integrated_korean_emotion_list.xlsx
|       `-- normalization_analysis.csv Audio normalization analysis reference
|-- tools/
|   |-- prepare_next_batch.py          Review completions and prepare remaining lists
|   |-- prepare_sampling_plan.py       Verify baseline and allocate quotas
|   |-- generate_sampling_lists.py     Generate seeded lists from quotas
|   `-- audio_clip_selector.py         Interactive, resumable MP3 clip selector
|-- audio/                             600 numbered experiment clips (0001–0600)
|   `-- Cowen_metadata.csv             Runtime clip-to-work mapping
|-- audio_full/                        Retained original audio, including calibration
|-- audio_temp/                        Local generated clips/progress; ignored by Git
|-- exports/
|   |-- study.js                       Experiment and procedural CSV exports
|   `-- zip.js                         Results ZIP creation
|-- questionnaires/
|   |-- bigfive/
|   |   |-- questionnaire.js           Questionnaire loading and trial construction
|   |   |-- scoring.js                 Big Five scoring
|   |   |-- export.js                  Big Five CSV export
|   |   |-- data/                      en.json and ko.json questionnaire data
|   |   |-- SOURCE.md                  Source and coding documentation
|   |   `-- LICENSE
|   `-- gmsi/
|       |-- questionnaire.js           Gold-MSI loading and trial construction
|       |-- export.js                  Gold-MSI CSV export
|       |-- data/                      en.json and ko.json questionnaire data
|       `-- SOURCE.md                  Source and coding documentation
|-- tests/
|   |-- experiment.mjs                 Whole-experiment checks, including Big Five
|   |-- gmsi.mjs                       Gold-MSI checks
|   |-- guided-emotion.mjs             Vocabulary and emotion-input checks
|   |-- study-exports.mjs               Experiment/procedural export checks
|   |-- study-fixtures.mjs             Simulated experiment data
|   |-- emotion-dom.mjs                DOM support for response tests
|   |-- test_sampling*.py              Count, list and batch checks
|   `-- test_audio_clip_selector.py    Audio-tool tests using temporary fixtures
|-- img/                               Retained image assets
`-- jspsych/                           Retained library copies; not loaded by the site
```

The active website loads pinned jsPsych libraries from CDN URLs in `index.html`.
Keep the emotion module, stylesheet, and word lists together: the module locates
its supporting files relative to itself. `docs/reference/` contains supporting
study material; `audio/Cowen_metadata.csv` maps the 600 active clips to their work
IDs. `data/metadata.csv` retains the full source-audio eligibility list for the
audio-preparation tool. Each list reserves 3 practice clips and 30 separate
main clips in randomized order. The volume check uses
`audio_full/calibration.mp3`.

## Local preview

From the repository root, run:

```powershell
python -m http.server 8765 --bind 127.0.0.1
```

Open <http://127.0.0.1:8765/?participantId=TESTLOCAL> to check the startup
screen. A closed batch stops before consent. Localhost blocks live assignments.
See [isolated preview instructions](docs/experiment.md#local-preview) for
questionnaire and listening checks. Participants use the Connect project link.

## Verification

From the repository root with an existing Node.js 22.7+ installation:

```powershell
node --test tests/experiment.mjs tests/gmsi.mjs tests/guided-emotion.mjs tests/study-exports.mjs
```

These checks intercept network requests and use simulated responses. Run the
offline scheduling checks with Python as well.

```powershell
python -B -m unittest discover -s tests -p "test_sampling*.py" -v
```

Python audio-selector tests, using the existing Python and FFmpeg tools:

```powershell
python -m unittest discover -s tests -p "test_audio_clip_selector.py" -v
```

The audio-selector tests use temporary fixtures and do not modify the real
source recordings, kept clips, or progress. See the
[detailed verification notes](docs/experiment.md#local-verification).

## Audio preparation

```powershell
python .\tools\audio_clip_selector.py
```

The selector prepares 500 manually approved MP3 excerpts from
`..\05. Adjusted Audio` and saves them with a metadata CSV in `audio_temp/`.
See [audio clip selector instructions](docs/audio-clip-selector.md) for playback
controls, source selection and replacement, and resuming a run.

## Detailed documentation

- [Additional-participant counts, seeded quotas, and participant lists](docs/weighted-sampling.md)
- [Experiment workflow and verification toggle](docs/experiment.md#workflow-and-verification-toggle)
- [Stimulus selection](docs/experiment.md#stimulus-selection)
- [Questionnaires](docs/experiment.md#questionnaires)
- [Data storage, CSV formats, confirmation, retries, and recovery](docs/experiment.md#data-storage)
- [Big Five source and coding](questionnaires/bigfive/SOURCE.md)
- [Gold-MSI source and coding](questionnaires/gmsi/SOURCE.md)
