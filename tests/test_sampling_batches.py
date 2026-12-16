"""Simulate batches with synthetic exports and an offline DataPipe counter."""

from contextlib import redirect_stdout
import csv
import io
import json
from pathlib import Path
import sys
import tempfile
import unittest
from unittest.mock import patch


ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "tools"))
import prepare_next_batch as batches


class BatchTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        doc, cls.records = batches.load_lists()
        cls.order = batches.distribution(cls.records, doc["seed"], cls.records)
        cls.initial = {"sampling_plan_version": doc["sampling_plan_version"],
                       "start_number": None, "lists": cls.order}
        cls.metadata = batches.load_metadata(ROOT / "audio/Cowen_metadata.csv")

    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.results = Path(folder.name) / "results"
        self.results.mkdir()
        self.batch = Path(folder.name) / "batch.json"
        self.batch.write_text(json.dumps(self.initial), encoding="utf-8")
        local = patch.object(batches, "BATCH", self.batch)
        local.start()
        self.addCleanup(local.stop)
        counter = patch.object(batches, "probe_counter", side_effect=[])
        self.probe = counter.start()
        self.addCleanup(counter.stop)

    def run_batch(self, *numbers, initial=False, activate=True):
        self.probe.side_effect = numbers
        with redirect_stdout(io.StringIO()):
            batches.prepare(None if initial else self.results, activate)
        return json.loads(self.batch.read_text(encoding="utf-8"))

    def submit(self, index, *, attempt=None, participant=None, omit=None, reverse=False):
        record = self.records[self.order[index]]
        attempt = index if attempt is None else attempt
        session = f"SYNTHETIC{attempt:07d}"
        base = "CCM_ccm_draft_13_" + session
        condition = record["condition"]
        shared = dict(session_id=session, condition=condition,
                      sessions_completed=1, verification_skip_sessions=False)
        trials = [dict(shared, task="consent", consented=True)]
        task = "free_response" if condition == "condition_1" else "dimensional_rating"
        ids = record["main_stimulus_ids"]
        music = []
        for n, sid in enumerate(reversed(ids) if reverse else ids, 1):
            work = self.metadata[sid]["work_id"]
            for name in ("excerpt_listening", task, "familiarity"):
                trials.append(dict(shared, task=name, phase="main", session_number=1,
                                   stimulus_id=sid, work_id=work))
            answers = {"emotion_1": "test"} if condition == "condition_1" else dict.fromkeys(batches.DIMENSIONS, 4)
            music.append(dict(session_id=session, trial_no=n, work_id=work, familiarity=3, **answers))
        trials.append(dict(shared, task="debrief", debrief_acknowledged=True))
        payload = dict(shared, trials=trials, experiment_version="ccm_draft_13",
                       completed_at="2026-12-15T00:00:00Z")
        (self.results / (base + ".json")).write_text(json.dumps(payload), encoding="utf-8")
        gmsi = {"session_id": session, **{f"item_{i}": 1 for i in range(23)}}
        connect = dict(session_id=session, connect_participant_id=participant or f"Test{attempt}")
        for suffix, rows in [(".csv", music), ("_procedural.csv", [shared]), ("_bigfive.csv", [shared]),
                             ("_gmsi.csv", [gmsi]), ("_connect.csv", [connect])]:
            if suffix == omit:
                continue
            with (self.results / (base + suffix)).open("w", encoding="utf-8", newline="") as out:
                writer = csv.DictWriter(out, fieldnames=rows[0])
                writer.writeheader()
                writer.writerows(rows)

    def test_initial_review_and_activation(self):
        self.assertEqual(self.run_batch(initial=True, activate=False), self.initial)
        self.probe.assert_not_called()
        batch = self.run_batch(0, 1, 2, initial=True)
        self.assertEqual(batch["start_number"], 3)
        self.assertEqual(len(set(batch["lists"])), 56)
        self.assertEqual([self.records[key]["condition"] for key in batch["lists"]],
                         ["condition_1", "condition_2"] * 28)
        with self.assertRaisesRegex(ValueError, "before recruitment"):
            self.run_batch(initial=True)

    def test_replacements_only_after_unused_lists_then_close(self):
        first = self.run_batch(10, initial=True)
        abandoned = {0, 3, 5}
        for i in range(51):
            if i not in abandoned:
                self.submit(i)
        self.assertEqual(self.run_batch(activate=False), first)
        self.assertEqual(self.probe.call_count, 1)
        second = self.run_batch(62)
        self.assertEqual(second["start_number"], 63)
        self.assertEqual(second["lists"][:5], self.order[51:])
        self.assertEqual(second["lists"][5:], [self.order[i] for i in (0, 3, 5)])
        for key in second["lists"][:-1]:
            self.submit(self.order.index(key))
        third = self.run_batch(71)
        self.assertEqual(third["lists"], [self.order[5]])
        self.assertEqual(self.records[third["lists"][0]]["condition"], "condition_2")
        self.submit(5)
        closed = self.run_batch()
        self.assertEqual(closed["lists"], [])
        self.assertIsNone(closed["start_number"])
        self.assertEqual(self.probe.call_count, 3)

    def test_unused_reissue_stays_first_when_preparing_next_batch(self):
        current = {**self.initial, "start_number": 2, "reissue_start_number": 65}
        current["reissue_lists"] = [self.order[52], self.order[35]]
        self.batch.write_text(json.dumps(current), encoding="utf-8")
        self.submit(52, attempt=65)
        self.submit(1)
        second = self.run_batch(66)
        self.assertEqual(second["start_number"], 67)
        self.assertEqual(second["lists"][0], self.order[35])
        self.assertEqual(set(second["lists"]), set(self.order) - {self.order[52], self.order[1]})
        self.assertEqual(len(second["lists"]), 54)
        self.assertNotIn("reissue_lists", second)
        self.assertNotIn("reissue_start_number", second)

    def test_invalid_reissue_range_fails_before_probe(self):
        for start in (None, 57, 65.5, 999):
            current = {**self.initial, "start_number": 2, "reissue_start_number": start,
                       "reissue_lists": [self.order[52], self.order[35]]}
            self.batch.write_text(json.dumps(current), encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "Invalid reissue range"):
                self.run_batch()
        self.probe.assert_not_called()

    def test_missing_file_stops_before_activation(self):
        self.run_batch(10, initial=True)
        self.submit(0, omit="_connect.csv")
        with self.assertRaisesRegex(ValueError, "Incomplete submission"):
            self.run_batch()

    def test_alternate_even_if_only_one_condition_has_unused_lists(self):
        # The previous batch ran out of condition 2. A condition 2 dropout is now confirmed.
        first, second, third, fourth, fifth = self.order[:5]
        doc, records = batches.load_lists()
        order = batches.distribution(records, doc["seed"], {first, second, third, fourth, fifth},
                                     unused=[third, fifth], last_condition="condition_1")
        self.assertEqual(order, [second, third, fourth, fifth, first])

    def test_duplicate_list(self):
        self.run_batch(10, initial=True)
        self.submit(0)
        self.submit(0, attempt=60)
        with self.assertRaisesRegex(ValueError, "Duplicate completed list"):
            self.run_batch()

    def test_duplicate_participant(self):
        self.run_batch(10, initial=True)
        self.submit(0)
        self.submit(1, participant="Test0")
        with self.assertRaisesRegex(ValueError, "duplicate Connect"):
            self.run_batch()

    def test_wrong_playback_order(self):
        self.run_batch(10, initial=True)
        self.submit(1, reverse=True)
        with self.assertRaisesRegex(ValueError, "Unmatched"):
            self.run_batch()

    def test_missing_prior_results(self):
        self.run_batch(10, initial=True)
        self.submit(0)
        self.run_batch(12)
        self.results = self.results.parent / "only_new_batch"
        self.results.mkdir()
        self.submit(1)
        with self.assertRaisesRegex(ValueError, "Previously completed"):
            self.run_batch()

    def test_wrong_counter_or_rollover_does_not_write(self):
        for numbers in [(0, 1, 0), (1, 0), (950,)]:
            with self.assertRaises(ValueError):
                self.run_batch(*numbers, initial=True)
            self.assertEqual(self.run_batch(initial=True, activate=False), self.initial)
        first = self.run_batch(11, initial=True)
        self.submit(1)
        for number in (0, 12, 13, 999):
            with self.assertRaises(ValueError):
                self.run_batch(number)
            self.assertEqual(self.run_batch(activate=False), first)


if __name__ == "__main__":
    unittest.main()
