r"""Interactive, resumable MP3 excerpt selection from a Windows terminal.

Run from the repository root: python .\tools\audio_clip_selector.py
Uses the installed ffmpeg/ffprobe/ffplay executables; no Python packages needed.
"""

import argparse
from contextlib import contextmanager
import csv
from fractions import Fraction
import hashlib
import io
import json
import math
import msvcrt
import os
from pathlib import Path
import random
import shutil
import stat
import subprocess
import sys
import time


# Keep source, output and resumable progress anchored to the repository root.
ROOT = Path(__file__).resolve().parent.parent
DEFAULT_SOURCE = ROOT.parent / "05. Adjusted Audio"
DEFAULT_OUTPUT = ROOT / "audio_temp"
DEFAULT_METADATA_DIR = ROOT.parent / "[EXP] IRCAM BRAHMS Crawl - Fast"
DEFAULT_ELIGIBLE_LIST = ROOT / "data" / "metadata.csv"
CLIP_COUNT = 500
FILE_STEP = 9
REJECTION_LIMIT = 5
PROBE_TIMEOUT_SECONDS = 60
SOURCE_READ_TIMEOUT_SECONDS = 600
# Win32 FILE_ATTRIBUTE_RECALL_ON_OPEN and FILE_ATTRIBUTE_RECALL_ON_DATA_ACCESS.
SOURCE_RECALL_ATTRIBUTES = stat.FILE_ATTRIBUTE_OFFLINE | 0x00040000 | 0x00400000
# Win32 FILE_ATTRIBUTE_PINNED ("Always keep on this device").
SOURCE_PINNED_ATTRIBUTE = 0x00080000
PROGRESS_VERSION = 2
PROGRESS_FILE = "clip_selector_progress.json"
METADATA_FILE = "metadata.csv"
CANDIDATE_FILE = "clip_selector_candidate.mp3"
PART_FILE = "clip_selector_candidate.part.mp3"
LOCK_FILE = "clip_selector.lock"


class SelectorError(RuntimeError):
    pass


def find_tools():
    tools = {}
    for name in ("ffmpeg", "ffprobe", "ffplay"):
        path = shutil.which(name)
        if path is None:
            raise SelectorError(f"Required tool '{name}' was not found on PATH.")
        tools[name] = path
    return tools


def checked_command(command, *, timeout=None):
    result = subprocess.run(
        command, stdin=subprocess.DEVNULL, capture_output=True,
        encoding="utf-8", errors="replace", creationflags=subprocess.CREATE_NO_WINDOW, timeout=timeout,
    )
    if result.returncode != 0 or result.stderr.strip():
        raise SelectorError(
            f"{Path(command[0]).stem} failed (exit {result.returncode}):\n"
            f"{result.stderr.strip()}"
        )
    return result.stdout


def probe_timing(path, tools):
    try:
        info = json.loads(checked_command([
            tools["ffprobe"], "-v", "error", "-select_streams", "a:0",
            "-show_entries", "stream=codec_name:format=start_time,duration", "-of", "json", str(path),
        ], timeout=PROBE_TIMEOUT_SECONDS))
    except subprocess.TimeoutExpired as exc:
        raise SelectorError(f"FFprobe timed out while checking the MP3 timing for {path}.") from exc
    streams = info.get("streams", [])
    if not streams or streams[0].get("codec_name") != "mp3":
        raise SelectorError(f"The file does not contain MP3 audio: {path}")
    try:
        seconds = float(info["format"]["duration"])
        start_time = float(info["format"]["start_time"])
    except (KeyError, TypeError, ValueError) as exc:
        raise SelectorError(f"Cannot determine the MP3 timing: {path}") from exc
    if not math.isfinite(seconds) or seconds <= 0 or not math.isfinite(start_time) or start_time < 0:
        raise SelectorError(f"Invalid MP3 timing: {path}")
    return start_time, seconds


