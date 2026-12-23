import json
import os
import subprocess
import sys
import unittest
from contextlib import redirect_stderr, redirect_stdout
from importlib.util import find_spec
from io import StringIO
from types import SimpleNamespace
from unittest.mock import MagicMock, Mock, call, patch

from core import benchmark


class BenchmarkTests(unittest.TestCase):
    def test_mask_comparison_keeps_candidate_rank_and_signed_area(self):
        cpu = (((1, 0, 1),), ((0, 0, 0),))
        cuda = (((0, 1, 1),), ((1, 0, 1),))
        self.assertEqual(
            benchmark.compare_masks(cpu, cuda),
            [
                {"rank": 1, "disagreement_pixels": 2, "disagreement_fraction": 2 / 3,
                 "cpu_area_px": 2, "cuda_area_px": 2, "area_delta_px": 0},
                {"rank": 2, "disagreement_pixels": 2, "disagreement_fraction": 2 / 3,
                 "cpu_area_px": 0, "cuda_area_px": 2, "area_delta_px": 2},
            ],
        )
        with self.assertRaises(benchmark.BenchmarkError):
            benchmark.compare_masks(cpu, cuda[:1])
        with self.assertRaises(benchmark.BenchmarkError):
            benchmark.compare_masks(cpu, (((0,),), ((0,),)))

    def test_nearest_rank_p95(self):
        self.assertEqual(benchmark.warm_summary(list(range(1, 21))), {"median": 10.5, "p95": 19})
        self.assertEqual(benchmark.warm_summary([3]), {"median": 3, "p95": 3})

    def test_repeat_bounds(self):
        for repeats in ("0", "-1", "101"):
            with self.subTest(repeats=repeats):
                with redirect_stderr(StringIO()), self.assertRaises(SystemExit) as error:
                    benchmark.main(["--model", "sam", "--device", "cpu", "--repeats", repeats])
                self.assertEqual(error.exception.code, 2)

    def test_cuda_timing_synchronizes_load_and_every_prediction(self):
        operations = Mock()
        operations.load.return_value = SimpleNamespace(predict=operations.predict)
        operations.cuda.max_memory_allocated.return_value = 10
        operations.cuda.max_memory_reserved.return_value = 20
        request = benchmark.particle_request()

        timing, _ = benchmark.measure_device(operations.load, request, "cuda", 1, operations)
        self.assertEqual(timing["peak_vram_bytes"], {"allocated": 10, "reserved": 20})
        self.assertEqual(operations.mock_calls, [
            call.cuda.synchronize(), call.cuda.reset_peak_memory_stats(),
            call.cuda.synchronize(), call.load(device="cuda"), call.cuda.synchronize(),
            call.cuda.synchronize(), call.predict(request), call.cuda.synchronize(),
            call.cuda.synchronize(), call.predict(request), call.cuda.synchronize(),
            call.cuda.max_memory_allocated(), call.cuda.max_memory_reserved(),
        ])

        operations.reset_mock()
        benchmark.measure_device(operations.load, request, "cpu", 1, operations)
        self.assertEqual(operations.mock_calls, [call.load(), call.predict(request), call.predict(request)])

    def test_cuda_preflight_fails_before_fixture_setup(self):
        torch = SimpleNamespace(cuda=Mock())

        def cpu_only_adapter(selection, *, base_dir):
            self.fail("CUDA preflight must run before model loading")

        with patch.dict(sys.modules, {"torch": torch}), patch.object(
            benchmark, "SamLocalAdapter", cpu_only_adapter,
        ):
            for available, error in ((False, "CUDA is unavailable"), (True, "CUDA device keyword")):
                torch.cuda.is_available.return_value = available
                with self.subTest(available=available), self.assertRaisesRegex(
                    benchmark.BenchmarkError, error,
                ):
                    benchmark.run("sam", "cuda", 1)

    def test_workspace_io_errors_are_reported_without_paths(self):
        for phase in ("creation", "cleanup"):
            private_path = "private/workspace"
            error = PermissionError(13, "denied", private_path)
            with (
                self.subTest(phase=phase),
                patch.dict(sys.modules, {"torch": MagicMock()}),
                patch.object(benchmark, "TemporaryDirectory") as directory,
                patch.object(benchmark, "sam_fixture"),
                patch.object(benchmark, "measure_device", return_value=({}, ())),
                redirect_stdout(StringIO()) as stdout,
                redirect_stderr(StringIO()) as stderr,
            ):
                if phase == "creation":
                    directory.side_effect = error
                else:
                    directory.return_value.__enter__.return_value = private_path
                    directory.return_value.__exit__.side_effect = error
                self.assertEqual(benchmark.main(["--model", "sam", "--device", "cpu"]), 1)
                self.assertEqual(stdout.getvalue(), "")
                self.assertEqual(stderr.getvalue(), "benchmark: I/O failed (PermissionError)\n")
                if phase == "cleanup":
                    directory.return_value.__exit__.assert_called_once_with(None, None, None)

    @unittest.skipUnless(
        all(find_spec(name) is not None for name in
            ("torch", "transformers", "safetensors", "PIL", "peft", "torchvision")),
        "optional model dependencies are required",
    )
    def test_cpu_cli_each_model(self):
        for model in ("sam", "sam-lora", "sam2.1"):
            with self.subTest(model=model):
                result = subprocess.run(
                    [sys.executable, "-B", "-m", "core.benchmark", "--model", model,
                     "--device", "cpu", "--repeats", "10"],
                    env={**os.environ, "HF_HUB_OFFLINE": "1", "OMP_NUM_THREADS": "2"},
                    capture_output=True, text=True, timeout=60,
                )
                self.assertEqual(result.returncode, 0, result.stderr)
                report = json.loads(result.stdout)
                self.assertEqual(report["model"], model)
                self.assertEqual(report["repeats"], 10)
                self.assertEqual(report["input"], {"width": 64, "height": 48})
                self.assertEqual(set(report["devices"]), {"cpu"})
                self.assertEqual(report["device_order"], ["cpu"])
                self.assertEqual(report["startup_timing"], "order_dependent")
                self.assertIsNone(report["comparison"])
                timing = report["devices"]["cpu"]
                self.assertIsNone(timing["peak_vram_bytes"])
                self.assertGreater(timing["load_ms"], 0)
                self.assertGreater(timing["first_ms"], 0)
                self.assertGreater(timing["warm_ms"]["median"], 0)
                self.assertGreaterEqual(timing["warm_ms"]["p95"], timing["warm_ms"]["median"])
                self.assertNotIn("/", result.stdout)
                self.assertEqual(result.stderr, "")


if __name__ == "__main__":
    unittest.main()
