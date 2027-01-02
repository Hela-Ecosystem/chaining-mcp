import contextlib
import importlib.util
import io
import json
import os
import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from cryptography.fernet import InvalidToken

import sys

VAULT_PATH = Path(__file__).resolve().parents[1] / "scripts" / "vault.py"
SPEC = importlib.util.spec_from_file_location("vault", VAULT_PATH)
if SPEC is None or SPEC.loader is None:
    raise RuntimeError(f"cannot load {VAULT_PATH}")
vault = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(vault)


class VaultTestCase(unittest.TestCase):
    def setUp(self):
        self.temp_dir = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp_dir.cleanup)
        root = Path(self.temp_dir.name)
        self.db_path = root / "vault.db"
        self.salt_path = root / "salt.bin"
        self.path_patch = mock.patch.multiple(
            vault, DB_PATH=self.db_path, SALT_PATH=self.salt_path
        )
        self.path_patch.start()
        self.addCleanup(self.path_patch.stop)
        self.env_patch = mock.patch.dict(
            os.environ,
            {"MEMA_VAULT_MASTER_KEY": "legacy-master-key"},
            clear=True,
        )
        self.env_patch.start()
        self.addCleanup(self.env_patch.stop)
        vault.init_db()

    def test_reads_legacy_ciphertext_and_masks_secret(self):
        legacy_ciphertext = vault.get_fernet().encrypt(b"legacy-secret").decode()
        with contextlib.closing(sqlite3.connect(self.db_path)) as connection:
            connection.execute(
                "INSERT INTO credentials "
                "(service, username, encrypted_password, meta) VALUES (?, ?, ?, ?)",
                ("legacy", "user", legacy_ciphertext, "note"),
            )
            connection.commit()

        output = io.StringIO()
        with contextlib.redirect_stdout(output):
            vault.get_credential("legacy")

        self.assertIn("Pass: le*********et", output.getvalue())
        self.assertNotIn("legacy-secret", output.getvalue())

    def test_set_updates_exact_service_only(self):
        vault.set_credential("api", "first", "one")
        vault.set_credential("api-prod", "second", "two")
        vault.set_credential("api", "updated", "three")

        with contextlib.closing(sqlite3.connect(self.db_path)) as connection:
            rows = connection.execute(
                "SELECT service, username FROM credentials ORDER BY service"
            ).fetchall()
        self.assertEqual(rows, [("api", "updated"), ("api-prod", "second")])

    def test_wrong_key_fails_authenticated_list(self):
        vault.set_credential("service", "user", "secret")
        os.environ["MEMA_VAULT_MASTER_KEY"] = "wrong-key"

        with self.assertRaises(InvalidToken):
            vault.list_credentials()

    def test_rotation_preserves_every_secret_and_creates_backup(self):
        vault.set_credential("one", "user", "secret-one")
        vault.set_credential("two", "user", "secret-two")
        old_fernet = vault.get_fernet()
        before_rotation = set((self.db_path.parent / "backups").glob("vault-*"))

        vault.rotate_master_key("new-master-key")

        backups = set((self.db_path.parent / "backups").glob("vault-*")) - before_rotation
        self.assertEqual(len(backups), 1)
        backup = next(iter(backups))
        self.assertEqual((backup / "vault.db").stat().st_mode & 0o777, 0o600)
        os.environ["MEMA_VAULT_MASTER_KEY"] = "new-master-key"
        new_fernet = vault.get_fernet()
        with contextlib.closing(sqlite3.connect(self.db_path)) as connection:
            tokens = [
                row[0]
                for row in connection.execute(
                    "SELECT encrypted_password FROM credentials ORDER BY service"
                )
            ]
        self.assertEqual(
            [new_fernet.decrypt(token.encode()) for token in tokens],
            [b"secret-one", b"secret-two"],
        )
        with self.assertRaises(InvalidToken):
            old_fernet.decrypt(tokens[0].encode())

    def test_mutation_creates_hashed_backup_before_write(self):
        vault.set_credential("first", "user", "secret")

        backups = sorted((self.db_path.parent / "backups").glob("vault-*"))
        self.assertGreaterEqual(len(backups), 1)
        manifest = backups[-1] / "manifest.json"
        self.assertTrue(manifest.is_file())
        data = manifest.read_text(encoding="utf-8")
        self.assertIn('"sha256"', data)
        self.assertEqual((backups[-1] / "salt.bin").stat().st_mode & 0o777, 0o600)

    def test_backup_retention_prunes_old_snapshots(self):
        os.environ["MEMA_VAULT_BACKUP_RETENTION"] = "2"
        for index in range(4):
            vault.set_credential(f"service-{index}", "user", f"secret-{index}")

        backups = list((self.db_path.parent / "backups").glob("vault-*"))
        self.assertEqual(len(backups), 2)

    def test_restore_preserves_current_vault_and_restores_snapshot(self):
        vault.set_credential("first", "user", "secret")
        vault.set_credential("second", "user", "other")
        first_backup = sorted((self.db_path.parent / "backups").glob("vault-*"))[-1]

        vault.restore_backup(first_backup)

        with contextlib.closing(sqlite3.connect(self.db_path)) as connection:
            services = connection.execute(
                "SELECT service FROM credentials ORDER BY service"
            ).fetchall()
        self.assertEqual(services, [("first",)])
        self.assertGreaterEqual(
            len(list((self.db_path.parent / "backups").glob("vault-*"))), 3
        )

    def test_restore_rejects_tampered_backup(self):
        vault.set_credential("service", "user", "secret")
        backup = sorted((self.db_path.parent / "backups").glob("vault-*"))[-1]
        database = backup / "vault.db"
        database.write_bytes(database.read_bytes() + b"tampered")

        with self.assertRaisesRegex(vault.VaultError, "(size|hash) mismatch"):
            vault.restore_backup(backup)

    def test_runtime_files_are_owner_only(self):
        vault.set_credential("service", "user", "secret")
        self.assertEqual(self.db_path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.salt_path.stat().st_mode & 0o777, 0o600)

    def test_noninteractive_secret_requires_stdin_flag(self):
        with mock.patch.object(sys.stdin, "isatty", return_value=False):
            with self.assertRaisesRegex(vault.VaultError, "--password-stdin"):
                vault.read_secret("Password: ")

    def test_terminal_user_can_enter_master_key(self):
        os.environ.pop("MEMA_VAULT_MASTER_KEY")
        with mock.patch.object(sys.stdin, "isatty", return_value=True):
            with mock.patch.object(vault.getpass, "getpass", return_value="user-key"):
                self.assertEqual(vault.get_master_key(), b"user-key")

    def test_legacy_master_key_environment_is_supported(self):
        os.environ.pop("MEMA_VAULT_MASTER_KEY")
        os.environ["MASTER_KEY"] = "legacy-key"
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(vault.get_master_key(), b"legacy-key")

    def test_env_exec_injects_secret(self):
        vault.set_credential("testsvc", "user", "supersecret")
        with mock.patch("subprocess.run") as mock_run:
            mock_run.return_value.returncode = 0
            with self.assertRaises(SystemExit) as cm:
                vault.env_exec("testsvc", "CUSTOM_VAR", ["echo", "ok"])
            self.assertEqual(cm.exception.code, 0)
            mock_run.assert_called_once()
            called_env = mock_run.call_args[1]["env"]
            self.assertEqual(called_env.get("CUSTOM_VAR"), "supersecret")

    # -- export format -------------------------------------------------------

    def rows(self):
        with contextlib.closing(sqlite3.connect(self.db_path)) as connection:
            return connection.execute(
                "SELECT service, username, encrypted_password, encrypted_fields "
                "FROM credentials ORDER BY service"
            ).fetchall()

    def fresh_vault(self, name):
        root = Path(self.temp_dir.name) / name
        root.mkdir()
        self.db_path = root / "vault.db"
        setattr(vault, "DB_PATH", self.db_path)
        setattr(vault, "SALT_PATH", root / "salt.bin")
        vault.init_db()

    def quiet(self, call, *args, **kwargs):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            call(*args, **kwargs)
        return output.getvalue()

    def legacy_blob(self, payload):
        fernet = vault.derive_fernet(b"legacy-master-key", vault.LEGACY_EXPORT_SALT)
        return fernet.encrypt(json.dumps(payload).encode())

    def test_export_round_trip_uses_a_new_salt_every_time(self):
        vault.set_credential("api", "user", "synthetic-secret")
        outputs = [Path(self.temp_dir.name) / name for name in ("a.enc", "b.enc")]
        for output in outputs:
            self.quiet(vault.export_vault, output)
            self.assertEqual(output.stat().st_mode & 0o777, 0o600)
        envelopes = [json.loads(output.read_text()) for output in outputs]
        self.assertEqual([e["version"] for e in envelopes], [3, 3])
        self.assertNotEqual(envelopes[0]["salt"], envelopes[1]["salt"])
        self.assertEqual(len(vault.base64.b64decode(envelopes[0]["salt"])), 16)
        self.assertEqual(list(Path(self.temp_dir.name).glob(".vault-export-*")), [])

        self.fresh_vault("other")
        vault.set_credential("stale", "user", "old")
        self.quiet(vault.import_vault, outputs[0], mode="replace")
        self.assertEqual([row[:2] for row in self.rows()], [("api", "user")])
        shown = self.quiet(vault.get_credential, "api", show=True)
        self.assertIn("synthetic-secret", shown)

    def test_legacy_exports_still_import(self):
        path = Path(self.temp_dir.name) / "legacy.enc"
        for payload in (
            {"credentials": [{"service": "v1", "username": "u", "password": "old-one"}]},
            {"version": 2, "credentials": [{"service": "v2", "kind": "apikey", "fields": {"key": "old-two"}}]},
        ):
            path.write_bytes(self.legacy_blob(payload))
            self.quiet(vault.import_vault, path)
        self.assertEqual([row[0] for row in self.rows()], ["v1", "v2"])

    def test_bad_exports_change_nothing(self):
        vault.set_credential("keep", "user", "secret")
        before = self.rows()
        good = json.loads(vault.seal_export(b'{"version": 2, "credentials": []}'))
        legacy_token = self.legacy_blob({"credentials": []}).decode()
        wrong_key = json.loads(vault.seal_export(b"{}", b"another-master-key"))
        cases = {
            "wrong key": wrong_key,
            "unknown version": {**good, "version": 4},
            "boolean version": {**good, "version": True},
            "missing version": {k: v for k, v in good.items() if k != "version"},
            "missing salt": {k: v for k, v in good.items() if k != "salt"},
            "short salt": {**good, "salt": "AAAA"},
            "bad salt": {**good, "salt": "!!"},
            "non-string salt": {**good, "salt": 7},
            "extra member": {**good, "iterations": 1},
            "truncated token": {**good, "token": good["token"][:-20]},
            "non-string token": {**good, "token": None},
            # A new envelope must never fall back to the fixed legacy salt.
            "legacy token in envelope": {**good, "token": legacy_token},
            "other json": [good],
            "no credentials": json.loads(vault.seal_export(b'{"version": 2}')),
            "payload not an object": json.loads(vault.seal_export(b"[]")),
            "invalid entry": json.loads(vault.seal_export(
                b'{"version": 2, "credentials": [{"service": "ok", "password": "x"}, {"service": ""}]}')),
        }
        path = Path(self.temp_dir.name) / "bad.enc"
        for name, value in cases.items():
            with self.subTest(name):
                path.write_text(json.dumps(value))
                with self.assertRaises(vault.VaultError):
                    self.quiet(vault.import_vault, path, mode="replace")
                self.assertEqual(self.rows(), before)
        for name, blob in {"garbage": b"\xff\x00", "broken legacy": legacy_token[:-20].encode()}.items():
            with self.subTest(name):
                path.write_bytes(blob)
                with self.assertRaises(vault.VaultError):
                    self.quiet(vault.import_vault, path, mode="replace")
                self.assertEqual(self.rows(), before)

    def test_merge_skips_invalid_entries(self):
        path = Path(self.temp_dir.name) / "partial.enc"
        path.write_bytes(vault.seal_export(
            b'{"version": 2, "credentials": [{"service": "ok", "password": "x"}, {"service": ""}, 3]}'))
        self.assertIn("skipped 2", self.quiet(vault.import_vault, path))
        self.assertEqual([row[0] for row in self.rows()], ["ok"])

    def test_export_refuses_links_and_keeps_their_target(self):
        target = Path(self.temp_dir.name) / "target"
        target.write_text("untouched")
        dangling = Path(self.temp_dir.name) / "missing"
        for index, destination in enumerate((target, dangling)):
            link = Path(self.temp_dir.name) / f"link-{index}"
            link.symlink_to(destination)
            with self.assertRaisesRegex(vault.VaultError, "not a regular file"):
                vault.export_vault(link)
        self.assertEqual(target.read_text(), "untouched")
        self.assertFalse(dangling.exists())

    # -- masking ---------------------------------------------------------------

    def test_short_secrets_and_codes_are_fully_masked(self):
        for length in range(0, 9):
            self.assertEqual(vault.mask_password("a" * length), vault.FULL_MASK)
        for length in range(9, 13):
            self.assertEqual(vault.mask_password("a" * length), "aa" + "*" * (length - 4) + "aa")
        for kind, name in (("card", "pin"), ("card", "cvv"), ("generic", "otp"), ("generic", "sim_pin"),
                           ("generic", "backupOtp"), ("generic", "TOTP-seed")):
            self.assertEqual(vault.mask_field(kind, name, "123456789012"), vault.FULL_MASK)
        self.assertEqual(vault.mask_field("generic", "clientSecret", "short"), vault.FULL_MASK)
        self.assertEqual(vault.mask_field("card", "number", "4111111111111111"), "*" * 12 + "1111")
        self.assertEqual(vault.mask_field("address", "city", "Bandung"), "Bandung")
        self.assertEqual(vault.mask_field("generic", "shipping", "express"), "express")

    def test_generic_pin_is_masked_until_shown(self):
        self.quiet(vault.store_credential, "phone", "generic", fields={"sim_pin": "482913"})
        for json_output in (False, True):
            self.assertNotIn("48", self.quiet(vault.get_credential, "phone", json_output=json_output))
        self.assertIn("482913", self.quiet(vault.get_credential, "phone", show=True))


if __name__ == "__main__":
    unittest.main()