def read_csv(path, required_columns):
    with path.open(encoding="utf-8-sig", newline="") as handle:
        reader = csv.DictReader(handle)
        if not set(required_columns).issubset(reader.fieldnames or ()):
            raise SelectorError(f"Missing required column(s) in {path}: {', '.join(required_columns)}")
        return list(reader)


def select_sources(directory, eligible_list, metadata_dir):
    eligible = read_csv(eligible_list, ("source_filename", "work_id"))
    downloads = read_csv(metadata_dir / "audio_download_results.csv", ("audio_filename", "work_id"))
    works = read_csv(metadata_dir / "[Final] IRCAM youtube (4885).csv", ("work_id", "composer_name", "work_title"))

    files = {p.name.casefold(): p for p in directory.iterdir() if p.suffix.lower() == ".mp3" and p.is_file()}
    work_ids_by_filename = {}
    for row in downloads:
        if row["audio_filename"]:
            work_ids_by_filename.setdefault(row["audio_filename"].casefold(), set()).add(row["work_id"])
    works_by_id = {}
    for row in works:
        works_by_id.setdefault(row["work_id"], []).append(row)

    seen_files = set()
    seen_ids = set()
    ordered = []
    for row in eligible:
        filename, work_id = row["source_filename"], row["work_id"]
        if not filename or not work_id:
            raise SelectorError(f"Blank filename or work ID in {eligible_list}.")
        name_key = filename.casefold()
        if name_key in seen_files or work_id in seen_ids:
            raise SelectorError(f"Duplicate eligible filename or work ID: {filename} ({work_id})")
        seen_files.add(name_key)
        seen_ids.add(work_id)
        if name_key not in files:
            raise SelectorError(f"Eligible source is missing: {directory / filename}")
        if work_ids_by_filename.get(name_key) != {work_id}:
            raise SelectorError(f"Missing, conflicting, or ambiguous work ID for {filename}.")
        matches = works_by_id.get(work_id, [])
        if len(matches) != 1 or not matches[0]["composer_name"] or not matches[0]["work_title"]:
            raise SelectorError(f"Expected one composer and title for {filename} ({work_id}).")
        work = matches[0]
        ordered.append((work["composer_name"].casefold(), work["work_title"].casefold(), files[name_key].name, work_id))

    if len(ordered) < CLIP_COUNT * FILE_STEP:
        raise SelectorError(f"Eligible metadata does not reach source position {CLIP_COUNT * FILE_STEP}.")
    return [(files[name.casefold()], work_id) for _, _, name, work_id in sorted(ordered)]


def prompt_duration():
    while True:
        text = input("Clip length in seconds: ").strip()
        try:
            seconds = float(text)
        except ValueError:
            print("Enter a positive number of seconds.")
            continue
        if math.isfinite(seconds) and seconds > 0:
            return seconds
        print("Enter a positive, finite number of seconds.")


def save_progress(output, state):
    # Same-directory replacement leaves either the previous or the new JSON intact.
    temporary = output / (PROGRESS_FILE + ".tmp")
    with temporary.open("w", encoding="utf-8", newline="\n") as handle:
        json.dump(state, handle, ensure_ascii=False, indent=2, allow_nan=False)
        handle.write("\n")
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, output / PROGRESS_FILE)


@contextmanager
def output_lock(output):
    # Windows releases this lock even if the process/terminal is forcibly closed.
    with (output / LOCK_FILE).open("a+b") as handle:
        if handle.seek(0, os.SEEK_END) == 0:
            handle.write(b"\0")
            handle.flush()
        handle.seek(0)
        try:
            msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
        except OSError as exc:
            raise SelectorError("Another selector is already using this output folder.") from exc
        try:
            yield
        finally:
            handle.seek(0)
            msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)


