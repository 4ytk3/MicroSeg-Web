import hashlib
import json
import sys
import tempfile
import unittest
from dataclasses import replace
from importlib.util import find_spec
from pathlib import Path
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
from core.sam2_local import Sam21LocalAdapter


BASE = ModelIdentity("SAM 2", "2.1", "synthetic-hiera")
SELECTION = ModelSelection(BASE)
ARTIFACTS = ("config.json", "preprocessor_config.json", "model.safetensors")
VERSION_FLAGS = (
    "enable_occlusion_spatial_embedding",
    "enable_temporal_pos_encoding_for_object_pointers",
)


def write_json(path, data):
    path.write_text(json.dumps(data), encoding="utf-8")


def write_provenance(directory, **overrides):
    manifest = {
        "family": BASE.family,
        "version": BASE.version,
        "checkpoint": BASE.checkpoint,
        "source": "generated locally for unittest",
        "revision": "fixture-v1",
        "license": "synthetic test fixture",
        "sha256": {name: hashlib.sha256((directory / name).read_bytes()).hexdigest() for name in ARTIFACTS},
    }
    manifest.update(overrides)
    write_json(directory / "provenance.json", manifest)


class Sam21ValidationTests(unittest.TestCase):
    def setUp(self):
        directory = self.enterContext(tempfile.TemporaryDirectory())
        self.directory = Path(directory)
        self.config = {
            "model_type": "sam2",
            "architectures": ["Sam2Model"],
            "vision_config": {"backbone_config": {}},
            "prompt_encoder_config": {"image_size": 64},
            "mask_decoder_config": {},
            **dict.fromkeys(VERSION_FLAGS, True),
        }
        self.processor = {"image_processor_type": "Sam2ImageProcessorFast", "size": {"height": 64, "width": 64}}
        write_json(self.directory / "config.json", self.config)
        write_json(self.directory / "preprocessor_config.json", self.processor)
        (self.directory / "model.safetensors").write_bytes(b"placeholder for preflight rejection")
        write_provenance(self.directory)

    def rejected(self, message, selection=SELECTION, directory=None):
        with self.assertRaisesRegex(ModelUnavailableError, message):
            Sam21LocalAdapter(selection, self.directory if directory is None else directory)

    def test_rejects_other_selection_and_lora(self):
        self.rejected("family", ModelSelection(replace(BASE, family="SAM")))
        self.rejected("version", ModelSelection(replace(BASE, version="2")))
        self.rejected("LoRA", ModelSelection(BASE, LoRA("adapter", BASE)))
        self.rejected("checkpoint", ModelSelection(replace(BASE, checkpoint="another-checkpoint")))

    def test_rejects_hub_identifier_and_unavailable_directory(self):
        self.rejected("absolute", directory="facebook/sam2.1-hiera-tiny")
        for path in (self.directory / "missing", self.directory / "config.json"):
            with self.subTest(name=path.name), patch.object(Path, "resolve", autospec=True) as resolve:
                self.rejected("directory", directory=path)
                resolve.assert_not_called()

    def test_os_errors_during_bundle_validation_hide_local_paths(self):
        for method in ("is_dir", "resolve", "iterdir"):
            error = PermissionError(13, "synthetic OS detail", str(self.directory))
            with self.subTest(method=method), patch.object(Path, method, side_effect=error):
                with self.assertRaisesRegex(ModelUnavailableError, "local directory") as raised:
                    Sam21LocalAdapter(SELECTION, self.directory)
                self.assertNotIn(str(self.directory), str(raised.exception))
                self.assertIsNone(raised.exception.__context__)

    def test_rejects_directory_that_resolves_to_another_path(self):
        with patch.object(Path, "resolve", return_value=self.directory.parent):
            self.rejected("without symlinks")

    def test_rejects_missing_provenance_and_artifacts(self):
        (self.directory / "provenance.json").unlink()
        self.rejected("provenance.json")
        write_provenance(self.directory)
        (self.directory / "model.safetensors").unlink()
        self.rejected("model.safetensors")

    def test_rejects_missing_provenance_fields_and_hash_mismatches(self):
        for field in ("source", "revision", "license"):
            with self.subTest(field=field):
                write_provenance(self.directory, **{field: " "})
                self.rejected(field)
        write_provenance(self.directory, version="2")
        self.rejected("version")
        write_provenance(self.directory)
        (self.directory / "model.safetensors").write_bytes(b"changed")
        self.rejected("SHA-256")

    def test_rejects_alternate_weights_custom_code_and_symlinks(self):
        for name in ("adapter_config.json", "pytorch_model.bin", "model.safetensors.index.json", "modeling_custom.py"):
            with self.subTest(name=name):
                extra = self.directory / name
                extra.touch()
                self.rejected(name)
                extra.unlink()
        with self.subTest(symlink=True):
            weights = self.directory / "model.safetensors"
            weights.unlink()
            try:
                weights.symlink_to(self.directory / "config.json")
            except OSError as exc:
                if sys.platform != "win32" or getattr(exc, "winerror", None) != 1314:
                    raise
                self.skipTest("Windows symlink creation requires Developer Mode or permission")
            self.rejected("model.safetensors")

    def test_rejects_incompatible_config(self):
        for changes, message in (
            ({"model_type": "sam"}, "Sam2Model"),
            ({"architectures": ["Sam2VideoModel"]}, "Sam2Model"),
            ({"auto_map": {"AutoModel": "custom.CustomModel"}}, "auto_map"),
            ({"vision_config": {"backbone_config": {"model_type": "other"}}}, "Hiera"),
            ({VERSION_FLAGS[0]: False}, "SAM 2.1"),
            ({VERSION_FLAGS[1]: "true"}, "SAM 2.1"),
        ):
            with self.subTest(changes=changes):
                write_json(self.directory / "config.json", self.config | changes)
                write_provenance(self.directory)
                self.rejected(message)
        write_json(self.directory / "config.json", self.config)
        write_json(self.directory / "preprocessor_config.json", self.processor | {"size": {"height": 64, "width": 32}})
        write_provenance(self.directory)
        self.rejected("size")


