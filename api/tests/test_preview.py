import http.client
import io
from pathlib import Path
import shutil
import struct
import select
import subprocess
import sys
import tempfile
import time
import unittest
import zlib
from urllib.parse import parse_qs, urlsplit

from PIL import Image


ROOT = Path(__file__).resolve().parents[2]
LIMIT = 32 * 1024 * 1024


def encoded(format, mode="L", size=(3, 2)):
    output = io.BytesIO()
    Image.new(mode, size, 42).save(output, format)
    return output.getvalue()


class Server:
    def __init__(self, root, command=("-m", "api"), stdin=None):
        self.process = subprocess.Popen(
            [sys.executable, "-B", *command], cwd=root,
            stdin=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        try:
            ready, _, _ = select.select([self.process.stdout], [], [], 10)
            if not ready:
                raise AssertionError("Launcher did not print a URL")
            url = urlsplit(self.process.stdout.readline().strip())
            if not url.fragment.startswith("token="):
                raise AssertionError("Launcher did not print a token URL")
            self.token = parse_qs(url.fragment)["token"][0]
            assert url.scheme == "http" and url.hostname == "127.0.0.1"
            assert url.path == "/" and url.port
            self.port = url.port
            self.host = url.netloc
            self.origin = f"http://{self.host}"
            deadline = time.monotonic() + 10
            while True:
                try:
                    self.request("GET", "/")
                    break
                except ConnectionRefusedError:
                    if time.monotonic() > deadline or self.process.poll() is not None:
                        raise
                    time.sleep(0.02)
        except Exception:
            self.close()
            raise

    def close(self):
        self.process.terminate()
        try:
            return self.process.communicate(timeout=5)
        except subprocess.TimeoutExpired:
            self.process.kill()
            return self.process.communicate()

    def request(self, method, path, body=None, headers=None, chunked=False):
        connection = http.client.HTTPConnection("127.0.0.1", self.port, timeout=10)
        try:
            connection.request(method, path, body, headers or {}, encode_chunked=chunked)
            response = connection.getresponse()
            return response.status, dict(response.getheaders()), response.read()
        finally:
            connection.close()

    def preview(self, body, path="/api/images/preview", chunked=False, **overrides):
        headers = {
            "Host": self.host, "Origin": self.origin,
            "Authorization": f"Bearer {self.token}",
            "Content-Type": "application/octet-stream",
        }
        for name, value in overrides.items():
            if value is None:
                headers.pop(name, None)
            else:
                headers[name] = value
        return self.request("POST", path, body, headers, chunked)


class PreviewTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.server = Server(ROOT)
        cls.addClassCleanup(cls.stop_server)

    @classmethod
    def stop_server(cls):
        stdout, stderr = cls.server.close()
        if cls.server.token in stdout + stderr:
            raise AssertionError("Launcher token leaked after startup")

    def assert_error(self, response, status):
        actual, headers, body = response
        self.assertEqual(actual, status, body)
        self.assertEqual(headers["content-type"], "application/json")
        self.assertIn(b'"detail"', body)
        self.assertNotIn("access-control-allow-origin", headers)

    def assert_preview(self, response, depth, mode, size=(3, 2)):
        status, headers, body = response
        self.assertEqual(status, 200, body[:200])
        self.assertEqual(headers["content-type"], "image/png")
        self.assertEqual(headers["x-image-bit-depth"], str(depth))
        self.assertEqual(headers["cache-control"], "no-store")
        with Image.open(io.BytesIO(body)) as preview:
            self.assertEqual((preview.format, preview.mode, preview.size), ("PNG", mode, size))
            return list(preview.get_flattened_data())

    def test_formats_and_16_bit_contrast(self):
        for format, mode in [("PNG", "L"), ("PNG", "RGBA"), ("JPEG", "RGB"), ("TIFF", "L")]:
            with self.subTest(format=format, mode=mode):
                self.assert_preview(self.server.preview(encoded(format, mode)), 8, mode)
        for format, mode, endian in [("TIFF", "I;16", "little"),
                                     ("TIFF", "I;16B", "big"), ("PNG", "I;16", "little")]:
            with self.subTest(format=format, endian=endian):
                raw = b"".join(value.to_bytes(2, endian) for value in [30000, 30100, 30200])
                source = Image.frombytes(mode, (3, 1), raw)
                output = io.BytesIO()
                source.save(output, format)
                pixels = self.assert_preview(self.server.preview(output.getvalue()), 16, "L", (3, 1))
                self.assertEqual(pixels, [0, 127, 255])

    def test_white_is_zero_tiff(self):
        for mode in ("I;16", "I;16B"):
            with self.subTest(mode=mode):
                output = io.BytesIO()
                Image.new(mode, (3, 2), 42).save(output, "TIFF", tiffinfo={262: 0})
                data = output.getvalue()
                self.assertEqual(data[:2], b"II" if mode == "I;16" else b"MM")
                self.assert_error(self.server.preview(data), 415)
                # The same layout with its strip data truncated still fails layout validation.
                self.assert_error(self.server.preview(data[:-1]), 415)
        output = io.BytesIO()
        Image.new("L", (3, 2), 42).save(output, "TIFF", tiffinfo={262: 0})
        self.assertEqual(self.assert_preview(self.server.preview(output.getvalue()), 8, "L"),
                         [42] * 6)

    def test_rejects_sub_8_bit_png_and_bigtiff(self):
        def chunk(kind, payload):
            return (struct.pack(">I", len(payload)) + kind + payload
                    + struct.pack(">I", zlib.crc32(kind + payload)))

        for depth in (1, 2, 4):
            with self.subTest(depth=depth):
                source = (b"\x89PNG\r\n\x1a\n"
                          + chunk(b"IHDR", struct.pack(">IIBBBBB", 1, 1, depth, 0, 0, 0, 0))
                          + chunk(b"tRNS", b"\x00\x01")
                          + chunk(b"IDAT", zlib.compress(bytes((0, 1 << (8 - depth)))))
                          + chunk(b"IEND", b""))
                self.assert_error(self.server.preview(source), 415)
        for mode, signature in (("I;16", b"II+\x00"), ("I;16B", b"MM\x00+")):
            with self.subTest(mode=mode):
                output = io.BytesIO()
                Image.new(mode, (3, 2), 42).save(output, "TIFF", big_tiff=True)
                self.assertTrue(output.getvalue().startswith(signature))
                self.assert_error(self.server.preview(output.getvalue()), 415)

    def test_png_preserves_alpha(self):
        palette = Image.new("P", (1, 1))
        palette.putpalette([255, 0, 0] + [0] * (255 * 3))
        for source, options, pixel in [
            (Image.new("RGBA", (1, 1), (255, 0, 0, 0)), {}, (255, 0, 0, 0)),
            (palette, {"bits": 8, "transparency": b"\x00"}, (255, 0, 0, 0)),
            (Image.new("RGB", (1, 1), (255, 0, 0)), {"transparency": (255, 0, 0)}, (255, 0, 0, 0)),
            (Image.new("LA", (1, 1), (42, 127)), {}, (42, 42, 42, 127)),
        ]:
            with self.subTest(mode=source.mode):
                output = io.BytesIO()
                source.save(output, "PNG", **options)
                self.assertEqual(self.assert_preview(
                    self.server.preview(output.getvalue()), 8, "RGBA", (1, 1)), [pixel])
        output = io.BytesIO()
        Image.frombytes("I;16", (2, 1), b"\x30\x75\x31\x75").save(
            output, "PNG", transparency=30000)
        self.assertEqual(self.assert_preview(
            self.server.preview(output.getvalue()), 16, "RGBA", (2, 1)),
            [(0, 0, 0, 0), (255, 255, 255, 255)])

    def test_auth_and_origin(self):
        body = encoded("PNG")
        for headers, code in [
            ({"Authorization": None}, 401),
            ({"Authorization": "Bearer incorrect"}, 401),
            ({"Origin": None}, 403),
            ({"Origin": "null"}, 403),
            ({"Origin": self.server.origin + "/"}, 403),
            ({"Host": f"localhost:{self.server.port}"}, 403),
        ]:
            with self.subTest(headers=list(headers), code=code):
                self.assert_error(self.server.preview(body, **headers), code)
        self.assert_error(self.server.request("OPTIONS", "/api/images/preview", headers={
            "Origin": "http://example.invalid", "Access-Control-Request-Method": "POST",
        }), 405)

    def test_representation_and_damaged_inputs(self):
        body = encoded("PNG")
        self.assert_error(self.server.preview(body, **{"Content-Type": "image/png"}), 415)
        self.assert_error(self.server.preview(body, path="/api/images/preview?filename=a"), 422)
        self.assert_error(self.server.preview(body, **{"Content-Disposition": 'attachment; filename="a"'}), 422)
        self.assert_error(self.server.preview(encoded("GIF")), 415)
        self.assert_error(self.server.preview(encoded("TIFF", "RGB")), 415)
        self.assert_error(self.server.preview(b"invalid"), 415)
        invalid_iend = body[:-12] + b"\x00\x00\x00\x01" + body[-8:]
        for damaged in [b"", body[:-12], invalid_iend, encoded("JPEG")[:-8], encoded("TIFF")[:-3]]:
            with self.subTest(length=len(damaged)):
                self.assert_error(self.server.preview(damaged), 422)

    def test_multiframe_images(self):
        for format in ["TIFF", "PNG"]:
            output = io.BytesIO()
            Image.new("L", (3, 2)).save(output, format, save_all=True,
                                        append_images=[Image.new("L", (3, 2), 128)])
            self.assert_error(self.server.preview(output.getvalue()), 415)

    def test_byte_and_pixel_limits(self):
        self.assert_error(self.server.preview(b"", **{"Content-Length": str(LIMIT + 1)}), 413)
        self.assert_error(self.server.preview((b"x" * (1024 * 1024) for _ in range(33)),
                                              chunked=True), 413)
        self.assert_error(self.server.preview(encoded("PNG", size=(4001, 4000))), 413)
        self.assert_preview(self.server.preview(iter([encoded("PNG")]), chunked=True), 8, "L")

    def test_api_only_and_fixed_static_root(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            for package in ("api", "core"):
                (root / package).mkdir()
                for path in (ROOT / package).glob("*.py"):
                    shutil.copy2(path, root / package)
            server = Server(root)
            try:
                for path in ["/", "/assets/app.js", "/docs", "/openapi.json"]:
                    self.assert_error(server.request("GET", path), 404)
                self.assert_preview(server.preview(encoded("PNG")), 8, "L")
            finally:
                server.close()
            dist = root / "web" / "dist"
            (dist / "assets").mkdir(parents=True)
            (dist / "index.html").write_text("<main>synthetic</main>", encoding="utf-8")
            (dist / "assets" / "app.js").write_text("void 0", encoding="utf-8")
            private = root / "private.txt"
            private.write_text("outside", encoding="utf-8")
            (dist / "assets" / "escape").symlink_to(private)
            server = Server(root)
            try:
                self.assertNotEqual(server.token, self.server.token)
                self.assertEqual(server.request("GET", "/")[2], b"<main>synthetic</main>")
                self.assertEqual(server.request("GET", "/assets/app.js")[2], b"void 0")
                for path in ["/assets/escape", "/assets/%2e%2e/%2e%2e/%2e%2e/private.txt"]:
                    self.assert_error(server.request("GET", path), 404)
            finally:
                server.close()
