"""Measure labeled pixels and independent binary masks in image coordinates."""

from collections.abc import Hashable, Mapping, Sequence
from dataclasses import dataclass
from math import isfinite

type Grid = Sequence[Sequence[int]]


@dataclass(frozen=True, slots=True)
class Measurement:
    area_px: int
    centroid_px: tuple[float, float] | None
    area_nm2: float | None


def _shape(grid: Grid) -> tuple[int, int]:
    if not isinstance(grid, Sequence) or isinstance(grid, (str, bytes, bytearray)):
        raise ValueError("expected a rectangular 2D sequence")
    width = 0
    for y, row in enumerate(grid):
        if not isinstance(row, Sequence) or isinstance(row, (str, bytes, bytearray)):
            raise ValueError("expected a sequence for each row")
        if y == 0:
            width = len(row)
        if len(row) != width:
            raise ValueError("all rows must have the same width")
    return len(grid), width


def _validated_scale(nm_per_px: int | float | None) -> float | None:
    if nm_per_px is None:
        return None
    if isinstance(nm_per_px, bool) or not isinstance(nm_per_px, (int, float)):
        raise ValueError("nm_per_px must be a finite positive number")
    try:
        scale = float(nm_per_px)
    except OverflowError as error:
        raise ValueError("nm_per_px is too large") from error
    if not isfinite(scale) or scale <= 0:
        raise ValueError("nm_per_px must be a finite positive number")
    if not isfinite(scale * scale):
        raise ValueError("calibrated pixel area overflows")
    return scale


def _measurement(count: int, sum_x: int, sum_y: int, scale: float | None) -> Measurement:
    centroid = (sum_x / count, sum_y / count) if count else None
    area_nm2 = None
    if scale is not None:
        # Start with the count so a tiny scale is not rounded to zero before aggregation.
        area_nm2 = count * scale * scale
        if not isfinite(area_nm2):
            raise ValueError("calibrated area overflows")
    return Measurement(count, centroid, area_nm2)


def measure_labels(labels: Grid, *, nm_per_px: int | float | None = None) -> dict[int, Measurement]:
    """Return one measurement per foreground label. Label 0 is background."""
    scale = _validated_scale(nm_per_px)
    _shape(labels)
    totals: dict[int, tuple[int, int, int]] = {}
    for y, row in enumerate(labels):
        for x, label in enumerate(row):
            if isinstance(label, bool) or not isinstance(label, int) or label < 0:
                raise ValueError("labels must be nonnegative integers")
            if label != 0:
                count, sum_x, sum_y = totals.get(label, (0, 0, 0))
                totals[label] = count + 1, sum_x + x, sum_y + y
    return {label: _measurement(*total, scale) for label, total in totals.items()}


def measure_masks[MaskId: Hashable](
    masks: Mapping[MaskId, Grid], *, nm_per_px: int | float | None = None
) -> dict[MaskId, Measurement]:
    """Measure every mask independently, including empty and overlapping masks."""
    scale = _validated_scale(nm_per_px)
    if not isinstance(masks, Mapping):
        raise ValueError("expected a mapping from IDs to binary masks")
    results: dict[MaskId, Measurement] = {}
    shape = None
    for mask_id, mask in masks.items():
        mask_shape = _shape(mask)
        if shape is None:
            shape = mask_shape
        if mask_shape != shape:
            raise ValueError("all masks must have the same dimensions")
        count = sum_x = sum_y = 0
        for y, row in enumerate(mask):
            for x, pixel in enumerate(row):
                if not isinstance(pixel, int) or pixel not in (0, 1):
                    raise ValueError("mask pixels must be booleans or integers 0 and 1")
                if pixel:
                    count += 1
                    sum_x += x
                    sum_y += y
        results[mask_id] = _measurement(count, sum_x, sum_y, scale)
    return results
