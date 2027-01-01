from concurrent.futures import ThreadPoolExecutor
from io import BytesIO, StringIO
import json
import subprocess
import unittest
from unittest.mock import patch

from PIL import Image

from api.__main__ import configured_adapters, parse_local_args
from core.inference import ModelIdentity, ModelSelection
from core.mask_wire import decode_mask
from test_preview import ROOT, Server, encoded


REQUEST_ID = "12345678-1234-4234-8234-123456789abc"
HEADER = "X-MicroSeg-Prompt"
PATH = "/api/images/suggest"
MASKS = (((1, 0, 1), (0, 0, 0)), ((1, 1, 0), (0, 0, 1)))


def prompt(**overrides):
    return json.dumps({
        "model": "sam", "requestId": REQUEST_ID, "points": [[2, 1, 1], [0, 0, 0]],
        "box": [0, 0, 3, 2], **overrides,
    })


class SuggestTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        code = """
from api import __main__ as launcher
from core.inference import Box, Point, PointLabel
from test_suggest import MASKS

class SyntheticAdapter:
    def predict(self, request):
        if request.image.pixels == bytes([0, 51, 102, 153, 204, 255]):
            assert request.points == (Point(2, 1, PointLabel.POSITIVE), Point(0, 0, PointLabel.NEGATIVE))
            assert request.box == Box(0, 0, 3, 2)
        elif request.image.pixels == bytes([42]) * 6:
            pass
        elif request.image.pixels == bytes([70]) * 6:
            print("busy", flush=True)
            input()
        elif request.image.pixels == bytes([71]) * 6:
            raise RuntimeError("synthetic internal detail")
        elif request.image.pixels == bytes([72]) * 6:
            return MASKS * 2
        else:
            raise RuntimeError("unexpected grayscale")
        return MASKS

class ScoredSyntheticAdapter(SyntheticAdapter):
    def predict(self, request):
        raise AssertionError("legacy predict called for a scored adapter")

    def predict_with_scores(self, request):
        scores_by_value = {
            73: (0.5,),
            74: (0.5, float("nan")),
            75: (0.5, True),
            76: (0.75, 0.25),
        }
        value = request.image.pixels[0]
        if value in scores_by_value:
            return MASKS, scores_by_value[value]
        return super().predict(request), (1.25, -0.5)

launcher.configured_adapters = lambda argv=None: {"sam": SyntheticAdapter(), "sam2.1": ScoredSyntheticAdapter()}
launcher.main()
"""
        cls.server = Server(
            ROOT, command=["-c", "import sys; sys.path.insert(0, 'api/tests');\n" + code],
            stdin=subprocess.PIPE,
        )
        cls.addClassCleanup(cls.server.close)

    def send(self, header=None, body=None, path=PATH, chunked=False, **overrides):
        return self.server.preview(
            encoded("PNG") if body is None else body, path=path, chunked=chunked,
            **{HEADER: header, **overrides},
        )

    def assert_status(self, expected, response):
        status, headers, body = response
        self.assertEqual(status, expected, body[:250])
        self.assertNotIn("location", {name.lower() for name in headers})
        return json.loads(body)

    def test_original_image_grayscale_and_independent_masks(self):
        image = Image.new("I;16", (3, 2))
        image.putdata([1000, 1051, 1102, 1153, 1204, 1255])
        data = BytesIO()
        image.save(data, "PNG")
        for model in ("sam", "sam2.1"):
            response = self.send(prompt(model=model), data.getvalue())
            result = self.assert_status(200, response)
            self.assertEqual(response[1]["cache-control"], "no-store")
            expected_keys = {"model", "requestId", "masks"}
            if model == "sam2.1":
                expected_keys.add("predictedIous")
                self.assertEqual(result["predictedIous"], [1.25, -0.5])
            self.assertEqual(set(result), expected_keys)
            self.assertEqual((result["model"], result["requestId"]), (model, REQUEST_ID))
            self.assertEqual(tuple(decode_mask(wire, 3, 2) for wire in result["masks"]), MASKS)
        self.assert_status(200, self.send(prompt(points=[])))
        self.assert_status(200, self.send(prompt(box=None)))

    def test_invalid_prompts(self):
        cases = [
            None, "{", "é", prompt()[:-1] + " " * 4096 + "}", "null", prompt()[:-1] + ',"model":"sam"}',
            prompt(model="other"), prompt(model=[]), prompt(requestId="123"),
            prompt(points=[], box=None), prompt(points=[[0, 0, 1]] * 65),
            prompt(points=[[True, 0, 1]]), prompt(points=[[0, 0, 1.0]]),
            prompt(points=[[3, 0, 0]]), prompt(points=[[0, 2, 1]]),
            prompt(points=[[0, 0, 2]]), prompt(points=None), prompt(box=[0, 0, 4, 2]),
            prompt(box=[0, 0, 0, 2]), prompt(box=[0, 0, 3, 2.0]), prompt(path="/synthetic"),
        ]
        for header in cases:
            with self.subTest(header=repr(header)[:100]):
                self.assert_status(422, self.send(header))
        self.assert_status(422, self.send(prompt(), **{"x-microseg-prompt": prompt()}))
        self.assert_status(200, self.send(prompt(points=[[0, 0, 1]] * 64)))

    def test_shared_upload_checks(self):
        for status, overrides in [
            (401, {"Authorization": None}), (403, {"Origin": "http://example.invalid"}),
            (403, {"Host": "example.invalid"}), (415, {"Content-Type": "text/plain"}),
            (422, {"Content-Disposition": "attachment; filename=synthetic.png"}),
            (422, {"path": PATH + "?image=synthetic.png"}), (404, {"path": PATH + "/"}),
            (415, {"body": b"https://example.invalid/synthetic.png"}),
            (422, {"body": b""}), (413, {"Content-Length": str(32 * 1024 * 1024 + 1)}),
            (413, {"body": encoded("PNG", size=(4001, 4000))}),
            (413, {"body": encoded("PNG", size=(16385, 1))}),
        ]:
            with self.subTest(status=status, overrides=list(overrides)):
                self.assert_status(status, self.send(prompt(), **overrides))
        self.assert_status(413, self.send(prompt(), iter([b"0" * (1024 * 1024)] * 33), chunked=True))

    def test_inference_errors_are_generic(self):
        for value in (71, 72):
            data = BytesIO()
            Image.new("L", (3, 2), value).save(data, "PNG")
            result = self.assert_status(503, self.send(prompt(), data.getvalue()))
            self.assertEqual(result, {"detail": "Model unavailable"})
        self.assert_status(200, self.send(prompt()))

    def test_invalid_scores_return_generic_error_and_valid_scores_are_request_local(self):
        for value in (73, 74, 75):
            with self.subTest(value=value):
                data = BytesIO()
                Image.new("L", (3, 2), value).save(data, "PNG")
                result = self.assert_status(503, self.send(prompt(model="sam2.1"), data.getvalue()))
                self.assertEqual(result, {"detail": "Model unavailable"})
        data = BytesIO()
        Image.new("L", (3, 2), 76).save(data, "PNG")
        result = self.assert_status(200, self.send(prompt(model="sam2.1"), data.getvalue()))
        self.assertEqual(result["predictedIous"], [0.75, 0.25])
        result = self.assert_status(200, self.send(prompt(model="sam2.1")))
        self.assertEqual(result["predictedIous"], [1.25, -0.5])

    def test_single_flight_across_models(self):
        data = BytesIO()
        Image.new("L", (3, 2), 70).save(data, "PNG")
        with ThreadPoolExecutor() as pool:
            first = pool.submit(self.send, prompt(), data.getvalue())
            try:
                line = self.server.read_stdout_line(timeout=5, expected="the busy marker")
                self.assertEqual(line.strip(), "busy")
                self.assert_status(429, self.send(prompt(model="sam2.1")))
            finally:
                self.server.process.stdin.write("\n")
                self.server.process.stdin.flush()
            self.assert_status(200, first.result())
        self.assert_status(200, self.send(prompt()))


