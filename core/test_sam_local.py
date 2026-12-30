import hashlib
import importlib.util
import json
import subprocess
import sys
import tempfile
import unittest
from dataclasses import asdict, replace
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from core.inference import (
    Box,
    GrayImage,
    LoRA,
    ModelIdentity,
    ModelSelection,
    ModelUnavailableError,
    Point,
    PointLabel,
    Request,
    Revision,
    suggest_masks,
)
from core.sam_local import SamLocalAdapter


BASE = ModelIdentity("SAM", "synthetic-v1", "tiny-base")
BASE_FILES = ("config.json", "model.safetensors")
ADAPTER_FILES = ("adapter_config.json", "adapter_model.safetensors")
SOURCE = "synthetic/tiny-sam"
BASE_DEPS = ("torch", "transformers", "safetensors", "PIL")


def write_manifest(directory, files, **fields):
    manifest = {
        "format_version": 1,
        "source": SOURCE,
        "license": "synthetic test fixture",
        "sha256": {
            name: hashlib.sha256((directory / name).read_bytes()).hexdigest() for name in files
        },
        **fields,
    }
    (directory / "sam_local.json").write_text(json.dumps(manifest), encoding="utf-8")
    return manifest["sha256"]


def synthetic_request():
    return Request(
        Revision("synthetic", 0, 1),
        GrayImage(13, 9, bytes((x * 17 + y * 5) % 256 for y in range(9) for x in range(13))),
        (Point(0, 0, PointLabel.POSITIVE), Point(12, 8, PointLabel.NEGATIVE)),
        Box(0, 1, 13, 9),
    )


def require_dependencies(test, dependencies):
    missing = [name for name in dependencies if importlib.util.find_spec(name) is None]
    if missing:
        test.skipTest("missing optional dependencies: " + ", ".join(missing))


class LocalFilesTests(unittest.TestCase):
    def setUp(self):
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        for name in BASE_FILES:
            (self.directory / name).write_text("placeholder", encoding="utf-8")
        write_manifest(self.directory, BASE_FILES, model=asdict(BASE))

    def test_import_does_not_require_optional_packages(self):
        result = subprocess.run(
            [sys.executable, "-B", "-S", "-c", "from core.sam_local import SamLocalAdapter"],
            cwd=Path(__file__).resolve().parents[1],
            capture_output=True, text=True, check=False,
        )
        self.assertEqual(result.returncode, 0, result.stderr)

    def test_rejects_remote_relative_and_file_paths(self):
        for path in ("facebook/sam-vit-base", "https://example.invalid/model",
                     self.directory / "model.safetensors"):
            with self.subTest(path=path), self.assertRaisesRegex(ModelUnavailableError, "directory"):
                SamLocalAdapter(ModelSelection(BASE), base_dir=path)

    def test_rejects_pickle_fallback_and_symlinked_weights(self):
        weights = self.directory / "model.safetensors"
        weights.rename(self.directory / "pytorch_model.bin")
        for symlink in (False, True):
            with self.subTest(symlink=symlink):
                if symlink:
                    try:
                        weights.symlink_to("pytorch_model.bin")
                    except OSError as exc:
                        if sys.platform != "win32" or getattr(exc, "winerror", None) != 1314:
                            raise
                        self.skipTest("Windows symlink creation requires Developer Mode or permission")
                with self.assertRaisesRegex(ModelUnavailableError, "model.safetensors"):
                    SamLocalAdapter(ModelSelection(BASE), base_dir=self.directory)

    def test_rejects_unverified_base_metadata(self):
        for changed in (
            {"format_version": True}, {"format_version": 2}, {"source": " "}, {"license": ""},
            {"model": asdict(replace(BASE, version="wrong"))},
            {"model": asdict(replace(BASE, checkpoint="wrong"))},
            {"sha256": {}},
        ):
            with self.subTest(changed=changed), self.assertRaises(ModelUnavailableError):
                write_manifest(self.directory, BASE_FILES, **({"model": asdict(BASE)} | changed))
                SamLocalAdapter(ModelSelection(BASE), base_dir=self.directory)
        write_manifest(self.directory, BASE_FILES, model=asdict(BASE))
        (self.directory / "config.json").write_text("changed", encoding="utf-8")
        with self.assertRaisesRegex(ModelUnavailableError, "SHA-256"):
            SamLocalAdapter(ModelSelection(BASE), base_dir=self.directory)

    def test_requires_explicit_adapter_directory_and_exact_base_hashes(self):
        selection = ModelSelection(BASE, LoRA("tiny-lora", BASE))
        for model, directory in ((selection, None), (ModelSelection(BASE), self.directory)):
            with self.subTest(model=model), self.assertRaisesRegex(ModelUnavailableError, "adapter_dir"):
                SamLocalAdapter(model, base_dir=self.directory, adapter_dir=directory)
        adapter_dir = self.directory / "lora"
        adapter_dir.mkdir()
        for name in ADAPTER_FILES:
            (adapter_dir / name).touch()
        write_manifest(
            adapter_dir, ADAPTER_FILES, checkpoint="tiny-lora",
            target=asdict(BASE), base_sha256={"config.json": "0" * 64},
        )
        with self.assertRaisesRegex(ModelUnavailableError, "base SHA-256"):
            SamLocalAdapter(selection, base_dir=self.directory, adapter_dir=adapter_dir)


