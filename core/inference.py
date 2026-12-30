"""Local adapter contract for mask suggestions in original image coordinates."""

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from enum import Enum
from math import isfinite
from typing import Protocol, TypeGuard

from core.measure import Grid

MAX_IMAGE_PIXELS = 16_777_216

type BinaryMask = tuple[tuple[int, ...], ...]


class NoModelError(RuntimeError):
    """An inference model has not been selected."""


class ModelUnavailableError(RuntimeError):
    """The selected model cannot be used by the local adapter."""


class IncompatibleLoRAError(ValueError):
    """The LoRA target does not match the selected base checkpoint."""


class StaleRequestError(RuntimeError):
    """The request no longer matches the active image and prompt revisions."""


@dataclass(frozen=True, slots=True)
class ModelIdentity:
    family: str
    version: str
    checkpoint: str

    def __post_init__(self) -> None:
        if any(not isinstance(value, str) or not value.strip()
               for value in (self.family, self.version, self.checkpoint)):
            raise ValueError("model family, version, and checkpoint must be nonblank strings")


@dataclass(frozen=True, slots=True)
class LoRA:
    checkpoint: str
    target: ModelIdentity

    def __post_init__(self) -> None:
        if not isinstance(self.checkpoint, str) or not self.checkpoint.strip():
            raise ValueError("LoRA checkpoint must be a nonblank string")
        if not isinstance(self.target, ModelIdentity):
            raise ValueError("LoRA must declare its exact target model identity")


@dataclass(frozen=True, slots=True)
class ModelSelection:
    base: ModelIdentity
    lora: LoRA | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.base, ModelIdentity):
            raise ValueError("base model must have an explicit model identity")
        if self.lora is not None:
            if not isinstance(self.lora, LoRA):
                raise ValueError("LoRA must have an explicit checkpoint and target")
            if self.lora.target != self.base:
                raise IncompatibleLoRAError("LoRA target must match the selected base identity exactly")


@dataclass(frozen=True, slots=True)
class GrayImage:
    width: int
    height: int
    pixels: bytes

    def __post_init__(self) -> None:
        if not (type(self.width) is int and type(self.height) is int):
            raise ValueError("image dimensions must be integers")
        if self.width <= 0 or self.height <= 0 or self.width * self.height > MAX_IMAGE_PIXELS:
            raise ValueError(f"image dimensions must be positive with at most {MAX_IMAGE_PIXELS} pixels")
        if type(self.pixels) is not bytes or len(self.pixels) != self.width * self.height:
            raise ValueError("image must contain exactly one grayscale byte per pixel")


class PointLabel(Enum):
    POSITIVE = 1
    NEGATIVE = 0


@dataclass(frozen=True, slots=True)
class Point:
    x: int
    y: int
    label: PointLabel


@dataclass(frozen=True, slots=True)
class Box:
    x0: int
    y0: int
    x1: int
    y1: int


@dataclass(frozen=True, slots=True)
class Revision:
    image_id: str
    image_revision: int
    request_revision: int

    def __post_init__(self) -> None:
        if not isinstance(self.image_id, str) or not self.image_id.strip():
            raise ValueError("image ID must be a nonblank string")
        if any(type(value) is not int or value < 0
               for value in (self.image_revision, self.request_revision)):
            raise ValueError("revisions must be nonnegative integers")


@dataclass(frozen=True, slots=True)
class Request:
    revision: Revision
    image: GrayImage
    points: tuple[Point, ...] = ()
    box: Box | None = None

    def __post_init__(self) -> None:
        if not isinstance(self.revision, Revision) or not isinstance(self.image, GrayImage):
            raise ValueError("request must contain a revision and a grayscale image")
        if not isinstance(self.points, tuple):
            raise ValueError("points must be a tuple")
        if not self.points and self.box is None:
            raise ValueError("provide at least one point or a box")
        width, height = self.image.width, self.image.height
        for point in self.points:
            if not (
                isinstance(point, Point)
                and isinstance(point.label, PointLabel)
                and type(point.x) is int
                and type(point.y) is int
                and 0 <= point.x < width
                and 0 <= point.y < height
            ):
                raise ValueError("points must have integer pixel indices in bounds and a valid label")
        box = self.box
        if box is not None and not (
            isinstance(box, Box)
            and all(type(edge) is int for edge in (box.x0, box.y0, box.x1, box.y1))
            and 0 <= box.x0 < box.x1 <= width
            and 0 <= box.y0 < box.y1 <= height
        ):
            raise ValueError("box must have nonempty, in-bounds half-open integer edges")


class LocalAdapter(Protocol):
    @property
    def model(self) -> ModelSelection: ...

    def predict(self, request: Request) -> Sequence[Grid]:
        """Return full-resolution masks for this call or raise ModelUnavailableError."""
        ...


@dataclass(frozen=True, slots=True)
class Suggestions:
    revision: Revision
    model: ModelSelection
    masks: tuple[BinaryMask, ...]


def _is_sequence(value: object) -> TypeGuard[Sequence[object]]:
    return isinstance(value, Sequence) and not isinstance(value, (str, bytes, bytearray, memoryview))


def predict_candidates(
    adapter: LocalAdapter, request: Request,
) -> tuple[Sequence[Grid], tuple[int | float, ...] | None]:
    """Call the adapter once and validate any scores in candidate order.

    An optional predict_with_scores(request) returns (masks, predicted_ious).
    """
    predict_with_scores = getattr(adapter, "predict_with_scores", None)
    if not callable(predict_with_scores):
        return adapter.predict(request), None

    masks, scores = predict_with_scores(request)
    if not _is_sequence(masks) or not _is_sequence(scores):
        raise ValueError("Expected sequences of masks and predicted IoUs")
    scores = tuple(scores)
    if len(scores) != len(masks):
        raise ValueError("Expected one predicted IoU per mask")
    try:
        if all(type(score) in (int, float) and isfinite(score) for score in scores):
            return masks, scores
    except OverflowError:
        pass
    raise ValueError("Predicted IoUs must be finite numbers")


def _freeze_mask(mask: object, image: GrayImage) -> BinaryMask:
    if not _is_sequence(mask) or len(mask) != image.height:
        raise ValueError("mask must match the original image height")
    rows: list[tuple[int, ...]] = []
    for row in mask:
        if not _is_sequence(row) or len(row) != image.width:
            raise ValueError("mask rows must match the original image width")
        pixels: list[int] = []
        for pixel in row:
            if not isinstance(pixel, int) or pixel not in (0, 1):
                raise ValueError("mask pixels must be booleans or integers 0 and 1")
            pixels.append(pixel)
        rows.append(tuple(pixels))
    return tuple(rows)


def suggest_masks(
    request: Request,
    *,
    model: ModelSelection | None,
    adapter: LocalAdapter | None,
    current_revision: Callable[[], Revision | None],
) -> Suggestions:
    """Validate an adapter call and refuse to return stale or malformed masks."""
    if model is None:
        raise NoModelError("select a local model before requesting suggestions")
    if adapter is None or adapter.model != model:
        raise ModelUnavailableError("no local adapter is available for the selected model")
    if current_revision() != request.revision:
        raise StaleRequestError("request is no longer current")

    masks = adapter.predict(request)
    if not _is_sequence(masks):
        raise ValueError("adapter must return a sequence of masks")
    frozen_masks = tuple(_freeze_mask(mask, request.image) for mask in masks)
    if current_revision() != request.revision:
        raise StaleRequestError("request became stale during inference")
    return Suggestions(request.revision, model, frozen_masks)
