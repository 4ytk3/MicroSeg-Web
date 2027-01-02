"""Synthetic SAM worker tests. No model, CUDA, database or network required."""

from contextlib import nullcontext
from io import BytesIO
import unittest
from unittest.mock import Mock, patch
from uuid import uuid4

from api.lab import sam_worker
from core.mask_wire import decode_mask


PROMPT = {"model": "sam", "points": [[3, 2, 1]], "box": None}
MASK = ((0, 1, 1, 1, 0, 0, 1), (0, 1, 0, 1, 0, 0, 0),
        (0, 1, 1, 1, 0, 0, 0), (0, 0, 0, 0, 0, 1, 0))


class WorkerTests(unittest.TestCase):
    def test_empty_queue_does_not_load_model(self):
        worker = Mock()
        worker.run_one_identified.return_value = False
        load = Mock()
        self.assertFalse(sam_worker.run_one(worker, load))
        load.assert_not_called()

    def test_no_cli_or_implicit_dsn(self):
        with patch.dict("os.environ", {}, clear=True):
            for args in ([], ["--dsn", "ignored"]):
                with self.assertRaises(SystemExit) as error:
                    sam_worker.main(args)
                self.assertNotIn("ignored", str(error.exception))

    def test_no_cuda_does_not_try_cpu(self):
        torch = Mock()
        torch.cuda.is_available.return_value = False
        with patch.dict("sys.modules", torch=torch), patch.object(sam_worker, "configured_adapters") as configure:
            with self.assertRaises(RuntimeError):
                with sam_worker.cuda_sam(("dir", "v", "base")):
                    self.fail("unexpected adapter")
            configure.assert_not_called()

    def test_cuda_only_synchronizes_even_on_failure_and_never_retries(self):
        torch = Mock()
        torch.cuda.is_available.return_value = True
        selection = ("dir", "v", "base")
        with patch.dict("sys.modules", torch=torch), patch.object(sam_worker, "configured_adapters") as configure:
            configure.return_value = {"sam": object()}
            with self.assertRaises(MemoryError):
                with sam_worker.cuda_sam(selection):
                    raise MemoryError()
            configure.assert_called_once()
            args, = configure.call_args.args
            self.assertEqual((args.device, args.sam), ("cuda", selection))
            torch.cuda.synchronize.assert_called_once()
            configure.return_value = {}
            with self.assertRaises(KeyError):
                with sam_worker.cuda_sam(selection):
                    self.fail("unexpected fallback")
            torch.cuda.synchronize.side_effect = RuntimeError()
            with self.assertRaises(SystemExit):
                with sam_worker.cuda_sam(selection):
                    self.fail("uncertain device state")

    def test_encoded_exif_grid_and_wire(self):
        from PIL import Image
        for fmt in ("PNG", "JPEG"):
            for orientation in (2, 6, 8):
                source = Image.frombytes("L", (7, 4), bytes(range(0, 224, 8)))
                exif = Image.Exif()
                exif[274] = orientation
                data = BytesIO()
                source.save(data, fmt, exif=exif)
                expected = Image.open(BytesIO(data.getvalue())).tobytes()
                adapter = Mock()
                adapter.predict_with_scores.return_value = ([MASK], [0.73])
                progress = []
                job_id = uuid4()
                result = sam_worker.infer(job_id, data.getvalue(), PROMPT,
                                          lambda n: progress.append(n) or True, lambda: nullcontext(adapter))
                request, = adapter.predict_with_scores.call_args.args
                self.assertEqual(request.image.pixels, expected)
                self.assertEqual((request.image.width, request.image.height), (7, 4))
                self.assertEqual((request.points[0].x, request.points[0].y, request.points[0].label.value), (3, 2, 1))
                self.assertEqual(result["requestId"], str(job_id))
                self.assertEqual(result["predictedIous"], [0.73])
                self.assertEqual(decode_mask(result["masks"][0], 7, 4), MASK)
                self.assertEqual(progress, sorted(set(progress)))
                self.assertGreaterEqual(len(progress), 3)

    def test_cancellation_and_bad_candidates(self):
        from PIL import Image
        from fastapi import HTTPException
        data = BytesIO()
        Image.new("L", (7, 4)).save(data, "PNG")
        adapter = Mock()
        load = Mock(return_value=nullcontext(adapter))

        def run(progress=lambda _: True, prompt=PROMPT):
            return sam_worker.infer(uuid4(), data.getvalue(), prompt, progress, load)

        with self.assertRaises(RuntimeError):
            run(lambda _: False)
        with self.assertRaises(ValueError):
            run(prompt=dict(PROMPT, model="sam2.1"))
        load.assert_not_called()
        with self.assertRaises(RuntimeError):
            run(lambda n: n < 50)
        adapter.predict_with_scores.assert_not_called()
        for masks, scores in (([MASK] * 4, [1] * 4), ([MASK], [float("nan")]), ([MASK[:-1]], [1])):
            adapter.predict_with_scores.return_value = (masks, scores)
            with self.assertRaises(HTTPException):
                run()
