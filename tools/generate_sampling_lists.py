"""Generate unassigned participant lists from a verified, frozen quota plan.

Uses only aggregate scheduling inputs and the Python standard library. Does not
change the survey, assign participants, or modify the baseline/quota files.
"""

import argparse
from collections import Counter
import csv
import hashlib
import json
from pathlib import Path
import random
import sys

from prepare_sampling_plan import (
    ADDITIONAL_SESSIONS, CONDITIONS, MAIN_CLIPS, STIMULUS_IDS,
    csv_bytes, require, sha256,
)


PRACTICE_CLIPS = 3
GENERATION_VERSION = "weighted-lists-v1"
BASELINE_COLUMNS = ["stimulus_id", "condition_1_count", "condition_2_count"]
QUOTA_COLUMNS = ["stimulus_id", "condition_1_quota", "condition_2_quota",
                "condition_1_projected_count", "condition_2_projected_count"]


def read_count_table(path, columns):
    with path.open(encoding="utf-8", newline="") as source:
        reader = csv.DictReader(source)
        require(reader.fieldnames == columns, "Unexpected aggregate-table columns.")
        rows = list(reader)
    require([row["stimulus_id"] for row in rows] == list(STIMULUS_IDS),
            "Aggregate table must contain all 600 four-digit IDs once, in order.")
    require(all(set(row) == set(columns) and
                all(isinstance(row[column], str) and row[column].isascii() and
                    row[column].isdecimal() for column in columns[1:]) for row in rows),
            "Aggregate counts must be nonnegative integers with no missing fields.")
    return {row["stimulus_id"]: {column: int(row[column]) for column in columns[1:]}
            for row in rows}


def load_frozen_plan(directory):
    paths = {name: directory / name for name in
             ("plan.json", "baseline_counts.csv", "response_quotas.csv")}
    hashes = {name: sha256(path) for name, path in paths.items()}
    plan = json.loads(paths["plan.json"].read_text(encoding="utf-8"))
    require(plan["stage"] == "baseline_and_quotas_only" and
            isinstance(plan["sampling_plan_version"], str) and bool(plan["sampling_plan_version"].strip()) and
            type(plan["seed"]) is int and plan["pool_size"] == len(STIMULUS_IDS) and
            plan["main_clips_per_participant"] == MAIN_CLIPS and
            plan["additional_completed_participants_per_condition"] == ADDITIONAL_SESSIONS,
            "Unsupported or incomplete frozen sampling plan.")
    for name in ("baseline_counts.csv", "response_quotas.csv"):
        require(hashes[name] == plan["outputs"][name]["sha256"] and
                plan["outputs"][name]["rows"] == len(STIMULUS_IDS),
                "Frozen aggregate table does not match its recorded hash/row count.")
    baseline = read_count_table(paths["baseline_counts.csv"], BASELINE_COLUMNS)
    quota_rows = read_count_table(paths["response_quotas.csv"], QUOTA_COLUMNS)
    quotas = {}
    for condition in CONDITIONS:
        quotas[condition] = {sid: quota_rows[sid][condition + "_quota"] for sid in STIMULUS_IDS}
        require(all(baseline[sid][condition + "_count"] + quotas[condition][sid] ==
                    quota_rows[sid][condition + "_projected_count"] for sid in STIMULUS_IDS),
                "Projected counts disagree with baseline plus quota.")
        summary = plan["conditions"][condition]
        require(sum(baseline[sid][condition + "_count"] for sid in STIMULUS_IDS) ==
                summary["baseline_evaluations"] and
                sum(quotas[condition].values()) == summary["new_evaluation_quota"] ==
                ADDITIONAL_SESSIONS * MAIN_CLIPS,
                "Frozen baseline/quota totals disagree with the plan.")
    return plan, quotas, paths, hashes


