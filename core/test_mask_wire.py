import unittest

from core.mask_wire import decode_mask, encode_mask


# Keep the same known answers in web/test/maskWire.test.mjs.
FIXTURES = (
    (1, 1, ((0,),), "AA==", 0),
    (1, 1, ((1,),), "gA==", 1),
    (8, 1, ((1, 0, 1, 0, 0, 1, 0, 1),), "pQ==", 4),
    (3, 2, ((1, 0, 1), (0, 1, 1)), "rA==", 4),
    (5, 4, ((1, 1, 1, 1, 1), (0, 1, 1, 1, 1), (1, 1, 1, 1, 1), (1, 1, 1, 1, 1)), "+//w", 19),
    (3, 3, ((1, 1, 1), (1, 0, 1), (1, 1, 1)), "94A=", 8),
    (3, 3, ((1, 0, 0), (0, 1, 0), (0, 0, 1)), "iIA=", 3),
)

BAD_DATA = (
    None, 42, "gA", "gA==\n", "g A=", "gA=\n", "gA==AAAA", "gAAA", "!!!!", "_A==", "-A==",
    "gÁ==", "gB==", "gQ==",
)


class MaskWireTest(unittest.TestCase):
    def test_known_answers(self):
        for width, height, mask, data, count in FIXTURES:
            with self.subTest(data=data):
                wire = {"width": width, "height": height, "data": data}
                self.assertEqual(encode_mask(mask, width, height), wire)
                decoded = decode_mask(wire, width, height)
                self.assertEqual(decoded, mask)
                self.assertEqual(sum(map(sum, decoded)), count)

    def test_masks_keep_holes_and_overlap_independently(self):
        ring, diagonal = [
            decode_mask({"width": w, "height": h, "data": data}, w, h)
            for w, h, _, data, _ in FIXTURES[-2:]
        ]
        self.assertEqual((ring[1][1], diagonal[1][1]), (0, 1))
        self.assertEqual((ring[0][0], diagonal[0][0]), (1, 1))

    def test_rejects_invalid_payloads(self):
        wire = {"width": 1, "height": 1, "data": "gA=="}
        invalid = (
            None, [], {"width": 1, "height": 1}, {**wire, "extra": True},
            *({**wire, "data": data} for data in BAD_DATA),
        )
        for value in invalid:
            with self.subTest(value=value), self.assertRaises(ValueError):
                decode_mask(value, 1, 1)
        for data in ("94==", "94B=", "94E=", "94AAAA=="):
            with self.subTest(data=data), self.assertRaises(ValueError):
                decode_mask({"width": 3, "height": 3, "data": data}, 3, 3)

    def test_rejects_invalid_dimensions_in_each_direction(self):
        wire = {"width": 1, "height": 1, "data": "gA=="}
        for width, height in (
            (0, 1), (1, -1), (True, 1), ("1", 1), (1, 1.5),
            (16_385, 1), (4_001, 4_000), (3, 2),
        ):
            with self.subTest(width=width, height=height):
                with self.assertRaises(ValueError):
                    decode_mask({**wire, "width": width, "height": height}, 1, 1)
                with self.assertRaises(ValueError):
                    decode_mask(wire, width, height)
                with self.assertRaises(ValueError):
                    encode_mask(((1,),), width, height)
        with self.assertRaises(ValueError):
            decode_mask({"width": 3, "height": 2, "data": "rA=="}, 2, 3)

    def test_rejects_invalid_mask_shape_and_pixels(self):
        for mask in (None, b"01", ((1, 0),), ((1,),), ((1, 0), (1,)),
                     ((1, 0), (1, 2)), ((1, 0), (1, 0.0)), ((1, 0), (1, "0"))):
            with self.subTest(mask=mask), self.assertRaises(ValueError):
                encode_mask(mask, 2, 2)
        self.assertEqual(encode_mask(((True,),), 1, 1)["data"], "gA==")
