# Audio clip selector

From PowerShell in this repository, run:

```powershell
python .\tools\audio_clip_selector.py
```

Enter `5` at the clip length prompt for the five-second excerpt run. The script uses the existing
Python installation and `ffmpeg`, `ffprobe`, and `ffplay` on PATH. No Python
packages are required or installed. It runs independently of the experiment.

The default source folder is `..\05. Adjusted Audio`; the default output is
`audio_temp` at the repository root. These defaults are anchored to the repository,
so moving the script into `tools/` does not change the source or saved progress.
The selector uses the 4,831 eligible source filenames and work IDs from
`data/metadata.csv`. It checks the matching IDs in `audio_download_results.csv`
and reads the composer names and titles from `[Final] IRCAM youtube (4885).csv`
in `..\[EXP] IRCAM BRAHMS Crawl - Fast`. `Aaron Copland_An Outdoor Overture.mp3`
and `Mark Andre_iv 9.mp3` are outside the eligible list.

The full composer names as stored are sorted first, then the work titles,
using case-insensitive Unicode order with the original filename to break ties.
The regular sources are positions 9, 18, ..., 4500. When the selector reaches a
regular or replacement source, it reads the full MP3 so OneDrive can download
any missing data. It then validates the duration before extracting a candidate.
The terminal shows which source it is preparing. If the read fails or takes
more than ten minutes, check that OneDrive is running and connected, then run
the same command again to resume.

Each candidate is extracted and then played automatically. Press these keys
directly; **Enter is not required**, and the controls work during playback:

| Key | Action |
| --- | --- |
| **K** | Keep the entire candidate as `0001.mp3`, `0002.mp3`, ..., `0500.mp3` and advance to the next regular source. |
| **R** | Reject the candidate. After the fifth rejection of a work, move to the immediately following work for the same output slot. |
| **P** | Replay the same candidate without changing its timepoint. |
| **Q** | Stop playback and exit, retaining progress and the current candidate. |

After playback ends, the same keys remain available. A new start is drawn
uniformly from zero through `(source duration - requested clip length)`.
Screening decisions are manual. Each replacement starts with zero rejections.
If work 9 is rejected five times and work 10 is kept, the next regular
source is still work 18. Exhausting a slot's nine works stops the program
with an error.
If that range is zero, retry is unavailable because there is only one valid
start. Clips are saved by copying the original compressed MP3 audio; there is
no re-encoding, volume adjustment, normalization, fade, or effect. MP3 cut
boundaries and measured durations can differ slightly from the requested times.
Keep saves the exact candidate file that was previewed, even if playback was
stopped before its end.

Run the same command after quitting, closing the terminal, or interrupting
the script. It restores the duration, ordered source list, accepted clips,
current replacement and rejection count, and current candidate.
`clip_selector_progress.json` records the source-to-output mapping, requested
and actual start times, measured clip durations, and file checksums.
Do not edit or remove it during an unfinished run. A recorded
Keep interrupted during saving is completed on restart, without accepting a
second clip or advancing twice. Missing or changed sources, modified clips,
tool failures, and saving errors stop the program with an explicit error.
For the default OneDrive source folder or an individual source marked "Always
keep on this device", the selector also accepts the saved modification time
truncated to the same whole second if its size matches.

After the 500th Keep, `audio_temp\metadata.csv` contains one row per clip
with `work_id`, `stimulus_id`, `clip_start_seconds`, and `clip_duration_seconds`.
The stimulus ID matches the four-digit MP3 filename stem. The start time is
the saved excerpt's playback start on the source timeline. The duration is
measured from the saved MP3. Both values are in seconds. Restarting after an
interrupted CSV export completes the export using the 500 recorded clips.

Use an empty `audio_temp` for a new run, including when switching from the
earlier 200-clip program. The next new run asks for a clip length. Generated
output and progress are excluded from Git.

For a different input/output folder, supply explicit paths:

```powershell
python .\tools\audio_clip_selector.py --source "C:\path\to\originals" --output "C:\path\to\clips"
```

For a different catalogue, `--eligible-list` selects the CSV of source filenames
and work IDs, and `--metadata-dir` selects the folder with the two crawl CSVs.

Verification uses temporary fixtures, never the real output folder:

```powershell
python -m unittest discover -s tests -p "test_audio_clip_selector.py" -v
```
