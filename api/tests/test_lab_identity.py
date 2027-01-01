"""Synthetic integration tests. Only use a disposable PostgreSQL database."""

from concurrent.futures import ThreadPoolExecutor
import hashlib
import os
import secrets
from threading import Barrier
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

from api.lab.identity import IdentityError, IdentityService, _transaction
from api.lab.offline import bootstrap_admin, install_schema


ADMIN = "admin@example.test"
MEMBER = "member@example.test"


def race(operation):
    start = Barrier(2, timeout=10)

    def attempt(index):
        start.wait()
        try:
            operation(index)
        except IdentityError:
            return False
        return True

    with ThreadPoolExecutor(max_workers=2) as pool:
        return list(pool.map(attempt, range(2)))


class IdentityTests(unittest.TestCase):
    def setUp(self):
        self.namespace = "test_identity_" + uuid4().hex
        install_schema(DSN, namespace=self.namespace)
        self.addCleanup(self.drop_tables)
        self.service = IdentityService(DSN, namespace=self.namespace)
        self.password = secrets.token_urlsafe(24)

    def table(self, name):
        return sql.Identifier("public", f"{self.namespace}_{name}")

    def drop_tables(self):
        names = ("sessions", "invitations", "users", "bootstrap", "login_limits")
        tables = sql.SQL(", ").join(self.table(name) for name in names)
        with psycopg.connect(DSN) as db:
            db.execute(sql.SQL("DROP TABLE {}").format(tables))

    def query(self, statement, table, params=()):
        with psycopg.connect(DSN) as db:
            result = db.execute(sql.SQL(statement).format(self.table(table)), params)
            if result.description:
                return result.fetchall()

    def admin(self):
        bootstrap_admin(DSN, " Admin@EXAMPLE.test ", self.password, namespace=self.namespace)
        return self.service.login(ADMIN, self.password)

    def test_transaction_uses_read_committed_without_changing_default(self):
        dsn = psycopg.conninfo.make_conninfo(
            DSN, options=r"-c default_transaction_isolation=repeatable\ read"
        )
        with _transaction(dsn, self.namespace) as execute:
            default = execute("SHOW default_transaction_isolation").fetchone()
            current = execute("SHOW transaction_isolation").fetchone()
            self.assertEqual(default, ("repeatable read",))
            self.assertEqual(current, ("read committed",))

    def test_install_requires_explicit_dsn_and_never_reinitializes(self):
        with patch.object(psycopg, "connect") as connect:
            with self.assertRaises(ValueError):
                install_schema(" ", namespace=self.namespace)
            connect.assert_not_called()
        session = self.admin()
        with self.assertRaises(psycopg.errors.DuplicateTable):
            install_schema(DSN, namespace=self.namespace)
        self.assertEqual(self.service.current_principal(session).email, ADMIN)

    def test_first_admin_is_atomic_and_cannot_be_reopened_by_demotion(self):
        def bootstrap(i):
            bootstrap_admin(DSN, f"first{i}@example.test", self.password, namespace=self.namespace)

        self.assertCountEqual(race(bootstrap), [True, False])
        self.assertEqual(self.query("SELECT role FROM {}", "users"), [("admin",)])
        self.query("UPDATE {} SET role = 'user'", "users")
        with self.assertRaises(IdentityError):
            bootstrap(2)

    def test_two_principals_and_live_permissions(self):
        admin = self.admin()
        principal = self.service.current_principal(admin)
        self.assertEqual((principal.email, principal.role), (ADMIN, "admin"))
        invite = self.service.invite(admin, " MEMBER@example.test ")
        password = secrets.token_urlsafe(24)
        self.service.accept_invitation(invite, MEMBER, password)
        member = self.service.login(" Member@EXAMPLE.test ", password)
        other = self.service.current_principal(member)
        self.assertNotEqual(principal.user_id, other.user_id)
        self.assertEqual((other.email, other.role), (MEMBER, "user"))
        with self.assertRaises(IdentityError):
            self.service.login(MEMBER, self.password)
        self.query("UPDATE {} SET role = 'user' WHERE email = %s", "users", (ADMIN,))
        self.assertEqual(self.service.current_principal(admin).role, "user")
        for token in (member, admin, invite, ""):
            with self.assertRaises(IdentityError):
                self.service.invite(token, "another@example.test")
        self.assertEqual(self.query("SELECT count(*) FROM {}", "invitations"), [(0,)])

    def test_invitation_requires_one_address_and_survives_a_rollback(self):
        admin = self.admin()
        for invalid in ("", "a..b@example.test", MEMBER + ", " + ADMIN, MEMBER + "\n"):
            with self.assertRaises(IdentityError):
                self.service.invite(admin, invalid)
        token = self.service.invite(admin, MEMBER)
        with (
            patch.object(PasswordHasher, "hash", side_effect=RuntimeError),
            self.assertRaises(RuntimeError),
        ):
            self.service.accept_invitation(token, MEMBER, self.password)
        self.service.accept_invitation(token, MEMBER, self.password)

    def test_invitation_is_bound_single_use_and_cannot_reset_an_account(self):
        admin = self.admin()
        token = self.service.invite(admin, MEMBER)
        for email, password in (("other@example.test", self.password), (MEMBER, "")):
            with self.assertRaises(IdentityError):
                self.service.accept_invitation(token, email, password)
        self.service.accept_invitation(token, MEMBER.upper(), self.password)
        with self.assertRaises(IdentityError):
            self.service.accept_invitation(token, MEMBER, secrets.token_urlsafe(24))
        with self.assertRaises(IdentityError):
            self.service.invite(admin, MEMBER.upper())
        self.service.login(MEMBER, self.password)
        self.assertEqual(self.query("SELECT count(*) FROM {}", "invitations"), [(0,)])

    def test_expired_invitation_and_reissue(self):
        admin = self.admin()
        expired = self.service.invite(admin, MEMBER)
        self.query("UPDATE {} SET expires_at = clock_timestamp()", "invitations")
        with self.assertRaises(IdentityError):
            self.service.accept_invitation(expired, MEMBER, self.password)
        replaced = self.service.invite(admin, MEMBER)
        valid = self.service.invite(admin, MEMBER.upper())
        with self.assertRaises(IdentityError):
            self.service.accept_invitation(replaced, MEMBER, self.password)
        self.service.accept_invitation(valid, MEMBER, self.password)

    def test_concurrent_redemption_has_one_winner(self):
        token = self.service.invite(self.admin(), MEMBER)
        passwords = [secrets.token_urlsafe(24) for _ in range(2)]
        results = race(lambda i: self.service.accept_invitation(token, MEMBER, passwords[i]))
        self.assertCountEqual(results, [True, False])
        self.service.login(MEMBER, passwords[results.index(True)])
        with self.assertRaises(IdentityError):
            self.service.login(MEMBER, passwords[results.index(False)])

    def test_expiry_and_logout_revoke_only_the_target_session(self):
        first = self.admin()
        second = self.service.login(ADMIN, self.password)
        self.assertFalse(first == second)
        self.service.logout(first)
        with self.assertRaises(IdentityError):
            self.service.current_principal(first)
        with self.assertRaises(IdentityError):
            self.service.invite(first, MEMBER)
        self.service.current_principal(second)
        self.query("UPDATE {} SET expires_at = clock_timestamp()", "sessions")
        for token in (second, secrets.token_urlsafe(32)):
            with self.assertRaises(IdentityError):
                self.service.current_principal(token)
            with self.assertRaises(IdentityError):
                self.service.invite(token, MEMBER)

    def test_only_argon2id_and_token_digests_are_stored(self):
        with self.assertNoLogs("api.lab", level="DEBUG"):
            session = self.admin()
            invite = self.service.invite(session, MEMBER)
        self.assertFalse(invite in str(self.query("SELECT * FROM {}", "invitations")))
        for token, table in ((session, "sessions"), (invite, "invitations")):
            self.assertGreaterEqual(len(token), 43)
            [(digest,)] = self.query("SELECT token_hash FROM {}", table)
            self.assertEqual(digest, hashlib.sha256(token.encode()).digest())
        self.service.accept_invitation(invite, MEMBER, self.password)
        hashes = self.query("SELECT password_hash FROM {}", "users")
        self.assertEqual(len(set(hashes)), 2)
        for (encoded,) in hashes:
            self.assertTrue(encoded.startswith("$argon2id$"))
            self.assertTrue(PasswordHasher().verify(encoded, self.password))
        for table in ("users", "sessions", "login_limits"):
            rows = str(self.query("SELECT * FROM {}", table))
            for value in (self.password, session, invite):
                self.assertFalse(value in rows)

    def test_concurrent_short_guesses_count_and_success_resets(self):
        self.admin()
        results = race(lambda _: self.service.login(ADMIN, "wrong"))
        self.assertEqual(results, [False, False])
        self.assertEqual(self.query("SELECT failures FROM {}", "login_limits"), [(2,)])
        self.service.login(ADMIN, self.password)
        self.assertEqual(self.query("SELECT failures FROM {}", "login_limits"), [])

    def test_failed_login_limit_persists_and_recovers(self):
        self.admin()
        wrong = secrets.token_urlsafe(24)
        errors = set()
        for email in [MEMBER] + [ADMIN, ADMIN.upper(), f" {ADMIN} ", ADMIN, ADMIN]:
            with self.assertRaises(IdentityError) as error:
                self.service.login(email, wrong)
            errors.add(str(error.exception))
        fresh = IdentityService(DSN, namespace=self.namespace)
        with self.assertRaises(IdentityError) as blocked:
            fresh.login(ADMIN, self.password)
        self.assertTrue(errors == {str(blocked.exception)})
        self.assertFalse(wrong in str(blocked.exception))
        self.assertFalse(wrong in str(self.query("SELECT * FROM {}", "login_limits")))
        self.assertEqual(self.query("SELECT count(*) FROM {}", "sessions"), [(1,)])
        self.query("UPDATE {} SET reset_at = clock_timestamp()", "login_limits")
        fresh.login(ADMIN, self.password)
        self.assertEqual(self.query("SELECT count(*) FROM {}", "sessions"), [(2,)])
