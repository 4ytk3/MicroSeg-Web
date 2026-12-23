from collections.abc import Mapping
from io import BytesIO, SEEK_END
from pathlib import Path
import secrets
from struct import error as StructError
from threading import Lock

from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from PIL import Image, ImageMath, TiffImagePlugin
from starlette.concurrency import run_in_threadpool
from starlette.requests import ClientDisconnect

from core.inference import LocalAdapter

from .suggestions import PROMPT_HEADER, Prompt, parse_prompt, predict


MAX_BYTES = 32 * 1024 * 1024
MAX_PIXELS = 16_000_000
DIST = Path(__file__).resolve().parent.parent / "web" / "dist"
FORMATS = {
    b"\x89PNG\r\n\x1a\n": "PNG",
    b"\xff\xd8": "JPEG",
    b"II*\x00": "TIFF",
    b"MM\x00*": "TIFF",
}


def reject_white_is_zero_16bit(data: BytesIO) -> None:
    # Read the first IFD without opening pixels. Pillow cannot open this
    # layout in big-endian TIFF and misinterprets it in little-endian TIFF.
    size = data.seek(0, SEEK_END)
    data.seek(0)
    header = data.read(8)
    tags = TiffImagePlugin.ImageFileDirectory_v2(header)
    if not len(header) <= tags.next < size:
        raise ValueError("Invalid TIFF directory offset")
    data.seek(tags.next)
    # Apply the same cumulative read budget as Pillow's TIFF image loader.
    tags._tag_data_limit = size
    tags.load(data)
    if tags.get(258) == (16,) and tags.get(262) == 0:
        raise HTTPException(415, "16-bit WhiteIsZero TIFF is unsupported")
    data.seek(0)


def decode_preview(data: BytesIO) -> tuple[Image.Image, int]:
    data.seek(0)
    header = data.read(25)
    if not header:
        raise HTTPException(422, "Empty image")
    if header.startswith((b"II+\x00", b"MM\x00+")):
        raise HTTPException(415, "BigTIFF is unsupported")
    format_name = next((name for prefix, name in FORMATS.items()
                        if header.startswith(prefix)), None)
    if format_name is None:
        raise HTTPException(415, "Unsupported image format")
    depth = 8
    if format_name == "PNG" and header[12:16] == b"IHDR":
        png_depth = header[24:25]
        if png_depth in (b"\x01", b"\x02", b"\x04"):
            raise HTTPException(415, "PNG bit depths below 8 are unsupported")
        if png_depth == b"\x10":
            depth = 16
    data.seek(0)

    try:
        if format_name == "TIFF":
            reject_white_is_zero_16bit(data)
        with Image.open(data, formats=[format_name]) as image:
            if image.width * image.height > MAX_PIXELS:
                raise HTTPException(413, "Image exceeds 16 million pixels")
            if getattr(image, "is_animated", False):
                raise HTTPException(415, "Multiple frames are unsupported")

            if format_name == "TIFF":
                tags = image.tag_v2
                bits = tags.get(258, (1,))
                if (bits not in {(8,), (16,)} or tags.get(277, 1) != 1
                        or tags.get(262) not in {0, 1}
                        or tags.get(338) or tags.get(330)):
                    raise HTTPException(415, "Unsupported TIFF layout")
                depth = bits[0]
            elif format_name == "PNG":
                if depth == 16 and image.mode == "RGB" and "transparency" in image.info:
                    # Pillow reduces RGB samples to 8 bits before conversion,
                    # losing the exact 16-bit color-key match.
                    raise HTTPException(415, "16-bit RGB PNG with tRNS is unsupported")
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
                if format_name == "PNG" and "transparency" in image.info:
                    transparent = image.info["transparency"]
                    alpha = ImageMath.lambda_eval(
                        lambda images: (images["gray"] != transparent) * 255,
                        gray=grayscale,
                    ).convert("L")
                    preview = preview.convert("RGBA")
                    preview.putalpha(alpha)
            elif format_name == "PNG" and image.has_transparency_data:
                preview = image.convert("RGBA")
            else:
                preview = image.convert("L" if image.mode in {"1", "L"} else "RGB")
            preview.info.clear()
            return preview, depth
    except Image.DecompressionBombError:
        raise HTTPException(413, "Image exceeds 16 million pixels") from None
    except (OSError, SyntaxError, ValueError, TypeError, IndexError, OverflowError, EOFError, StructError):
        raise HTTPException(422, "Invalid or damaged image") from None


def render_preview(data: BytesIO) -> tuple[bytes, int]:
    preview, depth = decode_preview(data)
    with preview, BytesIO() as output:
        preview.save(output, format="PNG")
        return output.getvalue(), depth


def render_suggestions(data: BytesIO, prompt: Prompt, adapter: LocalAdapter | None) -> dict:
    preview, _ = decode_preview(data)
    with preview:
        return predict(preview, prompt, adapter)


def create_app(
    authority: str, token: str, *, adapters: Mapping[str, LocalAdapter] | None = None,
) -> FastAPI:
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)
    origin = f"http://{authority}"
    bearer = f"Bearer {token}".encode("ascii")

    models = dict(adapters or {})
    flight = Lock()

    def check_upload(request: Request) -> None:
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

    async def read_upload(request: Request, data: BytesIO) -> None:
        try:
            async for chunk in request.stream():
                if data.tell() + len(chunk) > MAX_BYTES:
                    raise HTTPException(413, "Image exceeds 32 MiB")
                data.write(chunk)
        except ClientDisconnect:
            raise HTTPException(422, "Incomplete upload") from None

    @app.post("/api/images/preview")
    async def preview(request: Request) -> Response:
        check_upload(request)
        with BytesIO() as data:
            await read_upload(request, data)
            png, depth = await run_in_threadpool(render_preview, data)
        return Response(png, media_type="image/png", headers={
            "X-Image-Bit-Depth": str(depth),
            "Cache-Control": "no-store",
        })

    @app.post("/api/images/suggest")
    async def suggest(request: Request) -> JSONResponse:
        check_upload(request)
        prompt = parse_prompt(request.headers.getlist(PROMPT_HEADER))
        if not flight.acquire(blocking=False):
            raise HTTPException(429, "Suggestion already in progress")
        try:
            with BytesIO() as data:
                await read_upload(request, data)
                result = await run_in_threadpool(render_suggestions, data, prompt, models.get(prompt.model))
            return JSONResponse(result, headers={"Cache-Control": "no-store"})
        finally:
            flight.release()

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