OPTIONAL_PACKAGES = ("torch", "torchvision", "transformers", "PIL", "safetensors", "numpy")
MISSING_PACKAGES = [name for name in OPTIONAL_PACKAGES if find_spec(name) is None]


@unittest.skipIf(MISSING_PACKAGES, "optional dependencies missing: " + ", ".join(MISSING_PACKAGES))
class Sam21IntegrationTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import torch
        from transformers import Sam2Config, Sam2ImageProcessorFast, Sam2Model

        cls.torch = torch
        cls.directory = Path(cls.enterClassContext(tempfile.TemporaryDirectory()))
        config = Sam2Config(
            return_dict=False,
            vision_config={
                "backbone_config": {
                    "image_size": [64, 64],
                    "hidden_size": 8,
                    "embed_dim_per_stage": [8, 16, 32, 64],
                    "blocks_per_stage": [1, 1, 1, 1],
                    "num_attention_heads_per_stage": [1, 1, 2, 4],
                    "window_size_per_stage": [4, 4, 4, 2],
                    "window_positional_embedding_background_size": [4, 4],
                    "global_attention_blocks": [],
                },
                "backbone_channel_list": [64, 32, 16, 8],
                "backbone_feature_sizes": [[16, 16], [8, 8], [4, 4]],
                "fpn_hidden_size": 32,
            },
            prompt_encoder_config={"hidden_size": 32, "image_size": 64},
            mask_decoder_config={
                "hidden_size": 32, "mlp_dim": 64, "num_attention_heads": 4,
                "num_hidden_layers": 1, "iou_head_hidden_dim": 32,
            },
            **dict.fromkeys(VERSION_FLAGS, True),
        )
        with torch.random.fork_rng(devices=[]):
            torch.manual_seed(24)
            Sam2Model(config).save_pretrained(cls.directory, safe_serialization=True)
        Sam2ImageProcessorFast(size={"height": 64, "width": 64}).save_pretrained(cls.directory)
        write_provenance(cls.directory)
        cls.adapter = Sam21LocalAdapter(SELECTION, cls.directory)
        cls.request = Request(
            Revision("synthetic-image", 0, 1),
            GrayImage(16, 8, bytes(range(128))),
            (Point(1, 2, PointLabel.POSITIVE), Point(15, 7, PointLabel.NEGATIVE)),
            Box(3, 1, 16, 8),
        )

    def suggest(self, request):
        return suggest_masks(request, model=SELECTION, adapter=self.adapter, current_revision=lambda: request.revision)

    def test_real_cpu_forward_for_points_box_and_combined(self):
        model = self.adapter._model
        self.assertEqual(type(model).__name__, "Sam2Model")
        self.assertEqual(model.device.type, "cpu")
        self.assertFalse(model.training)
        self.assertIs(model.config.return_dict, False)
        for request in (replace(self.request, box=None), replace(self.request, points=()), self.request):
            with self.subTest(points=bool(request.points), box=bool(request.box)):
                captured = {}
                embedded_coords = []

                def capture_inputs(module, args, kwargs):
                    captured.update({name: value.clone() for name, value in kwargs.items() if self.torch.is_tensor(value)})

                def capture_output(module, args, output):
                    captured["output"] = output

                def capture_embedding_coords(module, args):
                    embedded_coords.append(args[0].tolist())

                with (
                    model.register_forward_pre_hook(capture_inputs, with_kwargs=True),
                    model.register_forward_hook(capture_output),
                    model.prompt_encoder.shared_embedding.register_forward_pre_hook(capture_embedding_coords),
                ):
                    result = self.suggest(request)

                self.assertEqual(result.model, SELECTION)
                self.assertEqual(result.revision, request.revision)
                self.assertEqual(len(result.masks), 3)
                self.assertEqual("input_points" in captured, bool(request.points))
                self.assertEqual("input_labels" in captured, bool(request.points))
                self.assertEqual("input_boxes" in captured, bool(request.box))
                if request.points:
                    self.assertEqual(captured["input_points"].tolist(), [[[[5.5, 19.5], [61.5, 59.5]]]])
                    self.assertEqual(captured["input_labels"].tolist(), [[[1, 0]]])
                    self.assertEqual(embedded_coords[0][0][0][:2], [[6.0, 20.0], [62.0, 60.0]])
                if request.box:
                    self.assertEqual(captured["input_boxes"].tolist(), [[[11.5, 7.5, 63.5, 63.5]]])
                    self.assertEqual(embedded_coords[-1][0][0][:2], [[12.0, 8.0], [64.0, 64.0]])
                pixels = captured["pixel_values"]
                self.assertEqual(tuple(pixels.shape), (1, 3, 64, 64))
                for channel, (mean, std) in enumerate(zip((0.485, 0.456, 0.406), (0.229, 0.224, 0.225))):
                    self.assertAlmostEqual(pixels[0, channel, 0, 0].item(), -mean / std, places=5)
                    self.assertAlmostEqual(pixels[0, channel, -1, -1].item(), (127 / 255 - mean) / std, places=5)

                output = captured["output"]
                masks = self.torch.nn.functional.interpolate(
                    output.pred_masks[0], size=(8, 16), mode="bilinear", align_corners=False
                )[0] > 0
                order = sorted(range(3), key=lambda i: -output.iou_scores[0, 0, i].item())
                self.assertEqual(result.masks, tuple(tuple(map(tuple, masks[i].tolist())) for i in order))

    def test_explicit_cpu_and_invalid_device(self):
        adapter = Sam21LocalAdapter(SELECTION, self.directory, device="cpu")
        self.assertEqual(adapter._model.device.type, "cpu")
        self.assertEqual(adapter._model.dtype, self.torch.float32)
        with self.assertRaisesRegex(ModelUnavailableError, "cpu.*cuda"):
            Sam21LocalAdapter(SELECTION, self.directory, device="cuda:0")

    def test_cuda_unavailable_and_transfer_oom(self):
        from transformers import Sam2Model

        with patch.object(self.torch.cuda, "is_available", return_value=False):
            with self.assertRaisesRegex(ModelUnavailableError, "CUDA is unavailable"):
                Sam21LocalAdapter(SELECTION, self.directory, device="cuda")

        with (
            patch.object(self.torch.cuda, "is_available", return_value=True),
            patch.object(Sam2Model, "to", side_effect=self.torch.cuda.OutOfMemoryError("synthetic OOM")) as move,
        ):
            with self.assertRaisesRegex(ModelUnavailableError, "synthetic OOM") as error:
                Sam21LocalAdapter(SELECTION, self.directory, device="cuda")
            move.assert_called_once_with(device="cuda", dtype=self.torch.float32)
            self.assertIsNone(error.exception.__context__)

    def test_cuda_inference_oom_releases_model_without_cpu_retry(self):
        adapter = Sam21LocalAdapter(SELECTION, self.directory, device="cpu")
        adapter._device = "cuda"
        with patch.object(adapter, "_predict", side_effect=self.torch.cuda.OutOfMemoryError("synthetic OOM")) as run:
            with self.assertRaisesRegex(ModelUnavailableError, "synthetic OOM") as error:
                adapter.predict(self.request)
            self.assertIsNone(error.exception.__context__)
            self.assertIsNone(adapter._model)
            with self.assertRaises(ModelUnavailableError):
                adapter.predict(self.request)
            run.assert_called_once_with(self.request)

    def test_cuda_position_embeddings_are_not_held_by_the_shared_cache(self):
        from transformers import Sam2Model

        torch = self.torch
        with (
            patch.object(torch.cuda, "is_available", return_value=True),
            patch.object(Sam2Model, "to", autospec=True, side_effect=lambda model, **options: model),
        ):
            adapter = Sam21LocalAdapter(SELECTION, self.directory, device="cuda")
        position_encoding = adapter._model.vision_encoder.neck.position_encoding
        args = (torch.Size((1, 32, 4, 4)), torch.device("cpu"), torch.float32)
        first, second = position_encoding(*args), position_encoding(*args)
        torch.testing.assert_close(first, second)
        self.assertTrue(first is not second, "position embeddings must not use the shared cache")

    def test_ranked_independent_masks_keep_holes_overlap_and_ties(self):
        torch = self.torch
        from transformers.models.sam2.modeling_sam2 import Sam2ImageSegmentationOutput

        logits = torch.full((1, 1, 3, 8, 16), -1.0)
        logits[0, 0, 0, 1:7, 1:7] = 1
        logits[0, 0, 0, 3:5, 3:5] = 0
        logits[0, 0, 1, 2:6, 2:6] = 1
        # Candidate 2 is empty and ties with candidate 0.
        output = Sam2ImageSegmentationOutput(pred_masks=logits, iou_scores=torch.tensor([[[-0.125, 1.5, -0.125]]]))
        with patch.object(self.adapter._model, "forward", return_value=output) as forward:
            masks, scores = self.adapter.predict_with_scores(self.request)
            forward.assert_called_once()
            self.assertEqual(scores, (1.5, -0.125, -0.125))
            forward.reset_mock()
            self.assertEqual(self.suggest(self.request).masks, masks)
            forward.assert_called_once()
            self.assertEqual([sum(map(sum, mask)) for mask in masks], [16, 32, 0])
            self.assertTrue(masks[0][2][2] and masks[1][2][2])
            self.assertTrue(masks[0][3][3])
            self.assertFalse(masks[1][3][3])
            output.iou_scores[0, 0, 0] = float("nan")
            with self.assertRaisesRegex(ModelUnavailableError, "non-finite"):
                self.suggest(self.request)

    def test_single_pixel_box_and_center_point_on_tall_image(self):
        torch = self.torch
        for x, y, expected_box in ((0, 0, [-0.5, -0.5, 15.5, 5.9]), (3, 9, [47.5, 57.1, 63.5, 63.5])):
            with self.subTest(x=x, y=y):
                request = replace(
                    self.request,
                    image=GrayImage(4, 10, bytes(40)),
                    points=(Point(x, y, PointLabel.POSITIVE),),
                    box=Box(x, y, x + 1, y + 1),
                )
                prompts = {}

                def capture_prompts(module, args, kwargs):
                    prompts["point"] = kwargs["input_points"][0, 0, 0].clone()
                    prompts["box"] = kwargs["input_boxes"][0, 0].clone()

                with self.adapter._model.register_forward_pre_hook(capture_prompts, with_kwargs=True):
                    masks = self.suggest(request).masks
                box = prompts["box"]
                torch.testing.assert_close(box, torch.tensor(expected_box))
                torch.testing.assert_close(box[2:] - box[:2], torch.tensor([16.0, 6.4]))
                torch.testing.assert_close(prompts["point"], (box[:2] + box[2:]) / 2)
                self.assertEqual([(len(mask), len(mask[0])) for mask in masks], [(10, 4)] * 3)

    def test_version_markers_and_incomplete_safetensors(self):
        from safetensors.torch import load_file, save_file

        directory = Path(self.enterContext(tempfile.TemporaryDirectory()))
        config = json.loads((self.directory / "config.json").read_text(encoding="utf-8"))
        for flag in VERSION_FLAGS:
            del config[flag]
        write_json(directory / "config.json", config)
        (directory / "preprocessor_config.json").write_bytes(
            (self.directory / "preprocessor_config.json").read_bytes()
        )
        weights = load_file(self.directory / "model.safetensors")
        weight_path = directory / "model.safetensors"

        def save_weights():
            save_file(weights, weight_path, metadata={"format": "pt"})
            write_provenance(directory)

        save_weights()
        with self.assertRaisesRegex(ModelUnavailableError, "version markers"):
            Sam21LocalAdapter(SELECTION, directory)

        weights["occlusion_spatial_embedding_parameter"] = self.torch.zeros(1, 8)
        save_weights()
        with self.assertRaisesRegex(ModelUnavailableError, "version markers"):
            Sam21LocalAdapter(SELECTION, directory)

        for suffix, shape in (("weight", (8, 32)), ("bias", (8,))):
            weights[f"temporal_positional_encoding_projection_layer.{suffix}"] = self.torch.zeros(shape)
        save_weights()
        self.assertEqual(Sam21LocalAdapter(SELECTION, directory).model, SELECTION)

        weights["memory_attention.lora_A.weight"] = self.torch.zeros(2, 2)
        save_weights()
        with self.assertRaisesRegex(ModelUnavailableError, "LoRA tensors"):
            Sam21LocalAdapter(SELECTION, directory)
        del weights["memory_attention.lora_A.weight"]
        del weights["no_memory_embedding"]
        save_weights()
        with (
            self.assertLogs("transformers", level="WARNING"),
            self.assertRaisesRegex(ModelUnavailableError, "missing_keys"),
        ):
            Sam21LocalAdapter(SELECTION, directory)


if __name__ == "__main__":
    unittest.main()