class ModelConfigurationTests(unittest.TestCase):
    def test_default_launcher_has_no_model(self):
        server = Server(ROOT)
        self.addCleanup(server.close)
        response = server.preview(encoded("PNG"), PATH, **{HEADER: prompt()})
        self.assertEqual(response[0], 503, response[2])

    def test_operator_options_select_local_adapters_and_optional_lora(self):
        with (
            patch("core.sam_local.SamLocalAdapter") as sam,
            patch("core.sam2_local.Sam21LocalAdapter") as sam21,
        ):
            self.assertEqual(configured_adapters(parse_local_args([])), {})
            sam.assert_not_called()
            sam21.assert_not_called()
            models = configured_adapters(parse_local_args([
                "--sam", "/bundle/base", "revision-1", "base",
                "--sam-lora", "/bundle/lora", "lora",
                "--sam21", "/bundle/sam21", "tiny",
            ]))
            self.assertEqual(models, {"sam": sam.return_value, "sam2.1": sam21.return_value})
            selection = sam.call_args.args[0]
            self.assertEqual(selection.base, ModelIdentity("SAM", "revision-1", "base"))
            self.assertEqual(selection.lora.target, selection.base)
            self.assertEqual(selection.lora.checkpoint, "lora")
            self.assertEqual(sam.call_args.kwargs, {
                "base_dir": "/bundle/base", "adapter_dir": "/bundle/lora", "device": "cpu",
            })
            sam21.assert_called_once_with(
                ModelSelection(ModelIdentity("SAM 2", "2.1", "tiny")), "/bundle/sam21", device="cpu",
            )

    def test_cuda_option_selects_both_models_and_rejects_unknown_device(self):
        with (
            patch("core.sam_local.SamLocalAdapter") as sam,
            patch("core.sam2_local.Sam21LocalAdapter") as sam21,
            patch("sys.stderr", new_callable=StringIO),
        ):
            models = configured_adapters(parse_local_args([
                "--device", "cuda", "--sam", "/bundle/base", "revision-1", "base",
                "--sam21", "/bundle/sam21", "tiny",
            ]))
            self.assertEqual(models, {"sam": sam.return_value, "sam2.1": sam21.return_value})
            self.assertEqual(sam.call_args.kwargs["device"], "cuda")
            self.assertEqual(sam21.call_args.kwargs["device"], "cuda")
            with self.assertRaises(SystemExit) as error:
                parse_local_args(["--device", "gpu"])
            self.assertEqual(error.exception.code, 2)

    def test_cuda_load_failures_keep_manual_preview(self):
        code = """
from api import __main__ as launcher
from core import sam_local, sam2_local
from core.inference import ModelUnavailableError

def unavailable(*args, device, **kwargs):
    assert device == "cuda"
    raise ModelUnavailableError("synthetic CUDA failure")

sam_local.SamLocalAdapter = sam2_local.Sam21LocalAdapter = unavailable
launcher.main()
"""
        server = Server(ROOT, command=[
            "-c", code, "--device", "cuda",
            "--sam", "/bundle/base", "revision-1", "base", "--sam21", "/bundle/sam21", "tiny",
        ])
        self.addCleanup(server.close)
        self.assertEqual(server.preview(encoded("PNG"))[0], 200)
        for model in ("sam", "sam2.1"):
            response = server.preview(encoded("PNG"), PATH, **{HEADER: prompt(model=model)})
            self.assertEqual(response[0], 503, response[2])

    def test_unavailable_bundle_leaves_other_model_enabled(self):
        from core.inference import ModelUnavailableError

        with (
            patch("core.sam_local.SamLocalAdapter", side_effect=ModelUnavailableError("private detail")) as sam,
            patch("core.sam2_local.Sam21LocalAdapter") as sam21,
            patch("sys.stderr", new_callable=StringIO) as stderr,
        ):
            models = configured_adapters(parse_local_args([
                "--sam", "/bundle/base", "revision-1", "base", "--sam21", "/bundle/sam21", "tiny",
            ]))
            sam.assert_called_once_with(
                ModelSelection(ModelIdentity("SAM", "revision-1", "base")),
                base_dir="/bundle/base", device="cpu",
            )
            self.assertEqual(models, {"sam2.1": sam21.return_value})
            self.assertEqual(stderr.getvalue(), "Local model unavailable: sam\n")
