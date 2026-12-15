"""Verify the initial 190-session baseline and prepare aggregate response quotas.

Uses only the Python standard library. Reads participant records in memory and
writes no participant identifiers, responses, questionnaire data, or raw exports.
This prepares quotas only; it does not generate lists or change the survey.
"""

import argparse
from collections import Counter
import csv
import hashlib
import io
import json
from pathlib import Path
import posixpath
import random
import sys
import xml.etree.ElementTree as ET
from zipfile import ZipFile


CONDITIONS = ("condition_1", "condition_2")
STIMULUS_IDS = tuple(f"{number:04d}" for number in range(1, 601))
BASELINE_SESSIONS = 95
MAIN_CLIPS = 30
ADDITIONAL_SESSIONS = 28
XML_NS = {"s": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}


def require(valid, message):
    if not valid:
        raise ValueError(message)


def sha256(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def load_metadata(path):
    with path.open(encoding="utf-8-sig", newline="") as source:
        rows = list(csv.DictReader(source))
    require(len(rows) == 600, "Metadata must contain exactly 600 rows.")
    require(sorted(row["stimulus_id"] for row in rows) == list(STIMULUS_IDS),
            "Metadata must map each four-digit ID from 0001 through 0600 once.")
    require(all(row["work_id"].strip() for row in rows), "Missing work ID.")
    require(all(row["Control"] in ("True", "False") for row in rows),
            "Invalid metadata Control flag.")
    require(sum(row["Control"] == "True" for row in rows) == 100,
            "Expected all 100 Cowen control clips in the pool.")
    require(all((path.parent / f"{sid}.mp3").is_file() for sid in STIMULUS_IDS),
            "A numbered stimulus audio file is missing.")
    return {row["stimulus_id"]: row for row in rows}


def session_evaluations(payload, metadata):
    condition = payload["condition"]
    session_id = payload["session_id"]
    require(condition in CONDITIONS, "Unexpected baseline condition.")
    require(isinstance(session_id, str) and bool(session_id), "Missing session ID.")
    require(type(payload["sessions_completed"]) is int and
            payload["sessions_completed"] == 1 and
            payload["verification_skip_sessions"] is False and
            isinstance(payload["completed_at"], str) and bool(payload["completed_at"]),
            "Baseline contains an incomplete or verification-only session.")
    rows = payload["trials"]
    require(isinstance(rows, list) and bool(rows), "Missing raw trials.")
    shared_fields = ("session_id", "condition", "sessions_completed", "verification_skip_sessions")
    require(all(all(row.get(key) == payload[key] for key in shared_fields) for row in rows),
            "Raw trial metadata disagrees with its session metadata.")
    require(sum(row.get("task") == "consent" and row.get("consented") is True
                for row in rows) == 1, "Expected one recorded consent.")
    require(sum(row.get("task") == "debrief" and row.get("debrief_acknowledged") is True
                for row in rows) == 1, "Expected one completed debrief.")
    evaluations = [row for row in rows if row.get("phase") == "main" and
                   row.get("task") in ("free_response", "dimensional_rating")]
    expected_task = "free_response" if condition == "condition_1" else "dimensional_rating"
    require(len(evaluations) == MAIN_CLIPS and
            all(row["task"] == expected_task for row in evaluations),
            "Expected 30 main evaluation rows using the condition's response task.")
    clip_ids = [row["stimulus_id"] for row in evaluations]
    require(len(set(clip_ids)) == MAIN_CLIPS,
            "Repeated session-clip evaluation; baseline count would be ambiguous.")
    require(all(sid in metadata for sid in clip_ids), "Unknown baseline stimulus ID.")
    require(all(row["work_id"] == metadata[row["stimulus_id"]]["work_id"] and
                row["session_number"] == 1 for row in evaluations),
            "Evaluation work ID or main session number disagrees with metadata.")
    for task in ("excerpt_listening", "familiarity"):
        related = [row["stimulus_id"] for row in rows
                   if row.get("phase") == "main" and row.get("task") == task]
        require(len(related) == MAIN_CLIPS and set(related) == set(clip_ids),
                "Main listening, evaluation, and familiarity clip sets disagree.")
    return condition, session_id, clip_ids


def load_raw_baseline(path, metadata):
    pairs = {condition: set() for condition in CONDITIONS}
    session_ids = set()
    session_counts = Counter()
    versions = Counter()
    with ZipFile(path) as archive:
        names = [name for name in archive.namelist() if name.endswith(".json")]
        require(len(names) == BASELINE_SESSIONS * 2, "Expected 190 raw JSON sessions.")
        for name in names:
            payload = json.loads(archive.read(name))
            condition, session_id, clip_ids = session_evaluations(payload, metadata)
            require(session_id not in session_ids, "Duplicate raw session ID.")
            session_ids.add(session_id)
            session_counts[condition] += 1
            versions[payload["experiment_version"]] += 1
            pairs[condition].update((session_id, sid) for sid in clip_ids)
    require(all(session_counts[condition] == BASELINE_SESSIONS for condition in CONDITIONS),
            "Expected 95 completed baseline sessions per condition.")
    return pairs, dict(versions)


def cell_value(cell, shared_strings):
    if cell.get("t") == "inlineStr":
        return "".join(node.text or "" for node in cell.findall(".//s:t", XML_NS))
    value = cell.find("s:v", XML_NS)
    text = value.text if value is not None else ""
    if cell.get("t") == "s":
        return shared_strings[int(text)]
    require(cell.get("t") != "e", "Workbook contains an error in a scheduling input.")
    require(cell.find("s:f", XML_NS) is None,
            "Scheduling identifiers must be literal workbook values.")
    return text


def verify_workbook(path, raw_pairs, metadata):
    """Independently reconcile workbook session-clip pairs against raw JSON."""
    with ZipFile(path) as archive:
        strings = []
        if "xl/sharedStrings.xml" in archive.namelist():
            strings = ["".join(node.text or "" for node in item.findall(".//s:t", XML_NS))
                       for item in ET.fromstring(archive.read("xl/sharedStrings.xml"))]
        relations = {item.get("Id"): item.get("Target") for item in
                     ET.fromstring(archive.read("xl/_rels/workbook.xml.rels"))}
        sheets = ET.fromstring(archive.read("xl/workbook.xml")).find("s:sheets", XML_NS)
        sheet_paths = {}
        for sheet in sheets:
            relation_id = sheet.get("{http://schemas.openxmlformats.org/officeDocument/2006/relationships}id")
            target = relations[relation_id]
            sheet_paths[sheet.get("name")] = (target.lstrip("/") if target.startswith("/")
                                             else posixpath.normpath("xl/" + target))
        for condition, sheet_name in zip(CONDITIONS, ("Condition 1", "Condition 2")):
            require(sheet_name in sheet_paths, "Expected baseline condition worksheet missing.")
            rows = ET.fromstring(archive.read(sheet_paths[sheet_name])).findall("s:sheetData/s:row", XML_NS)
            headers = {"".join(char for char in cell.get("r") if char.isalpha()):
                       cell_value(cell, strings) for cell in rows[0]}
            needed = ("session_id", "stimulus_id", "work_id")
            require(all(list(headers.values()).count(key) == 1 for key in needed),
                    "Missing or duplicate scheduling column in workbook.")
            wanted = {column: key for column, key in headers.items() if key in needed}
            pairs = []
            for row in rows[1:]:
                values = {wanted[column]: cell_value(cell, strings) for cell in row
                          if (column := "".join(char for char in cell.get("r") if char.isalpha())) in wanted}
                require(set(values) == set(needed), "Missing workbook scheduling input.")
                sid = values["stimulus_id"]
                require(sid in metadata, "Workbook stimulus ID must be a known four-digit string.")
                require(values["work_id"] == metadata[sid]["work_id"], "Workbook work mapping mismatch.")
                pairs.append((values["session_id"], sid))
            require(len(pairs) == BASELINE_SESSIONS * MAIN_CLIPS and len(set(pairs)) == len(pairs),
                    "Expected 2,850 unique session-clip pairs per workbook condition.")
            require(set(pairs) == raw_pairs[condition], "Workbook and raw archive disagree.")


def allocate_quotas(counts, responses, seed):
    require(set(counts) == set(STIMULUS_IDS), "Quota input must cover all 600 stimulus IDs.")
    require(all(type(value) is int and value >= 0 for value in counts.values()),
            "Baseline counts must be nonnegative integers.")
    require(type(responses) is int and responses >= 0, "Invalid additional response budget.")
    projected = dict(counts)
    quotas = dict.fromkeys(STIMULUS_IDS, 0)
    rng = random.Random()
    rng.seed(seed, version=2)
    for _ in range(responses):
        minimum = min(projected.values())
        tied = [sid for sid in STIMULUS_IDS if projected[sid] == minimum]
        chosen = rng.choice(tied)
        quotas[chosen] += 1
        projected[chosen] += 1
    require(sum(quotas.values()) == responses, "Quota budget mismatch.")
    return quotas, projected


def csv_bytes(headers, rows):
    buffer = io.StringIO(newline="")
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(headers)
    writer.writerows(rows)
    return buffer.getvalue().encode("utf-8")


def histogram(values):
    return dict(sorted(Counter(values).items()))


def prepare_plan(raw_archive, workbook, metadata_path, output_dir, seed, plan_version):
    require(bool(plan_version.strip()), "Sampling-plan version is required.")
    require(not output_dir.exists(), "Output directory exists; use a new version/directory.")
    sources = {"raw_archive": raw_archive, "workbook": workbook, "stimulus_metadata": metadata_path}
    source_hashes = {key: sha256(path) for key, path in sources.items()}
    metadata = load_metadata(metadata_path)
    pairs, versions = load_raw_baseline(raw_archive, metadata)
    verify_workbook(workbook, pairs, metadata)
    baseline = {condition: Counter(sid for _, sid in pairs[condition]) for condition in CONDITIONS}
    for counts in baseline.values():
        for sid in STIMULUS_IDS:
            counts.setdefault(sid, 0)
    condition_seeds = {condition: f"{seed}:{condition}" for condition in CONDITIONS}
    quotas, projected = {}, {}
    for condition in CONDITIONS:
        quotas[condition], projected[condition] = allocate_quotas(
            baseline[condition], ADDITIONAL_SESSIONS * MAIN_CLIPS, condition_seeds[condition])
        require(max(quotas[condition].values()) <= ADDITIONAL_SESSIONS,
                "Quota cannot fit distinct clips across 28 participant lists.")
    control_ids = [sid for sid in STIMULUS_IDS if metadata[sid]["Control"] == "True"]
    baseline_csv = csv_bytes(
        ["stimulus_id", "condition_1_count", "condition_2_count"],
        [[sid, *(baseline[condition][sid] for condition in CONDITIONS)] for sid in STIMULUS_IDS])
    quota_csv = csv_bytes(
        ["stimulus_id", "condition_1_quota", "condition_2_quota",
         "condition_1_projected_count", "condition_2_projected_count"],
        [[sid, *(quotas[condition][sid] for condition in CONDITIONS),
          *(projected[condition][sid] for condition in CONDITIONS)] for sid in STIMULUS_IDS])
    plan = {
        "sampling_plan_version": plan_version,
        "stage": "baseline_and_quotas_only",
        "seed": seed,
        "condition_seeds": condition_seeds,
        "randomization": {
            "generator": "Python random.Random (MT19937), seed version 2",
            "python_version": sys.version.split()[0],
            "tie_break": "random.choice over tied IDs in ascending four-digit order",
            "allocation": "840 sequential increments of the lowest projected count per condition",
        },
        "pool_size": len(STIMULUS_IDS),
        "cowen_control_clips": len(control_ids),
        "main_clips_per_participant": MAIN_CLIPS,
        "additional_completed_participants_per_condition": ADDITIONAL_SESSIONS,
        "baseline_experiment_versions": versions,
        "baseline_audit": {
            "raw_json_sessions": BASELINE_SESSIONS * 2,
            "workbook_raw_session_clip_pairs_match": True,
            "unique_main_clips_per_session": MAIN_CLIPS,
            "completion_consent_debrief_checks_passed": True,
            "main_listening_evaluation_familiarity_sets_match": True,
            "participant_data_exported": False,
        },
        "sources": {key: {"filename": path.name, "sha256": source_hashes[key]}
                    for key, path in sources.items()},
        "outputs": {name: {"rows": 600, "sha256": hashlib.sha256(content).hexdigest()}
                    for name, content in (("baseline_counts.csv", baseline_csv),
                                          ("response_quotas.csv", quota_csv))},
        "conditions": {},
    }
    for condition in CONDITIONS:
        final = projected[condition]
        plan["conditions"][condition] = {
            "baseline_completed_sessions": BASELINE_SESSIONS,
            "baseline_evaluations": sum(baseline[condition].values()),
            "baseline_histogram": histogram(baseline[condition].values()),
            "zero_response_clips": sum(value == 0 for value in baseline[condition].values()),
            "new_evaluation_quota": sum(quotas[condition].values()),
            "quota_histogram": histogram(quotas[condition].values()),
            "cowen_baseline_evaluations": sum(baseline[condition][sid] for sid in control_ids),
            "cowen_new_evaluation_quota": sum(quotas[condition][sid] for sid in control_ids),
            "projected_evaluations": sum(final.values()),
            "projected_average": sum(final.values()) / len(STIMULUS_IDS),
            "projected_histogram": histogram(final.values()),
            "acceptance_bands": {"5": sum(value == 5 for value in final.values()),
                                 "6": sum(value == 6 for value in final.values()),
                                 "7_or_more": sum(value >= 7 for value in final.values())},
        }
    require(all(sha256(path) == source_hashes[key] for key, path in sources.items()),
            "A source file changed during preparation.")
    output_dir.mkdir(parents=True)
    (output_dir / "baseline_counts.csv").write_bytes(baseline_csv)
    (output_dir / "response_quotas.csv").write_bytes(quota_csv)
    (output_dir / "plan.json").write_text(json.dumps(plan, indent=2) + "\n", encoding="utf-8")
    return plan


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--raw-archive", required=True, type=Path)
    parser.add_argument("--workbook", required=True, type=Path)
    parser.add_argument("--metadata", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path)
    parser.add_argument("--seed", required=True, type=int)
    parser.add_argument("--plan-version", required=True)
    args = parser.parse_args()
    plan = prepare_plan(args.raw_archive, args.workbook, args.metadata,
                        args.output_dir, args.seed, args.plan_version)
    print(json.dumps({"sampling_plan_version": plan["sampling_plan_version"],
                      "seed": plan["seed"], "conditions": plan["conditions"]}, indent=2))


if __name__ == "__main__":
    main()
