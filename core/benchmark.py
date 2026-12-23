"""Offline benchmark of local adapters using the tiny synthetic test models."""

import argparse
from collections.abc import Callable
from contextlib import redirect_stderr, redirect_stdout
from dataclasses import asdict
from functools import partial
from inspect import signature
import json
from math import ceil
import os
from pathlib import Path
from statistics import median
import sys
from tempfile import TemporaryDirectory
from time import perf_counter_ns

from core.inference import Box, GrayImage, ModelSelection, Point, PointLabel, Request, Revision
from core.sam_local import SamLocalAdapter
from core.sam2_local import Sam21LocalAdapter


class BenchmarkError(RuntimeError):
    """An expected benchmark failure with a public error message."""


def particle_request() -> Request:
    width, height = 64, 48
    pixels = bytes(
        210 if (x - 22) ** 2 + (y - 23) ** 2 <= 9 ** 2
        or (x - 43) ** 2 + (y - 29) ** 2 <= 7 ** 2 else 25
        for y in range(height)
        for x in range(width)
    )
    return Request(
        Revision("synthetic", 0, 1),
        GrayImage(width, height, pixels),
        (Point(22, 23, PointLabel.POSITIVE), Point(43, 29, PointLabel.NEGATIVE)),
        Box(12, 13, 33, 34),
    )


def sam_fixture(directory, with_lora, torch):
    from transformers import SamConfig, SamModel
    from core.test_sam_local import BASE, BASE_FILES, ADAPTER_FILES, SOURCE, write_manifest

    # Match SamIntegrationTests.setUp and export_lora.
    config = SamConfig(
        vision_config={"image_size": 32, "patch_size": 8, "hidden_size": 32,
                       "output_channels": 32, "num_hidden_layers": 1, "num_attention_heads": 4,
                       "window_size": 4, "global_attn_indexes": [], "num_pos_feats": 16},
        prompt_encoder_config={"image_size": 32, "patch_size": 8, "hidden_size": 32},
        mask_decoder_config={"hidden_size": 32, "mlp_dim": 64, "num_hidden_layers": 1,
                             "num_attention_heads": 4, "iou_head_hidden_dim": 32},
    )
    base_dir = directory / "base"
    model = SamModel(config).eval()
    model.save_pretrained(base_dir, safe_serialization=True)
    base_hashes = write_manifest(base_dir, BASE_FILES, model=asdict(BASE))
    if not with_lora:
        return partial(SamLocalAdapter, ModelSelection(BASE), base_dir=base_dir)

    from peft import LoraConfig, get_peft_model
    from core.inference import LoRA

    model.name_or_path = SOURCE
    wrapped = get_peft_model(
        model, LoraConfig(r=2, lora_alpha=4, target_modules=["qkv", "q_proj"],
                          task_type="FEATURE_EXTRACTION"),
    ).eval()
    with torch.no_grad():
        for name, param in wrapped.named_parameters():
            if ".lora_A." in name or ".lora_B." in name:
                param.copy_(torch.linspace(-0.2, 0.3, param.numel()).reshape(param.shape))
    adapter_dir = directory / "lora"
    wrapped.save_pretrained(adapter_dir, safe_serialization=True, save_embedding_layers=False)
    selection = ModelSelection(BASE, LoRA("tiny-lora", BASE))
    write_manifest(adapter_dir, ADAPTER_FILES, checkpoint=selection.lora.checkpoint,
                   target=asdict(BASE), base_sha256=base_hashes)
    return partial(SamLocalAdapter, selection, base_dir=base_dir, adapter_dir=adapter_dir)


def sam2_fixture(directory):
    from transformers import Sam2Config, Sam2ImageProcessorFast, Sam2Model
    from core.test_sam2_local import SELECTION, VERSION_FLAGS, write_provenance

    # Match Sam21IntegrationTests.setUpClass without loading its CPU adapter.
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
        mask_decoder_config={"hidden_size": 32, "mlp_dim": 64, "num_attention_heads": 4,
                             "num_hidden_layers": 1, "iou_head_hidden_dim": 32},
        **dict.fromkeys(VERSION_FLAGS, True),
    )
    Sam2Model(config).save_pretrained(directory, safe_serialization=True)
    Sam2ImageProcessorFast(size={"height": 64, "width": 64}).save_pretrained(directory)
    write_provenance(directory)
    return partial(Sam21LocalAdapter, SELECTION, directory)


def timed(operation: Callable, synchronize: Callable):
    synchronize()
    start = perf_counter_ns()
    result = operation()
    synchronize()
    return result, (perf_counter_ns() - start) / 1_000_000


def warm_summary(samples):
    ordered = sorted(samples)
    return {"median": median(ordered), "p95": ordered[ceil(0.95 * len(ordered)) - 1]}