class SamIntegrationTests(unittest.TestCase):
    def setUp(self):
        require_dependencies(self, BASE_DEPS)
        import torch
        from transformers import SamConfig, SamModel

        self.torch = torch
        self.directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.base_dir = self.directory / "base"
        self.adapter_dir = self.directory / "lora"
        config = SamConfig(
            vision_config={"image_size": 32, "patch_size": 8, "hidden_size": 32,
                           "output_channels": 32, "num_hidden_layers": 1, "num_attention_heads": 4,
                           "window_size": 4, "global_attn_indexes": [], "num_pos_feats": 16},
            prompt_encoder_config={"image_size": 32, "patch_size": 8, "hidden_size": 32},
            mask_decoder_config={"hidden_size": 32, "mlp_dim": 64, "num_hidden_layers": 1,
                                 "num_attention_heads": 4, "iou_head_hidden_dim": 32},
        )
        with torch.random.fork_rng():
            torch.manual_seed(24)
            self.reference = SamModel(config).eval()
        self.reference.save_pretrained(self.base_dir, safe_serialization=True)
        self.base_hashes = write_manifest(self.base_dir, BASE_FILES, model=asdict(BASE))
        self.request = synthetic_request()

    def load(self, selection=ModelSelection(BASE), **kwargs):
        return SamLocalAdapter(selection, base_dir=self.base_dir, **kwargs)

    def suggest(self, adapter, request):
        return suggest_masks(
            request, model=adapter.model, adapter=adapter, current_revision=lambda: request.revision
        ).masks

    def test_cpu_forward_with_points_box_and_both(self):
        adapter = self.load()
        for request in (replace(self.request, box=None), replace(self.request, points=()), self.request):
            with self.subTest(points=bool(request.points), box=bool(request.box)):
                masks = self.suggest(adapter, request)
                self.assertEqual(len(masks), 3)
                self.assertEqual(len({id(mask) for mask in masks}), 3)
                for mask in masks:
                    self.assertEqual(len(mask), request.image.height)
                    self.assertTrue(all(len(row) == request.image.width for row in mask))
                    self.assertLessEqual({value for row in mask for value in row}, {0, 1})

    def test_explicit_cpu_and_invalid_device(self):
        adapter = self.load(device="cpu")
        self.assertEqual(adapter._sam.device.type, "cpu")
        self.assertEqual(adapter._sam.dtype, self.torch.float32)
        with self.assertRaisesRegex(ModelUnavailableError, "cpu.*cuda"):
            self.load(device="cuda:0")

    def test_cuda_unavailable_and_transfer_oom(self):
        from transformers import SamModel

        with patch.object(self.torch.cuda, "is_available", return_value=False):
            with self.assertRaisesRegex(ModelUnavailableError, "CUDA is unavailable"):
                self.load(device="cuda")

        with (
            patch.object(self.torch.cuda, "is_available", return_value=True),
            patch.object(SamModel, "to", side_effect=self.torch.cuda.OutOfMemoryError("synthetic OOM")) as move,
        ):
            with self.assertRaisesRegex(ModelUnavailableError, "synthetic OOM") as error:
                self.load(device="cuda")
            move.assert_called_once_with(device="cuda", dtype=self.torch.float32)
            self.assertIsNone(error.exception.__context__)

    def test_cuda_inference_oom_releases_model_without_cpu_retry(self):
        adapter = self.load(device="cpu")
        adapter._device = "cuda"
        with (
            patch.object(self.torch, "autocast"),
            patch.object(adapter, "_predict", side_effect=self.torch.cuda.OutOfMemoryError("synthetic OOM")) as run,
        ):
            with self.assertRaisesRegex(ModelUnavailableError, "synthetic OOM") as error:
                adapter.predict(self.request)
            self.assertIsNone(error.exception.__context__)
            self.assertIsNone(adapter._sam)
            with self.assertRaises(ModelUnavailableError):
                adapter.predict(self.request)
            run.assert_called_once_with(self.request)

    def test_cpu_forward_with_tuple_output_config(self):
        expected = self.suggest(self.load(), self.request)
        path = self.base_dir / "config.json"
        config = json.loads(path.read_text(encoding="utf-8"))
        config["return_dict"] = False
        path.write_text(json.dumps(config), encoding="utf-8")
        write_manifest(self.base_dir, BASE_FILES, model=asdict(BASE))

        adapter = self.load()
        self.assertIs(adapter._sam.config.return_dict, False)
        self.assertEqual(len(expected), 3)
        self.assertEqual(self.suggest(adapter, self.request), expected)

    def test_preprocessing_and_independent_score_ordered_candidates(self):
        torch = self.torch
        adapter = self.load()
        # The input width matches the model size, so only the vertical axis is resampled.
        width, height = 32, 16
        request = replace(
            self.request, image=GrayImage(width, height, bytes(range(256)) * 2),
            points=(Point(0, 0, PointLabel.POSITIVE), Point(31, 15, PointLabel.NEGATIVE)),
            box=Box(0, 2, 32, 16),
        )
        logits = torch.zeros(1, 1, 3, 32, 32)
        logits[0, 0, 0, :20, :20] = 1
        logits[0, 0, 0, 6:10, 6:10] = -1
        logits[0, 0, 1, 4:24, 2:22] = 1
        outputs = SimpleNamespace(pred_masks=logits, iou_scores=torch.tensor([[[-0.5, 1.25, -0.5]]]))
        with patch.object(adapter._sam, "forward", return_value=outputs) as forward:
            masks, scores = adapter.predict_with_scores(request)
            forward.assert_called_once()
            self.assertEqual(scores, (1.25, -0.5, -0.5))
            forward.reset_mock()
            self.assertEqual(self.suggest(adapter, request), masks)
            forward.assert_called_once()
        first, second, third = masks
        kwargs = forward.call_args.kwargs
        pixels = kwargs["pixel_values"]
        self.assertEqual(pixels.shape, (1, 3, 32, 32))
        self.assertTrue(torch.equal(pixels[:, 0], pixels[:, 1]))
        self.assertTrue(torch.equal(pixels[:, 1], pixels[:, 2]))
        self.assertAlmostEqual(pixels[0, 0, 0, 31].item(), 31 / 255)
        self.assertAlmostEqual(pixels[0, 0, 2, 0].item(), 24 / 255)
        self.assertEqual(kwargs["input_points"].tolist(), [[[[0., 0.5], [31., 30.5]]]])
        self.assertEqual(kwargs["input_labels"].tolist(), [[[1, 0]]])
        self.assertEqual(kwargs["input_boxes"].tolist(), [[[-0.5, 3.5, 31.5, 31.5]]])
        self.assertTrue(kwargs["multimask_output"])
        self.assertEqual((first[0][0], second[0][0], third[0][0]), (0, 1, 0))
        self.assertEqual((first[3][7], second[3][7]), (1, 0))
        self.assertEqual((first[6][7], second[6][7]), (1, 1))
        self.assertFalse(any(map(any, third)))

    def export_lora(self):
        require_dependencies(self, ("peft",))
        from peft import LoraConfig, get_peft_model

        self.reference.name_or_path = SOURCE
        wrapped = get_peft_model(
            self.reference, LoraConfig(
                r=2, lora_alpha=4, target_modules=["qkv", "q_proj"],
                task_type="FEATURE_EXTRACTION",
            ),
        ).eval()
        with self.torch.no_grad():
            for name, param in wrapped.named_parameters():
                if ".lora_A." in name or ".lora_B." in name:
                    param.copy_(self.torch.linspace(-0.2, 0.3, param.numel()).reshape(param.shape))
        wrapped.save_pretrained(self.adapter_dir, safe_serialization=True, save_embedding_layers=False)
        self.refresh_adapter_manifest()
        return ModelSelection(BASE, LoRA("tiny-lora", BASE)), wrapped

    def refresh_adapter_manifest(self):
        write_manifest(
            self.adapter_dir, ADAPTER_FILES, checkpoint="tiny-lora",
            target=asdict(BASE), base_sha256=self.base_hashes,
        )

    def test_rejects_base_config_indirection_and_partial_base_weights(self):
        from safetensors.torch import load_file, save_file

        config_path = self.base_dir / "config.json"
        raw = json.loads(config_path.read_text(encoding="utf-8"))
        for change in (
            {"model_type": "sam2"}, {"auto_map": {"AutoModel": "custom.Sam"}},
            {"configuration_files": ["another.json"]},
            {"vision_config": raw["vision_config"] | {"attn_implementation": "source/custom"}},
        ):
            with self.subTest(change=change):
                config_path.write_text(json.dumps(raw | change), encoding="utf-8")
                write_manifest(self.base_dir, BASE_FILES, model=asdict(BASE))
                with self.assertRaisesRegex(ModelUnavailableError, "built-in"):
                    self.load()
        config_path.write_text(json.dumps(raw), encoding="utf-8")

        weights_path = self.base_dir / "model.safetensors"
        tensors = {key: tensor.clone() for key, tensor in load_file(weights_path).items()}
        del tensors["shared_image_embedding.positional_embedding"]
        save_file(tensors, weights_path)
        write_manifest(self.base_dir, BASE_FILES, model=asdict(BASE))
        with self.assertRaisesRegex(ModelUnavailableError, "Missing key"):
            self.load()

    def test_real_peft_roundtrip_matches_exporting_model_and_changes_base_output(self):
        selection, wrapped = self.export_lora()
        adapter = self.load(selection, adapter_dir=self.adapter_dir)
        base = self.load()
        outputs = []
        for model in (wrapped.get_base_model(), base._sam, adapter._sam):
            with self.torch.inference_mode():
                outputs.append(model(
                    pixel_values=self.torch.linspace(0, 1, 3 * 32 * 32).reshape(1, 3, 32, 32),
                    input_points=self.torch.tensor([[[[2., 3.], [28., 25.]]]]),
                    input_labels=self.torch.tensor([[[1, 0]]]),
                    input_boxes=self.torch.tensor([[[0., 1., 31., 31.]]]),
                ))
        expected, without_lora, loaded = outputs
        self.torch.testing.assert_close(loaded.pred_masks, expected.pred_masks, atol=0, rtol=0)
        self.torch.testing.assert_close(loaded.iou_scores, expected.iou_scores, atol=0, rtol=0)
        self.assertFalse(self.torch.equal(loaded.pred_masks, without_lora.pred_masks))
        self.assertEqual(len(self.suggest(adapter, self.request)), 3)

    def test_rejects_incorrect_or_partial_peft_tensor_sets(self):
        require_dependencies(self, ("peft",))
        from safetensors.torch import load_file, save_file

        selection, _ = self.export_lora()
        path = self.adapter_dir / "adapter_model.safetensors"
        original = {key: tensor.clone() for key, tensor in load_file(path).items()}
        key = next(iter(original))
        for change in ("missing", "unexpected", "shape", "nonfinite", "integer"):
            with self.subTest(change=change):
                tensors = dict(original)
                match change:
                    case "missing":
                        del tensors[key]
                    case "unexpected":
                        tensors["unexpected.weight"] = tensors[key].clone()
                    case "shape":
                        tensors[key] = tensors[key][:1]
                    case "nonfinite":
                        tensors[key] = self.torch.full_like(tensors[key], float("nan"))
                    case "integer":
                        tensors[key] = tensors[key].to(self.torch.int32)
                save_file(tensors, path)
                self.refresh_adapter_manifest()
                with self.assertRaisesRegex(ModelUnavailableError, "LoRA tensor"):
                    self.load(selection, adapter_dir=self.adapter_dir)

    def test_rejects_unsupported_peft_config_and_pickle_fallback(self):
        selection, _ = self.export_lora()
        path = self.adapter_dir / "adapter_config.json"
        original = json.loads(path.read_text(encoding="utf-8"))
        for change in (
            {"base_model_name_or_path": "different/base"}, {"revision": "wrong"},
            {"peft_version": "0.0.0"}, {"use_dora": True}, {"bias": "all"},
            {"target_modules": ["qkv", "missing"]}, {"rank_pattern": {"qkv": 2}},
            {"auto_mapping": {"parent_library": "unknown"}}, {"new_option": True},
        ):
            with self.subTest(change=change):
                path.write_text(json.dumps(original | change), encoding="utf-8")
                self.refresh_adapter_manifest()
                with self.assertRaisesRegex(ModelUnavailableError, "LoRA config"):
                    self.load(selection, adapter_dir=self.adapter_dir)
        (self.adapter_dir / "adapter_model.safetensors").rename(self.adapter_dir / "adapter_model.bin")
        with self.assertRaisesRegex(ModelUnavailableError, "adapter_model.safetensors"):
            self.load(selection, adapter_dir=self.adapter_dir)
