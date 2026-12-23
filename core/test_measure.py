import unittest

from core.measure import Measurement, measure_labels, measure_masks


class MeasurementTests(unittest.TestCase):
    def test_label_map_preserves_sparse_ids_and_groups_disconnected_pixels(self):
        large_id = 10**100
        labels = [[0, large_id, 2], [2, 0, large_id]]
        self.assertEqual(
            measure_labels(labels, nm_per_px=2),
            {
                large_id: Measurement(2, (1.5, 0.5), 8.0),
                2: Measurement(2, (1.0, 0.5), 8.0),
            },
        )

    def test_empty_foreground(self):
        self.assertEqual(measure_labels([[0, 0], [0, 0]]), {})
        self.assertEqual(measure_labels([]), {})
        self.assertEqual(measure_masks({}), {})
        self.assertEqual(
            measure_masks({"empty": [[0, 0], [0, 0]], "one": [[0, 1], [0, 0]]}),
            {
                "empty": Measurement(0, None, None),
                "one": Measurement(1, (1.0, 0.0), None),
            },
        )
        self.assertEqual(
            measure_masks({"empty": [[False]]}, nm_per_px=2),
            {"empty": Measurement(0, None, 0.0)},
        )

    def test_single_pixel_uncalibrated(self):
        self.assertEqual(
            measure_labels(((0, 0, 0), (0, 0, 7))),
            {7: Measurement(1, (2.0, 1.0), None)},
        )
        self.assertEqual(
            measure_masks({7: [[False, False, False], [False, False, True]]}, nm_per_px=0.5),
            {7: Measurement(1, (2.0, 1.0), 0.25)},
        )

    def test_overlapping_rectangles(self):
        a = [[3 <= y < 9 and 4 <= x < 14 for x in range(32)] for y in range(32)]
        b = [[5 <= y < 11 and 10 <= x < 20 for x in range(32)] for y in range(32)]
        union = [[left or right for left, right in zip(row_a, row_b)] for row_a, row_b in zip(a, b)]
        intersection = [
            [left and right for left, right in zip(row_a, row_b)] for row_a, row_b in zip(a, b)
        ]

        result = measure_masks({"A": a, "B": b}, nm_per_px=2)
        self.assertEqual(
            result,
            {"A": Measurement(60, (8.5, 5.5), 240.0), "B": Measurement(60, (14.5, 7.5), 240.0)},
        )
        a_as_labels = [[int(pixel) for pixel in row] for row in a]
        self.assertEqual(measure_labels(a_as_labels, nm_per_px=2), {1: result["A"]})
        combined = measure_masks({"union": union, "intersection": intersection})
        self.assertEqual(combined["union"], Measurement(104, (11.5, 6.5), None))
        self.assertEqual(combined["intersection"], Measurement(16, (11.5, 6.5), None))

    def test_invalid_label_maps(self):
        for labels in (None, "0", [0], ["0"], [[0], []], [[-1]], [[1.0]], [[True]], [[None]]):
            with self.subTest(labels=labels), self.assertRaises(ValueError):
                measure_labels(labels)

    def test_invalid_mask_sets(self):
        for masks in (
            [],
            {"a": [0]},
            {"a": [[1], []]},
            {"a": [[2]]},
            {"a": [[-1]]},
            {"a": [[1.0]]},
            {"a": [[1]], "b": [[1, 0]]},
            {"a": [[1]], "b": [[1], [0]]},
        ):
            with self.subTest(masks=masks), self.assertRaises(ValueError):
                measure_masks(masks)

    def test_invalid_scales_even_without_foreground(self):
        invalid_scales = (
            True, False, 0, -1, "2", float("nan"), float("inf"), -float("inf"), 10**400, 1e200
        )
        for scale in invalid_scales:
            with self.subTest(scale=scale):
                with self.assertRaises(ValueError):
                    measure_labels([[0]], nm_per_px=scale)
                with self.assertRaises(ValueError):
                    measure_masks({}, nm_per_px=scale)

    def test_calibrated_area_overflow(self):
        with self.assertRaises(ValueError):
            measure_labels([[1, 1]], nm_per_px=1e154)
        with self.assertRaises(ValueError):
            measure_masks({"a": [[1, 1]]}, nm_per_px=1e154)

    def test_small_scale_keeps_representable_total_area(self):
        result = measure_labels([[1, 1, 1, 1]], nm_per_px=1e-162)
        self.assertEqual(result[1].area_nm2, 5e-324)
