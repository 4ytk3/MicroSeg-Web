"""Synthetic integration tests. Only use a disposable PostgreSQL database."""

from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import os
import secrets
from threading import Barrier, Event
from time import monotonic, sleep
import unittest
from unittest.mock import patch
from uuid import uuid4


DSN = os.environ.get("MICROSEG_TEST_DSN", "").strip()
if not DSN:
    raise unittest.SkipTest("MICROSEG_TEST_DSN is unset")
try:
    import argon2
    import psycopg
    from psycopg import sql
except ImportError:
    raise unittest.SkipTest("requires the lab extra") from None

from api.lab.identity import IdentityService
from api.lab import jobs
from api.lab.offline import bootstrap_admin, install_schema


IMAGE = b"P5\n2 2\n255\n\x00\xff\xff\x00"
PROMPT = {"model": "sam", "points": [[0, 1, 1]], "box": None}
RESULT = {"masks": [{"width": 2, "height": 2, "data": "YA=="}]}
REPEATABLE_READ_DSN = psycopg.conninfo.make_conninfo(
    DSN, options=r"-c default_transaction_isolation=repeatable\ read"
)


class JobTests(unittest.TestCase):
    def setUp(self):
        self.namespace = "test_jobs_" + uuid4().hex
        install_schema(DSN, namespace=self.namespace)
        self.addCleanup(self.drop_tables)
        jobs.install_jobs(DSN, namespace=self.namespace)
        self.jobs = jobs.JobService(DSN, namespace=self.namespace)
        self.worker = jobs.JobWorker(DSN, namespace=self.namespace)
        self.identity = IdentityService(DSN, namespace=self.namespace)
        password = secrets.token_urlsafe(24)
        email = "admin@example.test"
        bootstrap_admin(DSN, email, password, namespace=self.namespace)
        self.session = self.identity.login(email, password)

    def table(self, name):
        return sql.Identifier("public", f"{self.namespace}_{name}")

    def drop_tables(self):
        names = ("jobs", "sessions", "invitations", "users", "bootstrap", "login_limits")
        tables = sql.SQL(", ").join(self.table(name) for name in names)
        with psycopg.connect(DSN) as db:
            db.execute(sql.SQL("DROP TABLE IF EXISTS {}").format(tables))

    def test_queued_input_survives_restart_and_result_is_durable(self):
        job = self.jobs.submit(self.session, "first", IMAGE, PROMPT)
        self.assertEqual((job.status, job.progress), ("queued", 0))
        seen = []

        def infer(image, prompt, progress):
            seen.append((image, prompt))
            progress(40)
            return RESULT

        worker = jobs.JobWorker(DSN, namespace=self.namespace)
        self.assertTrue(worker.run_one(infer))
        self.assertFalse(worker.run_one(infer))
        self.assertEqual(seen, [(IMAGE, PROMPT)])
        fresh = jobs.JobService(DSN, namespace=self.namespace)
        done = fresh.status(self.session, job.id)
        self.assertEqual((done.status, done.progress), ("succeeded", 100))
        self.assertEqual(fresh.result(self.session, job.id), RESULT)
        self.assertEqual(fresh.history(self.session), [done])

    def submit(self, key="first"):
        return self.jobs.submit(self.session, key, IMAGE, PROMPT)

    def test_private_even_from_admin_and_revoked_sessions_denied(self):
        password = secrets.token_urlsafe(24)
        email = "member@example.test"
        token = self.identity.invite(self.session, email)
        self.identity.accept_invitation(token, email, password)
        member = self.identity.login(email, password)
        private = self.jobs.submit(member, "first", IMAGE, PROMPT)
        own = self.submit()
        self.assertNotEqual(own.id, private.id)
        self.assertEqual(self.jobs.history(member), [private])
        self.assertEqual(self.jobs.history(self.session), [own])
        self.assertNotIn("image", vars(private))
        self.assertNotIn("prompt", vars(private))
        self.assertNotIn("result", vars(private))
        with self.assertRaises(jobs.JobError):
            self.jobs.cancel(self.session, private.id)
        with self.assertRaises(jobs.JobError):
            self.jobs.result(member, private.id)
        self.worker.run_one(lambda *_: RESULT)
        self.assertEqual(self.jobs.result(member, private.id), RESULT)
        self.identity.logout(member)
        for operation in (self.jobs.status, self.jobs.result, self.jobs.cancel):
            for session, job_id in [(self.session, private.id), (member, private.id),
                                    (self.session, uuid4()), ("", own.id)]:
                with self.assertRaisesRegex(jobs.JobError, "^Job request denied$"):
                    operation(session, job_id)
        with self.assertRaises(jobs.JobError):
            self.jobs.history(member)
        with self.assertRaises(jobs.JobError):
            self.jobs.submit(member, "next", IMAGE, PROMPT)

    def test_replay_before_and_after_completion_and_mismatch(self):
        first = self.submit()
        reordered = dict(reversed(list(PROMPT.items())))
        self.assertEqual(self.jobs.submit(self.session, "first", IMAGE, reordered), first)
        self.worker.run_one(lambda *_: RESULT)
        replay = self.submit()
        self.assertEqual((replay.id, replay.status), (first.id, "succeeded"))
        for image, prompt in [(IMAGE + b"x", PROMPT), (IMAGE, dict(PROMPT, model="sam2.1"))]:
            with self.assertRaises(jobs.JobError):
                self.jobs.submit(self.session, "first", image, prompt)
        self.assertEqual(self.jobs.history(self.session), [replay])
        self.assertFalse(self.worker.run_one(lambda *_: self.fail("replayed")))

    def race(self, operation):
        start = Barrier(2, timeout=10)

        def attempt(i):
            start.wait()
            try:
                return operation(i)
            except jobs.JobError:
                return None

        with ThreadPoolExecutor(max_workers=2) as pool:
            return list(pool.map(attempt, range(2)))

    def test_concurrent_submits_deduplicate_and_enforce_capacity(self):
        with patch.object(jobs, "MAX_ACTIVE", 2):
            same = self.race(lambda _: self.submit())
            self.assertIsNotNone(same[0])
            self.assertEqual(*same)
            different = self.race(lambda i: self.submit(f"last-{i}"))
            self.assertEqual(different.count(None), 1)
            self.assertEqual(self.submit(), same[0])
            with self.assertRaises(jobs.JobError):
                self.submit("over")
            cancelled = self.jobs.cancel(self.session, same[0].id)
            self.assertEqual(cancelled.status, "cancelled")
            self.assertEqual(self.submit(), cancelled)
            self.assertEqual(self.submit("over").status, "queued")

    def race_repeatable_read_submits(self, keys):
        service = jobs.JobService(REPEATABLE_READ_DSN, namespace=self.namespace)
        principal = jobs._principal
        authenticated = Barrier(2, timeout=10)

        def authenticate(execute, session):
            owner = principal(execute, session)
            # Both authentication queries must finish before either admission lock.
            authenticated.wait()
            return owner

        with patch.object(jobs, "_principal", authenticate):
            return self.race(lambda i: service.submit(self.session, keys[i], IMAGE, PROMPT))

    def test_repeatable_read_last_slot(self):
        for i in range(jobs.MAX_ACTIVE - 1):
            self.submit(f"queued-{i}")
        results = self.race_repeatable_read_submits(("last-a", "last-b"))
        self.assertEqual(len(self.jobs.history(self.session)), jobs.MAX_ACTIVE)
        self.assertEqual(results.count(None), 1)

    def test_repeatable_read_identical_submissions(self):
        first, second = self.race_repeatable_read_submits(("same", "same"))
        self.assertIsNotNone(first)
        self.assertEqual(first, second)
        self.assertEqual(self.jobs.history(self.session), [first])

    def test_payload_bounds_and_no_paths(self):
        for key in ("", " ", "x" * 129, None):
            with self.assertRaises(jobs.JobError):
                self.submit(key)
        for image in (b"", "local.tif", b"x" * (jobs.MAX_IMAGE_BYTES + 1)):
            with self.assertRaises(jobs.JobError):
                self.jobs.submit(self.session, "test", image, PROMPT)
        for prompt in ([], {"path": "local.tif"}, dict(PROMPT, model="../model"),
                       dict(PROMPT, points=[["local.tif", 1, 1]]),
                       dict(PROMPT, box=[0, 0, 1, float("nan")]),
                       dict(PROMPT, points=[[0, 1, 1]] * 10000)):
            with self.assertRaises(jobs.JobError):
                self.jobs.submit(self.session, "test", IMAGE, prompt)
        self.assertEqual(self.jobs.history(self.session), [])

    def test_cancel_queued_skips_execution(self):
        first = self.submit()
        second = self.submit("second")
        cancelled = self.jobs.cancel(self.session, first.id)
        self.assertEqual(cancelled.status, "cancelled")
        self.assertEqual(self.jobs.cancel(self.session, first.id), cancelled)
        self.assertTrue(self.worker.run_one(lambda *_: RESULT))
        self.assertFalse(self.worker.run_one(lambda *_: RESULT))
        self.assertEqual(self.jobs.cancel(self.session, second.id).status, "succeeded")
        with self.assertRaises(jobs.JobError):
            self.jobs.result(self.session, first.id)

    def test_running_cancel_keeps_gpu_until_return_and_discards_result(self):
        first = self.submit()
        second = self.submit("second")
        started, cancelled, observed, finish = Event(), Event(), Event(), Event()
        reports = []

        def infer(image, prompt, progress):
            reports.extend([progress(45), progress(20)])
            started.set()
            cancelled.wait(10)
            reports.append(progress(80))
            observed.set()
            finish.wait(10)  # Ignore cancellation and eventually return a result.
            return RESULT

        other = jobs.JobWorker(DSN, namespace=self.namespace)
        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(self.worker.run_one, infer)
            try:
                self.assertTrue(started.wait(10))
                running = self.jobs.status(self.session, first.id)
                self.assertEqual((running.status, running.progress), ("running", 45))
                self.assertEqual(self.jobs.cancel(self.session, first.id).status, "cancelling")
                cancelled.set()
                self.assertTrue(observed.wait(10))
                self.assertEqual(reports, [True, True, False])
                self.assertFalse(other.run_one(lambda *_: RESULT))
                with self.assertRaises(jobs.JobError):
                    other.reconcile(gpu_idle=True)
                self.assertEqual(self.jobs.status(self.session, second.id), second)
            finally:
                cancelled.set()
                finish.set()
            self.assertTrue(future.result(timeout=10))
        done = self.jobs.status(self.session, first.id)
        self.assertEqual((done.status, done.progress), ("cancelled", 45))
        with self.assertRaises(jobs.JobError):
            self.jobs.result(self.session, first.id)
        self.assertTrue(other.run_one(lambda *_: RESULT))

    def test_repeatable_read_completion_waits_for_cancellation_then_advances_queue(self):
        first = self.submit()
        second = self.submit("second")
        worker = jobs.JobWorker(REPEATABLE_READ_DSN, namespace=self.namespace)
        started, finish = Event(), Event()
        owner = self.jobs._owner

        def infer(*_):
            started.set()
            finish.wait(10)
            return RESULT

        @contextmanager
        def hold_cancellation(*args, **kwargs):
            with owner(*args, **kwargs) as transaction:
                yield transaction
                # Keep cancel's row lock until PostgreSQL sees the completion waiting.
                execute, _, _ = transaction
                finish.set()
                deadline = monotonic() + 10
                while not execute("""
                    SELECT EXISTS (SELECT FROM pg_locks
                        WHERE NOT granted AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))
                """).fetchone()[0]:
                    if monotonic() >= deadline:
                        self.fail("completion did not wait for cancellation")
                    sleep(0.01)

        with ThreadPoolExecutor(max_workers=1) as pool:
            future = pool.submit(worker.run_one, infer)
            try:
                self.assertTrue(started.wait(10))
                with patch.object(self.jobs, "_owner", hold_cancellation):
                    self.assertEqual(self.jobs.cancel(self.session, first.id).status, "cancelling")
            finally:
                finish.set()
            self.assertTrue(future.result(timeout=10))
        self.assertEqual(self.jobs.status(self.session, first.id).status, "cancelled")
        with self.assertRaises(jobs.JobError):
            self.jobs.result(self.session, first.id)
        self.assertTrue(worker.run_one(lambda *_: RESULT))
        self.assertEqual(self.jobs.result(self.session, second.id), RESULT)

    def test_repeatable_read_cancel_after_concurrent_progress(self):
        job = self.submit()
        service = jobs.JobService(REPEATABLE_READ_DSN, namespace=self.namespace)
        principal = jobs._principal
        observed = []

        def infer(image, prompt, progress):
            def authenticate(execute, session):
                owner = principal(execute, session)
                # Commit a worker update between cancellation's authentication and UPDATE.
                observed.append(progress(45))
                return owner

            with patch.object(jobs, "_principal", authenticate):
                observed.append(service.cancel(self.session, job.id).status)
            return RESULT

        self.assertTrue(self.worker.run_one(infer))
        self.assertEqual(observed, [True, "cancelling"])
        done = self.jobs.status(self.session, job.id)
        self.assertEqual((done.status, done.progress), ("cancelled", 45))

    def test_one_claim_across_racing_workers(self):
        first = self.submit()
        calls = []

        def run(_):
            worker = jobs.JobWorker(DSN, namespace=self.namespace)
            return worker.run_one(lambda *args: calls.append(args[0]) or RESULT)

        self.assertCountEqual(self.race(run), [True, False])
        self.assertEqual(calls, [IMAGE])
        self.assertEqual(self.jobs.result(self.session, first.id), RESULT)

    def test_oom_failure_and_bad_results_are_generic_and_release_slot(self):
        def fail(*_):
            raise RuntimeError("private diagnostic")

        def oom(*_):
            raise MemoryError("private diagnostic")

        with self.assertNoLogs("api.lab", level="DEBUG"), patch.object(jobs, "MAX_RESULT_BYTES", 128):
            for i, infer in enumerate([fail, oom, lambda *_: {"x": float("nan")},
                                       lambda *_: {"data": "x" * 128}, lambda *_: None]):
                job = self.submit(str(i))
                self.assertTrue(self.worker.run_one(infer))
                done = self.jobs.status(self.session, job.id)
                self.assertEqual(done.status, "failed")
                self.assertNotIn("private diagnostic", repr(done))
                with self.assertRaises(jobs.JobError):
                    self.jobs.result(self.session, job.id)
                self.assertEqual(self.submit(str(i)), done)
            good = self.submit("good")
            self.assertTrue(self.worker.run_one(lambda *_: RESULT))
            self.assertEqual(self.jobs.result(self.session, good.id), RESULT)

    def test_interrupted_claim_requires_explicit_reconciliation_after_restart(self):
        first = self.submit()
        second = self.submit("second")

        def crash(*_):
            raise SystemExit

        with self.assertRaises(SystemExit):
            self.worker.run_one(crash)
        fresh = jobs.JobWorker(DSN, namespace=self.namespace)
        self.assertFalse(fresh.run_one(lambda *_: RESULT))
        with self.assertRaises(jobs.JobError):
            fresh.reconcile(gpu_idle=False)
        self.assertEqual(fresh.reconcile(gpu_idle=True), 1)
        self.assertEqual(fresh.reconcile(gpu_idle=True), 0)
        self.assertEqual(self.submit().status, "unknown")
        with self.assertRaises(jobs.JobError):
            self.jobs.result(self.session, first.id)
        self.assertEqual(self.jobs.status(self.session, second.id), second)
        self.assertTrue(fresh.run_one(lambda *_: RESULT))
        self.assertFalse(fresh.run_one(lambda *_: RESULT))
        self.assertEqual(self.jobs.result(self.session, second.id), RESULT)

    def test_losing_db_session_during_execution_blocks_next_worker(self):
        first = self.submit()
        second = self.submit("second")
        connect = psycopg.connect
        sessions = []
        observations = []

        def capture(*args, **kwargs):
            db = connect(*args, **kwargs)
            sessions.append(db)
            return db

        def lock_available():
            with connect(DSN) as db:
                return db.execute("SELECT pg_try_advisory_lock(%s)", (jobs._GPU_LOCK,)).fetchone()[0]

        def infer(image, prompt, progress):
            progress(10)
            observations.append(lock_available())
            sessions[0].close()  # Drop only this test's worker session, leaving Python alive.
            observations.append(lock_available())
            other = jobs.JobWorker(DSN, namespace=self.namespace)
            observations.append(other.run_one(lambda *_: RESULT))
            return RESULT

        with patch.object(psycopg, "connect", side_effect=capture):
            with self.assertRaisesRegex(jobs.JobError, "^Job request denied$"):
                self.worker.run_one(infer)
        self.assertEqual(observations, [False, True, False])
        self.assertEqual(self.jobs.status(self.session, second.id), second)
        self.assertEqual(self.worker.reconcile(gpu_idle=True), 1)
        self.assertEqual(self.jobs.status(self.session, first.id).status, "unknown")
        with self.assertRaises(jobs.JobError):
            self.jobs.result(self.session, first.id)

    def test_stale_claim_cannot_publish_progress_or_result(self):
        job = self.submit()
        reports = []

        def infer(image, prompt, progress):
            with psycopg.connect(DSN) as db:
                db.execute(sql.SQL("UPDATE {} SET claim = %s WHERE id = %s").format(self.table("jobs")),
                           (uuid4(), job.id))
            reports.append(progress(80))
            return RESULT

        with self.assertRaises(jobs.JobError):
            self.worker.run_one(infer)
        self.assertEqual(reports, [False])
        self.assertEqual(self.jobs.status(self.session, job.id).progress, 0)
        with self.assertRaises(jobs.JobError):
            self.jobs.result(self.session, job.id)

    def test_claim_and_cancel_race_never_resurrects_cancelled_job(self):
        def race_cancel(i):
            if i:
                return self.jobs.cancel(self.session, job.id).status
            return self.worker.run_one(lambda *_: calls.append(job.id) or RESULT)

        for index in range(5):
            job = self.submit(str(index))
            calls = []
            claimed, cancellation = self.race(race_cancel)
            self.assertIn(cancellation, ("cancelling", "cancelled", "succeeded"))
            self.assertIs(claimed, cancellation != "cancelled")
            # Cancellation between the claim and progress(0) skips the callable.
            if cancellation == "cancelling":
                self.assertIn(calls, ([], [job.id]))
            else:
                self.assertEqual(calls, [job.id] if claimed else [])
            final = self.jobs.status(self.session, job.id)
            if cancellation == "succeeded":
                self.assertEqual(self.jobs.result(self.session, job.id), RESULT)
            else:
                self.assertEqual(final.status, "cancelled")
                with self.assertRaises(jobs.JobError):
                    self.jobs.result(self.session, job.id)
            self.assertFalse(self.worker.run_one(lambda *_: RESULT))

    def test_running_and_cancelling_use_capacity_and_replay_original(self):
        with patch.object(jobs, "MAX_ACTIVE", 1):
            first = self.submit()
            seen = []

            def infer(*_):
                for state in ("running", "cancelling"):
                    current = self.submit()
                    seen.append((current.status, current.id))
                    with self.assertRaises(jobs.JobError):
                        self.submit("over")
                    self.jobs.cancel(self.session, first.id)
                seen.append("done")
                return RESULT

            self.assertTrue(self.worker.run_one(infer))
            self.assertEqual(seen, [("running", first.id), ("cancelling", first.id), "done"])
            self.assertEqual(self.submit("over").status, "queued")

    def test_no_reinstall_or_implicit_connection(self):
        job = self.submit()
        with self.assertRaises(jobs.JobError):
            jobs.install_jobs(DSN, namespace=self.namespace)
        self.assertEqual(self.jobs.history(self.session), [job])
        with patch.object(psycopg, "connect") as connect:
            with self.assertRaises(jobs.JobError):
                jobs.JobWorker(" ").run_one(lambda *_: RESULT)
            with self.assertRaises(jobs.JobError):
                jobs.install_jobs(DSN, namespace="bad.namespace")
            connect.assert_not_called()