def select_main_lists(quotas, seed, list_count, main_count):
    require(set(quotas) == set(STIMULUS_IDS), "Quotas must cover all 600 stimulus IDs.")
    require(type(list_count) is int and list_count > 0 and
            type(main_count) is int and 0 < main_count <= len(STIMULUS_IDS),
            "List count and main-clip count must be positive integers.")
    require(all(type(value) is int and 0 <= value <= list_count for value in quotas.values()),
            "A quota is invalid or exceeds the number of distinct participant lists.")
    require(sum(quotas.values()) == list_count * main_count, "Quota budget cannot fill the lists.")
    remaining = dict(quotas)
    rng = random.Random(seed)
    lists = []
    for lists_left in range(list_count, 0, -1):
        require(sum(remaining.values()) == lists_left * main_count and
                max(remaining.values()) <= lists_left, "Remaining quotas are infeasible.")
        # Include all clips that would otherwise be impossible to finish later.
        selected = [sid for sid in STIMULUS_IDS if remaining[sid] == lists_left]
        require(len(selected) <= main_count, "Too many mandatory clips for the current list.")
        candidates = [sid for sid in STIMULUS_IDS if remaining[sid] > 0 and sid not in selected]
        while len(selected) < main_count:
            weight = sum(remaining[sid] for sid in candidates)
            require(weight > 0, "Insufficient distinct clips to fill the current list.")
            ticket = rng.randrange(weight)
            for sid in candidates:
                ticket -= remaining[sid]
                if ticket < 0:
                    selected.append(sid)
                    candidates.remove(sid)
                    break
        for sid in selected:
            remaining[sid] -= 1
        lists.append(selected)
    require(all(value == 0 for value in remaining.values()), "Quotas were not fully consumed.")
    return lists


def build_condition_lists(quotas, condition, plan_version, seed):
    require(condition in CONDITIONS, "Unknown list condition.")
    selection_seed = f"{seed}:{condition}:main-selection"
    main_lists = select_main_lists(quotas, selection_seed, ADDITIONAL_SESSIONS, MAIN_CLIPS)
    records = []
    condition_number = CONDITIONS.index(condition) + 1
    for number, selected in enumerate(main_lists, start=1):
        list_id = f"{plan_version}-c{condition_number}-{number:02d}"
        playback = list(selected)
        random.Random(f"{seed}:{list_id}:main-playback").shuffle(playback)
        outside_main = [sid for sid in STIMULUS_IDS if sid not in selected]
        practice = random.Random(f"{seed}:{list_id}:practice").sample(outside_main, PRACTICE_CLIPS)
        records.append({"list_id": list_id, "condition": condition, "list_number": number,
                        "main_selection_order": selected, "main_stimulus_ids": playback,
                        "practice_stimulus_ids": practice})
    return records


def verify_condition_lists(records, quotas, condition):
    require(len(records) == ADDITIONAL_SESSIONS, "Expected exactly 28 lists per condition.")
    remaining = dict(quotas)
    totals = Counter()
    forced_inclusions = 0
    for index, record in enumerate(records):
        require(record["condition"] == condition and record["list_number"] == index + 1,
                "List condition or generation number is inconsistent.")
        selected = record["main_selection_order"]
        playback = record["main_stimulus_ids"]
        practice = record["practice_stimulus_ids"]
        require(len(selected) == len(set(selected)) == MAIN_CLIPS and
                len(playback) == len(set(playback)) == MAIN_CLIPS and set(selected) == set(playback) and
                set(selected) <= set(STIMULUS_IDS), "Invalid or repeated main clip in a list.")
        require(len(practice) == len(set(practice)) == PRACTICE_CLIPS and
                set(practice) <= set(STIMULUS_IDS) and set(practice).isdisjoint(selected),
                "Practice clips must be distinct, known, and outside the main list.")
        forced = {sid for sid in STIMULUS_IDS if remaining[sid] == ADDITIONAL_SESSIONS - index}
        require(forced <= set(selected), "A mandatory clip was omitted from a list.")
        forced_inclusions += len(forced)
        for sid in selected:
            require(remaining[sid] > 0, "List exceeds a clip's frozen quota.")
            remaining[sid] -= 1
            totals[sid] += 1
    require(all(remaining[sid] == 0 and totals[sid] == quotas[sid] for sid in STIMULUS_IDS),
            "Generated lists do not exactly match frozen quotas.")
    return {"lists": len(records), "main_evaluations": sum(totals.values()),
            "practice_presentations": len(records) * PRACTICE_CLIPS,
            "forced_main_inclusions": forced_inclusions, "quota_counts_match": True,
            "remaining_quota": sum(remaining.values()),
            "cowen_main_evaluations": sum(totals[sid] for sid in STIMULUS_IDS[500:])}


