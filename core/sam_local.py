"""Offline inference using a trusted local Hugging Face SAM export."""

import hashlib
import json
import math
from dataclasses import asdict
from importlib.metadata import version
from pathlib import Path

from core.inference import BinaryMask, LocalAdapter, ModelSelection, ModelUnavailableError, Request


_BASE_FILES = ("config.json", "model.safetensors")
_ADAPTER_FILES = ("adapter_config.json", "adapter_model.safetensors")
_TRANSFORMERS_VERSION = "4.57.6"
_PEFT_VERSION = "0.22.0"
_LORA_TARGETS = {"q_proj", "k_proj", "v_proj", "out_proj", "qkv", "proj"}


def _directory(value: str | Path) -> Path:
    path = Path(value)
    if not path.is_absolute() or not path.is_dir():
        raise ValueError("provide an absolute path to a trusted local directory")
    return path.resolve(strict=True)


def _file(directory: Path, name: str) -> Path:
    path = directory / name
    if path.is_symlink() or not path.is_file():
        raise ValueError(f"{name} must be a regular file in the local directory")
    return path


def _unique_keys(pairs: list[tuple[str, object]]) -> dict:
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"duplicate JSON key: {key}")
        result[key] = value
    return result


def _json_object(path: Path) -> dict:
    value = json.loads(path.read_text(encoding="utf-8"), object_pairs_hook=_unique_keys)
    if not isinstance(value, dict):
        raise ValueError(f"{path.name} must contain a JSON object")
    return value


def _manifest(directory: Path, filenames: tuple[str, ...], **identity: object) -> dict:
    manifest = _json_object(_file(directory, "sam_local.json"))
    if type(manifest.get("format_version")) is not int or manifest["format_version"] != 1:
        raise ValueError("sam_local.json must declare format_version 1")
    for field in ("source", "license"):
        if not isinstance(manifest.get(field), str) or not manifest[field].strip():
            raise ValueError(f"sam_local.json must declare a nonempty {field}")
    for field, expected in identity.items():
        if manifest.get(field) != expected:
            raise ValueError(f"sam_local.json {field} does not match the selected model")
    hashes = manifest.get("sha256")
    if not isinstance(hashes, dict) or hashes.keys() != set(filenames):
        raise ValueError("sam_local.json must declare SHA-256 for each required file")
    for name in filenames:
        with _file(directory, name).open("rb") as stream:
            actual = hashlib.file_digest(stream, "sha256").hexdigest()
        if hashes[name] != actual:
            raise ValueError(f"{name} SHA-256 does not match sam_local.json")
    return manifest


def _load_base(directory, torch, load_file):
    from transformers import SamConfig, SamModel

    path = directory / "config.json"
    raw = _json_object(path)
    configs = [raw, *(raw.get(key, {}) for key in (
        "vision_config", "prompt_encoder_config", "mask_decoder_config",
    ))]
    if (
        raw.get("model_type") != "sam"
        or raw.get("architectures") not in (None, ["SamModel"])
        or any(
            not isinstance(config, dict)
            or {"auto_map", "configuration_files", "quantization_config"} & config.keys()
            or any(config.get(key) not in (None, "eager", "sdpa") for key in (
                "attn_implementation", "_attn_implementation", "_attn_implementation_internal",
            ))
            for config in configs
        )
    ):
        raise ValueError("config.json must describe a built-in, unquantized SamModel with local attention")
    config = SamConfig.from_pretrained(str(path), local_files_only=True, trust_remote_code=False)
    image_size = config.vision_config.image_size
    if (
        type(image_size) is not int or image_size <= 0
        or config.vision_config.num_channels != 3
        or config.prompt_encoder_config.image_size != image_size
    ):
        raise ValueError("SamModel must use a square RGB input with a matching prompt encoder")
    model = SamModel(config).float()
    state = load_file(directory / "model.safetensors", device="cpu")
    for key, tensor in state.items():
        if tensor.dtype != torch.float32 or not torch.isfinite(tensor).all().item():
            raise ValueError(f"base tensor {key} must be finite float32")

    # save_pretrained omits the shared prompt buffer. Restore it for strict loading.
    shared = "shared_image_embedding.positional_embedding"
    alias = "prompt_encoder.shared_embedding.positional_embedding"
    if shared in state:
        if alias in state and not torch.equal(state[alias], state[shared]):
            raise ValueError("base positional embedding aliases disagree")
        state[alias] = state[shared]
    model.load_state_dict(state, strict=True)
    return model


