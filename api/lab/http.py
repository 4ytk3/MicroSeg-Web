"""Non-listening, same-origin HTTP adapter for the optional lab services."""

import json
import math
import re
from threading import BoundedSemaphore

from fastapi import FastAPI, Request, Response
from fastapi.responses import JSONResponse
from starlette.concurrency import run_in_threadpool
from starlette.exceptions import HTTPException
from starlette.requests import ClientDisconnect

from api.__main__ import parse_server_origin
from .identity import IdentityError, IdentityService


_COOKIE = "__Host-microseg"
_NO_STORE = {"Cache-Control": "no-store"}
_LIMIT = 16 * 1024
# RFC 6265 token and unquoted cookie-octet, excluding comma, quote and backslash.
_COOKIE_PAIR = re.compile(
    r"([!#$%&'*+.^_`|~0-9a-zA-Z-]+)=([\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]*)"
)


def _session(cookie: str | None) -> str | None:
    if cookie is None:
        return None
    # A cookie dictionary would silently choose one of two session values.
    values = {}
    for pair in cookie.split(";"):
        match = _COOKIE_PAIR.fullmatch(pair.lstrip(" "))
        if not match or match[1] in values:
            raise HTTPException(400)
        values[match[1]] = match[2]
    return values.get(_COOKIE)


