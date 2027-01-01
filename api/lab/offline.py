"""Explicit provisioning operations for an offline operator."""

from .identity import (
    DEFAULT_NAMESPACE, IdentityError, _PASSWORDS, _email, _password_bytes, _transaction,
)


def install_schema(dsn: str, *, namespace: str = DEFAULT_NAMESPACE) -> None:
    """Install in a new namespace only. Never replace an existing installation."""
    with _transaction(dsn, namespace) as execute:
        execute("""
            CREATE TABLE {users} (
                id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
                email text UNIQUE NOT NULL,
                password_hash text NOT NULL,
                role text NOT NULL CHECK (role IN ('admin', 'user'))
            );
            CREATE TABLE {invitations} (
                email text PRIMARY KEY,
                token_hash bytea UNIQUE NOT NULL,
                expires_at timestamptz NOT NULL
            );
            CREATE TABLE {sessions} (
                token_hash bytea PRIMARY KEY,
                user_id bigint NOT NULL REFERENCES {users} ON DELETE CASCADE,
                expires_at timestamptz NOT NULL
            );
            CREATE TABLE {login_limits} (
                bucket bigint PRIMARY KEY,
                failures smallint NOT NULL,
                reset_at timestamptz NOT NULL
            );
            CREATE TABLE {bootstrap} (
                available boolean PRIMARY KEY CHECK (available)
            );
            INSERT INTO {bootstrap} VALUES (true);
        """)


def bootstrap_admin(dsn: str, email: str, password: str, *, namespace: str = DEFAULT_NAMESPACE) -> None:
    email = _email(email)
    new_password = _password_bytes(password, new=True)
    with _transaction(dsn, namespace) as execute:
        if not execute("DELETE FROM {bootstrap} RETURNING available").fetchone():
            raise IdentityError()
        execute(
            "INSERT INTO {users} (email, password_hash, role) VALUES (%s, %s, 'admin')",
            (email, _PASSWORDS.hash(new_password)),
        )
