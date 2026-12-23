import json
import subprocess
import sys
import unittest
from pathlib import Path
from unittest.mock import Mock

from core.inference import (
    Box, GrayImage, ModelIdentity, ModelSelection, Point, PointLabel, Request, Revision,
    suggest_masks,
)


# Unequal contacting particles, followed by a separate crowded field.
LEFT = ["000000", "011000", "011000", "000000"]
RIGHT = ["000000", "000110", "000100", "000000"]
JOINED = ["000000", "011110", "011100", "000000"]
TOP = ["110000", "110000", "000000", "000000"]
MIDDLE = ["001100", "001100", "000000", "000000"]
BOTTOM = ["000000", "000000", "001110", "000000"]
FRAGMENTS = (["000000", "000000", "001100", "000000"],
             ["000000", "000000", "000010", "000000"])
EMPTY = ["000000"] * 4


def scene(name, masks, *, contrast, modality):
    reference = {
        key: {"mask": mask, "low_contrast": contrast == 2} for key, mask in masks.items()
    }
    pixels = bytes(
        120 + (x + y) % 2 + contrast * any(mask[y][x] == "1" for mask in masks.values())
        for y in range(4) for x in range(6)
    )
    image = GrayImage(6, 4, pixels)
    return image, {
        "sample_id": name, "source_id": name, "group_id": name,
        "split": "evaluation", "modality": modality,
        "width": image.width, "height": image.height, "reference": reference,
    }


def run_cli(observations):
    return subprocess.run(
        [sys.executable, "-B", "-m", "core.particle_eval", "-"],
        input=json.dumps(observations), capture_output=True, text=True, check=False,
        cwd=Path(__file__).resolve().parents[1],
    )


class ParticleScenarioTests(unittest.TestCase):
    def test_synthetic_particle_report(self):
        _, touching = scene("touching", {"left": LEFT, "right": RIGHT},
                            contrast=50, modality="SEM")
        _, crowded = scene("crowded", {"top": TOP, "middle": MIDDLE, "bottom": BOTTOM},
                           contrast=35, modality="SEM")
        image, faint = scene("faint", {"target": LEFT}, contrast=2, modality="TEM")
        request = Request(Revision("faint", 0, 0), image,
                          points=(Point(1, 1, PointLabel.POSITIVE), Point(5, 0, PointLabel.NEGATIVE)))
        observations = {
            "schema_version": 1, "evidence": "synthetic",
            "protocol": {
                "match_iou": 0.5, "overlap_pixels": 1, "overlap_fraction": 0.5,
                "final_iou": 0.8, "time_limit_s": 15,
            },
            "configurations": {"fixed-a": ["point", "box", "automatic"], "fixed-b": ["point", "box"]},
            "images": {"touching": touching, "crowded": crowded, "faint": faint},
            "prompt_trials": {},
            "automatic": {"fixed-a": {
                "touching": {"status": "ok", "predictions": {"joined": JOINED}},
                "crowded": {"status": "ok", "predictions": {
                    "top": TOP, "middle": MIDDLE, "wide": FRAGMENTS[0], "narrow": FRAGMENTS[1],
                }},
                "faint": {"status": "ok", "predictions": {}},
            }},
        }
        for mode, prompt, trial_request in (
            ("point", [[1, 1, 1], [5, 0, 0]], request),
            ("box", [1, 1, 3, 3], Request(request.revision, image, box=Box(1, 1, 3, 3))),
        ):
            results = {}
            for name, ranked in (("fixed-a", (EMPTY, LEFT)), ("fixed-b", (LEFT, EMPTY))):
                model = ModelSelection(ModelIdentity(name, "synthetic", "fixed-candidates"))
                adapter = Mock(model=model)
                adapter.predict.return_value = [tuple(tuple(map(int, row)) for row in mask)
                                                for mask in ranked]
                first, second = suggest_masks(
                    trial_request, model=model, adapter=adapter,
                    current_revision=lambda: trial_request.revision,
                ).masks
                adapter.predict.assert_called_once_with(trial_request)
                initial_mask = ["".join(map(str, row)) for row in first]
                result = {"initial": "empty"}
                if any(map(any, first)):
                    result = {"initial": "candidate", "initial_mask": initial_mask}
                final = second if result["initial"] == "empty" else first
                results[name] = {
                    **result, "outcome": "confirmed",
                    "final_mask": ["".join(map(str, row)) for row in final],
                    "candidate_selections": int(result["initial"] == "empty"),
                }
            observations["prompt_trials"][mode] = {
                "image_id": "faint", "particle_id": "target", "mode": mode,
                "prompt": prompt, "results": results,
            }

        run = run_cli(observations)
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(run.stderr, "")
        report = json.loads(run.stdout)
        self.assertEqual((report["evidence"], report["decision"]), ("synthetic", "deferred"))
        auto = report["automatic"]["fixed-a"]["images"]
        self.assertEqual((auto["touching"]["merged"], auto["touching"]["missed"],
                          auto["touching"]["count_error"]), (["joined"], ["right"], -1))
        self.assertEqual(auto["touching"]["particles"]["left"]["iou"], 4 / 7)
        self.assertEqual((auto["crowded"]["split"], auto["crowded"]["extra"],
                          auto["crowded"]["count_error"]), (["bottom"], ["narrow"], 1))
        self.assertEqual(auto["crowded"]["particles"]["bottom"]["iou"], 2 / 3)
        self.assertEqual(auto["faint"]["missed"], ["target"])

        for mode, planned in observations["prompt_trials"].items():
            with self.subTest(mode=mode):
                trial = report["prompt"]["trials"][mode]
                self.assertEqual(trial["prompt"], planned["prompt"])
                self.assertIs(trial["stratum"]["low_contrast"], True)
                first = trial["results"]["fixed-a"]
                self.assertEqual((first["initial"], first["initial_iou"], first["final_iou"]),
                                 ("empty", 0, 1))
                pair, = report["prompt"]["comparisons"][mode]
                self.assertEqual((pair["left"], pair["right"], pair["planned"]), ("fixed-a", "fixed-b", 1))
                self.assertEqual(pair["by_modality"]["TEM"]["initial_iou_delta"]["mean"], -1)
                self.assertEqual(pair["candidate_selections_delta"]["mean"], 1)
                self.assertEqual(pair["completion_delta"]["mean"], 0)

        rejected = run_cli({**observations, "evidence": "real"})
        self.assertEqual(rejected.returncode, 2)
        self.assertEqual(rejected.stdout, "")
        self.assertIn("evidence", rejected.stderr)
