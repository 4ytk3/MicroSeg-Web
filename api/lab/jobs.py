"""Private PostgreSQL inference jobs and an explicitly invoked offline worker."""

from collections.abc import Callable
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime
import hashlib
import json
import re
from uuid import UUID, uuid4

import psycopg
from psycopg.types.json import Jsonb

from .identity import DEFAULT_NAMESPACE, IdentityError, _principal, _transaction


MAX_IMAGE_BYTES = 16 * 1024 * 1024
MAX_PROMPT_BYTES = 4096
MAX_RESULT_BYTES = 8 * 1024 * 1024
MAX_ACTIVE = 32
_GPU_LOCK = 0x4D534547475055
_SUMMARY = "id, status, progress, created_at, updated_at"


class JobError(Exception):
    def __init__(self):
        super().__init__("Job request denied")


class JobRevisionConflict(JobError):
    """The authenticated owner has a newer saved revision."""


class QueueFull(JobError):
    """No active job slot is available for a new submission."""


def _prompt(value: dict) -> dict:
    # Keep the request declarative. Only the adapter can choose model files.
    def coordinates(items, size):
        return (type(items) is list and len(items) == size
                and all(type(n) is int and 0 <= n <= 16384 for n in items))

    if type(value) is not dict or value.keys() != {"model", "points", "box"}:
        raise JobError()
    model, points, box = value["model"], value["points"], value["box"]
    if type(model) is not str or model not in ("sam", "sam2.1"):
        raise JobError()
    if (type(points) is not list or len(points) > 64 or (not points and box is None)
            or any(not coordinates(p, 3) or p[2] > 1 for p in points)):
        raise JobError()
    if box is not None and (not coordinates(box, 4) or box[0] >= box[2] or box[1] >= box[3]):
        raise JobError()
    encoded = json.dumps(value, allow_nan=False)
    if len(encoded) > MAX_PROMPT_BYTES:  # json.dumps defaults to ASCII.
        raise JobError()
    return json.loads(encoded)


@dataclass(frozen=True)
class Job:
    id: UUID
    status: str
    progress: int
    created_at: datetime
    updated_at: datetime
    source: dict | None = None


@contextmanager
def _jobs(dsn, namespace, *, write=False):
    try:
        with _transaction(dsn, namespace) as execute:
            if write:
                # After a lock wait, use the latest committed job state.
                execute("SET TRANSACTION ISOLATION LEVEL READ COMMITTED")
            # _transaction has validated the short, lowercase ASCII namespace.
            yield execute, f'public."{namespace}_jobs"'
    except (psycopg.Error, IdentityError, ValueError):
        raise JobError() from None


def _status(execute, table, owner, job_id):
    row = execute(
        f"SELECT {_SUMMARY} FROM {table} WHERE id = %s AND owner_id = %s",
        (job_id, owner),
    ).fetchone()
    if not row:
        raise JobError()
    return Job(*row)


def install_jobs(dsn: str, *, namespace: str = DEFAULT_NAMESPACE) -> None:
    with _jobs(dsn, namespace) as (execute, table):
        execute(f"""
            CREATE TABLE {table} (
                id uuid PRIMARY KEY,
                owner_id bigint NOT NULL REFERENCES {{users}},
                request_key text NOT NULL,
                image_hash bytea NOT NULL,
                image bytea CHECK (octet_length(image) BETWEEN 1 AND {MAX_IMAGE_BYTES}),
                prompt jsonb NOT NULL,
                status text NOT NULL DEFAULT 'queued' CHECK (status IN
                    ('queued', 'running', 'cancelling', 'cancelled', 'succeeded', 'failed', 'unknown')),
                progress smallint NOT NULL DEFAULT 0 CHECK (progress BETWEEN 0 AND 100),
                claim uuid,
                result json,
                created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
                UNIQUE (owner_id, request_key),
                CHECK ((status IN ('running', 'cancelling')) = (claim IS NOT NULL)),
                CHECK ((status = 'succeeded') = (result IS NOT NULL)),
                CHECK ((status = 'succeeded') = (progress = 100)),
                CHECK ((status IN ('queued', 'running', 'cancelling')) = (image IS NOT NULL))
            );
            CREATE UNIQUE INDEX ON {table} ((true)) WHERE claim IS NOT NULL;
            CREATE INDEX ON {table} (owner_id, created_at DESC, id DESC);
            CREATE INDEX ON {table} (created_at, id)
                WHERE status IN ('queued', 'running', 'cancelling')
        """)


