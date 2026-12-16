"""Review cumulative survey exports locally. Only --activate advances DataPipe."""

import argparse
from collections import Counter
import csv
import json
from pathlib import Path
import random
import re
from urllib.request import Request, urlopen

from prepare_sampling_plan import CONDITIONS, load_metadata, require, session_evaluations, sha256


ROOT = Path(__file__).resolve().parents[1]
LIST_DIR = ROOT / "data/sampling/additional-56-v1/lists"
BATCH = LIST_DIR / "batch.json"
COUNTER_SIZE = 1000
SUFFIXES = {".json", ".csv", "_procedural.csv", "_bigfive.csv", "_gmsi.csv", "_connect.csv"}
DIMENSIONS = ("arousal", "attention", "certainty", "predictability", "commitment",
              "dominance", "identity", "obstruction", "safety", "valence")


def load_lists():
    manifest = json.loads((LIST_DIR / "list_generation.json").read_text(encoding="utf-8"))
    path = LIST_DIR / "participant_lists.json"
    require(sha256(path) == manifest["outputs"][path.name]["sha256"], "Frozen lists changed.")
    doc = json.loads(path.read_text(encoding="utf-8"))
    records = {row["list_id"]: row for row in doc["lists"]}
    require(len(records) == len(doc["lists"]) == 56 and
            len({tuple(row["main_stimulus_ids"]) for row in records.values()}) == 56,
            "Expected 56 distinct lists.")
    return doc, records


def distribution(records, seed, eligible, unused=(), last_condition=None):
    """Alternate conditions, prioritizing unissued lists within each."""
    queues = []
    for condition in CONDITIONS:
        ids = [key for key, row in records.items() if row["condition"] == condition]
        require(len(ids) == 28, "Expected 28 lists per condition.")
        random.Random(f"{seed}:{condition}:distribution").shuffle(ids)
        queue = [key for key in unused if key in ids]
        queue.extend(key for key in ids if key in eligible and key not in unused)
        queues.append(queue)
    if last_condition == CONDITIONS[0]:
        queues.reverse()
    return [queue[i] for i in range(28) for queue in queues if i < len(queue)]


def read_csv(path, session_id, size=1):
    csv.field_size_limit(32_000_000)  # The Big Five CSV contains a long JSON cell.
    with path.open(encoding="utf-8-sig", newline="") as source:
        rows = list(csv.DictReader(source, strict=True))
    require(len(rows) == size and all(row.get("session_id") == session_id and
                                      None not in row and None not in row.values() for row in rows),
            "CSV row count, fields or session ID mismatch.")
    return rows


def reconcile(directory, records):
    """Read only additional-study submissions. Never write responses or identifiers."""
    require(directory.is_dir(), "Provide the directory of cumulative additional-study exports.")
    groups = {}
    for path in directory.rglob("*"):
        if not path.is_file() or path.suffix.lower() not in (".csv", ".json", ".zip"):
            continue
        match = re.fullmatch(r"CCM_ccm_draft_13_([A-Za-z0-9]{16})([_.].+)", path.name)
        require(match and match[2] in SUFFIXES,
                "Unexpected file. Use only unzipped additional-study exports with original names.")
        files = groups.setdefault(match[1], {})
        require(match[2] not in files, "Duplicate session file. Check the input folders.")
        files[match[2]] = path
    require(groups, "No submissions found. Check the cumulative results directory.")
    metadata = load_metadata(ROOT / "audio/Cowen_metadata.csv")
    by_order = {tuple(row["main_stimulus_ids"]): key for key, row in records.items()}
    completed, participants = set(), set()
    for number, (session, files) in enumerate(groups.items(), 1):
        require(set(files) == SUFFIXES,
                f"Incomplete submission #{number}. Missing {sorted(SUFFIXES - files.keys())}. "
                "Resolve partial or queued uploads before continuing.")
        payload = json.loads(files[".json"].read_text(encoding="utf-8-sig"))
        condition, raw_session, ids = session_evaluations(payload, metadata)
        require(raw_session == session and payload["experiment_version"] == "ccm_draft_13" and
                payload["trials"][-1].get("task") == "debrief" and
                payload["trials"][-1].get("debrief_acknowledged") is True,
                "Session, version or final debrief mismatch.")
        key = by_order.get(tuple(ids))
        require(key and records[key]["condition"] == condition,
                "Unmatched submission. Check the condition, playback order and study cohort.")
        require(key not in completed, f"Duplicate completed list {key}. Resolve before continuing.")
        music = read_csv(files[".csv"], session, 30)
        require(all(row["trial_no"] == str(i) and row["work_id"] == metadata[sid]["work_id"]
                    for i, (row, sid) in enumerate(zip(music, ids), 1)), "Experiment CSV mismatch.")
        ratings = ("familiarity",) if condition == "condition_1" else ("familiarity", *DIMENSIONS)
        require(all(re.fullmatch("[1-9]", row[name]) for row in music for name in ratings),
                "Missing or invalid main rating.")
        if condition == "condition_1":
            require(all(row["emotion_1"].strip() for row in music), "Missing main response.")
        procedural = read_csv(files["_procedural.csv"], session)[0]
        personality = read_csv(files["_bigfive.csv"], session)[0]
        for summary in (procedural, personality):
            require(summary["condition"] == condition and summary["sessions_completed"] == "1",
                    "Summary condition or completion mismatch.")
        gmsi = read_csv(files["_gmsi.csv"], session)[0]
        require(len(gmsi) == 24 and all(re.fullmatch("[1-7]", value) for name, value in gmsi.items()
                                        if name != "session_id"), "Incomplete Gold-MSI export.")
        participant = read_csv(files["_connect.csv"], session)[0]["connect_participant_id"]
        require(re.fullmatch("[A-Za-z0-9]+", participant) and participant not in participants,
                "Invalid or duplicate Connect participant. Resolve before continuing.")
        participants.add(participant)
        completed.add(key)
    return completed


