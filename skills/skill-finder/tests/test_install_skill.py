import contextlib
import importlib.util
import io
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPTS = Path(__file__).resolve().parents[1] / "scripts"
sys.path.insert(0, str(SCRIPTS))
SPEC = importlib.util.spec_from_file_location("install_skill", SCRIPTS / "install-skill-from-github.py")
if SPEC is None or SPEC.loader is None:
    raise RuntimeError("cannot load install-skill-from-github.py")
installer = importlib.util.module_from_spec(SPEC)
sys.modules["install_skill"] = installer
SPEC.loader.exec_module(installer)


class InstallFromGitCheckout(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.repo = self.root / "upstream"
        self.dest = self.root / "skills"
        self.outside = self.root / "outside"
        self.outside.mkdir()
        (self.outside / "SKILL.md").write_text("synthetic-private-text")
        self.write_skill("good")
        (self.repo / "good" / "docs").mkdir()
        (self.repo / "good" / "docs" / "note.md").write_text("nested")

    def write_skill(self, name):
        (self.repo / name).mkdir(parents=True)
        (self.repo / name / "SKILL.md").write_text("---\nname: demo\n---\nbody")

    def install(self, *paths, extra=()):
        env = {
            **os.environ, "GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@example.invalid",
            "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@example.invalid",
        }
        for command in (["init", "-q", "-b", "main"], ["add", "-A"], ["commit", "-q", "-m", "x"]):
            subprocess.run(["git", "-C", str(self.repo), *command], check=True, env=env)
        output = io.StringIO()
        with mock.patch.object(installer, "_build_repo_url", return_value=str(self.repo)), \
                mock.patch.object(installer, "_build_repo_ssh", return_value=str(self.repo)), \
                contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            code = installer.main(["--repo", "o/r", "--method", "git", "--dest", str(self.dest), "--path", *paths, *extra])
        return code, output.getvalue()

    def assert_nothing_installed(self):
        self.assertEqual(sorted(p.name for p in self.dest.iterdir()) if self.dest.exists() else [], [])

    def test_ordinary_nested_skill_installs(self):
        code, output = self.install("good")
        self.assertEqual(code, 0, output)
        self.assertEqual((self.dest / "good" / "docs" / "note.md").read_text(), "nested")
        self.assertEqual([p.name for p in self.dest.iterdir()], ["good"])

    def test_every_kind_of_link_is_refused(self):
        def link_inside(name, target):
            return lambda: (self.repo / "bad" / name).symlink_to(target)

        def linked_root():
            (self.repo / "bad" / "SKILL.md").unlink()
            (self.repo / "bad").rmdir()
            (self.repo / "bad").symlink_to(self.outside)

        def linked_skill_file():
            (self.repo / "bad" / "SKILL.md").unlink()
            (self.repo / "bad" / "SKILL.md").symlink_to(self.outside / "SKILL.md")

        cases = {
            "external file": link_inside("leak.txt", self.outside / "SKILL.md"),
            "external directory": link_inside("leak", self.outside),
            "relative escape": link_inside("leak.txt", "../../outside/SKILL.md"),
            "internal": link_inside("alias.md", "SKILL.md"),
            "dangling": link_inside("gone", "missing"),
            "skill root": linked_root,
            "SKILL.md": linked_skill_file,
        }
        for name, prepare in cases.items():
            with self.subTest(name):
                subprocess.run(["rm", "-rf", str(self.repo), str(self.dest)], check=True)
                self.write_skill("good")
                self.write_skill("bad")
                prepare()
                code, output = self.install("good", "bad")
                self.assertEqual(code, 1, output)
                self.assertNotIn("synthetic-private-text", output)
                self.assert_nothing_installed()

    def test_link_in_a_parent_directory_is_refused(self):
        self.write_skill("real/inner")
        (self.repo / "alias").symlink_to("real")
        with self.assertRaises(installer.InstallError):
            installer._validate_skill(str(self.repo), "alias/inner")

    def test_existing_or_dangling_destination_is_kept(self):
        self.dest.mkdir()
        (self.dest / "good").symlink_to(self.root / "missing")
        code, output = self.install("good")
        self.assertEqual(code, 1, output)
        self.assertTrue((self.dest / "good").is_symlink())
        self.assertFalse((self.root / "missing").exists())

    def test_failed_publish_rolls_back(self):
        self.write_skill("second")
        real_rename = os.rename

        def rename(source, target):
            if str(target).endswith("second"):
                raise OSError("disk full")
            real_rename(source, target)

        with mock.patch.object(installer.os, "rename", rename):
            code, output = self.install("good", "second")
        self.assertEqual(code, 1, output)
        self.assert_nothing_installed()


if __name__ == "__main__":
    unittest.main()