class JobService:
    def __init__(self, dsn: str, *, namespace: str = DEFAULT_NAMESPACE):
        self._dsn = dsn
        self._namespace = namespace

    @contextmanager
    def _owner(self, session, *, write=False):
        with _jobs(self._dsn, self._namespace, write=write) as (execute, table):
            yield execute, table, _principal(execute, session).user_id

    def submit(self, session: str, key: str, image: bytes, prompt: dict,
               *, project: tuple[str, int] | None = None) -> Job:
        with self._owner(session, write=True) as (execute, table, owner):
            if (type(key) is not str or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", key)
                    or type(image) is not bytes or not 1 <= len(image) <= MAX_IMAGE_BYTES):
                raise JobError()
            prompt = _prompt(prompt)
            digest = hashlib.sha256(image).digest()
            if project is not None:
                project_id, revision = project
                if (type(revision) is not int or revision < 1 or type(project_id) is not str
                        or str(UUID(project_id)) != project_id):
                    raise JobError()
                row = execute(
                    f"""SELECT revision FROM public."{self._namespace}_projects"
                        WHERE id = %s AND owner_id = %s AND digest = %s FOR SHARE""",
                    (project_id, owner, digest),
                ).fetchone()
                if not row:
                    raise JobError()
                if row[0] != revision:
                    raise JobRevisionConflict()
                # Only the server can add this binding. Include it in replay equality.
                prompt["source"] = {"project": project_id, "revision": revision}
            # Serialize admission, including concurrent requests for the last slot.
            execute(f"LOCK TABLE {table} IN SHARE ROW EXCLUSIVE MODE")
            existing = execute(
                f"""SELECT {_SUMMARY}, image_hash, prompt FROM {table}
                    WHERE owner_id = %s AND request_key = %s""",
                (owner, key),
            ).fetchone()
            if existing:
                if existing[-2:] != (digest, prompt):
                    raise JobError()
                return Job(*existing[:-2])
            count = execute(
                f"SELECT count(*) FROM {table} WHERE status IN ('queued', 'running', 'cancelling')"
            ).fetchone()[0]
            if count >= MAX_ACTIVE:
                raise QueueFull()
            row = execute(
                f"""INSERT INTO {table} (id, owner_id, request_key, image_hash, image, prompt)
                    VALUES (%s, %s, %s, %s, %s, %s) RETURNING {_SUMMARY}""",
                (uuid4(), owner, key, digest, image, Jsonb(prompt)),
            ).fetchone()
            return Job(*row)

    def status(self, session: str, job_id: UUID) -> Job:
        with self._owner(session) as (execute, table, owner):
            return _status(execute, table, owner, job_id)

    def result(self, session: str, job_id: UUID) -> dict:
        with self._owner(session) as (execute, table, owner):
            row = execute(
                f"SELECT result FROM {table} WHERE id = %s AND owner_id = %s AND status = 'succeeded'",
                (job_id, owner),
            ).fetchone()
            if not row:
                raise JobError()
            return row[0]

    def proposal(self, session: str, job_id: UUID, project_id: str, revision: int, *, check: bool) -> dict:
        """Revalidate the immutable job against the locked current project, including on apply."""
        with self._owner(session) as (execute, table, owner):
            if type(revision) is not int or revision < 1 or type(check) is not bool:
                raise JobError()
            source = {"project": project_id, "revision": revision}
            row = execute(
                f"""SELECT p.revision, j.image_hash, CASE WHEN NOT %s THEN j.result END
                    FROM {table} j JOIN public."{self._namespace}_projects" p
                      ON p.owner_id = j.owner_id AND p.digest = j.image_hash
                    WHERE j.id = %s AND j.owner_id = %s AND j.status = 'succeeded'
                      AND p.id = %s AND j.prompt->'source' = %s AND j.prompt->>'model' = 'sam'
                    FOR SHARE OF p""",
                (check, job_id, owner, project_id, Jsonb(source)),
            ).fetchone()
            if not row:
                raise JobError()
            if row[0] != revision:
                raise JobRevisionConflict()
            return {**source, "id": str(job_id), "sha256": row[1].hex(), "result": row[2]}

    def cancel(self, session: str, job_id: UUID) -> Job:
        with self._owner(session, write=True) as (execute, table, owner):
            row = execute(
                f"""UPDATE {table}
                    SET status = CASE WHEN status = 'queued' THEN 'cancelled' ELSE 'cancelling' END,
                        image = CASE WHEN status = 'queued' THEN NULL ELSE image END,
                        updated_at = clock_timestamp()
                    WHERE id = %s AND owner_id = %s AND status IN ('queued', 'running')
                    RETURNING {_SUMMARY}""",
                (job_id, owner),
            ).fetchone()
            return Job(*row) if row else _status(execute, table, owner, job_id)

    def history(self, session: str) -> list[Job]:
        with self._owner(session) as (execute, table, owner):
            rows = execute(
                f"""SELECT {_SUMMARY}, prompt->'source' FROM {table} WHERE owner_id = %s
                    ORDER BY created_at DESC, id DESC LIMIT 100""",
                (owner,),
            )
            return [Job(*row) for row in rows]


