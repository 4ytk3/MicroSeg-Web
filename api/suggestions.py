from collections.abc import Sequence
from dataclasses import dataclass
import json
from uuid import UUID

from fastapi import HTTPException
from PIL import Image

from core.inference import Box, GrayImage, LocalAdapter, Point, PointLabel, Request, Revision, predict_candidates
from core.mask_wire import MAX_MASK_SIDE, encode_mask


PROMPT_HEADER = "X-MicroSeg-Prompt"
MAX_PROMPT_BYTES = 4096
MAX_POINTS = 64


def unique_object(pairs: list[tuple[str, object]]) -> dict:
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("Duplicate JSON key")
    return result


def integer_array(value: object, length: int) -> bool:
    return (
        isinstance(value, list)
        and len(value) == length
        and all(type(item) is int for item in value)
    )


@dataclass(frozen=True)
class Prompt:
    model: str
    request_id: str
    points: tuple[Point, ...]
    box: Box | None


def parse_prompt(headers: list[str]) -> Prompt:
    try:
        if len(headers) != 1 or len(headers[0]) > MAX_PROMPT_BYTES or not headers[0].isascii():
            raise ValueError
        payload = json.loads(headers[0], object_pairs_hook=unique_object)
        if not isinstance(payload, dict) or payload.keys() != {"model", "requestId", "points", "box"}:
            raise ValueError
        model, request_id = payload["model"], payload["requestId"]
        points, box = payload["points"], payload["box"]
        if model not in ("sam", "sam2.1"):
            raise ValueError
        if not isinstance(request_id, str) or str(UUID(request_id)) != request_id.lower():
            raise ValueError
        if not isinstance(points, list) or len(points) > MAX_POINTS:
            raise ValueError
        if any(not integer_array(point, 3) for point in points):
            raise ValueError
        if (box is not None and not integer_array(box, 4)) or (not points and box is None):
            raise ValueError
        return Prompt(
            model, request_id,
            tuple(Point(x, y, PointLabel(label)) for x, y, label in points),
            Box(*box) if box is not None else None,
        )
    except (ValueError, RecursionError):
        raise HTTPException(422, "Invalid prompt") from None


def predict(preview: Image.Image, prompt: Prompt, adapter: LocalAdapter | None) -> dict:
    width, height = preview.size
    if max(width, height) > MAX_MASK_SIDE:
        raise HTTPException(413, "Image side exceeds 16384 pixels")
    image = GrayImage(width, height, preview.convert("L").tobytes())
    try:
        request = Request(Revision(prompt.request_id, 0, 0), image, prompt.points, prompt.box)
    except ValueError:
        raise HTTPException(422, "Invalid prompt") from None

    if adapter is None:
        raise HTTPException(503, "Model unavailable")
    try:
        masks, scores = predict_candidates(adapter, request)
        if not isinstance(masks, Sequence) or not 1 <= len(masks) <= 3:
            raise ValueError("Expected one to three masks")
        wires = [encode_mask(tuple(map(tuple, mask)), width, height) for mask in masks]
    except Exception:
        raise HTTPException(503, "Model unavailable") from None
    result = {"model": prompt.model, "requestId": prompt.request_id, "masks": wires}
    if scores is not None:
        result["predictedIous"] = list(scores)
    return result
