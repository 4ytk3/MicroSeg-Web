"""Lossless wire encoding for full-resolution binary masks."""

import base64
import binascii
from typing import TypedDict

from core.inference import BinaryMask

# Match the existing web mask export limits in web/src/polygonExport.ts.
MAX_MASK_SIDE = 16_384
MAX_MASK_PIXELS = 16_000_000


class MaskWire(TypedDict):
    width: int
    height: int
    data: str


def _pixel_length(width: int, height: int) -> int:
    if type(width) is not int or type(height) is not int:
        raise ValueError("mask dimensions must be integers")
    if not (1 <= width <= MAX_MASK_SIDE and 1 <= height <= MAX_MASK_SIDE):
        raise ValueError("mask width and height are out of bounds")
    pixel_length = width * height
    if pixel_length > MAX_MASK_PIXELS:
        raise ValueError("mask exceeds the pixel limit")
    return pixel_length


def encode_mask(mask: BinaryMask, width: int, height: int) -> MaskWire:
    pixel_length = _pixel_length(width, height)
    if type(mask) is not tuple or len(mask) != height or any(
        type(row) is not tuple or len(row) != width for row in mask
    ):
        raise ValueError("mask must have the specified height and width")

    packed = bytearray((pixel_length + 7) // 8)
    index = 0
    for row in mask:
        for pixel in row:
            if type(pixel) not in (int, bool) or pixel not in (0, 1):
                raise ValueError("mask pixels must be booleans or integers 0 and 1")
            if pixel:
                packed[index >> 3] |= 0x80 >> (index & 7)
            index += 1

    return {"width": width, "height": height, "data": base64.b64encode(packed).decode("ascii")}


def decode_mask(wire: object, expected_width: int, expected_height: int) -> BinaryMask:
    pixel_length = _pixel_length(expected_width, expected_height)
    if type(wire) is not dict or wire.keys() != {"width", "height", "data"}:
        raise ValueError("mask wire must contain width, height and data")
    width, height, data = wire["width"], wire["height"], wire["data"]
    _pixel_length(width, height)
    if width != expected_width or height != expected_height:
        raise ValueError("mask dimensions must match the original image")

    packed_length = (pixel_length + 7) // 8
    if type(data) is not str or len(data) != 4 * ((packed_length + 2) // 3):
        raise ValueError("invalid base64 mask length")
    try:
        packed = base64.b64decode(data, validate=True)
    except (binascii.Error, ValueError) as error:
        raise ValueError("invalid base64 mask data") from error
    if len(packed) != packed_length or base64.b64encode(packed).decode("ascii") != data:
        raise ValueError("mask data must be canonical base64 of the expected byte length")

    unused_bits = (-pixel_length) % 8
    if packed[-1] & ((1 << unused_bits) - 1):
        raise ValueError("unused mask bits must be zero")

    return tuple(
        tuple((packed[index >> 3] >> (7 - (index & 7))) & 1
              for index in range(start, start + width))
        for start in range(0, pixel_length, width)
    )
