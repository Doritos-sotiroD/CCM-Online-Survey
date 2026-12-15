"""Synthetic baseline checks and independent verification of the frozen quotas."""

from collections import Counter
import copy
import csv
import hashlib
import importlib.util
import json
from pathlib import Path
import unittest


ROOT = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location("prepare_sampling_plan", ROOT / "tools/prepare_sampling_plan.py")
sampling = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(sampling)


def synthetic_session(condition):
    shared = {"session_id": "SYNTHETIC_ONLY", "condition": condition,
              "sessions_completed": 1, "verification_skip_sessions": False}
    payload = {**shared, "completed_at": "2026-12-15T00:00:00Z", "trials": []}
    rows = payload["trials"]
    rows.extend([{**shared, "task": "consent", "consented": True},
                 {**shared, "task": "debrief", "debrief_acknowledged": True}])
    task = "free_response" if condition == "condition_1" else "dimensional_rating"
    for sid in sampling.STIMULUS_IDS[:30]:
        for trial_task in ("excerpt_listening", task, "familiarity"):
            rows.append({**shared, "task": trial_task, "phase": "main",
                         "session_number": 1, "stimulus_id": sid, "work_id": "work_" + sid})
    rows.append({**shared, "task": task, "phase": "practice", "stimulus_id": "0600"})
    return payload


class BaselineTests(unittest.TestCase):
    def setUp(self):
        self.metadata = {sid: {"work_id": "work_" + sid} for sid in sampling.STIMULUS_IDS}

    def test_one_main_evaluation_per_clip_in_both_conditions(self):
        for condition in sampling.CONDITIONS:
            with self.subTest(condition=condition):
                actual_condition, _, clips = sampling.session_evaluations(
                    synthetic_session(condition), self.metadata)
                self.assertEqual(actual_condition, condition)
                self.assertEqual(clips, list(sampling.STIMULUS_IDS[:30]))

    def test_incomplete_and_verification_sessions_fail(self):
        for key, value in (("sessions_completed", 0), ("verification_skip_sessions", True),
                           ("completed_at", "")):
            payload = synthetic_session("condition_1")
            payload[key] = value
            with self.subTest(field=key), self.assertRaises(ValueError):
                sampling.session_evaluations(payload, self.metadata)

    def test_duplicate_or_wrong_response_task_fails(self):
        original = synthetic_session("condition_1")
        for mutation in ("duplicate", "wrong_task", "unknown_clip", "wrong_work"):
            payload = copy.deepcopy(original)
            evaluation = payload["trials"][3]
            if mutation == "duplicate":
                payload["trials"].append(copy.deepcopy(evaluation))
            elif mutation == "wrong_task":
                evaluation["task"] = "dimensional_rating"
            elif mutation == "unknown_clip":
                evaluation["stimulus_id"] = "0601"
            else:
                evaluation["work_id"] = "wrong_work"
            with self.subTest(mutation=mutation), self.assertRaises(ValueError):
                sampling.session_evaluations(payload, self.metadata)

    def test_missing_familiarity_or_completion_marker_fails(self):
        original = synthetic_session("condition_2")
        for task in ("familiarity", "consent", "debrief"):
            payload = copy.deepcopy(original)
            index = next(i for i, row in enumerate(payload["trials"]) if row["task"] == task)
            del payload["trials"][index]
            with self.subTest(task=task), self.assertRaises(ValueError):
                sampling.session_evaluations(payload, self.metadata)


class QuotaTests(unittest.TestCase):
    def test_lowest_count_first_and_seeded_ties(self):
        baseline = dict.fromkeys(sampling.STIMULUS_IDS, 10)
        baseline.update({"0001": 0, "0002": 1, "0003": 2})
        quotas, projected = sampling.allocate_quotas(baseline, 3, "synthetic-seed")
        self.assertEqual(quotas["0001"], 2)
        self.assertEqual(quotas["0002"], 1)
        self.assertEqual([projected[sid] for sid in ("0001", "0002", "0003")], [2, 2, 2])
        equal = dict.fromkeys(sampling.STIMULUS_IDS, 0)
        first = sampling.allocate_quotas(equal, 840, "seed-a")
        self.assertEqual(first, sampling.allocate_quotas(dict(reversed(list(equal.items()))), 840, "seed-a"))
        self.assertNotEqual(first, sampling.allocate_quotas(equal, 840, "seed-b"))
        self.assertEqual(Counter(first[0].values()), {1: 360, 2: 240})

    def test_invalid_count_table_fails(self):
        valid = dict.fromkeys(sampling.STIMULUS_IDS, 0)
        for invalid in ({}, {**valid, "0001": -1}, {**valid, "0001": 1.5}):
            with self.subTest(size=len(invalid)), self.assertRaises(ValueError):
                sampling.allocate_quotas(invalid, 840, "seed")

    def test_saved_plan_against_independent_water_level_calculation(self):
        directory = ROOT / "data/sampling/additional-56-v1"
        plan = json.loads((directory / "plan.json").read_text(encoding="utf-8"))
        tables = {}
        for filename in ("baseline_counts.csv", "response_quotas.csv"):
            content = (directory / filename).read_bytes()
            self.assertEqual(hashlib.sha256(content).hexdigest(), plan["outputs"][filename]["sha256"])
            with (directory / filename).open(encoding="utf-8", newline="") as source:
                tables[filename] = list(csv.DictReader(source))
            self.assertEqual([row["stimulus_id"] for row in tables[filename]], list(sampling.STIMULUS_IDS))
        baseline_rows = tables["baseline_counts.csv"]
        quota_rows = tables["response_quotas.csv"]
        for condition, expected in zip(sampling.CONDITIONS,
                                       ({"5": 129, "6": 357, "7_or_more": 114},
                                        {"5": 151, "6": 328, "7_or_more": 121})):
            baseline = {row["stimulus_id"]: int(row[condition + "_count"]) for row in baseline_rows}
            quota = {row["stimulus_id"]: int(row[condition + "_quota"]) for row in quota_rows}
            projected = {row["stimulus_id"]: int(row[condition + "_projected_count"]) for row in quota_rows}
            self.assertEqual(sum(baseline.values()), 2850)
            self.assertEqual(sum(quota.values()), 840)
            self.assertEqual(sum(projected.values()), 3690)
            self.assertEqual(sum(projected.values()) / 600, 6.15)
            self.assertEqual(plan["conditions"][condition]["acceptance_bands"], expected)
            self.assertEqual(sum(value == 5 for value in projected.values()), expected["5"])
            self.assertEqual(sum(value == 6 for value in projected.values()), expected["6"])
            self.assertEqual(sum(value >= 7 for value in projected.values()), expected["7_or_more"])
            # Independent budget calculation: fill to level 5, then partially to 6.
            self.assertLessEqual(sum(max(0, 5 - count) for count in baseline.values()), 840)
            self.assertGreater(sum(max(0, 6 - count) for count in baseline.values()), 840)
            for sid, count in baseline.items():
                self.assertEqual(projected[sid], count + quota[sid])
                self.assertGreaterEqual(quota[sid], 0)
                self.assertLessEqual(quota[sid], 28)
                if count >= 6:
                    self.assertEqual(quota[sid], 0)
                else:
                    self.assertIn(projected[sid], (5, 6))
            regenerated, _ = sampling.allocate_quotas(baseline, 840, plan["condition_seeds"][condition])
            self.assertEqual(regenerated, quota)


if __name__ == "__main__":
    unittest.main()