def _attach_lora(model, directory, base_manifest, torch, load_file):
    from peft import LoraConfig, get_peft_model, get_peft_model_state_dict, set_peft_model_state_dict

    raw = _json_object(directory / "adapter_config.json")
    targets, rank, alpha, dropout = (raw.get(key) for key in (
        "target_modules", "r", "lora_alpha", "lora_dropout",
    ))
    if not (
        raw.get("peft_type") == "LORA"
        and raw.get("task_type") == "FEATURE_EXTRACTION"
        and raw.get("peft_version") == _PEFT_VERSION
        and raw.get("base_model_name_or_path") == base_manifest["source"]
        and raw.get("revision") in (None, base_manifest["model"]["version"])
        and raw.get("inference_mode") is True
        and isinstance(targets, list) and targets
        and all(isinstance(target, str) and target in _LORA_TARGETS for target in targets)
        and len(set(targets)) == len(targets)
        and type(rank) is int and rank > 0
        and type(alpha) in (int, float) and math.isfinite(alpha) and alpha > 0
        and type(dropout) in (int, float) and 0 <= dropout < 1
    ):
        raise ValueError("LoRA config must describe a supported PEFT export for this base")

    linear_targets = {
        name.rsplit(".", 1)[-1]
        for name, module in model.named_modules()
        if isinstance(module, torch.nn.Linear)
    }
    if not set(targets) <= linear_targets:
        raise ValueError("LoRA config target_modules must all match SAM linear layers")

    # Construct the basic tuner ourselves. Reject options changing the saved state or forward.
    config = LoraConfig(
        task_type="FEATURE_EXTRACTION", inference_mode=True, target_modules=targets,
        r=rank, lora_alpha=alpha, lora_dropout=dropout,
    )
    supported = config.to_dict() | {
        "base_model_name_or_path": raw["base_model_name_or_path"],
        "revision": raw.get("revision"),
        "target_modules": targets,
    }
    for key, value in raw.items():
        if key not in supported or value != supported[key]:
            raise ValueError(f"LoRA config option {key} is unsupported")

    wrapped = get_peft_model(model, config)
    expected = get_peft_model_state_dict(wrapped, save_embedding_layers=False)
    state = load_file(directory / "adapter_model.safetensors", device="cpu")
    if not expected or state.keys() != expected.keys():
        raise ValueError("LoRA tensor keys do not match the selected target layers")
    for key, tensor in state.items():
        if (
            tensor.shape != expected[key].shape or tensor.dtype != torch.float32
            or not torch.isfinite(tensor).all().item()
        ):
            raise ValueError(f"LoRA tensor {key} must have the expected shape and finite float32 values")
    result = set_peft_model_state_dict(wrapped, state)
    loaded = get_peft_model_state_dict(wrapped, save_embedding_layers=False)
    if (
        result.unexpected_keys
        or any(".lora_A." in key or ".lora_B." in key for key in result.missing_keys)
        or loaded.keys() != state.keys()
        or any(not torch.equal(loaded[key], tensor) for key, tensor in state.items())
    ):
        raise ValueError("LoRA tensor load did not reproduce the complete adapter state")
    # Vanilla LoRA lives in the injected layers. Use the SAM prompt interface directly.
    return wrapped.get_base_model()


