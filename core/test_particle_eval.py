import copy
import json
import math
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

from core import particle_eval


def image(reference, **changes):
    return {
        "sample_id": "sample", "source_id": "source", "group_id": "group",
        "split": "evaluation", "modality": "SEM", "width": 5, "height": 1,
        "reference": reference, **changes,
    }


def particle(mask, **attributes):
    return {"mask": [mask], **attributes}


def dataset():
    return {
        "schema_version": 1, "evidence": "synthetic",
        "protocol": {
            "match_iou": 0.3, "overlap_pixels": 1, "overlap_fraction": 0.5,
            "final_iou": 0.75, "time_limit_s": 20, "size_edges": {"px": [2]},
        },
        "configurations": {"a": ["point", "box", "automatic"], "b": ["point", "box"],
                           "human": ["manual"]},
        "images": {
            "one": image({"g": particle("11000", agglomerated=True)}),
            "empty": image({}),
        },
        "prompt_trials": {},
        "automatic": {},
        "performance": [],
    }


def cli(raw):
    root = Path(__file__).resolve().parents[1]
    return subprocess.run(
        [sys.executable, "-B", "-m", "core.particle_eval", "-"],
        input=raw, text=True, capture_output=True, cwd=root, check=False,
    )


class ParticleEvaluationTests(unittest.TestCase):
    def test_comparisons_only_for_shared_plans(self):
        data = dataset()
        data["images"] = {}
        data["configurations"] = {f"model-{i}": ["point"] for i in range(40)}
        run = cli(json.dumps(data))
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertLess(len(run.stdout), 250_000)
        self.assertTrue(all(not pairs for pairs in json.loads(run.stdout)["prompt"]["comparisons"].values()))

        data = dataset()
        data["prompt_trials"]["p"] = {
            "image_id": "one", "particle_id": "g", "mode": "point", "prompt": [[0, 0, 1]],
        }
        comparisons = particle_eval.evaluate(data)["prompt"]["comparisons"]
        self.assertEqual(comparisons["box"], [])
        self.assertEqual(comparisons["point_vs_manual"], [])
        self.assertEqual(comparisons["point"][0]["planned"], 1)
        self.assertEqual(list(comparisons["point"][0]["by_modality"]), ["SEM"])

    def test_comparison_budget_rejected_before_building_report(self):
        data = dataset()
        data["configurations"] = {f"model-{i}": ["point"] for i in range(40)}
        data["prompt_trials"]["p"] = {
            "image_id": "one", "particle_id": "g", "mode": "point", "prompt": [[0, 0, 1]],
        }
        with patch.object(particle_eval, "read_image", side_effect=AssertionError("mask decoding started")):
            with self.assertRaisesRegex(ValueError, "comparison budget"):
                particle_eval.evaluate(data)
        run = cli(json.dumps(data))
        self.assertEqual(run.returncode, 2)
        self.assertEqual(run.stdout, "")

    def test_comparison_budget_counts_repeated_shared_trials(self):
        data = dataset()
        data["configurations"] = {f"model-{i}": ["point"] for i in range(16)}
        data["prompt_trials"] = {
            str(i): {"image_id": "one", "particle_id": "g", "mode": "point", "prompt": [[0, 0, 1]]}
            for i in range(84)
        }
        with self.assertRaisesRegex(ValueError, "comparison budget"):
            particle_eval.evaluate(data)

    def test_report_budget_counts_config_image_products_and_strata(self):
        data = dataset()
        data["configurations"] = {f"model-{i}": ["automatic"] for i in range(40)}
        data["images"] = {str(i): image({}) for i in range(300)}
        with self.assertRaisesRegex(ValueError, "report budget"):
            particle_eval.evaluate(data)

        data = dataset()
        data["images"]["one"]["reference"] = {
            str(i): particle("11000", agglomerated=bool(i % 2)) for i in range(5001)
        }
        data["automatic"]["a"] = {"one": {"status": "ok", "predictions": {}}}
        with self.assertRaisesRegex(ValueError, "report budget"):
            particle_eval.evaluate(data)

    def test_configurations_masks_and_matching_work_have_separate_limits(self):
        data = dataset()
        data["configurations"] = {f"model-{i}": ["manual"] for i in range(65)}
        with self.assertRaisesRegex(ValueError, "64 configurations"):
            particle_eval.evaluate(data)

        data = dataset()
        data["images"]["one"] = image(
            {"g": particle("1" * 500_001)}, width=500_001, ignore_mask=["0" * 500_001],
        )
        with self.assertRaisesRegex(ValueError, "mask budget"):
            particle_eval.evaluate(data)

        data = dataset()
        data["images"]["one"]["reference"] = {str(i): particle("11000") for i in range(40)}
        data["automatic"]["a"] = {
            "one": {"status": "ok", "predictions": {str(i): ["11000"] for i in range(40)}},
        }
        with self.assertRaisesRegex(ValueError, "matching budget"):
            particle_eval.evaluate(data)

    def test_paired_prompt_and_manual_completion_and_missing(self):
        data = dataset()
        data["images"]["one"]["pixel_size_nm"] = [2, 3]
        data["prompt_trials"]["p"] = {
            "image_id": "one", "particle_id": "g", "mode": "point",
            "prompt": [[1, 0, 1]], "manual": True,
            "results": {
                "a": {"initial": "candidate", "initial_mask": ["10000"],
                      "outcome": "confirmed", "final_mask": ["10000"],
                      "correction_s": 3, "total_s": 4, "additional_clicks": 2},
                "b": {"initial": "no_candidate", "outcome": "confirmed",
                      "final_mask": ["11000"], "correction_s": 1, "total_s": 2,
                      "additional_clicks": 0},
                "human": {"outcome": "cancelled", "total_s": 7},
            },
        }
        data["prompt_trials"]["q"] = {
            "image_id": "one", "particle_id": "g", "mode": "point",
            "prompt": [[1, 0, 1]], "results": {"a": {"initial": "timeout", "outcome": "timeout"}},
        }
        report = particle_eval.evaluate(data)
        a = report["prompt"]["summary"]["a"]["point"]
        b = report["prompt"]["summary"]["b"]["point"]
        self.assertEqual(a["initial_iou"]["mean"], 0.25)
        self.assertEqual(a["initial_status"], {"candidate": 1, "timeout": 1})
        self.assertEqual(a["completion"]["rate"], 0)
        self.assertEqual(a["penalized_total_s"]["mean"], 20)
        self.assertEqual(a["final_by_unit"]["nm"]["area_error"]["mean"], -6)
        self.assertAlmostEqual(a["final_by_unit"]["nm"]["diameter_error"]["mean"],
                               2 * (math.sqrt(6 / math.pi) - math.sqrt(12 / math.pi)))
        self.assertEqual(a["outcomes"], {"below_threshold": 1, "timeout": 1})
        self.assertIsNone(b["initial_iou"]["mean"])
        self.assertEqual(b["initial_iou"]["missing"], 1)
        self.assertEqual(b["completed"]["additional_clicks"]["median"], 0)
        pair = report["prompt"]["comparisons"]["point"][0]
        self.assertEqual(pair["initial_iou_delta"]["mean"], 0.5)
        self.assertEqual(pair["initial_iou_delta"]["n"], 1)
        self.assertEqual(pair["initial_iou_delta"]["missing"], 1)
        self.assertEqual(pair["additional_clicks_delta"]["mean"], 2)
        self.assertEqual(pair["total_s_delta"]["mean"], 2)
        self.assertEqual(report["prompt"]["trials"]["p"]["results"]["human"]["total_s"], 7)
        self.assertEqual(report["prompt"]["comparisons"]["point_vs_manual"][0]
                         ["penalized_total_s_delta"]["mean"], 0)

    def test_automatic_independent_errors_empty_and_exclusions(self):
        data = dataset()
        data["images"]["one"] = image(
            {"g1": particle("11000"), "g2": particle("00110")},
            excluded_particles={"ambiguous": particle("00001", reason="unclear")},
        )
        data["images"]["failed"] = image({"g3": particle("10000")})
        data["images"]["blocked"] = image({}, ignore_mask=["11111"])
        data["images"]["missing"] = image(None)
        data["automatic"]["a"] = {
            "one": {"status": "ok", "predictions": {
                "merge": ["11111"], "split": ["10000"], "extra": ["01000"],
                "empty": ["00000"], "ignored": ["00001"]}},
            "empty": {"status": "ok", "predictions": {}},
            "failed": {"status": "timeout"},
            "blocked": {"status": "ok", "predictions": {}},
        }
        report = particle_eval.evaluate(data)
        auto = report["automatic"]["a"]
        self.assertEqual(auto["status"], {
            "ok": 2, "timeout": 1, "unscorable": 1, "unknown_reference": 1,
        })
        self.assertEqual(auto["summary"]["missing_observations"], 1)
        self.assertIsNone(auto["summary"]["failure"]["rate"])
        self.assertEqual(auto["summary"]["extra"]["numerator"], 1)
        self.assertEqual(auto["summary"]["miss"]["numerator"], 0)
        self.assertEqual(auto["summary"]["merge"]["numerator"], 1)
        self.assertEqual(auto["summary"]["split"]["numerator"], 1)
        self.assertEqual(auto["summary"]["count_error"]["mean"], 0.5)
        self.assertEqual(auto["summary"]["failed_gt"], 1)
        self.assertEqual(auto["summary"]["observation_status"]["timeout"], 1)
        self.assertEqual(auto["summary"]["diameter_by_unit"]["px"]["coverage"]["numerator"], 2)
        self.assertEqual(auto["images"]["one"]["excluded_predictions"], 1)
        self.assertEqual(auto["images"]["one"]["empty_predictions"], 1)
        self.assertEqual(report["automatic"]["b"]["status"], "not_applicable")
        self.assertEqual(report["coverage"]["SEM"]["excluded_particles"], 1)
        self.assertEqual(report["coverage"]["SEM"]["unknown_reference_images"], 1)

    def test_matching_maximizes_cardinality_then_iou_and_breaks_ties_by_ids(self):
        self.assertEqual(
            particle_eval.match_masks({"a": {0, 1}, "b": {2}},
                                      {"x": {0, 1, 2}, "y": {1}}, 0.3),
            [("a", "y"), ("b", "x")],
        )
        self.assertEqual(
            particle_eval.match_masks({"a": {0, 1}, "b": {2}},
                                      {"x": {0, 2}, "y": {0, 1, 2}}, 0.3),
            [("a", "y"), ("b", "x")],
        )
        self.assertEqual(
            particle_eval.match_masks({"b": {0}, "a": {0}}, {"y": {0}, "x": {0}}, 1),
            [("a", "x"), ("b", "y")],
        )

    def test_performance_phases_and_independent_availability(self):
        data = dataset()
        data["performance"] = [
            {"configuration": "a", "image_id": "one", "mode": "point", "phase": phase,
             "status": status, "latency_s": latency, "peak_vram_bytes": memory}
            for phase, status, latency, memory in [
                ("cold", "ok", 8, 1024), ("warm", "ok", 2, "not_applicable"),
                ("warm", "ok", 4, None), ("warm", "timeout", None, 4096),
                ("warm", "missing", None, None),
            ]
        ]
        phases = particle_eval.evaluate(data)["performance"]["a"]["point"]
        self.assertEqual(phases["cold"]["latency_s"]["median"], 8)
        self.assertEqual(phases["warm"]["latency_s"]["p95"], 3.9)
        self.assertEqual(phases["warm"]["peak_vram_bytes"]["not_applicable"], 1)
        self.assertEqual(phases["warm"]["peak_vram_bytes"]["missing"], 2)
        self.assertEqual(phases["warm"]["status"], {"ok": 2, "timeout": 1, "missing": 1})
        self.assertIsNone(phases["warm"]["peak_vram_bytes"]["p95"])

    def test_box_timeout_and_empty_candidate_have_separate_reasons(self):
        data = dataset()
        data["prompt_trials"]["p"] = {
            "image_id": "one", "particle_id": "g", "mode": "box", "prompt": [0, 0, 5, 1],
            "results": {
                "a": {"initial": "empty", "outcome": "confirmed", "final_mask": ["11000"],
                      "candidate_selections": 0, "box_respecifications": 2, "manual_edits": 1},
                "b": {"initial": "timeout", "outcome": "timeout", "total_s": 9},
            },
        }
        prompt = particle_eval.evaluate(data)["prompt"]
        a = prompt["summary"]["a"]["box"]
        self.assertEqual(a["initial_iou"]["mean"], 0)
        self.assertEqual(a["initial_status"], {"empty": 1})
        self.assertEqual(a["completion"]["rate"], 1)
        self.assertEqual(a["penalized_total_s"]["missing"], 1)
        self.assertEqual(a["completed"]["box_respecifications"]["median"], 2)
        self.assertIsNone(prompt["trials"]["p"]["results"]["b"]["correction_s"])

    def test_holes_diameter_and_strata_and_zero_denominators(self):
        data = dataset()
        data["images"]["one"] = image(
            {"g": particle("10100", low_contrast=False)}, modality="TEM",
        )
        data["images"]["empty"] = image({}, modality="SEM", pixel_size_nm=[1, 1])
        data["automatic"]["a"] = {
            "one": {"status": "ok", "predictions": {"filled": ["11100"]}},
            "empty": {"status": "ok", "predictions": {}},
        }
        auto = particle_eval.evaluate(data)["automatic"]["a"]
        self.assertAlmostEqual(auto["images"]["one"]["particles"]["g"]["iou"], 2 / 3)
        self.assertEqual(auto["strata"][0]["size_bin"], 0)
        self.assertIs(auto["strata"][0]["low_contrast"], False)
        self.assertAlmostEqual(auto["strata"][0]["diameter_error"]["mean"],
                               2 * (math.sqrt(3 / math.pi) - math.sqrt(2 / math.pi)))
        self.assertIsNone(auto["by_modality"]["SEM"]["miss"]["rate"])
        self.assertEqual(auto["by_modality"]["SEM"]["count_error"]["n"], 1)

    def test_normal_empty_prediction_is_a_miss_with_no_diameter_pair(self):
        data = dataset()
        data["automatic"]["a"] = {
            "one": {"status": "ok", "predictions": {}},
            "empty": {"status": "ok", "predictions": {}},
        }
        summary = particle_eval.evaluate(data)["automatic"]["a"]["summary"]
        self.assertEqual(summary["miss"], {"numerator": 1, "denominator": 1, "rate": 1})
        self.assertEqual(summary["failure"]["rate"], 0)
        self.assertEqual(summary["diameter_by_unit"]["px"]["coverage"]["rate"], 0)
        self.assertIsNone(summary["diameter_by_unit"]["px"]["mean"])

    def test_split_and_provenance_constraints(self):
        for related_field in ("sample_id", "source_id", "group_id", "view_ids", "parent_id"):
            with self.subTest(field=related_field):
                data = dataset()
                data["images"]["one"]["view_ids"] = ["shared"]
                other = image({}, sample_id="new", source_id="new", group_id="new",
                              split="development")
                other[related_field] = (["shared"] if related_field == "view_ids" else
                                        "one" if related_field == "parent_id" else
                                        data["images"]["one"][related_field])
                data["images"]["leak"] = other
                with self.assertRaises(ValueError):
                    particle_eval.evaluate(data)
        data = dataset()
        data["images"]["one"]["parent_id"] = "empty"
        data["images"]["empty"]["parent_id"] = "one"
        with self.assertRaises(ValueError):
            particle_eval.evaluate(data)

    def test_bad_masks_prompt_bounds_and_status_combinations(self):
        base = dataset()
        base["prompt_trials"]["p"] = {
            "image_id": "one", "particle_id": "g", "mode": "box",
            "prompt": [0, 0, 5, 1], "results": {},
        }
        for alter in (
            lambda d: d["images"]["one"]["reference"]["g"].update(mask=["1100x"]),
            lambda d: d["prompt_trials"]["p"].update(prompt=[0, 0, 6, 1]),
            lambda d: d["prompt_trials"]["p"]["results"].update(
                a={"initial": "error", "outcome": "error", "correction_s": 1}),
            lambda d: d["prompt_trials"]["p"]["results"].update(
                a={"initial": "candidate", "outcome": "confirmed", "initial_mask": ["10000"]}),
            lambda d: d["automatic"].update(a={"one": {"status": "ok"}}),
            lambda d: d["automatic"].update(b={"one": {"status": "error"}}),
        ):
            data = copy.deepcopy(base)
            alter(data)
            with self.assertRaises(ValueError):
                particle_eval.evaluate(data)

    def test_cli_produces_json_or_stderr_and_rejects_invalid_json(self):
        run = cli(json.dumps(dataset()))
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(run.stderr, "")
        self.assertEqual(json.loads(run.stdout)["decision"], "deferred")
        for bad in ('{"x": 1, "x": 2}', '{"x": NaN}', '{"x": 1e999}', '[' * 1100):
            run = cli(bad)
            self.assertEqual(run.returncode, 2)
            self.assertEqual(run.stdout, "")
            self.assertIn("error", run.stderr)
            self.assertNotIn("Traceback", run.stderr)


if __name__ == "__main__":
    unittest.main()
