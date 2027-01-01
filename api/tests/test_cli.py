"""Exercise the real entry point without core, third-party packages or a live socket."""

from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from pathlib import Path
import socket
import subprocess
import sys
import unittest
from unittest.mock import Mock, patch


ROOT = Path(__file__).resolve().parents[2]
ORIGIN = "https://lab.example.org"


class LauncherTests(unittest.TestCase):
    def test_module_rejects_server_without_local_dependencies(self):
        for args, reason in (
            (["--mode", "server"], "requires --server-origin"),
            (["--mode", "server", "--server-origin", "http://lab.example.org"], "invalid HTTPS origin"),
            (["--mode=server", "--server-origin", ORIGIN, "--server-origin", ORIGIN], "only be specified once"),
            (["--mode=server", f"--server-origin={ORIGIN}:8443"], "authentication and private storage"),
        ):
            with self.subTest(args=args):
                result = subprocess.run(
                    [sys.executable, "-B", "-S", "-m", "api", *args], cwd=ROOT,
                    capture_output=True, text=True, timeout=5,
                )
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertEqual(result.stdout, "")
                self.assertIn(reason, result.stderr)
                self.assertNotIn("Traceback", result.stderr)

    def test_no_local_side_effects_on_rejection(self):
        from api import __main__ as launcher

        server = ["--mode", "server"]
        origin = ["--server-origin", ORIGIN]
        for args in (
            server, server + origin, origin, ["--mode=local", *origin],
            ["--server-origin="], [*server, "--server-origin="],
            [*server, "--server-origin", "https://user@lab.example.org"],
            [*server, "--mode", "local"], ["--mode=local", *server],
            ["--mode=local", "--mode=local"],
            [*server, *origin, *origin], ["--mode", "unknown"], ["--mo", "local"],
            ["--host", "0.0.0.0"], ["--port", "8080"],
            ["--device", "gpu"], ["--sam-lora", "dir", "id"],
            [*server, *origin, "--sam", "dir", "version", "id"],
        ):
            with (
                self.subTest(args=args),
                patch.object(launcher, "configured_adapters") as adapters,
                patch("socket.socket") as create_socket,
                patch("secrets.token_urlsafe") as token,
                redirect_stdout(StringIO()) as stdout,
                redirect_stderr(StringIO()) as stderr,
            ):
                with self.assertRaises(SystemExit) as error:
                    launcher.main(args)
                self.assertEqual(error.exception.code, 2)
                self.assertEqual(stdout.getvalue(), "")
                self.assertNotIn("user@", stderr.getvalue())
                adapters.assert_not_called()
                create_socket.assert_not_called()
                token.assert_not_called()

    def test_default_and_explicit_local_use_only_loopback(self):
        from api import __main__ as launcher

        for args in ([], ["--mode", "local"]):
            uvicorn, preview = Mock(), Mock()
            with (
                self.subTest(args=args),
                patch.dict(sys.modules, {"uvicorn": uvicorn, "api.preview": preview}),
                patch.object(launcher, "configured_adapters", return_value={}) as adapters,
                patch("socket.socket") as create_socket,
                patch("secrets.token_urlsafe", return_value="synthetic") as token,
                redirect_stdout(StringIO()) as stdout,
            ):
                listener = create_socket.return_value.__enter__.return_value
                listener.getsockname.return_value = ("127.0.0.1", 12345)
                launcher.main(args)
                self.assertEqual(adapters.call_args.args[0].mode, "local")
                create_socket.assert_called_once_with(socket.AF_INET, socket.SOCK_STREAM)
                listener.bind.assert_called_once_with(("127.0.0.1", 0))
                token.assert_called_once_with(32)
                preview.create_app.assert_called_once_with("127.0.0.1:12345", "synthetic", adapters={})
                uvicorn.Config.assert_called_once_with(
                    preview.create_app.return_value, access_log=False, log_level="critical", proxy_headers=False,
                )
                uvicorn.Server.return_value.run.assert_called_once_with(sockets=[listener])
                self.assertEqual(stdout.getvalue(), "http://127.0.0.1:12345/#token=synthetic\n")

    def test_local_model_options(self):
        from api.__main__ import parse_local_args

        self.assertEqual(parse_local_args([]).device, "cpu")
        args = parse_local_args([
            "--mode=local", "--device", "cuda", "--sam", "base", "v1", "id",
            "--sam-lora", "lora", "weights", "--sam21", "next", "tiny",
        ])
        self.assertEqual(args.device, "cuda")
        self.assertEqual(args.sam, ["base", "v1", "id"])
        self.assertEqual(args.sam_lora, ["lora", "weights"])
        self.assertEqual(args.sam21, ["next", "tiny"])


class OriginTests(unittest.TestCase):
    def test_canonical_dns_and_port_boundaries(self):
        from api.__main__ import parse_server_origin

        longest = ".".join(["a" * 63] * 3 + ["b" * 61])
        for value in (
            ORIGIN, "https://3d.lab-2.example.org:8443", "https://a.co:1",
            "https://lab.example.org:65535", f"https://{longest}",
        ):
            with self.subTest(value=value):
                self.assertEqual(parse_server_origin(value), value)

    def test_rejects_noncanonical_or_ambiguous_origins(self):
        from api.__main__ import parse_server_origin

        invalid_hosts = (
            "", "*", "*.example.org", "localhost", "lab.localhost", "intranet",
            "Lab.example.org", ".example.org", "lab..org", "lab.example.org.",
            "a_b.org", "-lab.org", "lab-.org", "lab.3com", "lab.123", "lab.0xff",
            "127.0.0.1", "127.1", "0177.0.0.1", "0x7f.0x1", "2130706433", "[::1]",
            "例.example.org", "xn--fsq.example.org", "%6cab.example.org",
            "a" * 64 + ".org", ".".join(["a" * 63] * 3 + ["b" * 62]),
            "user@lab.example.org", "user:pass@lab.example.org", "lab\\@example.org",
            "la\tb.org", "la\nb.org", "lab\r.org", "la b.org", "lab\0.org",
        )
        invalid_ports = ("", "0", "443", "0443", "01", "+1", "-1", "１２", "65536", "1:2", "9" * 5000)
        for value in (
            "", "null", "http://lab.example.org", "HTTPS://lab.example.org", "//lab.example.org",
            " " + ORIGIN, "\x00" + ORIGIN, ORIGIN + " ", ORIGIN + "\n",
            *(ORIGIN + suffix for suffix in ("/", "/path", "?", "?x", "#", "#x", ",https://other.org")),
            *("https://" + host for host in invalid_hosts),
            *(ORIGIN + ":" + port for port in invalid_ports),
        ):
            with self.subTest(value=value):
                with self.assertRaises(ValueError):
                    parse_server_origin(value)
