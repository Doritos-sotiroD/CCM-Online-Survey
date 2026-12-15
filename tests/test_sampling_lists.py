"""Check list feasibility, weighted draws, independent randomization, and outputs."""

from collections import Counter
import copy
import csv
import hashlib
import json
from pathlib import Path
import random
import shutil
import sys
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import generate_sampling_lists as sampling

PLAN_DIR = ROOT / "data/sampling/additional-56-v1"


def quota_fixture(values):
    quotas = dict.fromkeys(sampling.STIMULUS_IDS, 0)
    quotas.update(values)
    return quotas


class MainSelectionTests(unittest.TestCase):
    def test_mandatory_clips_and_integer_weighted_draw_boundaries(self):
        quotas = quota_fixture({"0001": 3, "0002": 2, "0003": 2, "0004": 1, "0005": 1})

        class LastTicket:
            stops = []

            def randrange(self, stop):
                self.stops.append(stop)
                return stop - 1

        rng = LastTicket()
        with patch.object(sampling.random, "Random", return_value=rng):
            records = sampling.select_main_lists(quotas, "test", list_count=3, main_count=3)
        self.assertEqual(records, [["0001", "0005", "0004"],
                                   ["0001", "0002", "0003"],
                                   ["0001", "0002", "0003"]])
        self.assertEqual(rng.stops, [6, 5])
        self.assertEqual(Counter(sid for row in records for sid in row),
                         Counter({sid: value for sid, value in quotas.items() if value}))

    def test_fully_forced_lists_need_no_random_draws(self):
        quotas = quota_fixture({sid: 28 for sid in sampling.STIMULUS_IDS[:30]})
        with patch.object(sampling.random, "Random") as factory:
            factory.return_value.randrange.side_effect = AssertionError("No draw should be needed")
            rows = sampling.select_main_lists(quotas, "forced", 28, 30)
        self.assertEqual(rows, [list(sampling.STIMULUS_IDS[:30])] * 28)

    def test_invalid_or_infeasible_quotas_fail(self):
        for quotas in ({}, quota_fixture({"0001": -1}), quota_fixture({"0001": 3}),
                       quota_fixture({"0001": 1.5}), quota_fixture({"0001": True}),
                       quota_fixture({"0001": 1})):
            with self.subTest(quotas=list(quotas.values())[:2]), self.assertRaises(ValueError):
                sampling.select_main_lists(quotas, "test", list_count=2, main_count=1)

    def test_feasible_quota_shapes_preserve_distinctness_and_forced_inclusion(self):
        # Construct feasible column counts independently, then rearrange them.
        for seed in range(12):
            rng = random.Random(seed)
            expected_counts = Counter(sid for _ in range(7)
                                      for sid in rng.sample(list(sampling.STIMULUS_IDS[:45]), 30))
            quotas = quota_fixture(expected_counts)
            rows = sampling.select_main_lists(quotas, f"fixture-{seed}", 7, 30)
            remaining = dict(quotas)
            for index, row in enumerate(rows):
                self.assertEqual(len(set(row)), 30)
                mandatory = {sid for sid, count in remaining.items() if count == 7 - index}
                self.assertTrue(mandatory.issubset(row))
                for sid in row:
                    remaining[sid] -= 1
            self.assertTrue(all(value == 0 for value in remaining.values()))


class FrozenListTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.plan, cls.quotas, _, _ = sampling.load_frozen_plan(PLAN_DIR)
        cls.generated = {condition: sampling.build_condition_lists(
            cls.quotas[condition], condition, cls.plan["sampling_plan_version"], cls.plan["seed"])
            for condition in sampling.CONDITIONS}

    def test_frozen_lists_exhaust_all_quotas_and_preserve_acceptance_distribution(self):
        for condition, records in self.generated.items():
            summary = sampling.verify_condition_lists(records, self.quotas[condition], condition)
            self.assertEqual(summary["lists"], 28)
            self.assertEqual(summary["main_evaluations"], 840)
            self.assertEqual(summary["practice_presentations"], 84)
            self.assertEqual(summary["remaining_quota"], 0)
            self.assertEqual(summary["cowen_main_evaluations"],
                             self.plan["conditions"][condition]["cowen_new_evaluation_quota"])
            actual_counts = Counter(sid for record in records for sid in record["main_stimulus_ids"])
            with (PLAN_DIR / "baseline_counts.csv").open(encoding="utf-8", newline="") as source:
                final = [int(row[condition + "_count"]) + actual_counts[row["stimulus_id"]]
                         for row in csv.DictReader(source)]
            expected = self.plan["conditions"][condition]["acceptance_bands"]
            self.assertEqual(sum(value == 5 for value in final), expected["5"])
            self.assertEqual(sum(value == 6 for value in final), expected["6"])
            self.assertEqual(sum(value >= 7 for value in final), expected["7_or_more"])
            self.assertEqual(sum(final) / 600, 6.15)

    def test_playback_seed_changes_do_not_change_membership_or_practice(self):
        original_random = random.Random

        def changed_playback_seed(seed):
            return original_random(seed + ":changed" if seed.endswith(":main-playback") else seed)

        with patch.object(sampling.random, "Random", side_effect=changed_playback_seed):
            changed = sampling.build_condition_lists(self.quotas["condition_1"], "condition_1",
                                                      self.plan["sampling_plan_version"], self.plan["seed"])
        for before, after in zip(self.generated["condition_1"], changed):
            self.assertEqual(before["main_selection_order"], after["main_selection_order"])
            self.assertEqual(before["practice_stimulus_ids"], after["practice_stimulus_ids"])
        self.assertTrue(any(before["main_stimulus_ids"] != after["main_stimulus_ids"]
                            for before, after in zip(self.generated["condition_1"], changed)))

    def test_corrupted_lists_fail_verification(self):
        original = self.generated["condition_1"]
        for mutation in ("duplicate_main", "practice_overlap", "unknown_practice", "missing_list"):
            records = copy.deepcopy(original)
            if mutation == "duplicate_main":
                records[0]["main_stimulus_ids"][1] = records[0]["main_stimulus_ids"][0]
            elif mutation == "practice_overlap":
                records[0]["practice_stimulus_ids"][0] = records[0]["main_stimulus_ids"][0]
            elif mutation == "unknown_practice":
                records[0]["practice_stimulus_ids"][0] = "0601"
            else:
                records.pop()
            with self.subTest(mutation=mutation), self.assertRaises(ValueError):
                sampling.verify_condition_lists(records, self.quotas["condition_1"], "condition_1")

    def test_reproducible_exports_and_refusal_to_overwrite_or_accept_changed_inputs(self):
        with tempfile.TemporaryDirectory() as temporary:
            directory = Path(temporary)
            first, second = directory / "first", directory / "second"
            manifest = sampling.generate_lists(PLAN_DIR, first)
            sampling.generate_lists(PLAN_DIR, second)
            for name in ("participant_lists.json", "participant_lists.csv", "list_generation.json"):
                self.assertEqual((first / name).read_bytes(), (second / name).read_bytes())
            with self.assertRaises(ValueError):
                sampling.generate_lists(PLAN_DIR, first)
            for name, output in manifest["outputs"].items():
                self.assertEqual(hashlib.sha256((first / name).read_bytes()).hexdigest(), output["sha256"])
            with (first / "participant_lists.csv").open(encoding="utf-8", newline="") as source:
                rows = list(csv.DictReader(source))
            self.assertEqual(len(rows), 1848)
            self.assertEqual(Counter(row["phase"] for row in rows), {"main": 1680, "practice": 168})
            self.assertEqual(len({row["list_id"] for row in rows}), 56)
            altered = directory / "altered_inputs"
            altered.mkdir()
            for name in ("plan.json", "baseline_counts.csv", "response_quotas.csv"):
                shutil.copyfile(PLAN_DIR / name, altered / name)
            with (altered / "response_quotas.csv").open("a", encoding="utf-8") as output:
                output.write("\n")
            blocked_output = directory / "blocked_output"
            with self.assertRaises(ValueError):
                sampling.generate_lists(altered, blocked_output)
            self.assertFalse(blocked_output.exists())

    def test_saved_lists_match_seeded_generation_and_csv_order(self):
        directory = PLAN_DIR / "lists"
        document = json.loads((directory / "participant_lists.json").read_text(encoding="utf-8"))
        manifest = json.loads((directory / "list_generation.json").read_text(encoding="utf-8"))
        expected = [record for condition in sampling.CONDITIONS for record in self.generated[condition]]
        self.assertEqual(document["lists"], expected)
        self.assertEqual(document["sampling_plan_version"], self.plan["sampling_plan_version"])
        for name, output in manifest["outputs"].items():
            self.assertEqual(hashlib.sha256((directory / name).read_bytes()).hexdigest(), output["sha256"])
        for name, source in manifest["sources"].items():
            self.assertEqual(hashlib.sha256((PLAN_DIR / name).read_bytes()).hexdigest(), source["sha256"])
        with (directory / "participant_lists.csv").open(encoding="utf-8", newline="") as source:
            rows = list(csv.DictReader(source))
        expected_rows = [(record["list_id"], record["condition"], phase, str(index), sid)
                         for record in expected
                         for phase, ids in (("practice", record["practice_stimulus_ids"]),
                                            ("main", record["main_stimulus_ids"]))
                         for index, sid in enumerate(ids, start=1)]
        self.assertEqual([(row["list_id"], row["condition"], row["phase"],
                           row["playback_position"], row["stimulus_id"]) for row in rows], expected_rows)


if __name__ == "__main__":
    unittest.main()
