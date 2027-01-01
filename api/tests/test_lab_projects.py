"""Synthetic project integration tests for a disposable PostgreSQL database."""

from concurrent.futures import ThreadPoolExecutor
from hashlib import sha256
from io import BytesIO
import os
import secrets
from threading import Barrier
import unittest
from unittest.mock import patch
from uuid import uuid4

from PIL import Image

DSN = os.environ.get("MICROSEG_TEST_DSN", "").strip()
if not DSN:
    raise unittest.SkipTest("MICROSEG_TEST_DSN is unset")
try:
    import argon2
    import psycopg
    from psycopg import sql
except ImportError:
    raise unittest.SkipTest("requires the lab extra") from None

from api import preview
from api.lab import offline, projects
from api.lab.identity import IdentityError, IdentityService


ADMIN = "admin@example.test"
OWNER = "owner@example.test"
EDITS = {"version": 1, "polygons": [{"points": [[0, 0], [4, 0], [4, 2]]}]}


def original(fmt="PNG"):
    with Image.new("L", (4, 2), 120) as image, BytesIO() as data:
        image.save(data, fmt)
        return data.getvalue()


class ProjectTests(unittest.TestCase):
    def setUp(self):
        self.namespace = "test_projects_" + uuid4().hex
        offline.install_schema(DSN, namespace=self.namespace)
        self.addCleanup(self.drop, "sessions", "invitations", "users", "bootstrap", "login_limits")
        projects.install_schema(DSN, namespace=self.namespace)
        self.addCleanup(self.drop, "project_shares", "project_edits", "projects")
        self.service = projects.ProjectService(DSN, namespace=self.namespace)
        self.identity = IdentityService(DSN, namespace=self.namespace)
        password = secrets.token_urlsafe(24)
        offline.bootstrap_admin(DSN, ADMIN, password, namespace=self.namespace)
        self.admin = self.identity.login(ADMIN, password)
        invite = self.identity.invite(self.admin, OWNER)
        password = secrets.token_urlsafe(24)
        self.identity.accept_invitation(invite, OWNER, password)
        self.owner = self.identity.login(OWNER, password)

    def table(self, name):
        return sql.Identifier("public", f"{self.namespace}_{name}")

    def drop(self, *names):
        tables = sql.SQL(", ").join(self.table(name) for name in names)
        with psycopg.connect(DSN) as db:
            db.execute(sql.SQL("DROP TABLE {}").format(tables))

    def create(self):
        return self.service.create(self.owner, "Sample", original(), 2.5, EDITS)

    def test_offline_install_is_explicit_and_digest_is_enforced(self):
        item = self.create()
        with self.assertRaises(ValueError):
            projects.install_schema("", namespace=self.namespace)
        with self.assertRaises(psycopg.errors.DuplicateTable):
            projects.install_schema(DSN, namespace=self.namespace)
        with self.assertRaises(psycopg.errors.CheckViolation), psycopg.connect(DSN) as db:
            db.execute(sql.SQL("UPDATE {} SET original = %s WHERE id = %s").format(
                self.table("projects")), (original("JPEG"), item.id))
        self.assertEqual(self.service.read(self.owner, item.id).original, original())

    def test_no_project_or_recipient_disclosure(self):
        item = self.create()
        with self.assertNoLogs("api.lab", level="DEBUG"):
            for project_id in (item.id, str(uuid4()), self.admin, None):
                with self.assertRaises(projects.ProjectError) as denied:
                    self.service.read(self.admin, project_id)
                self.assertEqual(str(denied.exception), "Project request denied")
            with self.assertRaises(projects.ProjectError) as denied:
                self.service.update_edits(self.admin, item.id, 42, None, EDITS)
            self.assertIs(type(denied.exception), projects.ProjectError)
            for email in (OWNER, "missing@example.test"):
                self.assertIsNone(self.service.share(self.owner, item.id, email))
            with psycopg.connect(DSN) as db:
                count = db.execute(sql.SQL("SELECT count(*) FROM {}").format(
                    self.table("project_shares"))).fetchone()
            self.assertEqual(count, (0,))
            self.service.share(self.owner, item.id, ADMIN)
            shared = self.service.read(self.admin, item.id)
            for secret in (self.admin, self.owner, ADMIN, OWNER, DSN):
                self.assertFalse(secret in str(vars(shared)))

    def test_private_even_from_admin_then_read_only_then_private(self):
        service = self.service
        item = self.create()
        other = service.create(self.admin, "Other", original(), None, EDITS)
        self.assertEqual(service.list_projects(self.owner), [item])
        self.assertEqual(service.list_projects(self.admin), [other])
        self.assertTrue(item.is_owner)
        self.assertEqual(item.revision, 1)
        with self.assertRaises(projects.ProjectError):
            service.read(self.admin, item.id)
        with self.assertRaises(projects.ProjectError):
            service.share(self.admin, item.id, ADMIN)

        for email in ("absent@example.test", OWNER, " ADMIN@example.test ", ADMIN):
            self.assertIsNone(service.share(self.owner, item.id, email))
        self.assertCountEqual([p.id for p in service.list_projects(self.admin)], [item.id, other.id])
        shared = service.read(self.admin, item.id)
        self.assertFalse(shared.is_owner)
        self.assertEqual(shared.original, original())
        self.assertEqual(shared.edits, EDITS)
        self.assertEqual(shared.calibration, 2.5)
        with self.assertRaises(projects.ProjectError):
            service.update_edits(self.admin, item.id, 1, None, {"version": 2})
        for operation in (service.share, service.revoke):
            with self.assertRaises(projects.ProjectError):
                operation(self.admin, item.id, ADMIN)
        for email in ("absent@example.test", ADMIN, ADMIN):
            self.assertIsNone(service.revoke(self.owner, item.id, email))
        with self.assertRaises(projects.ProjectError):
            service.read(self.admin, item.id)
        self.assertEqual(service.list_projects(self.admin), [other])
        self.assertEqual(service.read(self.owner, item.id).revision, 1)

    def test_in_flight_revocation_blocks_both_read_paths(self):
        item = self.create()
        self.service.share(self.owner, item.id, ADMIN)
        dsn = psycopg.conninfo.make_conninfo(DSN, options="-c lock_timeout=150ms")
        reader = projects.ProjectService(dsn, namespace=self.namespace)
        self.assertEqual(reader.read(self.admin, item.id).original, original())
        # Hold a DELETE open. A plain snapshot would still expose the grant.
        with psycopg.connect(DSN) as db:
            db.execute(sql.SQL("DELETE FROM {} WHERE project_id = %s").format(
                self.table("project_shares")), (item.id,))
            with self.assertRaises(projects.ProjectError):
                reader.read(self.admin, item.id)
            with self.assertRaises(projects.ProjectError):
                reader.list_projects(self.admin)
        self.assertEqual(reader.list_projects(self.admin), [])
        with self.assertRaises(projects.ProjectError):
            reader.read(self.admin, item.id)

    def test_original_and_versioned_edits_survive_reconnect_and_stale_save(self):
        for fmt in ("PNG", "JPEG", "TIFF"):
            with self.subTest(fmt=fmt):
                data = original(fmt)
                item = self.service.create(self.owner, "  試料  ", data, None, EDITS)
                saved = {"version": 2, "mask": {"width": 4, "height": 2, "data": "gQ=="}}
                self.assertEqual(self.service.update_edits(self.owner, item.id, 1, 0.5, saved), 2)
                fresh = projects.ProjectService(DSN, namespace=self.namespace)
                with self.assertRaises(projects.RevisionConflict):
                    fresh.update_edits(self.owner, item.id, 1, 3, EDITS)
                project = fresh.read(self.owner, item.id)
                self.assertEqual((project.name, project.revision), ("試料", 2))
                self.assertEqual(project.original, data)
                self.assertEqual(project.sha256, sha256(data).hexdigest())
                self.assertEqual((project.calibration, project.edits), (0.5, saved))
                with psycopg.connect(DSN) as db:
                    rows = db.execute(sql.SQL(
                        "SELECT revision, calibration, edits FROM {} WHERE project_id = %s ORDER BY revision"
                    ).format(self.table("project_edits")), (item.id,)).fetchall()
                self.assertEqual(rows, [(1, None, EDITS), (2, 0.5, saved)])

    def test_logout_and_expiration(self):
        item = self.create()
        self.service.share(self.owner, item.id, ADMIN)
        self.identity.logout(self.owner)
        with self.assertRaises(IdentityError):
            self.create()
        with self.assertRaises(IdentityError):
            self.service.update_edits(self.owner, item.id, 1, None, EDITS)
        for operation in (self.service.share, self.service.revoke):
            with self.assertRaises(IdentityError):
                operation(self.owner, item.id, ADMIN)
        with psycopg.connect(DSN) as db:
            db.execute(sql.SQL("UPDATE {} SET expires_at = clock_timestamp()").format(self.table("sessions")))
        for token in (self.owner, self.admin, secrets.token_urlsafe(32), ""):
            with self.assertRaises(IdentityError):
                self.service.read(token, item.id)
            with self.assertRaises(IdentityError):
                self.service.list_projects(token)

    def test_live_session_stays_locked_during_preview(self):
        dsn = psycopg.conninfo.make_conninfo(DSN, options="-c lock_timeout=150ms")
        other_connection = IdentityService(dsn, namespace=self.namespace)
        render = preview.render_preview

        def render_during_logout(data):
            with self.assertRaises(psycopg.errors.LockNotAvailable):
                other_connection.logout(self.owner)
            return render(data)

        with patch.object(preview, "render_preview", side_effect=render_during_logout) as renderer:
            item = self.create()
            renderer.assert_called_once()
        other_connection.logout(self.owner)
        with self.assertRaises(IdentityError):
            self.service.read(self.owner, item.id)

    def test_reject_invalid_input_without_partial_writes(self):
        for name in (" ", "../sample", "C:\\file", "a\x00", "a\nname", "a" * 121, None):
            with self.assertRaises(projects.ProjectError):
                self.service.create(self.owner, name, original(), None, EDITS)
        for data in (b"", "file.png", original()[:-5], original("GIF"), bytes(preview.MAX_BYTES + 1)):
            with self.assertRaises(projects.ProjectError):
                self.service.create(self.owner, "Sample", data, None, EDITS)
        for scale in (0, -2, True, "1", float("nan"), float("inf")):
            with self.assertRaises(projects.ProjectError):
                self.service.create(self.owner, "Sample", original(), scale, EDITS)
        self.assertEqual(self.service.list_projects(self.owner), [])
        item = self.create()
        deep = []
        for _ in range(64):
            deep = [deep]
        for edits in (None, [], {}, {"version": True}, {"version": -1}, {"version": 1, 1: 2},
                      {"version": 1, "x": deep}, {"version": 1, "x": (1, 2)},
                      {"version": 1, "x": float("nan")}, {"version": 1, "x": "\ud800"},
                      {"version": 1, "x": "\x00"}, {"version": 1, "data": "x" * projects.MAX_EDIT_BYTES}):
            with self.assertRaises(projects.ProjectError):
                self.service.update_edits(self.owner, item.id, 1, None, edits)
        for revision in (True, 1.0, 0, -1, "1"):
            with self.assertRaises(projects.ProjectError):
                self.service.update_edits(self.owner, item.id, revision, None, EDITS)
        with self.assertRaises(projects.ProjectError):
            self.service.share(self.owner, item.id, ADMIN + ", " + OWNER)
        self.assertEqual(self.service.read(self.owner, item.id).revision, 1)

    def test_json_number_round_trip(self):
        edits = {"version": 1, "measurement": 1e30}
        item = self.service.create(self.owner, "Sample", original(), None, edits)
        self.assertEqual(self.service.read(self.owner, item.id).edits, edits)

    def test_racing_saves_have_one_winner(self):
        item = self.create()
        start = Barrier(2, timeout=10)

        def save(value):
            start.wait()
            try:
                return self.service.update_edits(self.owner, item.id, 1, value, {"version": 2, "n": value})
            except projects.RevisionConflict:
                return None

        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(save, [1, 2]))
        self.assertCountEqual(results, [None, 2])
        saved = self.service.read(self.owner, item.id)
        winner = results.index(2) + 1
        self.assertEqual((saved.revision, saved.calibration, saved.edits["n"]), (2, winner, winner))
