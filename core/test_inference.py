import unittest
from dataclasses import replace

from core import inference
from core.inference import (
    MAX_IMAGE_PIXELS,
    Box,
    GrayImage,
    IncompatibleLoRAError,
    LoRA,
    ModelIdentity,
    ModelSelection,
    ModelUnavailableError,
    NoModelError,
    Point,
    PointLabel,
    Request,
    Revision,
    StaleRequestError,
    suggest_masks,
)
from core.measure import measure_masks


class SyntheticAdapter:
    def __init__(self, model, masks, during_prediction=None):
        self.model = model
        self.masks = masks
        self.during_prediction = during_prediction
        self.requests = []

    def predict(self, request):
        self.requests.append(request)
        if self.during_prediction is not None:
            self.during_prediction()
        return self.masks


class ScoredSyntheticAdapter(SyntheticAdapter):
    def __init__(self, model, masks, scores):
        super().__init__(model, masks)
        self.scores = scores

    def predict(self, request):
        raise AssertionError("the scored path must make only one prediction")

    def predict_with_scores(self, request):
        return super().predict(request), self.scores


class InferenceTests(unittest.TestCase):
    def setUp(self):
        self.base = ModelIdentity("SAM", "1", "synthetic-base")
        self.model = ModelSelection(self.base, LoRA("synthetic-lora", self.base))
        self.revision = Revision("image-a", 0, 1)
        self.request = Request(
            revision=self.revision,
            image=GrayImage(12, 8, bytes(96)),
            points=(Point(0, 0, PointLabel.POSITIVE), Point(11, 7, PointLabel.NEGATIVE)),
            box=Box(0, 0, 12, 8),
        )

    def suggest(self, adapter, *, model=None):
        return suggest_masks(
            self.request,
            model=self.model if model is None else model,
            adapter=adapter,
            current_revision=lambda: self.revision,
        )

    def test_preserves_independent_original_resolution_masks(self):
        ring = [
            [x < 10 and y < 7 and not (4 <= x < 6 and 1 <= y < 6) for x in range(12)]
            for y in range(8)
        ]
        second = [[int(2 <= x < 12 and 2 <= y < 8) for x in range(12)] for y in range(8)]
        adapter = SyntheticAdapter(self.model, [ring, second])
        result = self.suggest(adapter)
        self.assertEqual(adapter.requests, [self.request])
        self.assertEqual(result.revision, self.revision)
        self.assertEqual(result.model, self.model)
        self.assertEqual(result.masks, tuple(tuple(map(tuple, grid)) for grid in (ring, second)))
        self.assertFalse(result.masks[0][3][4])
        self.assertTrue(result.masks[1][3][4])
        self.assertTrue(all(mask[3][3] for mask in result.masks))
        measured = measure_masks(dict(enumerate(result.masks)), nm_per_px=2)
        self.assertEqual(
            [(m.area_px, m.area_nm2) for m in measured.values()], [(60, 240.0), (60, 240.0)]
        )
        ring[3][3] = False
        self.assertTrue(result.masks[0][3][3])

    def test_accepts_point_only_box_only_and_empty_candidate_set(self):
        for request in (replace(self.request, box=None), replace(self.request, points=())):
            with self.subTest(request=request):
                adapter = SyntheticAdapter(self.model, [])
                result = suggest_masks(
                    request, model=self.model, adapter=adapter, current_revision=lambda: self.revision
                )
                self.assertEqual(result.masks, ())
                self.assertEqual(adapter.requests, [request])

    def test_scored_prediction_keeps_raw_scores_from_the_same_call(self):
        masks = (
            [[int(x == 0) for x in range(12)] for _ in range(8)],
            [[int(x == 1) for x in range(12)] for _ in range(8)],
        )
        adapter = ScoredSyntheticAdapter(self.model, masks, [1.25, -0.5])
        first = inference.predict_candidates(adapter, self.request)
        self.assertEqual(first, (masks, (1.25, -0.5)))
        self.assertEqual(adapter.requests, [self.request])

        next_request = replace(self.request, revision=replace(self.revision, request_revision=2))
        adapter.masks = masks[::-1]
        adapter.scores[:] = [0.75, 0]
        self.assertEqual(inference.predict_candidates(adapter, next_request), (masks[::-1], (0.75, 0)))
        self.assertEqual(adapter.requests, [self.request, next_request])
        self.assertEqual(first, (masks, (1.25, -0.5)))

    def test_legacy_prediction_has_no_scores(self):
        masks = [[[0] * 12 for _ in range(8)]]
        adapter = SyntheticAdapter(self.model, masks)
        self.assertEqual(inference.predict_candidates(adapter, self.request), (masks, None))
        self.assertEqual(adapter.requests, [self.request])

    def test_rejects_malformed_predicted_ious(self):
        mask = [[0] * 12 for _ in range(8)]
        for scores in (
            None, 0.5, "0", b"0", [], [0.5, 0.25], ["0.5"], [True], [None],
            [float("nan")], [float("inf")], [float("-inf")], [10**400],
        ):
            with self.subTest(scores=scores):
                adapter = ScoredSyntheticAdapter(self.model, [mask], scores)
                with self.assertRaises(ValueError):
                    inference.predict_candidates(adapter, self.request)
                self.assertEqual(adapter.requests, [self.request])

    def test_rejects_invalid_gray_images(self):
        for args in (
            (0, 2, b""), (2, -1, b""), (True, 1, b"\x00"), (1.0, 1, b"\x00"),
            (2, 1, b"\x00"), (1, 1, b"\x00\x01"), (1, 1, [256]), (1, 1, bytearray(1)),
            (MAX_IMAGE_PIXELS + 1, 1, b""),
        ):
            with self.subTest(args=args), self.assertRaises(ValueError):
                GrayImage(*args)
        self.assertEqual(GrayImage(2, 1, b"\x00\xff").pixels, b"\x00\xff")

    def test_rejects_invalid_prompts_and_empty_prompt(self):
        for point in (
            Point(-1, 0, PointLabel.POSITIVE), Point(12, 0, PointLabel.POSITIVE),
            Point(0, 8, PointLabel.NEGATIVE), Point(True, 0, PointLabel.POSITIVE),
            Point(0, 0.5, PointLabel.NEGATIVE), Point(0, 0, "positive"),
        ):
            with self.subTest(point=point), self.assertRaises(ValueError):
                replace(self.request, points=(point,))
        for box in (
            Box(-1, 0, 1, 1), Box(0, 0, 13, 8), Box(0, 0, 12, 9),
            Box(1, 0, 1, 1), Box(0, 2, 1, 1), Box(False, 0, 1, 1), Box(0, 0, 1.0, 1),
        ):
            with self.subTest(box=box), self.assertRaises(ValueError):
                replace(self.request, box=box)
        with self.assertRaises(ValueError):
            replace(self.request, points=(), box=None)

    def test_rejects_invalid_masks_even_after_valid_candidate(self):
        valid = [[0] * 12 for _ in range(8)]
        for invalid in (
            valid[:-1],
            [*valid[:-1], [0] * 11],
            [[0] * 13 for _ in range(8)],
            [[0] * 12 for _ in range(9)],
            [*valid[:-1], [0] * 11 + [2]],
            [*valid[:-1], [0] * 11 + [1.0]],
            [*valid[:-1], bytes(12)],
            None,
        ):
            with self.subTest(invalid=invalid), self.assertRaises(ValueError):
                self.suggest(SyntheticAdapter(self.model, [valid, invalid]))
        with self.assertRaises(ValueError):
            self.suggest(SyntheticAdapter(self.model, None))

    def test_distinguishes_no_selection_and_unavailable_selection(self):
        with self.assertRaises(NoModelError):
            suggest_masks(self.request, model=None, adapter=None, current_revision=lambda: self.revision)
        with self.assertRaises(ModelUnavailableError):
            self.suggest(None)
        for model in (
            ModelSelection(self.base),
            ModelSelection(replace(self.base, version="2.1")),
            ModelSelection(self.base, LoRA("other-lora", self.base)),
        ):
            adapter = SyntheticAdapter(model, [])
            with self.subTest(model=model), self.assertRaises(ModelUnavailableError):
                self.suggest(adapter)
            self.assertEqual(adapter.requests, [])

    def test_explicit_lora_target_must_match_full_base_identity(self):
        for target in (
            replace(self.base, family="SAM 2"),
            replace(self.base, version="2.1"),
            replace(self.base, checkpoint="different-base"),
        ):
            with self.subTest(target=target), self.assertRaises(IncompatibleLoRAError):
                ModelSelection(self.base, LoRA("synthetic-lora", target))
        with self.assertRaises(ValueError):
            ModelIdentity("SAM", " ", "synthetic-base")

    def test_rejects_invalid_revision(self):
        for args in (("", 0, 1), ("image-a", -1, 1), ("image-a", 0, True)):
            with self.subTest(args=args), self.assertRaises(ValueError):
                Revision(*args)

    def test_discards_stale_requests_before_and_after_prediction(self):
        for changed in (
            None,
            replace(self.revision, image_id="image-b"),
            replace(self.revision, image_revision=1),
            replace(self.revision, request_revision=2),
        ):
            with self.subTest(changed=changed):
                adapter = SyntheticAdapter(self.model, [])
                with self.assertRaises(StaleRequestError):
                    suggest_masks(
                        self.request, model=self.model, adapter=adapter, current_revision=lambda: changed
                    )
                self.assertEqual(adapter.requests, [])

                self.revision = self.request.revision

                def invalidate():
                    self.revision = changed

                adapter = SyntheticAdapter(self.model, [], invalidate)
                with self.assertRaises(StaleRequestError):
                    self.suggest(adapter)
                self.assertEqual(adapter.requests, [self.request])
