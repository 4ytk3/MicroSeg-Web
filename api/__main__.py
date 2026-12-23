import argparse
import secrets
import socket
import sys

import uvicorn

from core.inference import LocalAdapter, LoRA, ModelIdentity, ModelSelection, ModelUnavailableError
from core.sam_local import SamLocalAdapter
from core.sam2_local import Sam21LocalAdapter

from .preview import create_app


def configured_adapters(argv: list[str] | None = None) -> dict[str, LocalAdapter]:
    parser = argparse.ArgumentParser(description="Run the local image API.")
    parser.add_argument("--sam", nargs=3, metavar=("DIR", "VERSION", "CHECKPOINT"))
    parser.add_argument("--sam-lora", nargs=2, metavar=("DIR", "CHECKPOINT"))
    parser.add_argument("--sam21", nargs=2, metavar=("DIR", "CHECKPOINT"))
    parser.add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    args = parser.parse_args(argv)
    if args.sam_lora and not args.sam:
        parser.error("--sam-lora requires --sam")

    adapters: dict[str, LocalAdapter] = {}
    if args.sam:
        try:
            directory, version, checkpoint = args.sam
            base = ModelIdentity("SAM", version, checkpoint)
            if args.sam_lora:
                lora_directory, lora_checkpoint = args.sam_lora
                selection = ModelSelection(base, LoRA(lora_checkpoint, base))
                adapters["sam"] = SamLocalAdapter(
                    selection, base_dir=directory, adapter_dir=lora_directory, device=args.device,
                )
            else:
                adapters["sam"] = SamLocalAdapter(ModelSelection(base), base_dir=directory, device=args.device)
        except (ValueError, ModelUnavailableError):
            print("Local model unavailable: sam", file=sys.stderr)
    if args.sam21:
        try:
            directory, checkpoint = args.sam21
            selection = ModelSelection(ModelIdentity("SAM 2", "2.1", checkpoint))
            adapters["sam2.1"] = Sam21LocalAdapter(selection, directory, device=args.device)
        except (ValueError, ModelUnavailableError):
            print("Local model unavailable: sam2.1", file=sys.stderr)
    return adapters


def main() -> None:
    adapters = configured_adapters()
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
        listener.bind(("127.0.0.1", 0))
        host, port = listener.getsockname()
        authority = f"{host}:{port}"
        token = secrets.token_urlsafe(32)
        server = uvicorn.Server(uvicorn.Config(
            create_app(authority, token, adapters=adapters),
            access_log=False,
            log_level="critical",
            proxy_headers=False,
        ))
        print(f"http://{authority}/#token={token}", flush=True)
        server.run(sockets=[listener])


if __name__ == "__main__":
    main()