class JobWorker:
    def __init__(self, dsn: str, *, namespace: str = DEFAULT_NAMESPACE):
        self._dsn = dsn
        self._namespace = namespace

    def reconcile(self, *, gpu_idle: bool) -> int:
        """Offline only, after stopping old workers and checking the device."""
        with _jobs(self._dsn, self._namespace, write=True) as (execute, table):
            if gpu_idle is not True or not execute(
                "SELECT pg_try_advisory_lock(%s)", (_GPU_LOCK,)
            ).fetchone()[0]:
                raise JobError()
            return execute(f"""
                UPDATE {table}
                SET status = 'unknown', claim = NULL, image = NULL, updated_at = clock_timestamp()
                WHERE claim IS NOT NULL
            """).rowcount

    def run_one(self, infer: Callable[[bytes, dict, Callable[[int], bool]], dict]) -> bool:
        return self.run_one_identified(lambda _, image, prompt, progress: infer(image, prompt, progress))

    def run_one_identified(self, infer: Callable[[UUID, bytes, dict, Callable[[int], bool]], dict]) -> bool:
        """Run at most one synchronous inference. Never reconnect within a claim."""
        with _jobs(self._dsn, self._namespace, write=True) as (execute, table):
            # Keep READ COMMITTED on this worker connection after each explicit commit.
            execute("SET SESSION CHARACTERISTICS AS TRANSACTION ISOLATION LEVEL READ COMMITTED")
            lock = execute("SELECT pg_try_advisory_lock(%s)", (_GPU_LOCK,))
            if not lock.fetchone()[0]:
                return False
            db = lock.connection
            # A lost PostgreSQL session releases the lock even if GPU work continues.
            # The committed claim blocks further starts until explicit reconciliation.
            claim = uuid4()
            row = execute(f"""
                UPDATE {table}
                SET status = 'running', claim = %s, updated_at = clock_timestamp()
                WHERE NOT EXISTS (SELECT 1 FROM {table} WHERE claim IS NOT NULL)
                  AND id = (SELECT id FROM {table} WHERE status = 'queued'
                            ORDER BY created_at, id LIMIT 1 FOR UPDATE)
                  AND status = 'queued'
                RETURNING id, image, prompt, image_hash
            """, (claim,)).fetchone()
            if not row:
                return False
            job_id, image, prompt, digest = row
            db.commit()

            def progress(percent: int) -> bool:
                if type(percent) is not int or not 0 <= percent < 100:
                    raise JobError()
                updated = execute(
                    f"""UPDATE {table}
                        SET progress = greatest(progress, %s), updated_at = clock_timestamp()
                        WHERE id = %s AND claim = %s AND status = 'running'""",
                    (percent, job_id, claim),
                )
                db.commit()
                return updated.rowcount == 1

            encoded = None
            if progress(0):
                try:
                    if hashlib.sha256(image).digest() != digest:
                        raise JobError()
                    prompt.pop("source", None)
                    result = infer(job_id, image, _prompt(prompt), progress)
                    if type(result) is dict:
                        data = json.dumps(result, allow_nan=False, separators=(",", ":"))
                        if len(data) <= MAX_RESULT_BYTES:  # ASCII JSON
                            encoded = data
                except Exception:
                    # Includes MemoryError. Never persist exception details or retry.
                    pass

            # Cancellation wins if committed before this update, even if ignored
            # by the callable. The session stays locked until this transaction ends.
            status = "succeeded" if encoded is not None else "failed"
            finished = execute(
                f"""UPDATE {table}
                    SET status = CASE WHEN status = 'cancelling' THEN 'cancelled' ELSE %s END,
                        result = CASE WHEN status = 'running' THEN %s::json END,
                        progress = CASE WHEN status = 'running' AND %s THEN 100 ELSE progress END,
                        claim = NULL, image = NULL, updated_at = clock_timestamp()
                    WHERE id = %s AND claim = %s AND status IN ('running', 'cancelling')""",
                (status, encoded, encoded is not None, job_id, claim),
            )
            if finished.rowcount != 1:
                raise JobError()
            return True
