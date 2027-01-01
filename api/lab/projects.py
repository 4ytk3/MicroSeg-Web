"""Private lab projects. Provision offline after installing lab identity."""

from contextlib import contextmanager
from dataclasses import dataclass, field
from hashlib import sha256
from io import BytesIO
import json
import math
from uuid import UUID, uuid4

import psycopg

from api import preview
from . import identity


MAX_EDIT_BYTES = 24 * 1024 * 1024


class ProjectError(Exception):
    def __init__(self):
        super().__init__("Project request denied")


class RevisionConflict(ProjectError):
    """Only an authenticated owner can observe a stale revision."""


@dataclass(frozen=True)
class ProjectSummary:
    id: str
    name: str
    revision: int
    is_owner: bool


@dataclass(frozen=True)
class Project(ProjectSummary):
    original: bytes = field(repr=False)
    sha256: str
    calibration: float | None
    edits: dict = field(repr=False)


@contextmanager
def _transaction(dsn, namespace):
    with identity._transaction(dsn, namespace) as execute:
        # Identity has validated the namespace. Keep identity placeholders intact.
        tables = {name: f'public."{namespace}_{name}"'
                  for name in ("projects", "project_edits", "project_shares")}

        def run(statement, params=None):
            for name, table in tables.items():
                statement = statement.replace("{" + name + "}", table)
            return execute(statement, params)

        yield run


def install_schema(dsn: str, *, namespace: str = identity.DEFAULT_NAMESPACE) -> None:
    """Offline only. Requires the matching identity schema, never replaces tables."""
    with _transaction(dsn, namespace) as run:
        run(f"""
            CREATE TABLE {{projects}} (
                id uuid PRIMARY KEY,
                owner_id bigint NOT NULL REFERENCES {{users}},
                name text NOT NULL CHECK (length(name) BETWEEN 1 AND 120),
                original bytea NOT NULL CHECK (octet_length(original) BETWEEN 1 AND {preview.MAX_BYTES}),
                digest bytea NOT NULL CHECK (digest = sha256(original)),
                revision integer NOT NULL DEFAULT 1 CHECK (revision > 0)
            );
            CREATE TABLE {{project_edits}} (
                project_id uuid REFERENCES {{projects}} ON DELETE CASCADE,
                revision integer CHECK (revision > 0),
                calibration double precision CHECK (calibration > 0 AND calibration < 'Infinity'),
                edits json NOT NULL CHECK (json_typeof(edits) = 'object'
                    AND octet_length(edits::text) <= {MAX_EDIT_BYTES}),
                PRIMARY KEY (project_id, revision)
            );
            CREATE TABLE {{project_shares}} (
                project_id uuid REFERENCES {{projects}} ON DELETE CASCADE,
                reader_id bigint REFERENCES {{users}} ON DELETE CASCADE,
                PRIMARY KEY (project_id, reader_id)
            );
        """)


def _id(value: str) -> str:
    try:
        if type(value) is str and len(value) == 36 and str(UUID(value)) == value:
            return value
    except ValueError:
        pass
    raise ProjectError()


