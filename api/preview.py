from io import BytesIO
from pathlib import Path
import secrets
from struct import error as StructError

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, Response
from PIL import Image
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect


MAX_BYTES = 32 * 1024 * 1024
MAX_PIXELS = 16_000_000
DIST = Path(__file__).resolve().parent.parent / "web" / "dist"
FORMATS = {
    b"\x89PNG\r\n\x1a\n": "PNG",
    b"\xff\xd8": "JPEG",
    b"II*\x00": "TIFF",
    b"MM\x00*": "TIFF",
    b"II+\x00": "TIFF",
    b"MM\x00+": "TIFF",
}


def render_preview(data: BytesIO) -> tuple[bytes, int]:
    data.seek(0)
    signature = data.read(8)
    if not signature:
        raise HTTPException(422, "Empty image")
    format_name = next((name for prefix, name in FORMATS.items()
                        if signature.startswith(prefix)), None)
    if format_name is None:
        raise HTTPException(415, "Unsupported image format")
    data.seek(0)

    try:
        with Image.open(data, formats=[format_name]) as image:
            if image.width * image.height > MAX_PIXELS:
                raise HTTPException(413, "Image exceeds 16 million pixels")
            if getattr(image, "is_animated", False):
                raise HTTPException(415, "Multiple frames are unsupported")

            depth = 8
            if format_name == "TIFF":
                tags = image.tag_v2
                bits = tags.get(258, (1,))
                if (bits not in {(8,), (16,)} or tags.get(277, 1) != 1
                        or tags.get(262) not in {0, 1}
                        or tags.get(338) or tags.get(330)):
                    raise HTTPException(415, "Unsupported TIFF layout")
                depth = bits[0]
            elif format_name == "PNG":
                data.seek(24)
                depth = 16 if data.read(1) == b"\x10" else 8
                # verify() reads chunk CRCs and requires reopening before decoding.
                image.verify()
                # Pillow stops after the IEND header without validating its length or CRC.
                data.seek(-8, 1)
                if data.read(12) != b"\x00\x00\x00\x00IEND\xaeB\x60\x82":
                    raise HTTPException(422, "Invalid or damaged image")

        data.seek(0)
        with Image.open(data, formats=[format_name]) as image:
            image.load()
            if depth == 16 and image.mode in {"I", "I;16", "I;16L", "I;16B", "I;16N"}:
                grayscale = image.convert("I")
                low, high = grayscale.getextrema()
                if low == high:
                    preview = Image.new("L", image.size)
                else:
                    scale = 255 / (high - low)
                    preview = grayscale.point(lambda value: (value - low) * scale).convert("L")
            else:
                preview = image.convert("L" if image.mode in {"1", "L", "LA"} else "RGB")
            preview.info.clear()
            output = BytesIO()
            preview.save(output, format="PNG")
            return output.getvalue(), depth
    except Image.DecompressionBombError:
        raise HTTPException(413, "Image exceeds 16 million pixels") from None
    except (OSError, SyntaxError, ValueError, TypeError, IndexError, OverflowError, EOFError, StructError):
        raise HTTPException(422, "Invalid or damaged image") from None


def create_app(authority: str, token: str) -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)
    origin = f"http://{authority}"
    bearer = f"Bearer {token}".encode("ascii")

    @app.post("/api/images/preview")
    async def preview(request: Request) -> Response:
        headers = request.headers
        if headers.getlist("host") != [authority] or headers.getlist("origin") != [origin]:
            raise HTTPException(403, "Forbidden origin")
        authorization = headers.getlist("authorization")
        if len(authorization) != 1 or not secrets.compare_digest(
            authorization[0].encode("latin-1"), bearer
        ):
            raise HTTPException(401, "Invalid bearer token", {"WWW-Authenticate": "Bearer"})

        if request.scope["query_string"] or "content-disposition" in headers:
            raise HTTPException(422, "Send a raw image body without a filename or query")
        if headers.get("content-type", "").lower() != "application/octet-stream":
            raise HTTPException(415, "Expected application/octet-stream")
        length = headers.get("content-length")
        if length is not None and int(length) > MAX_BYTES:
            raise HTTPException(413, "Image exceeds 32 MiB")

        with BytesIO() as data:
            try:
                async for chunk in request.stream():
                    if data.tell() + len(chunk) > MAX_BYTES:
                        raise HTTPException(413, "Image exceeds 32 MiB")
                    data.write(chunk)
            except ClientDisconnect:
                raise HTTPException(422, "Incomplete upload") from None
            png, depth = await run_in_threadpool(render_preview, data)
        return Response(png, media_type="image/png", headers={
            "X-Image-Bit-Depth": str(depth),
            "Cache-Control": "no-store",
        })

    def dist_file(path: str) -> FileResponse:
        try:
            target = (DIST / path).resolve(strict=True)
            if target.is_relative_to(DIST) and target.is_file():
                return FileResponse(target)
        except (ValueError, OSError, RuntimeError):
            pass
        raise HTTPException(404, "Not found")

    @app.api_route("/", methods=["GET", "HEAD"], include_in_schema=False)
    def index() -> FileResponse:
        return dist_file("index.html")

    @app.api_route("/assets/{path:path}", methods=["GET", "HEAD"], include_in_schema=False)
    def assets(path: str) -> FileResponse:
        return dist_file(f"assets/{path}")

    return app