def _unique_object(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError
    return obj


async def _body(request: Request, headers: dict[str, str], limit: int) -> bytearray:
    if request.method == "POST" and headers.get("content-type", "").lower() != "application/json":
        raise HTTPException(415)
    length = headers.get("content-length")
    if length is not None:
        if not re.fullmatch(r"0|[1-9][0-9]*", length) or "transfer-encoding" in headers:
            raise HTTPException(400)
        if len(length) > len(str(limit)) or int(length) > limit:
            raise HTTPException(413)
    if headers.get("transfer-encoding", "chunked").lower() != "chunked":
        raise HTTPException(400)

    body = bytearray()
    try:
        async for chunk in request.stream():
            if len(body) + len(chunk) > limit:
                raise HTTPException(413)
            body.extend(chunk)
    except ClientDisconnect:
        raise HTTPException(400) from None
    if length is not None and len(body) != int(length):
        raise HTTPException(400)
    return body


def _finite(text):
    value = float(text)
    if not math.isfinite(value):
        raise ValueError
    return value


def _object(body: bytearray, names: tuple[str, ...]) -> dict:
    try:
        obj = json.loads(body.decode("utf-8"), object_pairs_hook=_unique_object,
                         parse_constant=_finite, parse_float=_finite)
        if not isinstance(obj, dict) or obj.keys() != set(names):
            raise ValueError
        return obj
    except (ValueError, RecursionError):
        raise HTTPException(400) from None


async def _fields(
    request: Request, headers: dict[str, str], names: tuple[str, ...],
) -> dict[str, str]:
    body = await _body(request, headers, _LIMIT)
    if request.method != "POST":
        if body:
            raise HTTPException(400)
        return {}

    obj = _object(body, names)
    try:
        for value in obj.values():
            if not isinstance(value, str):
                raise ValueError
            value.encode("utf-8")  # Reject unpaired surrogates in JSON escapes.
    except (ValueError, RecursionError):
        raise HTTPException(400) from None
    return obj


def create_app(origin: str, identity: IdentityService, *, projects=None, jobs=None) -> FastAPI:
    origin = parse_server_origin(origin)
    host = origin.removeprefix("https://")
    app = FastAPI(docs_url=None, redoc_url=None, openapi_url=None, redirect_slashes=False)
    slots = BoundedSemaphore(2)

    def _denied(status):
        return JSONResponse({"detail": "Request denied"}, status, headers=_NO_STORE)

    @app.exception_handler(HTTPException)
    async def denied(request: Request, error: HTTPException):
        return _denied(error.status_code)

    def check(request: Request, *, workspace=False) -> tuple[str | None, dict[str, str]]:
        headers = {}
        for key, value in request.headers.items():
            key = key.lower()
            if key in headers:
                if key in ("host", "origin") or (workspace and key == "sec-fetch-site"):
                    raise HTTPException(403)
                if key in ("cookie", "content-type", "content-length", "transfer-encoding"):
                    raise HTTPException(400)
            headers[key] = value
        if request.scope.get("scheme") != "https" or headers.get("host") != host:
            raise HTTPException(403)
        if (request.method == "POST" or "origin" in headers) and headers.get("origin") != origin:
            raise HTTPException(403)
        if request.scope["query_string"] or headers.keys() & {"authorization", "content-encoding"}:
            raise HTTPException(400)
        if workspace and headers.get("sec-fetch-site", "same-origin") != "same-origin":
            raise HTTPException(403)
        return _session(headers.get("cookie")), headers

    async def read(request: Request, *names: str) -> tuple[str | None, dict[str, str]]:
        session, headers = check(request)
        return session, await _fields(request, headers, names)

    async def call(operation, *args, refusal=403):
        def run():
            # Keep the slot until the worker finishes, even if the request is cancelled.
            if not slots.acquire(blocking=False):
                raise HTTPException(429)
            try:
                return operation(*args)
            except IdentityError:
                raise HTTPException(refusal) from None
            except Exception:
                # Never propagate database or hashing diagnostics to the ASGI server.
                raise HTTPException(503) from None
            finally:
                slots.release()

        return await run_in_threadpool(run)

    @app.post("/api/auth/login")
    async def login(request: Request):
        _, data = await read(request, "email", "password")
        token = await call(identity.login, data["email"], data["password"], refusal=401)
        response = Response(status_code=204, headers=_NO_STORE)
        response.set_cookie(_COOKIE, token, secure=True, httponly=True, samesite="strict", path="/")
        return response

    @app.get("/api/auth/me")
    async def me(request: Request):
        session, _ = await read(request)
        if not session:
            raise HTTPException(401)
        user = await call(identity.current_principal, session, refusal=401)
        return JSONResponse({"email": user.email, "role": user.role}, headers=_NO_STORE)

    @app.post("/api/auth/logout")
    async def logout(request: Request):
        session, _ = await read(request)
        if session:
            await call(identity.logout, session, refusal=401)
        response = Response(status_code=204, headers=_NO_STORE)
        response.delete_cookie(_COOKIE, secure=True, httponly=True, samesite="strict", path="/")
        return response

    @app.post("/api/auth/invitations")
    async def invite(request: Request):
        session, data = await read(request, "email")
        if not session:
            raise HTTPException(401)
        code = await call(identity.invite, session, data["email"])
        return JSONResponse({"code": code}, headers=_NO_STORE)

    @app.post("/api/auth/invitations/accept")
    async def accept(request: Request):
        _, data = await read(request, "code", "email", "password")
        await call(identity.accept_invitation, data["code"], data["email"], data["password"])
        return Response(status_code=204, headers=_NO_STORE)

    if projects is not None and jobs is not None:
        from .workspace import ACTIONS, execute

        # Bound the number of buffered uploads as well as blocking service calls.
        uploads = BoundedSemaphore(2)

        def process(action, session, body):
            principal = identity.current_principal(session)
            fields, _ = ACTIONS[action]
            try:
                data = _object(body, ("account", *fields))
                account = data.pop("account")
                if not isinstance(account, str) or not account.isascii():
                    raise HTTPException(400)
                if principal.email != account:
                    raise HTTPException(401)
                value = execute(action, session, data, projects, jobs)
            except HTTPException as error:
                return _denied(error.status_code)
            if value is None:
                return Response(status_code=204, headers=_NO_STORE)
            return JSONResponse(value, headers=_NO_STORE)

        def endpoint(action):
            async def handle(request: Request):
                session, headers = check(request, workspace=True)
                if not session:
                    raise HTTPException(401)
                if not uploads.acquire(blocking=False):
                    raise HTTPException(429)
                try:
                    _, limit = ACTIONS[action]
                    body = await _body(request, headers, limit)
                    return await call(process, action, session, body, refusal=401)
                finally:
                    uploads.release()

            return handle

        for action in ACTIONS:
            app.post("/api/lab/" + action)(endpoint(action))

    return app
