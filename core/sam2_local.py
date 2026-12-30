"""Offline Hugging Face SAM 2.1 image inference for an explicitly trusted bundle."""

import hashlib
import json
from pathlib import Path

from core.inference import BinaryMask, LocalAdapter, ModelSelection, ModelUnavailableError, Request

_ARTIFACTS = {"config.json", "preprocessor_config.json", "model.safetensors"}
_PROVENANCE = "provenance.json"
_VERSION_FLAGS = (
    "enable_occlusion_spatial_embedding",
    "enable_temporal_pos_encoding_for_object_pointers",
)
_VERSION_TENSORS = {
    "occlusion_spatial_embedding_parameter",
    "temporal_positional_encoding_projection_layer.weight",
    "temporal_positional_encoding_projection_layer.bias",
}


def _read_json(path: Path) -> dict:
    def unique_object(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError(f"duplicate {key} in {path.name}")
            result[key] = value
        return result

    data = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=unique_object)
    if not isinstance(data, dict):
        raise ValueError(f"{path.name} must be a JSON object")
    return data


def _require_builtin_config(data: dict | list) -> None:
    if isinstance(data, dict):
        forbidden = data.keys() & {"auto_map", "custom_pipelines", "quantization_config"}
        if forbidden:
            raise ValueError(f"unsupported Hugging Face config fields: {', '.join(sorted(forbidden))}")
        items = data.values()
    else:
        items = data
    for value in items:
        if isinstance(value, (dict, list)):
            _require_builtin_config(value)


def _validate_bundle(directory: Path, selection: ModelSelection) -> tuple[dict, dict]:
    if not directory.is_absolute():
        raise ValueError("provide an absolute path to a trusted local directory")
    if not directory.is_dir():
        raise ValueError("provide an existing local directory")
    if directory.resolve(strict=True) != directory:
        raise ValueError("provide a resolved local directory without symlinks")
    expected_files = _ARTIFACTS | {_PROVENANCE}
    for path in directory.iterdir():
        if path.name not in expected_files:
            raise ValueError(f"unexpected file or directory: {path.name}")
    for name in sorted(expected_files):
        path = directory / name
        if path.is_symlink() or not path.is_file():
            raise ValueError(f"{name} must be a regular local file")

    provenance = _read_json(directory / _PROVENANCE)
    for name in ("family", "version", "checkpoint"):
        if provenance.get(name) != getattr(selection.base, name):
            raise ValueError(f"provenance {name} does not match the selected checkpoint")
    for name in ("source", "revision", "license"):
        value = provenance.get(name)
        if not isinstance(value, str) or not value.strip():
            raise ValueError(f"provenance requires a nonblank {name}")
    hashes = provenance.get("sha256")
    if not isinstance(hashes, dict) or hashes.keys() != _ARTIFACTS:
        raise ValueError("provenance requires SHA-256 hashes for the three Hugging Face files")
    for name in sorted(_ARTIFACTS):
        with (directory / name).open("rb") as file:
            actual = hashlib.file_digest(file, "sha256").hexdigest()
        if hashes[name] != actual:
            raise ValueError(f"SHA-256 mismatch for {name}")

    config = _read_json(directory / "config.json")
    processor = _read_json(directory / "preprocessor_config.json")
    _require_builtin_config(config)
    _require_builtin_config(processor)
    if config.get("model_type") != "sam2" or config.get("architectures") != ["Sam2Model"]:
        raise ValueError("config.json must identify the Hugging Face Sam2Model image architecture")
    if any(flag in config and config[flag] is not True for flag in _VERSION_FLAGS):
        raise ValueError("config.json contains flags incompatible with SAM 2.1")
    vision = config.get("vision_config")
    backbone = vision.get("backbone_config") if isinstance(vision, dict) else None
    if (
        not isinstance(backbone, dict)
        or vision.get("model_type", "sam2_vision_model") != "sam2_vision_model"
        or backbone.get("model_type", "sam2_hiera_det_model") != "sam2_hiera_det_model"
    ):
        raise ValueError("Sam2Model requires the built-in SAM 2 Hiera vision backbone")
    prompt = config.get("prompt_encoder_config")
    if not isinstance(prompt, dict) or not isinstance(config.get("mask_decoder_config"), dict):
        raise ValueError("Sam2Model requires prompt encoder and mask decoder configurations")
    if processor.get("image_processor_type") != "Sam2ImageProcessorFast":
        raise ValueError("preprocessor_config.json must identify Sam2ImageProcessorFast")
    size = prompt.get("image_size", 1024)
    if (
        type(size) is not int or size <= 0
        or backbone.get("image_size", [1024, 1024]) != [size, size]
        or processor.get("size") != {"height": size, "width": size}
        or processor.get("do_resize", True) is not True
    ):
        raise ValueError("processor size, Hiera input size, and prompt encoder size must match")
    return config, processor