def probe_counter():
    # Use the public experiment ID already configured for this survey.
    html = (ROOT / "index.html").read_text(encoding="utf-8")
    ids = re.findall(r'^\s*experimentID: "([A-Za-z0-9]+)",', html, re.MULTILINE)
    require(len(ids) == 1, "Could not identify a unique DataPipe experiment in index.html.")
    request = Request("https://pipe.jspsych.org/api/condition/",
                      data=json.dumps({"experimentID": ids[0]}).encode("utf-8"),
                      headers={"Content-Type": "application/json"})
    with urlopen(request, timeout=30) as response:
        require(response.status == 200, "Unexpected DataPipe response status.")
        result = json.load(response)
    value = result.get("condition")
    require(result.get("error") is None and type(value) is int and 0 <= value < COUNTER_SIZE,
            "Invalid DataPipe counter. Keep recruitment paused.")
    return value


def prepare(results, activate):
    doc, records = load_lists()
    current = json.loads(BATCH.read_text(encoding="utf-8"))
    version = doc["sampling_plan_version"]
    require(current["sampling_plan_version"] == version and
            len(set(current["lists"])) == len(current["lists"]) and set(current["lists"]) <= records.keys(),
            "Invalid current batch.")
    previous = current["start_number"]
    reissues = current.get("reissue_lists", [])
    require(isinstance(reissues, list) and all(key in current["lists"] for key in reissues)
            and len(set(reissues)) == len(reissues) and (not reissues or previous is not None),
            "Invalid reissue lists.")
    reissue_start = current.get("reissue_start_number")
    if reissues:
        require(type(previous) is int and type(reissue_start) is int and
                previous + len(current["lists"]) <= reissue_start and
                reissue_start + len(reissues) <= COUNTER_SIZE, "Invalid reissue range.")
    if results is None:
        require(previous is None and set(current["lists"]) == records.keys(),
                "Initial setup is only valid before recruitment.")
        completed = set()
    else:
        require(type(previous) is int and 0 <= previous < COUNTER_SIZE and current["lists"] and
                previous + len(current["lists"]) <= COUNTER_SIZE, "No valid active batch to reconcile.")
        completed = reconcile(results, records)
        require(records.keys() - set(current["lists"]) <= completed,
                "Previously completed lists missing. Include all batches in the results directory.")

    remaining = records.keys() - completed
    counts = Counter(records[key]["condition"] for key in completed)
    for condition in CONDITIONS:
        print(f"{condition}: {counts[condition]} completed, {28 - counts[condition]} remaining")
    print(f"Total: {len(completed)} completed, {len(remaining)} remaining")
    if not activate:
        print("Review only. No counter request or configuration change.")
        return

    start, unused, last_condition = None, [], None
    if remaining:
        probe = probe_counter()
        # The previous survey cycled between 0 and 1. Detect an unchanged setting before launch.
        while previous is None and probe < 2:
            following = probe_counter()
            require(following == probe + 1, "Check that sequential assignment is set to 1000.")
            probe = following
        start = probe + 1
        require(start + len(remaining) <= COUNTER_SIZE, "Batch would cross the counter limit.")
        if previous is not None:
            require(probe >= previous, "Counter moved backwards. Check DataPipe settings.")
            require(not reissues or probe >= reissue_start,
                    "Counter has not reached the replacement slots. Check DataPipe settings.")
            # Only count assigned slots. A probe or other requests may have used the gap.
            issued = current["lists"][:probe - previous]
            unused = current["lists"][probe - previous:]
            if reissues:
                issued.extend(reissues[:probe - reissue_start])
                unused.extend(reissues[probe - reissue_start:])
            require(not completed.intersection(unused), "Results conflict with the counter position.")
            if issued:
                last_condition = records[issued[-1]]["condition"]
    order = distribution(records, doc["seed"], remaining, unused, last_condition)
    batch = {"sampling_plan_version": version, "start_number": start, "lists": order}
    temp = BATCH.with_suffix(".json.tmp")
    temp.write_text(json.dumps(batch, indent=2) + "\n", encoding="utf-8")
    temp.replace(BATCH)
    if remaining:
        print(f"Prepared batch.json for DataPipe numbers {start} through {start + len(remaining) - 1}.")
    else:
        print("All lists complete. Prepared a closed batch without contacting DataPipe.")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--initial", action="store_true", help="Prepare the first 56 lists.")
    mode.add_argument("--results", type=Path, help="All additional-study exports, across all batches.")
    parser.add_argument("--activate", action="store_true",
                        help="Recruitment paused, all attempts and uploads settled, counter set to 1000. "
                             "Advance the counter for a nonempty batch and replace local batch.json.")
    args = parser.parse_args()
    try:
        prepare(args.results, args.activate)
    except (ValueError, KeyError, TypeError, AttributeError, OSError, csv.Error) as error:
        parser.exit(1, f"Batch preparation stopped: {error}\n")


if __name__ == "__main__":
    main()