def compare_masks(cpu, cuda):
    if not cpu or len(cpu) != len(cuda):
        raise BenchmarkError("CPU and CUDA returned different or empty candidate sets")
    differences = []
    for rank, (cpu_mask, cuda_mask) in enumerate(zip(cpu, cuda, strict=True), start=1):
        if not cpu_mask or len(cpu_mask) != len(cuda_mask) or any(
            len(cpu_row) != len(cuda_row)
            for cpu_row, cuda_row in zip(cpu_mask, cuda_mask, strict=True)
        ):
            raise BenchmarkError("CPU and CUDA returned incompatible mask sizes")
        cpu_area = sum(map(sum, cpu_mask))
        cuda_area = sum(map(sum, cuda_mask))
        count = sum(
            a != b
            for cpu_row, cuda_row in zip(cpu_mask, cuda_mask, strict=True)
            for a, b in zip(cpu_row, cuda_row, strict=True)
        )
        pixels = sum(map(len, cpu_mask))
        if not pixels:
            raise BenchmarkError("CPU and CUDA returned empty masks")
        differences.append({
            "rank": rank,
            "disagreement_pixels": count,
            "disagreement_fraction": count / pixels,
            "cpu_area_px": cpu_area,
            "cuda_area_px": cuda_area,
            "area_delta_px": cuda_area - cpu_area,
        })
    return differences


def measure_device(load, request, device, repeats, torch):
    def synchronize():
        if device == "cuda":
            torch.cuda.synchronize()

    stage = "model loading"
    try:
        if device == "cuda":
            synchronize()
            torch.cuda.reset_peak_memory_stats()
            adapter, load_ms = timed(partial(load, device="cuda"), synchronize)
        else:
            adapter, load_ms = timed(load, synchronize)
        stage = "prediction"
        predict = partial(adapter.predict, request)
        first, first_ms = timed(predict, synchronize)
        warm = [timed(predict, synchronize)[1] for _ in range(repeats)]
        stage = "VRAM measurement"
        peak = None
        if device == "cuda":
            peak = {
                "allocated": torch.cuda.max_memory_allocated(),
                "reserved": torch.cuda.max_memory_reserved(),
            }
    except Exception as exc:
        raise BenchmarkError(f"{device} {stage} failed ({type(exc).__name__})") from exc
    return {
        "load_ms": load_ms, "first_ms": first_ms,
        "warm_ms": warm_summary(warm), "peak_vram_bytes": peak,
    }, first


def run(model, device, repeats):
    try:
        import torch
    except ImportError as exc:
        raise BenchmarkError("PyTorch is required for the benchmark") from exc

    if device == "cuda":
        if not torch.cuda.is_available():
            raise BenchmarkError("CUDA is unavailable in this PyTorch environment")
        constructor = Sam21LocalAdapter if model == "sam2.1" else SamLocalAdapter
        if "device" not in signature(constructor).parameters:
            raise BenchmarkError("This model adapter does not support the CUDA device keyword")

    request = particle_request()
    with TemporaryDirectory() as temp:
        try:
            with torch.random.fork_rng(devices=[]), torch.device("cpu"):
                torch.random.default_generator.manual_seed(24)
                directory = Path(temp).resolve()
                if model == "sam2.1":
                    load = sam2_fixture(directory)
                else:
                    load = sam_fixture(directory, model == "sam-lora", torch)
        except Exception as exc:
            raise BenchmarkError(f"synthetic model setup failed ({type(exc).__name__})") from exc

        cpu_timing, cpu_masks = measure_device(load, request, "cpu", repeats, torch)
        timings = {"cpu": cpu_timing}
        comparison = None
        if device == "cuda":
            timings["cuda"], cuda_masks = measure_device(load, request, "cuda", repeats, torch)
            comparison = compare_masks(cpu_masks, cuda_masks)

    return {
        "model": model,
        "repeats": repeats,
        "input": {"width": request.image.width, "height": request.image.height},
        "device_order": list(timings),
        "startup_timing": "order_dependent",
        "devices": timings,
        "comparison": comparison,
    }


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--model", required=True, choices=("sam", "sam-lora", "sam2.1"))
    parser.add_argument("--device", required=True, choices=("cpu", "cuda"))
    parser.add_argument("--repeats", type=int, default=10, help="warm calls (1–100, default: 10)")
    args = parser.parse_args(argv)
    if not 1 <= args.repeats <= 100:
        parser.error("--repeats must be between 1 and 100")

    os.environ["HF_HUB_OFFLINE"] = "1"
    try:
        # Dependency diagnostics can contain local paths. Emit only our own diagnostics.
        with open(os.devnull, "w") as quiet, redirect_stdout(quiet), redirect_stderr(quiet):
            report = run(args.model, args.device, args.repeats)
    except BenchmarkError as exc:
        print(f"benchmark: {exc}", file=sys.stderr)
        return 1
    except OSError as exc:
        print(f"benchmark: I/O failed ({type(exc).__name__})", file=sys.stderr)
        return 1
    print(json.dumps(report, allow_nan=False))
    return 0


if __name__ == "__main__":
    sys.exit(main())