def generate_lists(plan_dir, output_dir):
    require(not output_dir.exists(), "Output directory exists; lists will not be overwritten.")
    plan, quotas, source_paths, source_hashes = load_frozen_plan(plan_dir)
    records, summaries = [], {}
    for condition in CONDITIONS:
        condition_lists = build_condition_lists(quotas[condition], condition,
                                                plan["sampling_plan_version"], plan["seed"])
        summaries[condition] = verify_condition_lists(condition_lists, quotas[condition], condition)
        records.extend(condition_lists)
    require(len({record["list_id"] for record in records}) == ADDITIONAL_SESSIONS * len(CONDITIONS),
            "List IDs are not unique.")
    document = {
        "sampling_plan_version": plan["sampling_plan_version"],
        "list_generation_version": GENERATION_VERSION,
        "seed": plan["seed"],
        "randomization": {
            "generator": "Python random.Random (MT19937), seed version 2",
            "python_version": sys.version.split()[0],
            "main_selection_seeds": {c: f"{plan['seed']}:{c}:main-selection" for c in CONDITIONS},
            "main_playback_seed_template": "{seed}:{list_id}:main-playback",
            "practice_seed_template": "{seed}:{list_id}:practice",
            "weighted_draw": "randrange(sum of remaining quotas), ascending candidate IDs, without replacement within a list",
            "mandatory_inclusion": "include each clip whose remaining quota equals lists left, including the current list",
            "practice_draw": "sample 3 uniformly without replacement from ascending IDs outside the main list",
        },
        "lists": records,
    }
    json_content = (json.dumps(document, indent=2) + "\n").encode("utf-8")
    csv_content = csv_bytes(
        ["sampling_plan_version", "list_id", "condition", "phase", "playback_position", "stimulus_id"],
        [[plan["sampling_plan_version"], record["list_id"], record["condition"], phase, position, sid]
         for record in records
         for phase, clips in (("practice", record["practice_stimulus_ids"]), ("main", record["main_stimulus_ids"]))
         for position, sid in enumerate(clips, start=1)])
    manifest = {
        "sampling_plan_version": plan["sampling_plan_version"],
        "list_generation_version": GENERATION_VERSION,
        "stage": "participant_lists_generated",
        "sources": {name: {"sha256": source_hashes[name]} for name in source_paths},
        "outputs": {
            "participant_lists.json": {"lists": len(records), "sha256": hashlib.sha256(json_content).hexdigest()},
            "participant_lists.csv": {"rows": len(records) * (MAIN_CLIPS + PRACTICE_CLIPS),
                                      "sha256": hashlib.sha256(csv_content).hexdigest()},
        },
        "conditions": summaries,
    }
    require(all(sha256(path) == source_hashes[name] for name, path in source_paths.items()),
            "Frozen inputs changed during list generation.")
    output_dir.mkdir(parents=True)
    (output_dir / "participant_lists.json").write_bytes(json_content)
    (output_dir / "participant_lists.csv").write_bytes(csv_content)
    (output_dir / "list_generation.json").write_text(json.dumps(manifest, indent=2) + "\n", encoding="utf-8")
    return manifest


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--plan-dir", required=True, type=Path)
    parser.add_argument("--output-dir", required=True, type=Path)
    args = parser.parse_args()
    print(json.dumps(generate_lists(args.plan_dir, args.output_dir), indent=2))


if __name__ == "__main__":
    main()