def check_source(directory, source):
    path = directory / source["filename"]
    info = path.stat()
    saved_time = source["mtime_ns"]
    # OneDrive can truncate a downloaded file's modification time whether pinned or not.
    one_second_ns = 1_000_000_000
    truncated_time = saved_time - (saved_time % one_second_ns)
    onedrive_source = directory == DEFAULT_SOURCE or bool(info.st_file_attributes & SOURCE_PINNED_ATTRIBUTE)
    timestamp_matches = info.st_mtime_ns == saved_time or (
        onedrive_source and info.st_mtime_ns == truncated_time
    )
    if info.st_size != source["size"] or not timestamp_matches:
        raise SelectorError(f"Source file changed since this run began: {path}")
    return path


def read_source_audio(path):
    # A sequential read requests every byte from OneDrive before FFmpeg seeks.
    # Use a child process so a stalled download can be interrupted or timed out.
    print(f"Preparing {path.name}. OneDrive will download it if needed...", flush=True)
    read_script = (
        "import sys\n"
        "with open(sys.argv[1], 'rb') as audio:\n"
        "    while audio.read(1024 * 1024):\n"
        "        pass\n"
    )
    try:
        checked_command([sys.executable, "-X", "utf8", "-c", read_script, str(path)],
                        timeout=SOURCE_READ_TIMEOUT_SECONDS)
    except (subprocess.TimeoutExpired, SelectorError) as exc:
        detail = str(exc)
        if isinstance(exc, subprocess.TimeoutExpired):
            detail = f"The read did not finish within {SOURCE_READ_TIMEOUT_SECONDS // 60} minutes."
        raise SelectorError(
            f"Could not read the full source audio at {path}.\n{detail}\n"
            "Check that OneDrive is running and connected, then rerun the selector to resume."
        ) from exc


def require_duration(source, seconds, tools):
    _, duration = probe_timing(source, tools)
    if duration < seconds:
        raise SelectorError(
            f"Requested {seconds:g}s, but '{source.name}' is only {duration:g}s.\n"
            "A shorter clip length is required. No sources were skipped."
        )
    return duration


def create_state(source_directory, seconds, eligible_list, metadata_dir):
    sources = []
    ordered = select_sources(source_directory, eligible_list, metadata_dir)
    for path, work_id in ordered:
        stat = path.stat()
        sources.append({
            "filename": path.name, "size": stat.st_size, "mtime_ns": stat.st_mtime_ns,
            "work_id": work_id, "duration_seconds": None,
        })
    return {
        "version": PROGRESS_VERSION, "source_directory": str(source_directory),
        "clip_seconds": seconds, "sources": sources, "accepted": [],
        "candidate": None, "keep_pending": False, "replacement_offset": 0, "rejections": 0,
    }


def finite_number(value):
    return type(value) in (int, float) and math.isfinite(value)