class SamLocalAdapter(LocalAdapter):
    """Load verified local weights for FP32 inference on CPU or CUDA."""

    def __init__(
        self, model: ModelSelection, *, base_dir: str | Path, adapter_dir: str | Path | None = None,
        device: str = "cpu",
    ) -> None:
        try:
            if device not in ("cpu", "cuda"):
                raise ValueError("device must be cpu or cuda")
            if model.base.family != "SAM":
                raise ValueError("only the SAM model family is supported")
            if (model.lora is None) != (adapter_dir is None):
                raise ValueError("adapter_dir must be supplied exactly when LoRA is selected")
            base_dir = _directory(base_dir)
            base = _manifest(base_dir, _BASE_FILES, model=asdict(model.base))
            if model.lora is not None:
                adapter_dir = _directory(adapter_dir)
                adapter = _manifest(
                    adapter_dir, _ADAPTER_FILES, checkpoint=model.lora.checkpoint,
                    target=asdict(model.lora.target),
                )
                if adapter.get("base_sha256") != base["sha256"]:
                    raise ValueError("LoRA base SHA-256 does not match the selected base files")
            if version("transformers") != _TRANSFORMERS_VERSION:
                raise ValueError(f"Transformers {_TRANSFORMERS_VERSION} is required")
            if adapter_dir is not None and version("peft") != _PEFT_VERSION:
                raise ValueError(f"PEFT {_PEFT_VERSION} is required for LoRA")

            import torch
            from PIL import Image
            from safetensors.torch import load_file

            if device == "cuda" and not torch.cuda.is_available():
                raise ValueError("CUDA is unavailable")
            with torch.device("cpu"):
                sam = _load_base(base_dir, torch, load_file)
                if adapter_dir is not None:
                    sam = _attach_lora(sam, adapter_dir, base, torch, load_file)
            self._sam = sam.eval().to(device=device, dtype=torch.float32)
            self._model = model
            self._torch = torch
            self._image = Image
            self._device = device
            return
        except Exception as exc:
            message = f"Cannot load local SAM: {exc}"
            if device != "cuda":
                raise ModelUnavailableError(message) from exc
            # A failed transfer can leave part of the model on CUDA.
            sam = None
        raise ModelUnavailableError(message)

    @property
    def model(self) -> ModelSelection:
        return self._model

    def predict(self, request: Request) -> tuple[BinaryMask, ...]:
        return self.predict_with_scores(request)[0]

    def predict_with_scores(self, request: Request) -> tuple[tuple[BinaryMask, ...], tuple[float, ...]]:
        if self._sam is None:
            raise ModelUnavailableError("Local SAM is unavailable after a CUDA failure")
        torch = self._torch
        try:
            with torch.inference_mode(), torch.device(self._sam.device), torch.autocast(self._device, enabled=False):
                return self._predict(request)
        except Exception as exc:
            message = f"Local SAM prediction failed: {exc}"
            if self._device != "cuda":
                raise ModelUnavailableError(message) from exc
            self._sam = None
        # Raise outside the handler so the failed forward's tensors aren't retained.
        raise ModelUnavailableError(message)

    def _predict(self, request: Request) -> tuple[tuple[BinaryMask, ...], tuple[float, ...]]:
        torch = self._torch
        width, height = request.image.width, request.image.height
        size = self._sam.config.vision_config.image_size
        image = self._image.frombytes("L", (width, height), request.image.pixels)
        resized = image.resize((size, size), self._image.Resampling.BILINEAR)
        gray = torch.frombuffer(bytearray(resized.tobytes()), dtype=torch.uint8).reshape(size, size)
        pixels = gray.to(device=self._sam.device, dtype=torch.float32).div_(255)
        pixels = pixels.expand(1, 3, size, size).contiguous()
        prompts = {}
        sx, sy = size / width, size / height
        # HF SAM adds 0.5 to both prompt types. Rescale centers and half-open edges
        # in edge coordinates, then compensate for that offset in the input tensors.
        if request.points:
            coords = [[(p.x + 0.5) * sx - 0.5, (p.y + 0.5) * sy - 0.5] for p in request.points]
            prompts["input_points"] = torch.tensor([[coords]], dtype=torch.float32)
            prompts["input_labels"] = torch.tensor(
                [[[p.label.value for p in request.points]]], dtype=torch.int64
            )
        if request.box is not None:
            box = request.box
            edges = [box.x0 * sx - 0.5, box.y0 * sy - 0.5, box.x1 * sx - 0.5, box.y1 * sy - 0.5]
            prompts["input_boxes"] = torch.tensor([[edges]], dtype=torch.float32)
        output = self._sam(pixel_values=pixels, multimask_output=True, return_dict=True, **prompts)
        logits, scores = output.pred_masks, output.iou_scores
        if (
            logits.ndim != 5 or logits.shape[:2] != (1, 1)
            or logits.shape[2] == 0 or scores.shape != logits.shape[:3]
            or not torch.isfinite(logits).all().item() or not torch.isfinite(scores).all().item()
        ):
            raise ValueError("SAM returned invalid mask logits or scores")

        interpolate = torch.nn.functional.interpolate
        upsampled = interpolate(logits[0], (size, size), mode="bilinear", align_corners=False)
        restored = interpolate(upsampled, (height, width), mode="bilinear", align_corners=False)
        if not torch.isfinite(restored).all().item():
            raise ValueError("SAM mask interpolation returned nonfinite logits")
        candidate_scores = scores[0, 0]
        order = candidate_scores.argsort(descending=True, stable=True)
        # The legacy sigmoid > 0.5 threshold corresponds to positive logits.
        masks = restored[0].index_select(0, order).gt(0).to(torch.uint8).tolist()
        return tuple(tuple(map(tuple, mask)) for mask in masks), tuple(candidate_scores[order].tolist())