def _document(calibration: float | None, edits: dict) -> str:
    if calibration is not None and (
        type(calibration) not in (int, float) or not 0 < calibration < math.inf
    ):
        raise ProjectError()
    if type(edits) is not dict or type(edits.get("version")) is not int or edits["version"] < 1:
        raise ProjectError()
    # Bound traversal as well as serialized bytes, including repeated references.
    remaining = 100_000
    characters = MAX_EDIT_BYTES

    def check(value, depth):
        nonlocal remaining, characters
        remaining -= 1
        if remaining < 0 or depth > 32:
            raise ProjectError()
        if type(value) is dict:
            for key, child in value.items():
                if type(key) is not str:
                    raise ProjectError()
                check(key, depth + 1)
                check(child, depth + 1)
        elif type(value) is list:
            for child in value:
                check(child, depth + 1)
        elif type(value) is str:
            characters -= len(value)
            if characters < 0 or "\x00" in value:
                raise ProjectError()
        elif value is not None and type(value) not in (int, float, bool):
            raise ProjectError()

    check(edits, 0)
    try:
        text = json.dumps(edits, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
        if len(text.encode("utf-8")) > MAX_EDIT_BYTES:
            raise ProjectError()
        return text
    except (ValueError, OverflowError):
        raise ProjectError() from None


def _save(run, project_id, revision, calibration, edits):
    run("""INSERT INTO {project_edits} (project_id, revision, calibration, edits)
           VALUES (%s, %s, %s, %s)""",
        (project_id, revision, calibration, _document(calibration, edits)))


def _owned(run, project_id, user_id):
    row = run("""SELECT revision FROM {projects}
                 WHERE id = %s AND owner_id = %s FOR UPDATE""", (_id(project_id), user_id)).fetchone()
    if not row:
        raise ProjectError()
    return row[0]


# Lock a matching grant through commit. A concurrent DELETE must wait or
# PostgreSQL rechecks the row after the DELETE and the grant no longer matches.
_VISIBLE = """(p.owner_id = %s OR EXISTS (
    SELECT 1 FROM {project_shares} s
    WHERE s.project_id = p.id AND s.reader_id = %s FOR SHARE
))"""


class ProjectService:
    def __init__(self, dsn: str, *, namespace: str = identity.DEFAULT_NAMESPACE):
        self._dsn = dsn
        self._namespace = namespace

    @contextmanager
    def _authenticated(self, session):
        try:
            with _transaction(self._dsn, self._namespace) as run:
                user = identity._principal(run, session)
                yield run, user.user_id
        except psycopg.Error:
            raise ProjectError() from None

    def create(self, session: str, name: str, original: bytes,
               calibration: float | None, edits: dict) -> ProjectSummary:
        with self._authenticated(session) as (run, user_id):
            if type(name) is not str or not name.isprintable() or "/" in name or "\\" in name:
                raise ProjectError()
            name = name.strip()
            if not 1 <= len(name) <= 120:
                raise ProjectError()
            if type(original) is not bytes or not 0 < len(original) <= preview.MAX_BYTES:
                raise ProjectError()
            try:
                with BytesIO(original) as data:
                    preview.render_preview(data)
            except preview.HTTPException:
                raise ProjectError() from None
            project_id = str(uuid4())
            run("""INSERT INTO {projects} (id, owner_id, name, original, digest)
                   VALUES (%s, %s, %s, %s, %s)""",
                (project_id, user_id, name, original, sha256(original).digest()))
            _save(run, project_id, 1, calibration, edits)
            return ProjectSummary(project_id, name, 1, True)

    def list_projects(self, session: str) -> list[ProjectSummary]:
        with self._authenticated(session) as (run, user_id):
            rows = run("""SELECT p.id::text, p.name, p.revision, p.owner_id = %s
                          FROM {projects} p WHERE """ + _VISIBLE + " ORDER BY p.name, p.id",
                       (user_id, user_id, user_id))
            return [ProjectSummary(*row) for row in rows]

    def read(self, session: str, project_id: str) -> Project:
        with self._authenticated(session) as (run, user_id):
            row = run("""SELECT p.id::text, p.name, p.revision, p.owner_id = %s,
                                p.original, encode(p.digest, 'hex'), e.calibration, e.edits
                         FROM {projects} p JOIN {project_edits} e
                           ON e.project_id = p.id AND e.revision = p.revision
                         WHERE p.id = %s AND """ + _VISIBLE,
                      (user_id, _id(project_id), user_id, user_id)).fetchone()
            if not row:
                raise ProjectError()
            project = Project(*row)
            if sha256(project.original).hexdigest() != project.sha256:
                raise ProjectError()
            return project

    def update_edits(self, session: str, project_id: str, expected_revision: int,
                     calibration: float | None, edits: dict) -> int:
        with self._authenticated(session) as (run, user_id):
            current = _owned(run, project_id, user_id)
            if type(expected_revision) is not int or expected_revision < 1:
                raise ProjectError()
            if current != expected_revision:
                raise RevisionConflict()
            revision = current + 1
            _save(run, project_id, revision, calibration, edits)
            run("UPDATE {projects} SET revision = %s WHERE id = %s", (revision, project_id))
            return revision

    def share(self, session: str, project_id: str, email: str) -> None:
        self._access(session, project_id, email, True)

    def revoke(self, session: str, project_id: str, email: str) -> None:
        self._access(session, project_id, email, False)

    def _access(self, session, project_id, email, grant):
        with self._authenticated(session) as (run, user_id):
            _owned(run, project_id, user_id)
            try:
                email = identity._email(email)
            except identity.IdentityError:
                raise ProjectError() from None
            if grant:
                run("""INSERT INTO {project_shares} (project_id, reader_id)
                       SELECT %s, id FROM {users} WHERE email = %s AND id <> %s
                       ON CONFLICT DO NOTHING""", (project_id, email, user_id))
            else:
                run("""DELETE FROM {project_shares} s USING {users} u
                       WHERE s.project_id = %s AND s.reader_id = u.id AND u.email = %s""",
                    (project_id, email))
