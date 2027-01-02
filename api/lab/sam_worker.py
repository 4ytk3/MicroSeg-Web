"""Explicit one-job Lab SAM worker. Importing this module never opens a device."""

from argparse import Namespace
from contextlib import contextmanager
from io import BytesIO
import json
import os
import sys

from api.__main__ import configured_adapters


@contextmanager
def cuda_sam(selection):
    # Model allocation and the final synchronization both belong to the claim.
    import torch

    if not torch.cuda.is_available():
        raise RuntimeError("CUDA unavailable")
    try:
        args = Namespace(sam=selection, sam_lora=None, sam21=None, device="cuda")
        yield configured_adapters(args)["sam"]
    finally:
        try:
            torch.cuda.synchronize()
        except Exception:
            # Do not clear a durable claim while device completion is uncertain.
            raise SystemExit("CUDA synchronization failed. Check the device before reconciliation.") from None


def infer(job_id, image, prompt, progress, load):
    from api.preview import decode_preview
    from api.suggestions import parse_prompt, predict

    def report(percent):
        if not progress(percent):
            raise RuntimeError("Job stopped")

    if prompt["model"] != "sam":
        raise ValueError("Unsupported model")
    request = parse_prompt([json.dumps({**prompt, "requestId": str(job_id)}, separators=(",", ":"))])
    report(5)
    # Lab displays the PNG/JPEG encoded grid. decode_preview does not transpose EXIF.
    with BytesIO(image) as data:
        preview, _ = decode_preview(data)
    with preview:
        report(15)
        with load() as adapter:
            report(50)
            result = predict(preview, request, adapter)
    report(95)
    return result


def run_one(worker, load):
    return worker.run_one_identified(
        lambda job_id, image, prompt, progress: infer(job_id, image, prompt, progress, load)
    )


def main(argv=None):
    if argv is None:
        argv = sys.argv[1:]
    if argv:
        raise SystemExit("The Lab SAM worker takes no arguments.")
    try:
        dsn = os.environ["MICROSEG_TEST_DSN"]
        selection = tuple(os.environ[key] for key in (
            "MICROSEG_SAM_DIR", "MICROSEG_SAM_VERSION", "MICROSEG_SAM_CHECKPOINT",
        ))
        if not dsn.strip() or not all(value.strip() for value in selection):
            raise ValueError()
        from .jobs import DEFAULT_NAMESPACE, JobWorker

        worker = JobWorker(dsn, namespace=os.environ.get("MICROSEG_LAB_NAMESPACE", DEFAULT_NAMESPACE))
        processed = run_one(worker, lambda: cuda_sam(selection))
    except Exception:
        raise SystemExit("Lab SAM worker unavailable. Check configuration and queue.") from None
    print("Job processed. Check history for status." if processed else "No job claimed.")


if __name__ == "__main__":
    main()
