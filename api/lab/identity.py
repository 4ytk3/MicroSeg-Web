"""PostgreSQL identity operations, each on a fresh connection and transaction."""

from contextlib import contextmanager
from dataclasses import dataclass
import hashlib
import re
import secrets

from argon2 import PasswordHasher, Type
from argon2.exceptions import InvalidHashError, VerificationError
import psycopg
from psycopg import sql


DEFAULT_NAMESPACE = "microseg_lab"
_PASSWORDS = PasswordHasher(type=Type.ID)
_ATOM = r"[a-z0-9!#$%&'*+/=?^_`{|}~-]+"
_LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
_EMAIL = re.compile(rf"{_ATOM}(?:\.{_ATOM})*@{_LABEL}(?:\.{_LABEL})+")


class IdentityError(Exception):
    def __init__(self):
        super().__init__("Identity request denied")


@dataclass(frozen=True)
class Principal:
    user_id: int
    email: str
    role: str


@contextmanager
def _transaction(dsn: str, namespace: str):
    if not isinstance(dsn, str) or not dsn.strip():
        raise ValueError("An explicit identity DSN is required")
    # Keep every qualified table name below PostgreSQL's 63-byte identifier limit.
    if not re.fullmatch(r"[a-z_][a-z0-9_]{0,47}", namespace):
        raise ValueError("Invalid identity namespace")
    tables = {
        name: sql.Identifier("public", f"{namespace}_{name}")
        for name in ("users", "invitations", "sessions", "login_limits", "bootstrap")
    }
    with psycopg.connect(dsn) as db:
        # Concurrent claims and login counters rely on a fresh snapshot per statement.
        db.isolation_level = psycopg.IsolationLevel.READ_COMMITTED

        def execute(statement, params=None):
            return db.execute(sql.SQL(statement).format(**tables), params)

        yield execute


def _email(value: str) -> str:
    if not isinstance(value, str) or not value.isascii():
        raise IdentityError()
    email = value.strip(" ").lower()
    if len(email) > 254 or len(email.partition("@")[0]) > 64 or not _EMAIL.fullmatch(email):
        raise IdentityError()
    return email


def _password_bytes(password: str, *, new: bool) -> bytes:
    if not isinstance(password, str) or len(password) > 1024:
        raise IdentityError()
    if new and (len(password) < 12 or not password.strip()):
        raise IdentityError()
    try:
        return password.encode("utf-8")
    except UnicodeEncodeError:
        raise IdentityError() from None


def _digest(token: str) -> bytes:
    if not isinstance(token, str) or not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
        raise IdentityError()
    return hashlib.sha256(token.encode("ascii")).digest()


def _principal(execute, session: str) -> Principal:
    row = execute(
        """SELECT u.id, u.email, u.role
           FROM {sessions} s JOIN {users} u ON u.id = s.user_id
           WHERE s.token_hash = %s AND s.expires_at > clock_timestamp()
           FOR SHARE OF s, u""",
        (_digest(session),),
    ).fetchone()
    if not row:
        raise IdentityError()
    return Principal(*row)


def _try_login(execute, email: str, password: bytes) -> int | None:
    user = execute(
        "SELECT id, password_hash FROM {users} WHERE email = %s", (email,)
    ).fetchone()
    # Unknown addresses share bounded slots, disjoint from positive user IDs.
    if user:
        bucket = user[0]
    else:
        digest = hashlib.sha256(email.encode("ascii")).digest()
        bucket = -1 - (int.from_bytes(digest) % 1024)
    # Reserve a try under a row lock. Only failed attempts survive commit.
    attempt = execute(
        """INSERT INTO {login_limits} AS limits (bucket, failures, reset_at)
           VALUES (%s, 1, statement_timestamp() + interval '15 minutes')
           ON CONFLICT (bucket) DO UPDATE SET
             failures = CASE WHEN limits.reset_at <= statement_timestamp()
                             THEN 1 ELSE limits.failures + 1 END,
             reset_at = CASE WHEN limits.reset_at <= statement_timestamp()
                             THEN excluded.reset_at ELSE limits.reset_at END
           WHERE limits.failures < 5 OR limits.reset_at <= statement_timestamp()
           RETURNING bucket""",
        (bucket,),
    ).fetchone()
    if not attempt:
        return None
    if not user:
        _PASSWORDS.hash(password)  # Comparable Argon2 work for an unknown address.
        return None
    try:
        _PASSWORDS.verify(user[1], password)
    except (VerificationError, InvalidHashError):
        return None
    execute("DELETE FROM {login_limits} WHERE bucket = %s", (bucket,))
    return user[0]


class IdentityService:
    def __init__(self, dsn: str, *, namespace: str = DEFAULT_NAMESPACE):
        self._dsn = dsn
        self._namespace = namespace

    def login(self, email: str, password: str) -> str:
        email = _email(email)
        candidate = _password_bytes(password, new=False)
        with _transaction(self._dsn, self._namespace) as execute:
            user_id = _try_login(execute, email, candidate)
            if user_id is not None:
                token = secrets.token_urlsafe(32)
                execute(
                    """INSERT INTO {sessions} (token_hash, user_id, expires_at)
                       VALUES (%s, %s, clock_timestamp() + interval '8 hours')""",
                    (_digest(token), user_id),
                )
                return token
        # Raising inside the transaction would roll back the failure counter.
        raise IdentityError()

    def current_principal(self, session: str) -> Principal:
        with _transaction(self._dsn, self._namespace) as execute:
            return _principal(execute, session)

    def logout(self, session: str) -> None:
        with _transaction(self._dsn, self._namespace) as execute:
            execute("DELETE FROM {sessions} WHERE token_hash = %s", (_digest(session),))

    def invite(self, session: str, email: str) -> str:
        email = _email(email)
        with _transaction(self._dsn, self._namespace) as execute:
            if _principal(execute, session).role != "admin":
                raise IdentityError()
            token = secrets.token_urlsafe(32)
            execute(
                """INSERT INTO {invitations} (email, token_hash, expires_at)
                   VALUES (%s, %s, clock_timestamp() + interval '24 hours')
                   ON CONFLICT (email) DO UPDATE SET
                     token_hash = excluded.token_hash, expires_at = excluded.expires_at""",
                (email, _digest(token)),
            )
            # Check after locking this address, including any concurrent redemption.
            if execute("SELECT 1 FROM {users} WHERE email = %s", (email,)).fetchone():
                raise IdentityError()
            return token

    def accept_invitation(self, token: str, email: str, password: str) -> None:
        email = _email(email)
        new_password = _password_bytes(password, new=True)
        with _transaction(self._dsn, self._namespace) as execute:
            claimed = execute(
                """DELETE FROM {invitations}
                   WHERE email = %s AND token_hash = %s AND expires_at > clock_timestamp()
                   RETURNING email""",
                (email, _digest(token)),
            ).fetchone()
            if not claimed:
                raise IdentityError()
            created = execute(
                """INSERT INTO {users} (email, password_hash, role) VALUES (%s, %s, 'user')
                   ON CONFLICT (email) DO NOTHING RETURNING id""",
                (email, _PASSWORDS.hash(new_password)),
            ).fetchone()
            if not created:
                raise IdentityError()