def validate_state(state, source_directory):
    """Reject broken progress before using its paths or modifying any clip."""
    def require(condition):
        if not condition:
            raise SelectorError("Invalid selector progress record; no clips were changed.")

    if isinstance(state, dict) and state.get("version") == 1:
        raise SelectorError(
            "This progress record belongs to the 200-clip selector. Use an empty output folder for the 500-clip run."
        )
    require(isinstance(state, dict) and state.get("version") == PROGRESS_VERSION)
    require(state.get("source_directory") == str(source_directory))
    seconds = state.get("clip_seconds")
    require(finite_number(seconds) and seconds > 0)
    sources = state.get("sources")
    require(isinstance(sources, list) and len(sources) >= CLIP_COUNT * FILE_STEP)
    names = []
    work_ids = []
    for source in sources:
        require(isinstance(source, dict))
        name = source.get("filename")
        require(isinstance(name, str) and Path(name).name == name and name.lower().endswith(".mp3"))
        require(type(source.get("size")) is int and source["size"] > 0)
        require(type(source.get("mtime_ns")) is int)
        work_id = source.get("work_id")
        require(isinstance(work_id, str) and bool(work_id))
        require("duration_seconds" in source)
        duration = source["duration_seconds"]
        if duration is not None:
            require(finite_number(duration) and duration >= seconds)
        names.append(name.casefold())
        work_ids.append(work_id)
    require(len(set(names)) == len(set(work_ids)) == len(sources))
    accepted = state.get("accepted")
    require(isinstance(accepted, list) and len(accepted) <= CLIP_COUNT)
    require(type(state.get("keep_pending")) is bool)
    offset = state.get("replacement_offset")
    rejections = state.get("rejections")
    require(type(offset) is int and 0 <= offset <= FILE_STEP)
    require(type(rejections) is int and 0 <= rejections < REJECTION_LIMIT)
    if len(accepted) == CLIP_COUNT or offset == FILE_STEP:
        require(state.get("candidate") is None and rejections == 0)
    if len(accepted) == CLIP_COUNT:
        require(offset == 0)

    def check_candidate(candidate, source, ready):
        require(isinstance(candidate, dict))
        start = candidate.get("start_seconds")
        duration = source["duration_seconds"]
        require(duration is not None and finite_number(start) and 0 <= start <= duration - seconds)
        digest = candidate.get("sha256")
        if digest is None and not ready:
            require(candidate.get("actual_seconds") is None and candidate.get("byte_size") is None)
            require(candidate.get("actual_start_seconds") is None)
        else:
            require(isinstance(digest, str) and len(digest) == 64 and all(c in "0123456789abcdef" for c in digest))
            require(finite_number(candidate.get("actual_seconds")) and candidate["actual_seconds"] > 0)
            actual_start = candidate.get("actual_start_seconds")
            require(finite_number(actual_start) and 0 <= actual_start < duration)
            require(type(candidate.get("byte_size")) is int and candidate["byte_size"] > 0)

    for index, clip in enumerate(accepted):
        require(isinstance(clip, dict))
        ordinal = clip.get("source_ordinal")
        first = (index + 1) * FILE_STEP
        require(type(ordinal) is int and first <= ordinal < first + FILE_STEP and ordinal <= len(sources))
        source = sources[ordinal - 1]
        check_candidate(clip, source, ready=True)
        require(clip.get("output_filename") == f"{index + 1:04d}.mp3")
        require(clip.get("source_filename") == source["filename"] and clip.get("work_id") == source["work_id"])
    candidate = state.get("candidate")
    if candidate is not None:
        require(len(accepted) < CLIP_COUNT)
        ordinal = (len(accepted) + 1) * FILE_STEP + offset
        require(ordinal <= len(sources))
        check_candidate(candidate, sources[ordinal - 1], ready=state["keep_pending"])
    require(not state["keep_pending"] or candidate is not None)


def verify_clip(path, record):
    if not path.is_file() or path.stat().st_size != record["byte_size"]:
        raise SelectorError(f"Recorded clip is missing or incomplete: {path}")
    if hashlib.sha256(path.read_bytes()).hexdigest() != record["sha256"]:
        raise SelectorError(f"Recorded clip has changed: {path}")


def first_packet_time(framecrc):
    time_base = None
    for line in framecrc.splitlines():
        if line.startswith("#tb 0: "):
            time_base = Fraction(line.removeprefix("#tb 0: "))
        elif line and not line.startswith("#") and time_base is not None:
            return float(int(line.split(",")[2]) * time_base)
    raise SelectorError("FFmpeg did not report the first copied MP3 packet timestamp.")