def _check_version(config: dict, tensor_names: set[str]) -> None:
    if any("lora_" in name.lower() for name in tensor_names):
        raise ValueError("checkpoint contains LoRA tensors")
    has_video_weights = any(name.startswith((
        "memory_", "temporal_positional_encoding_", "mask_downsample", "object_pointer_proj", "no_object_pointer",
    )) or name == "no_memory_positional_encoding" for name in tensor_names)
    # SAM 2 and 2.1 share the image model type. The original 2.1 video tensors can
    # identify an export that has kept them. Image-only exports need explicit flags.
    if _VERSION_TENSORS <= tensor_names:
        return
    if has_video_weights or _VERSION_TENSORS & tensor_names or not all(flag in config for flag in _VERSION_FLAGS):
        raise ValueError("checkpoint lacks consistent SAM 2.1 version markers")


class Sam21LocalAdapter(LocalAdapter):
    """Load a trusted SAM 2.1 checkpoint for FP32 image inference on CPU or CUDA."""

    def __init__(self, selection: ModelSelection, directory: str | Path, *, device: str = "cpu"):
        if device not in ("cpu", "cuda"):
            raise ModelUnavailableError("device must be cpu or cuda")
        if selection.lora is not None:
            raise ModelUnavailableError("SAM 2.1 local inference does not support LoRA")
        if selection.base.family != "SAM 2":
            raise ModelUnavailableError("the selected model family must be SAM 2")
        if selection.base.version != "2.1":
            raise ModelUnavailableError("the selected SAM 2 version must be 2.1")
        directory = Path(directory)
        try:
            config, processor = _validate_bundle(directory, selection)
            self._load(directory, config, processor, device)
            self._selection = selection
            self._device = device
            return
        except OSError:
            message = "local SAM 2.1 checkpoint unavailable: could not access the local directory or its files"
        except Exception as exc:
            message = f"local SAM 2.1 checkpoint unavailable: {exc}"
            if device != "cuda":
                if isinstance(exc, ModelUnavailableError):
                    raise
                raise ModelUnavailableError(message) from exc
        # Do not retain the loading frame and its potentially partially moved model.
        raise ModelUnavailableError(message)

    @property
    def model(self) -> ModelSelection:
        return self._selection

    def _load(self, directory: Path, config: dict, processor: dict, device: str) -> None:
        try:
            import torch
            from PIL import Image
            from safetensors import safe_open
            from transformers import Sam2Config, Sam2ImageProcessorFast, Sam2Model, Sam2Processor
        except ImportError as exc:
            raise ModelUnavailableError("SAM 2.1 inference dependencies are unavailable") from exc

        if device == "cuda" and not torch.cuda.is_available():
            raise ValueError("CUDA is unavailable")
        with safe_open(directory / "model.safetensors", framework="pt", device="cpu") as weights:
            _check_version(config, set(weights.keys()))

        hf_config = Sam2Config.from_dict(config)
        self._processor = Sam2Processor(Sam2ImageProcessorFast.from_dict(processor))
        with torch.device("cpu"):
            model, loading = Sam2Model.from_pretrained(
                directory,
                config=hf_config,
                local_files_only=True,
                trust_remote_code=False,
                use_safetensors=True,
                use_kernels=False,
                attn_implementation="eager",
                output_loading_info=True,
                dtype=torch.float32,
            )
        for key in ("missing_keys", "unexpected_keys", "mismatched_keys", "error_msgs"):
            if loading[key]:
                raise ValueError(f"Sam2Model could not load a complete checkpoint ({key}: {loading[key][:3]})")
        if device == "cuda":
            # Transformers 4.57.6 caches the output of this method at class scope.
            # Bypass that cache for this instance so it cannot retain CUDA tensors.
            position_encoding = model.vision_encoder.neck.position_encoding
            position_encoding.forward = position_encoding.forward.__wrapped__.__get__(position_encoding)
        self._model = model.eval().to(device=device, dtype=torch.float32)
        self._torch = torch
        self._image = Image

    def predict(self, request: Request) -> tuple[BinaryMask, ...]:
        return self.predict_with_scores(request)[0]

    def predict_with_scores(self, request: Request) -> tuple[tuple[BinaryMask, ...], tuple[float, ...]]:
        if self._model is None:
            raise ModelUnavailableError("local SAM 2.1 is unavailable after a CUDA failure")
        try:
            return self._predict(request)
        except Exception as exc:
            message = f"local SAM 2.1 inference failed: {exc}"
            if self._device != "cuda":
                raise ModelUnavailableError(message) from exc
            self._model = None
        # Raise outside the handler so the failed forward's tensors aren't retained.
        raise ModelUnavailableError(message)

    def _predict(self, request: Request) -> tuple[tuple[BinaryMask, ...], tuple[float, ...]]:
        image = request.image
        rgb = self._image.frombytes("L", (image.width, image.height), image.pixels).convert("RGB")

        torch = self._torch
        device = self._model.device
        with torch.inference_mode(), torch.autocast(self._device, enabled=False):
            with torch.device("cpu"):
                inputs = self._processor(images=rgb, return_tensors="pt", device="cpu")
            original_sizes = inputs.pop("original_sizes")
            inputs.pop("reshaped_input_sizes", None)
            inputs["pixel_values"] = inputs["pixel_values"].to(device=device, dtype=torch.float32)
            height, width = inputs["pixel_values"].shape[-2:]
            scale_x, scale_y = width / image.width, height / image.height
            # The prompt encoder adds 0.5 in model pixels to both points and box corners.
            if request.points:
                centers = [
                    [(point.x + 0.5) * scale_x - 0.5, (point.y + 0.5) * scale_y - 0.5]
                    for point in request.points
                ]
                inputs["input_points"] = torch.tensor([[centers]], device=device, dtype=torch.float32)
                inputs["input_labels"] = torch.tensor(
                    [[[point.label.value for point in request.points]]], device=device, dtype=torch.int64
                )
            if request.box is not None:
                box = request.box
                edges = [
                    box.x0 * scale_x - 0.5, box.y0 * scale_y - 0.5,
                    box.x1 * scale_x - 0.5, box.y1 * scale_y - 0.5,
                ]
                inputs["input_boxes"] = torch.tensor([[edges]], device=device, dtype=torch.float32)
            output = self._model(**inputs, multimask_output=True, return_dict=True)
            logits, scores = output.pred_masks, output.iou_scores
            if logits.ndim != 5 or logits.shape[:2] != (1, 1) or scores.shape != logits.shape[:3]:
                raise ValueError("unexpected Sam2Model mask or score shape")
            if not (torch.isfinite(scores).all() and torch.isfinite(logits).all()):
                raise ValueError("non-finite Sam2Model logits or scores")
            masks, = self._processor.post_process_masks(
                logits,
                original_sizes,
                mask_threshold=0.0,
                binarize=True,
                apply_non_overlapping_constraints=False,
            )
            if masks.shape != (1, scores.shape[-1], image.height, image.width):
                raise ValueError("postprocessed masks do not match the original image")
            candidate_scores = scores[0, 0]
            order = candidate_scores.argsort(descending=True, stable=True)
            ranked_masks = tuple(tuple(map(tuple, mask)) for mask in masks[0, order].tolist())
            return ranked_masks, tuple(candidate_scores[order].tolist())
