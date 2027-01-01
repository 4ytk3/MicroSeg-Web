"""In-process ASGI requests against a disposable, synthetic PostgreSQL fixture."""

import asyncio
from http.cookies import SimpleCookie
import json
import os
import secrets
from threading import Event, get_ident
import unittest
from unittest.mock import patch
from uuid import uuid4


DSN = os.environ.get("MICROSEG_TEST_DSN", "").strip()
if not DSN:
    raise unittest.SkipTest("MICROSEG_TEST_DSN is unset")
try:
    from argon2 import PasswordHasher
    import psycopg
    from psycopg import sql
except ImportError:
    raise unittest.SkipTest("requires the lab extra") from None

from api.lab.http import create_app
from api.lab.identity import IdentityService
from api.lab.offline import bootstrap_admin, install_schema


HOST = "lab.example.test:8443"
ORIGIN = "https://" + HOST
COOKIE = "__Host-microseg"
ADMIN = "admin@example.test"
MEMBER = "member@example.test"
LOGIN = "/api/auth/login"
ME = "/api/auth/me"
LOGOUT = "/api/auth/logout"
INVITE = "/api/auth/invitations"
ACCEPT = INVITE + "/accept"


class LabHttpTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        self.namespace = "test_http_" + uuid4().hex
        install_schema(DSN, namespace=self.namespace)
        self.addCleanup(self.drop_tables)
        self.identity = IdentityService(DSN, namespace=self.namespace)
        self.app = create_app(ORIGIN, self.identity)
        self.password = secrets.token_urlsafe(24)
        self.credentials = {"email": ADMIN, "password": self.password}
        self.hidden = [self.password]

    def table(self, name):
        return sql.Identifier("public", f"{self.namespace}_{name}")

    def drop_tables(self):
        names = ("sessions", "invitations", "users", "bootstrap", "login_limits")
        tables = sql.SQL(", ").join(self.table(name) for name in names)
        with psycopg.connect(DSN) as db:
            db.execute(sql.SQL("DROP TABLE {}").format(tables))

    def expire(self, table):
        with psycopg.connect(DSN) as db:
            stmt = sql.SQL("UPDATE {} SET expires_at = clock_timestamp()")
            db.execute(stmt.format(self.table(table)))

    async def request(self, path, status, data=None, *, method="POST", cookie=None,
                      scheme="https", query=b"", change=None, extra=(), chunks=None):
        headers = {"host": HOST, "cookie": cookie}
        if method == "POST":
            headers.update({"origin": ORIGIN, "content-type": "application/json"})
        headers.update(change or {})
        scope = {
            "type": "http", "method": method, "path": path, "scheme": scheme,
            "query_string": query, "http_version": "1.1",
            "headers": [(k.encode(), v.encode()) for k, v in [*headers.items(), *extra]
                        if v is not None],
        }
        if chunks is None:
            chunks = [json.dumps(data).encode() if data is not None else b""]
        messages = []

        async def receive():
            chunk = chunks.pop(0)
            return {"type": "http.request", "body": chunk, "more_body": bool(chunks)}

        async def send(message):
            messages.append(message)

        await self.app(scope, receive, send)
        start, *parts = messages
        self.assertEqual(start["status"], status)
        response = dict(start["headers"])
        self.assertEqual(response.get(b"cache-control"), b"no-store")
        self.assertNotIn(b"location", response)
        self.assertFalse(any(k.startswith(b"access-control-") for k in response))
        body = b"".join(part["body"] for part in parts)
        for secret in self.hidden:
            self.assertFalse(secret.encode() in body or secret in str(start["headers"]))
        if status >= 400:
            self.assertEqual(json.loads(body), {"detail": "Request denied"})
        if status == 204:
            self.assertFalse(body)
        if status == 204 and path in (LOGIN, LOGOUT):
            self.assertEqual(sum(k == b"set-cookie" for k, _ in start["headers"]), 1)
            jar = SimpleCookie(response[b"set-cookie"].decode())
            self.assertEqual(list(jar), [COOKIE])
            session = jar[COOKIE]
            self.assertTrue(session["secure"] and session["httponly"])
            self.assertEqual(session["samesite"].lower(), "strict")
            self.assertEqual(session["path"], "/")
            self.assertFalse(session["domain"])
            if path == LOGOUT:
                self.assertTrue(session.value == "" and session["max-age"] == "0")
            else:
                self.assertTrue(len(session.value) == 43)
                self.hidden.append(session.value)
                return f"{COOKIE}={session.value}"
        else:
            self.assertFalse(b"set-cookie" in response)
        return json.loads(body) if body else None

    async def admin(self):
        await asyncio.to_thread(bootstrap_admin, DSN, ADMIN, self.password, namespace=self.namespace)
        return await self.request(LOGIN, 204, self.credentials)

    async def test_independent_sessions_logout_and_expiry(self):
        first = await self.admin()
        second = await self.request(LOGIN, 204, self.credentials)
        self.assertFalse(first == second)
        await self.request(ME, 401, method="GET")
        await self.request(LOGOUT, 204, {})
        await self.request(LOGOUT, 204, {}, cookie=first)
        await self.request(ME, 401, method="GET", cookie=first)
        await self.request(INVITE, 403, {"email": MEMBER}, cookie=first)
        me = await self.request(ME, 200, method="GET", cookie="theme=dark; " + second)
        self.assertEqual(me, {"email": ADMIN, "role": "admin"})
        self.expire("sessions")
        await self.request(ME, 401, method="GET", cookie=second)
        await self.request(INVITE, 403, {"email": MEMBER}, cookie=second)
        await self.request(LOGOUT, 204, {}, cookie=second)

    async def test_admin_invitation_single_use_and_member_denial(self):
        admin = await self.admin()
        password = secrets.token_urlsafe(24)
        self.hidden.append(password)
        with self.assertNoLogs("api.lab", level="DEBUG"):
            for expired in (True, False):
                issued = await self.request(INVITE, 200, {"email": MEMBER}, cookie=admin)
                self.assertEqual(list(issued), ["code"])
                self.hidden.append(issued["code"])
                fields = {"email": MEMBER, "code": issued["code"], "password": password}
                if expired:
                    self.expire("invitations")
                else:
                    await self.request(ACCEPT, 403, dict(fields, email=ADMIN))
                    await self.request(ACCEPT, 204, fields)
                await self.request(ACCEPT, 403, fields)
            member = await self.request(LOGIN, 204, {"email": MEMBER, "password": password})
            me = await self.request(ME, 200, method="GET", cookie=member)
            self.assertEqual(me, {"email": MEMBER, "role": "user"})
            await self.request(INVITE, 403, {"email": "other@example.test"}, cookie=member)
            await self.request(INVITE, 401, {"email": MEMBER})

    async def test_origin_host_and_https(self):
        for origin in ("http://" + HOST, ORIGIN + "/", "https://lab.example.test:443",
                       "https://Lab.example.test", "https://localhost"):
            with self.assertRaises(ValueError):
                create_app(origin, self.identity)
        admin = await self.admin()
        issued = await self.request(INVITE, 200, {"email": MEMBER}, cookie=admin)
        self.hidden.append(issued["code"])
        acceptance = {"email": MEMBER, "password": self.password, **issued}
        for path, data in ((LOGIN, self.credentials), (LOGOUT, {}),
                           (INVITE, {"email": "other@example.test"}), (ACCEPT, acceptance)):
            for origin in (None, "null", "https://other.example.test", ORIGIN + "/"):
                await self.request(path, 403, data, cookie=admin, change={"origin": origin})
            await self.request(path, 403, data, cookie=admin, extra=[("Origin", ORIGIN)])
        for host in (None, HOST.upper(), "lab.example.test", "other.example.test:8443"):
            await self.request(LOGIN, 403, self.credentials, change={"host": host})
        await self.request(LOGIN, 403, self.credentials, extra=[("host", HOST)])
        await self.request(LOGIN, 403, self.credentials, scheme="http",
                           extra=[("x-forwarded-proto", "https")])
        await self.request(ME, 403, method="GET", cookie=admin, change={"origin": "null"})
        await self.request(ME, 403, method="GET", cookie=admin, change={"host": None})
        await self.request(ME, 403, method="GET", cookie=admin, scheme="http")
        await self.request(ME, 200, method="GET", cookie=admin)
        await self.request(ACCEPT, 204, acceptance)

    async def test_ambiguous_headers_and_url_credentials(self):
        admin = await self.admin()
        for cookie in (admin + "; " + admin, admin + ", " + admin, admin + "; broken"):
            await self.request(ME, 400, method="GET", cookie=cookie)
        await self.request(ME, 400, method="GET", cookie=admin, extra=[("cookie", admin)])
        await self.request(LOGOUT, 400, {}, cookie=admin, extra=[("cookie", admin)])
        await self.request(LOGIN, 400, self.credentials, query=b"password=" + self.password.encode())
        await self.request(ME, 400, method="GET", query=admin.encode())
        for extra in ([("authorization", "Bearer " + self.hidden[-1])],
                      [("content-type", "application/json")], [("content-encoding", "gzip")],
                      [("content-length", "2"), ("content-length", "2")],
                      [("content-length", "2"), ("transfer-encoding", "chunked")],
                      [("transfer-encoding", "chunked"), ("transfer-encoding", "chunked")],
                      [("transfer-encoding", "gzip, chunked")],
                      [("content-length", "+2")], [("content-length", "1")]):
            await self.request(LOGOUT, 400, {}, cookie=admin, extra=extra)
        await self.request(ME, 200, method="GET", cookie=admin)

    async def test_strict_json_and_stream_limit(self):
        for media in (None, "text/plain", "application/x-www-form-urlencoded"):
            await self.request(LOGIN, 415, self.credentials, change={"content-type": media})
        for data in ([], {}, dict(self.credentials, role="admin"), {"email": ADMIN},
                     dict(self.credentials, password=12), dict(self.credentials, email=None)):
            await self.request(LOGIN, 400, data)
        await self.request(ACCEPT, 400, dict(self.credentials, code=False))
        await self.request(INVITE, 400, {"email": MEMBER, "role": "admin"})
        await self.request(LOGOUT, 400, self.credentials)
        await self.request(ME, 400, method="GET", chunks=[b"{}"])
        encoded = json.dumps(self.credentials).encode()
        for raw in (b"", b"\xff", b"[" * 1500, encoded[:-1], encoded + b"{}",
                    br'{"email":"admin@example.test","password":"\ud800"}',
                    b'{"email":"other@example.test",' + encoded[1:]):
            await self.request(LOGIN, 400, chunks=[raw])
        await self.request(LOGIN, 413, chunks=[], extra=[("content-length", "16385")])
        for extra in ([], [("content-length", "10")]):
            chunks = [b" " * 16384, b"x", b"unread"]
            await self.request(LOGIN, 413, chunks=chunks, extra=extra)
            self.assertEqual(chunks, [b"unread"])
        await self.admin()
        await self.request(LOGIN, 204, chunks=[encoded[:4], encoded[4:], b" " * (16384 - len(encoded))],
                           extra=[("content-length", "16384")])

    async def test_no_other_routes_redirects_or_preflight(self):
        self.assertFalse(self.app.debug)
        for path in ("/", "/openapi.json", "/docs", "/redoc", "/api/images/preview",
                     "/api/images/suggest", LOGIN + "/", ACCEPT + "/" + self.password):
            await self.request(path, 404)
        await self.request(LOGIN, 405, method="GET")
        await self.request(LOGIN, 405, method="OPTIONS", change={"origin": ORIGIN})

    async def test_generic_failures_without_logging_or_reflection(self):
        await self.admin()
        with self.assertNoLogs("api.lab", level="DEBUG"):
            await self.request(LOGIN, 401, dict(self.credentials, email=MEMBER))
            await self.request(LOGIN, 401, dict(self.credentials, password=self.hidden[-1]))
            with patch.object(self.identity, "login", side_effect=RuntimeError(self.password)):
                await self.request(LOGIN, 503, self.credentials)

    async def test_blocking_identity_work_is_off_loop_and_bounded(self):
        admin = await self.admin()
        issued = await self.request(INVITE, 200, {"email": MEMBER}, cookie=admin)
        self.hidden.append(issued["code"])
        member = dict(self.credentials, email=MEMBER)
        await self.request(ACCEPT, 204, {**member, **issued})
        loop_thread = get_ident()
        started = asyncio.Queue()
        release = Event()
        loop = asyncio.get_running_loop()
        verify = PasswordHasher.verify

        def blocked(hasher, *args):
            loop.call_soon_threadsafe(started.put_nowait, get_ident())
            if not release.wait(5):
                raise TimeoutError()
            return verify(hasher, *args)

        with patch.object(PasswordHasher, "verify", blocked):
            tasks = [asyncio.create_task(self.request(LOGIN, 204, data))
                     for data in (self.credentials, member)]
            try:
                for _ in tasks:
                    self.assertNotEqual(await asyncio.wait_for(started.get(), 3), loop_thread)
                await self.request(ME, 429, method="GET", cookie=admin)
            finally:
                release.set()
                await asyncio.gather(*tasks)
        await self.request(ME, 200, method="GET", cookie=admin)
