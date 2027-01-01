import argparse
import re
import secrets
import socket
import sys
from typing import TYPE_CHECKING

if TYPE_CHECKING:
    from core.inference import LocalAdapter


def parse_server_origin(value: str) -> str:
    """Accept only an already canonical HTTPS origin, without URL normalization."""
    match = re.fullmatch(r"https://([a-z0-9.-]{1,253})(?::([1-9][0-9]{0,4}))?", value)
    if not match:
        raise ValueError("invalid HTTPS origin")

    host, port = match.groups()
    labels = host.split(".")
    if (
        len(labels) < 2
        or not re.fullmatch(r"[a-z]{2,63}", labels[-1])
        or labels[-1] == "localhost"
        or any(
            not 1 <= len(label) <= 63 or label.startswith(("-", "xn--")) or label.endswith("-")
            for label in labels
        )
        or (port is not None and (port == "443" or int(port) > 65535))
    ):
        raise ValueError("invalid HTTPS origin")
    return value


def parse_local_args(argv: list[str] | None = None) -> argparse.Namespace:
    """Return only a local launch configuration. Server mode cannot serve yet."""
    parser = argparse.ArgumentParser(description="Run the image API.", allow_abbrev=False)
    # Collect every occurrence so a later --mode local cannot override server.
    parser.add_argument(
        "--mode", choices=("local", "server"), action="append", default=[],
        help="default: local. Server startup is disabled.",
    )
    parser.add_argument(
        "--server-origin", action="append", default=[], metavar="ORIGIN",
        help="fixed HTTPS origin for server mode only",
    )
    parser.add_argument("--sam", nargs=3, metavar=("DIR", "VERSION", "CHECKPOINT"))
    parser.add_argument("--sam-lora", nargs=2, metavar=("DIR", "CHECKPOINT"))
    parser.add_argument("--sam21", nargs=2, metavar=("DIR", "CHECKPOINT"))
    parser.add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    args = parser.parse_args(argv)
    if len(args.mode) > 1:
        parser.error("--mode may only be specified once")
    if len(args.server_origin) > 1:
        parser.error("--server-origin may only be specified once")
    args.mode = args.mode[0] if args.mode else "local"
    args.server_origin = args.server_origin[0] if args.server_origin else None
    if args.mode != "local":
        if args.server_origin is None:
            parser.error("--mode server requires --server-origin")
        try:
            parse_server_origin(args.server_origin)
        except ValueError as exc:
            parser.error(str(exc))
        parser.error("server mode unavailable: authentication and private storage are not implemented")

    if args.server_origin is not None:
        parser.error("--server-origin requires --mode server")
    if args.sam_lora and not args.sam:
        parser.error("--sam-lora requires --sam")
    return args


def configured_adapters(args: argparse.Namespace) -> dict[str, "LocalAdapter"]:
    from core.inference import LoRA, ModelIdentity, ModelSelection, ModelUnavailableError
    from core.sam_local import SamLocalAdapter
    from core.sam2_local import Sam21LocalAdapter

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


def main(argv: list[str] | None = None) -> None:
    args = parse_local_args(argv)

    import uvicorn

    from .preview import create_app

    adapters = configured_adapters(args)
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
