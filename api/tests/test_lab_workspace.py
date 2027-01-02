"""In-process workspace requests against isolated synthetic PostgreSQL tables."""

import asyncio
from base64 import b64encode
from contextlib import nullcontext
from datetime import datetime
from hashlib import sha256
from io import BytesIO
import json
import secrets
from threading import Event, get_ident
import unittest
from unittest.mock import patch
from uuid import UUID

from PIL import Image

from api.tests import test_lab_http as auth
from api.lab import jobs, projects, sam_worker, workspace
from api.lab.http import create_app


def original(fmt="PNG"):
    with Image.new("L", (4, 2), 120) as image, BytesIO() as data:
        image.save(data, fmt)
        return data.getvalue()


class WorkspaceTests(unittest.IsolatedAsyncioTestCase):
    # Reuse the auth fixture and its ASGI, cookie, no-store and redaction assertions.
    request = auth.LabHttpTests.request
    admin = auth.LabHttpTests.admin
    table = auth.LabHttpTests.table
    drop_tables = auth.LabHttpTests.drop_tables

    def setUp(self):
        auth.LabHttpTests.setUp(self)
        projects.install_schema(auth.DSN, namespace=self.namespace)
        self.addCleanup(self.drop, "project_shares", "project_edits", "projects")
        jobs.install_jobs(auth.DSN, namespace=self.namespace)
        self.addCleanup(self.drop, "jobs")
        self.projects = projects.ProjectService(auth.DSN, namespace=self.namespace)
        self.jobs = jobs.JobService(auth.DSN, namespace=self.namespace)
        self.app = create_app(auth.ORIGIN, self.identity, projects=self.projects, jobs=self.jobs)

    def drop(self, *names):
        tables = auth.sql.SQL(", ").join(self.table(name) for name in names)
        with auth.psycopg.connect(auth.DSN) as db:
            db.execute(auth.sql.SQL("DROP TABLE {}").format(tables))

    async def lab(self, action, status=200, *, member=False, **fields):
        account = auth.MEMBER if member else auth.ADMIN
        return await self.request("/api/lab/" + action, status, {"account": account, **fields},
                                  cookie=self.member if member else self.cookie)

    async def shared_project(self):
        self.cookie = await self.admin()
        issued = await self.request(auth.INVITE, 200, {"email": auth.MEMBER}, cookie=self.cookie)
        credentials = {"email": auth.MEMBER, "password": secrets.token_urlsafe(24)}
        self.hidden.extend([issued["code"], credentials["password"]])
        await self.request(auth.ACCEPT, 204, {**issued, **credentials})
        self.member = await self.request(auth.LOGIN, 204, credentials)
        project = await self.lab("create", member=True, name="cells",
                                 original=b64encode(original()).decode("ascii"))
        await self.lab("read", 403, id=project["id"])
        await self.lab("share", 204, member=True, id=project["id"], email=auth.ADMIN)
        return project

    async def test_project_round_trip_and_stale_save(self):
        self.cookie = await self.admin()
        data = original()
        encoded = b64encode(data).decode("ascii")
        summary = await self.lab("create", name="cells", original=encoded)
        project_id = summary["id"]
        self.assertEqual(summary, {"id": project_id, "name": "cells", "revision": 1,
                                   "is_owner": True})
        self.assertEqual(await self.lab("projects"), [summary])
        project = await self.lab("read", id=project_id)
        self.assertTrue(project.pop("original") == encoded)
        self.assertEqual(project, {**summary, "sha256": sha256(data).hexdigest(),
                                   "calibration": None, "edits": {"version": 2}})
        save = dict(id=project_id, revision=1, calibration=2.5,
                    edits={"version": 2, "masks": [{"width": 4, "height": 2, "data": "YA=="}]})
        await self.lab("save", 401, account=auth.MEMBER, **save)
        self.assertEqual(await self.lab("save", **save), {"revision": 2})
        await self.lab("save", 409, **dict(save, calibration=None))
        restored = await self.lab("read", id=project_id)
        self.assertTrue(restored.pop("original") == encoded)
        self.assertEqual(restored, {**project, **save, "revision": 2})

    async def test_reader_cannot_write_or_submit_and_revocation_is_immediate(self):
        project = await self.shared_project()
        pid = project["id"]
        self.assertEqual(await self.lab("projects"), [dict(project, is_owner=False)])
        self.assertFalse((await self.lab("read", id=pid))["is_owner"])
        await self.lab("save", 403, id=pid, revision=5, edits={"version": 2}, calibration=None)
        for action in ("share", "revoke"):
            await self.lab(action, 403, id=pid, email=auth.MEMBER)
        await self.lab("submit", 403, id=pid, revision=1, key="no",
                       prompt={"model": "sam", "points": [[2, 1, 1]], "box": None})
        await self.lab("revoke", 204, member=True, id=pid, email=auth.ADMIN)
        self.assertEqual(await self.lab("projects"), [])
        await self.lab("read", 403, id=pid)

    async def test_job_uses_stored_image_and_result_is_private(self):
        pid = (await self.shared_project())["id"]
        prompt = {"model": "sam", "points": [[2, 1, 1]], "box": None}
        submit = dict(id=pid, revision=1, key="fixed", prompt=prompt, member=True)
        await self.lab("submit", 409, **dict(submit, revision=2))
        await self.lab("submit", 400, **submit, image="extra")
        self.assertEqual(await self.lab("history", member=True), [])
        job = await self.lab("submit", **submit)
        self.assertEqual(set(job), {"id", "status", "progress", "created_at", "updated_at"})
        self.assertEqual(str(UUID(job["id"])), job["id"])
        self.assertEqual((job["status"], job["progress"]), ("queued", 0))
        for key in ("created_at", "updated_at"):
            self.assertIsNotNone(datetime.fromisoformat(job[key]).tzinfo)
        self.assertEqual(await self.lab("submit", **submit), job)
        self.assertEqual(await self.lab("history"), [])
        await self.lab("cancel", 403, id=job["id"])
        await self.lab("result", 403, id=job["id"], member=True)

        result = {"masks": [{"width": 4, "height": 2, "data": "YA=="}]}
        received = []

        def fixed(image, request, progress):
            received.append((sha256(image).digest(), request, progress(50)))
            return result

        worker = jobs.JobWorker(auth.DSN, namespace=self.namespace)
        self.assertTrue(await asyncio.to_thread(worker.run_one, fixed))
        self.assertEqual(received, [(sha256(original()).digest(), prompt, True)])
        await self.lab("result", 403, id=job["id"])
        self.assertEqual(await self.lab("result", member=True, id=job["id"]), result)
        finished, = await self.lab("history", member=True)
        self.assertEqual((finished["id"], finished["status"], finished["progress"]),
                         (job["id"], "succeeded", 100))
        other = await self.lab("submit", **dict(submit, key="other"))
        cancelled = await self.lab("cancel", member=True, id=other["id"])
        self.assertEqual(cancelled["status"], "cancelled")
        await self.lab("result", 403, id=other["id"], member=True)

    async def test_bound_proposal_checks_owner_project_grid_and_current_revision(self):
        pid = (await self.shared_project())["id"]
        same = await self.lab("create", member=True, name="copy", original=b64encode(original()).decode())
        prompt = {"model": "sam", "points": [[2, 1, 1]], "box": None}
        fields = dict(member=True, id=pid, revision=1, key="bind", prompt=prompt)
        job = await self.lab("submit", **fields)
        await self.lab("submit", 403, **dict(fields, id=same["id"]))
        query = dict(id=job["id"], project=pid, revision=1, check=False)
        await self.lab("proposal", 403, member=True, **query)
        worker = jobs.JobWorker(auth.DSN, namespace=self.namespace)
        result = {"model": "sam", "requestId": job["id"],
                  "masks": [{"width": 4, "height": 2, "data": "YA=="}]}

        class Fixed:
            def predict(self, request):
                return (((0, 1, 1, 0), (0, 0, 0, 0)),)

        self.assertTrue(sam_worker.run_one(worker, lambda: nullcontext(Fixed())))
        history, = await self.lab("history", member=True)
        self.assertEqual(history["source"], {"project": pid, "revision": 1})
        response = await self.lab("proposal", member=True, **query)
        self.assertEqual(response, dict(id=job["id"], project=pid, revision=1,
                                        sha256=sha256(original()).hexdigest(), result=result))
        await self.lab("proposal", 403, **query)  # shared admin
        await self.lab("proposal", 403, member=True, **dict(query, project=same["id"]))
        await self.lab("proposal", 400, member=True, **dict(query, check=1))
        await self.lab("proposal", 400, member=True, **dict(query, revision=True))
        self.assertIsNone((await self.lab("proposal", member=True, **dict(query, check=True)))["result"])

        # A legacy submission with identical bytes and even a well-formed result stays download-only.
        legacy = self.jobs.submit(self.member.split("=", 1)[1], "old", original(), prompt)
        old_result = dict(result, requestId=str(legacy.id))
        self.assertTrue(worker.run_one(lambda *_: old_result))
        await self.lab("proposal", 403, member=True, **dict(query, id=str(legacy.id)))
        self.assertEqual(await self.lab("result", member=True, id=str(legacy.id)), old_result)
        current = await self.lab("submit", **dict(fields, key="latest"))
        query["id"] = current["id"]
        self.assertTrue(worker.run_one(lambda *_: dict(result, requestId=current["id"])))
        await self.lab("save", member=True, id=pid, revision=1, edits={"version": 2}, calibration=None)
        await self.lab("proposal", 409, member=True, **dict(query, check=True))
        await self.lab("proposal", 403, member=True, **dict(query, revision=2))
        await self.lab("submit", 403, **dict(fields, key="latest", revision=2))

    async def test_job_input_mismatch_never_reaches_adapter(self):
        self.cookie = await self.admin()
        pid = (await self.lab("create", name="cells", original=b64encode(original()).decode()))["id"]
        job = await self.lab("submit", id=pid, revision=1, key="mismatch",
                             prompt={"model": "sam", "points": [[2, 1, 1]], "box": None})
        with auth.psycopg.connect(auth.DSN) as db:
            db.execute(auth.sql.SQL("UPDATE {} SET image = %s WHERE id = %s").format(self.table("jobs")),
                       (original("JPEG"), job["id"]))
        worker = jobs.JobWorker(auth.DSN, namespace=self.namespace)
        called = []
        self.assertTrue(worker.run_one(lambda *_: called.append(True) or {}))
        self.assertEqual(called, [])
        self.assertEqual((await self.lab("history"))[0]["status"], "failed")

    async def test_queue_full_replay_and_cancel(self):
        self.cookie = await self.admin()
        project = await self.lab("create", name="cells", original=b64encode(original()).decode())
        prompt = {"model": "sam", "points": [[2, 1, 1]], "box": None}
        fields = dict(id=project["id"], revision=1, prompt=prompt)
        first = await self.lab("submit", key="first", **fields)
        for i in range(31):
            await self.lab("submit", key=f"fill-{i}", **fields)

        await self.lab("submit", 429, key="next", **fields)
        self.assertEqual(await self.lab("submit", key="first", **fields), first)
        changed = dict(prompt, points=[[1, 1, 1]])
        await self.lab("submit", 403, key="first", **dict(fields, prompt=changed))
        self.assertEqual(len(await self.lab("history")), 32)
        cancelled = await self.lab("cancel", id=first["id"])
        self.assertEqual(cancelled["status"], "cancelled")
        admitted = await self.lab("submit", key="next", **fields)
        self.assertEqual(admitted["status"], "queued")
        await self.lab("submit", 429, key="overflow", **fields)

    async def test_opt_in_exact_routes_and_session_precondition(self):
        path = "/api/lab/projects"
        data = {"account": auth.ADMIN}
        self.cookie = await self.admin()
        enabled = self.app
        for overrides in ({}, {"projects": self.projects}, {"jobs": self.jobs}):
            self.app = create_app(auth.ORIGIN, self.identity, **overrides)
            await self.request(path, 404, data, cookie=self.cookie)
        self.app = enabled
        for unknown in (path + "/", "/api/lab/status", "/api/images/preview", "/api/images/suggest"):
            await self.request(unknown, 404, data, cookie=self.cookie)
        for method in ("GET", "OPTIONS"):
            await self.request(path, 405, method=method, cookie=self.cookie)
        await self.request(path, 401, data)
        await self.request(path, 401, data, cookie=auth.COOKIE + "=bad")
        with patch.object(self.projects, "list_projects") as service:
            await self.lab("projects", 401, account=auth.MEMBER)
            await self.lab("projects", 401, account=auth.ADMIN.upper())
            auth.LabHttpTests.expire(self, "sessions")
            await self.lab("projects", 401)
            service.assert_not_called()

    async def test_transport_and_stream_limits(self):
        cookie = await self.admin()
        path = "/api/lab/projects"
        data = {"account": auth.ADMIN}

        async def post(status, **options):
            return await self.request(path, status, data, cookie=cookie, **options)

        await post(200, change={"sec-fetch-site": "same-origin"})
        await post(403, scheme="http")
        for key, value in (("origin", None), ("origin", "null"), ("host", "elsewhere.test"),
                           ("sec-fetch-site", "cross-site"), ("sec-fetch-site", "same-site")):
            await post(403, change={key: value})
        for key, value in (("host", auth.HOST), ("origin", auth.ORIGIN),
                           ("sec-fetch-site", "same-origin")):
            await post(403, change={key: value}, extra=[(key, value)])
        for key, value in (("cookie", cookie), ("authorization", "Bearer x"),
                           ("content-encoding", "gzip"), ("content-type", "application/json"),
                           ("content-length", "2"), ("transfer-encoding", "gzip")):
            await post(400, extra=[(key, value)])
        await post(400, change={"cookie": cookie + "; " + cookie})
        await post(400, query=b"x=1")
        await post(415, change={"content-type": "text/plain"})
        await post(400, extra=[("content-length", "2"), ("transfer-encoding", "chunked")])
        await post(413, change={"content-length": "16385"}, chunks=[])
        chunks = [b" " * 16384, b"x", b"unread"]
        await post(413, chunks=chunks)
        self.assertEqual(chunks, [b"unread"])
        for action in ("create", "save"):
            await self.request("/api/lab/" + action, 413, cookie=cookie, chunks=[],
                               change={"content-length": str(48 * 1024 * 1024)})
        for raw in (b"", b"[]", b"{}", b"\xff", b"[" * 1500,
                    b'{"account":"a","account":"b"}', br'{"account":"\ud800"}'):
            await post(400, chunks=[raw])

    async def test_image_and_field_validation(self):
        self.cookie = await self.admin()
        for fmt in ("PNG", "JPEG", "TIFF"):
            encoded = b64encode(original(fmt)).decode("ascii")
            body = json.dumps(dict(account=auth.ADMIN, name=fmt, original=encoded)).encode()
            info = await self.request("/api/lab/create", 200, cookie=self.cookie,
                                      chunks=[body[:5], body[5:], b" " * 16384])
            self.assertTrue((await self.lab("read", id=info["id"]))["original"] == encoded)
        for value in (None, "", "AA", "AA==\n", "AA===", "AB==", "_w==", "あ", "data:,AA=="):
            await self.lab("create", 400, name="invalid", original=value)
        with patch.object(workspace, "MAX_BYTES", 2):
            await self.lab("create", 413, name="large", original="AAAA")
        await self.lab("create", 403, name="invalid", original="AA==")
        await self.lab("create", 400, name="cells", original=encoded, owner=1)
        await self.lab("create", 400, name=False, original=encoded)
        for value in (False, 1, None, "bad", info["id"].replace("-", "")):
            await self.lab("result", 400, id=value)
            await self.lab("read", 400, id=value)
        pid = info["id"]
        save = dict(id=pid, revision=1, calibration=None, edits={"version": 2})
        for key, value in (("calibration", True), ("calibration", 0), ("calibration", "2"),
                           ("edits", []), ("edits", {"version": True}), ("revision", True),
                           ("revision", 1.0), ("revision", 0), ("edits", {"version": 2, "x": "a\0"})):
            await self.lab("save", 400, **dict(save, **{key: value}))
        raw = json.dumps({"account": auth.ADMIN, **save}).encode()
        for bad in (b'1,"version":2', b"Infinity", b"NaN", b"1e999", br'"\ud800"'):
            await self.request("/api/lab/save", 400, cookie=self.cookie,
                               chunks=[raw.replace(b'"version": 2', b'"version": ' + bad)])
        self.assertEqual((await self.lab("read", id=pid))["revision"], 1)

    async def test_browser_prompt_and_job_key(self):
        self.cookie = await self.admin()
        project = await self.lab("create", name="one", original=b64encode(original()).decode())
        prompt = {"model": "sam", "points": [[0, 0, 1]], "box": None}
        fields = dict(id=project["id"], revision=1, key="one", prompt=prompt)
        for change in ({"model": "sam2.1"}, {"path": "x"}, {"box": [0, 0, 1, 1]},
                       {"points": []}, {"points": [[0, 0, 1], [1, 1, 1]]},
                       {"points": [[0, 0, 0]]}, {"points": [[True, 1, 1]]},
                       {"points": [[0, 2, 1]]}, {"points": [[4, 0, 1]]}):
            await self.lab("submit", 400, **dict(fields, prompt={**prompt, **change}))
        with patch.object(workspace, "MAX_IMAGE_BYTES", 1):
            await self.lab("submit", 413, **fields)
        for key in (None, "", "../x", "a" * 129):
            await self.lab("submit", 400, **dict(fields, key=key))
        self.assertEqual(await self.lab("history"), [])

    async def test_shared_slots_and_generic_errors(self):
        self.cookie = await self.admin()
        loop = asyncio.get_running_loop()
        started = asyncio.Queue()
        release = Event()

        def block(session):
            loop.call_soon_threadsafe(started.put_nowait, get_ident())
            if not release.wait(5):
                raise TimeoutError()
            return []

        with patch.object(self.projects, "list_projects", block):
            tasks = [asyncio.create_task(self.lab("projects")) for _ in range(2)]
            try:
                for _ in tasks:
                    self.assertNotEqual(await asyncio.wait_for(started.get(), 3), get_ident())
                await self.request(auth.ME, 429, cookie=self.cookie, method="GET")
                await self.lab("history", 429)
            finally:
                release.set()
                await asyncio.gather(*tasks)
        encoded = b64encode(original()).decode("ascii")
        self.hidden.append(encoded)
        with self.assertNoLogs("api.lab", level="DEBUG"), patch.object(
            self.projects, "create", side_effect=RuntimeError(self.cookie + encoded)
        ):
            await self.lab("create", 503, name="cells", original=encoded)
        self.assertEqual(await self.lab("projects"), [])