class Session:
    def __init__(self, output, state, tools):
        self.output = output
        self.state = state
        self.tools = tools
        self.source_directory = Path(state["source_directory"])
        self.candidate_path = output / CANDIDATE_FILE
        self.prepared_source = None

    @property
    def index(self):
        return len(self.state["accepted"])

    @property
    def source_ordinal(self):
        first = (self.index + 1) * FILE_STEP
        offset = self.state["replacement_offset"]
        ordinal = first + offset
        if offset == FILE_STEP or ordinal > len(self.state["sources"]):
            raise SelectorError(f"No replacement remains for the slot starting at source #{first}.")
        return ordinal

    @property
    def source(self):
        return self.state["sources"][self.source_ordinal - 1]

    @property
    def max_start(self):
        return self.source["duration_seconds"] - self.state["clip_seconds"]

    def save(self):
        save_progress(self.output, self.state)

    def validate_files(self):
        for source in self.state["sources"]:
            check_source(self.source_directory, source)
        for clip in self.state["accepted"]:
            verify_clip(self.output / clip["output_filename"], clip)
        expected = {clip["output_filename"] for clip in self.state["accepted"]}
        expected.update((CANDIDATE_FILE, PART_FILE))
        if self.state["keep_pending"]:
            expected.add(f"{self.index + 1:04d}.mp3")
        unexpected = [p.name for p in self.output.iterdir() if p.suffix.lower() == ".mp3" and p.name not in expected]
        if unexpected:
            raise SelectorError(f"Unrecorded MP3 file(s) in the output folder: {', '.join(unexpected)}")
        if self.index < CLIP_COUNT and (self.output / METADATA_FILE).exists():
            raise SelectorError(f"Unexpected {METADATA_FILE} in an unfinished run's output folder.")

    def choose_candidate(self):
        # Persist the random point before extraction so an abort retains it.
        start = random.SystemRandom().uniform(0, self.max_start)
        self.state["candidate"] = {
            "start_seconds": start, "actual_start_seconds": None, "actual_seconds": None,
            "sha256": None, "byte_size": None,
        }
        self.save()

    def reject(self):
        self.state["candidate"] = None
        self.state["rejections"] += 1
        if self.state["rejections"] == REJECTION_LIMIT:
            self.state["replacement_offset"] += 1
            self.state["rejections"] = 0
        self.save()

    def ensure_candidate(self):
        candidate = self.state["candidate"]
        if candidate is not None and candidate["sha256"] is not None:
            verify_clip(self.candidate_path, candidate)
            return

        record = self.source
        source = check_source(self.source_directory, record)
        if source != self.prepared_source or source.stat().st_file_attributes & SOURCE_RECALL_ATTRIBUTES:
            read_source_audio(source)
            check_source(self.source_directory, record)
            self.prepared_source = source
        if record["duration_seconds"] is None:
            record["duration_seconds"] = require_duration(source, self.state["clip_seconds"], self.tools)
        if self.state["candidate"] is None:
            self.choose_candidate()
        candidate = self.state["candidate"]
        partial = self.output / PART_FILE
        # Only this tool's unfinished extraction is replaced; kept clips are untouched.
        partial.unlink(missing_ok=True)
        seek = f"{candidate['start_seconds']:.6f}"
        clip_options = ["-t", f"{self.state['clip_seconds']:.6f}", "-map", "0:a:0", "-c:a", "copy"]
        # The second output reports the same copied packets on FFmpeg's seek-relative clock.
        timestamps = checked_command([
            self.tools["ffmpeg"], "-hide_banner", "-loglevel", "error", "-xerror", "-nostdin",
            "-n", "-ss", seek, "-i", str(source),
            *clip_options, "-f", "mp3", str(partial),
            *clip_options, "-avoid_negative_ts", "disabled", "-f", "framecrc", "pipe:1",
        ])
        clip_start, actual_seconds = probe_timing(partial, self.tools)
        # Add back the input seek offset and account for the saved MP3's leading decoder delay.
        actual_start = float(seek) + first_packet_time(timestamps) + clip_start
        if actual_start < -0.000002 or actual_start >= self.source["duration_seconds"]:
            raise SelectorError(f"Copied MP3 timestamp is outside the original audio: {source}")
        actual_start = max(round(actual_start, 6), 0.0)
        with partial.open("r+b") as handle:
            os.fsync(handle.fileno())
            digest = hashlib.sha256(handle.read()).hexdigest()
        byte_size = partial.stat().st_size
        os.replace(partial, self.candidate_path)
        candidate.update(actual_start_seconds=actual_start, actual_seconds=actual_seconds,
                         sha256=digest, byte_size=byte_size)
        self.save()

    def finish_keep(self):
        """Complete the recorded Keep, including after a crash at either side of rename."""
        candidate = self.state["candidate"]
        destination = self.output / f"{self.index + 1:04d}.mp3"
        if self.candidate_path.exists() and not destination.exists():
            verify_clip(self.candidate_path, candidate)
            # On Windows rename fails if the destination exists; never overwrite a clip.
            self.candidate_path.rename(destination)
        elif destination.exists() and not self.candidate_path.exists():
            verify_clip(destination, candidate)
        else:
            raise SelectorError("Cannot complete the pending Keep: ambiguous or missing clip files.")
        record = dict(candidate)
        record.update(
            output_filename=destination.name,
            source_filename=self.source["filename"],
            source_ordinal=self.source_ordinal,
            work_id=self.source["work_id"],
        )
        self.state["accepted"].append(record)
        self.state["candidate"] = None
        self.state["keep_pending"] = False
        self.state["replacement_offset"] = 0
        self.state["rejections"] = 0
        self.save()
        return destination.name

    def keep(self):
        verify_clip(self.candidate_path, self.state["candidate"])
        self.state["keep_pending"] = True
        self.save()
        return self.finish_keep()

    def export_metadata(self):
        if self.index != CLIP_COUNT:
            raise SelectorError(f"Metadata requires {CLIP_COUNT} accepted clips.")
        csv_text = io.StringIO(newline="")
        writer = csv.writer(csv_text)
        writer.writerow(("work_id", "stimulus_id", "clip_start_seconds", "clip_duration_seconds"))
        for clip in self.state["accepted"]:
            writer.writerow((clip["work_id"], Path(clip["output_filename"]).stem,
                             f"{clip['actual_start_seconds']:.6f}", f"{clip['actual_seconds']:.6f}"))
        data = csv_text.getvalue().encode("utf-8")
        destination = self.output / METADATA_FILE
        if destination.exists():
            if destination.read_bytes() != data:
                raise SelectorError(f"Existing metadata differs from this run: {destination}")
            return destination
        temporary = self.output / (METADATA_FILE + ".tmp")
        with temporary.open("wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        temporary.rename(destination)
        return destination


class Player:
    def __init__(self, output, executable):
        self.log_path = output / "clip_selector_playback.log"
        self.executable = executable
        self.process = None
        self.log = None

    def start(self, path):
        self.log = self.log_path.open("wb")
        self.process = subprocess.Popen(
            [self.executable, "-hide_banner", "-loglevel", "error", "-nostats", "-nodisp", "-autoexit", "-i", str(path)],
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=self.log,
            creationflags=subprocess.CREATE_NO_WINDOW,
        )

    def check(self):
        code = self.process.poll()
        error = self.log_path.read_text(encoding="utf-8", errors="replace").strip()
        if error or (code is not None and code != 0):
            raise SelectorError(f"Audio playback failed (exit {code}):\n{error}")

    def stop(self):
        try:
            if self.process is not None and self.process.poll() is None:
                self.process.terminate()
                self.process.wait(timeout=5)
        finally:
            if self.log is not None:
                self.log.close()
            self.process = None
            self.log = None


def review(session):
    player = Player(session.output, session.tools["ffplay"])
    try:
        while session.index < CLIP_COUNT:
            session.ensure_candidate()
            candidate = session.state["candidate"]
            print(f"\nClip {session.index + 1:04d} / {CLIP_COUNT:04d} | source #{session.source_ordinal}")
            print(session.source["filename"])
            print(
                f"Start: {candidate['actual_start_seconds']:.3f}s | requested length: {session.state['clip_seconds']:g}s"
                f" | MP3 duration: {candidate['actual_seconds']:.3f}s"
            )
            print(f"Rejections for this work: {session.state['rejections']}/{REJECTION_LIMIT}")
            print("K = keep   R = reject   P = replay   Q = quit/resume later", flush=True)
            # Discard stale keystrokes from the previous clip/extraction.
            while msvcrt.kbhit():
                msvcrt.getwch()
            player.start(session.candidate_path)
            while True:
                player.check()
                if not msvcrt.kbhit():
                    time.sleep(0.05)
                    continue
                key = msvcrt.getwch().lower()
                if key == "k":
                    player.stop()
                    filename = session.keep()
                    print(f"Saved {filename} ({session.index}/{CLIP_COUNT}).", flush=True)
                    break
                if key == "r":
                    if session.max_start == 0:
                        print("This source matches the clip length; its only valid start is 0s.", flush=True)
                        continue
                    player.stop()
                    filename = session.source["filename"]
                    session.reject()
                    if session.state["rejections"] == 0:
                        print(f"Skipped {filename} after {REJECTION_LIMIT} rejections.", flush=True)
                    break
                if key == "p":
                    player.stop()
                    player.start(session.candidate_path)
                if key == "q":
                    print("Paused. Run the same command to resume this candidate.", flush=True)
                    return
        metadata = session.export_metadata()
        print(f"\nComplete: all {CLIP_COUNT} clips have been saved.")
        print(f"Metadata: {metadata}")
        print("For a new run, empty the output folder (including the progress record) and run again.")
    finally:
        player.stop()


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=DEFAULT_SOURCE, help="Folder containing the original MP3 files")
    parser.add_argument("--output", type=Path, default=DEFAULT_OUTPUT, help="Clip and progress folder (default: audio_temp)")
    parser.add_argument("--eligible-list", type=Path, default=DEFAULT_ELIGIBLE_LIST,
                        help="CSV with source_filename and work_id columns (default: data/metadata.csv)")
    parser.add_argument("--metadata-dir", type=Path, default=DEFAULT_METADATA_DIR,
                        help="Folder with the IRCAM work and audio download CSVs")
    args = parser.parse_args(argv)
    try:
        if not sys.stdin.isatty():
            raise SelectorError("Run directly in an interactive PowerShell terminal, without piping input.")
        tools = find_tools()
        source_directory = args.source.resolve(strict=True)
        if not source_directory.is_dir():
            raise SelectorError(f"Source is not a directory: {source_directory}")
        output = args.output.resolve()
        if output == source_directory:
            raise SelectorError("Source and output folders must be different.")
        output.mkdir(parents=True, exist_ok=True)
        with output_lock(output):
            progress = output / PROGRESS_FILE
            if progress.exists():
                state = json.loads(progress.read_text(encoding="utf-8"))
                validate_state(state, source_directory)
                print(f"Resuming: {len(state['accepted'])}/{CLIP_COUNT} kept; clip length {state['clip_seconds']:g}s.")
            else:
                if any(p.name != LOCK_FILE for p in output.iterdir()):
                    raise SelectorError("Output folder contains files but no progress record. Use an empty folder for a new run.")
                state = create_state(source_directory, prompt_duration(), args.eligible_list, args.metadata_dir)
                save_progress(output, state)
            session = Session(output, state, tools)
            session.validate_files()
            if state["keep_pending"]:
                print(f"Completed interrupted Keep: {session.finish_keep()}")
            review(session)
        return 0
    except KeyboardInterrupt:
        print("\nStopped. Saved progress is retained; run the same command to continue.")
        return 130
    except (SelectorError, OSError, ValueError, KeyError, TypeError, csv.Error, subprocess.SubprocessError) as exc:
        print(f"\nERROR: {exc}\nStopped; completion has not been reported.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    # Source names contain characters outside the Windows Korean code page.
    sys.stdout.reconfigure(encoding="utf-8")
    sys.stderr.reconfigure(encoding="utf-8")
    sys.exit(main())
