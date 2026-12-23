import subprocess
import sys
import tempfile
import unittest
from pathlib import Path, PureWindowsPath
from unittest.mock import patch

from scripts.check_docs import check_file

CHECKER = Path(__file__).resolve().parents[1] / "scripts/check_docs.py"
SECTIONS = ("背景", "決定案", "代替案", "影響", "受入・見直し条件")


class DocsChecks(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)

    def write(self, name, content):
        path = self.root / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content, encoding="utf-8")

    def check(self, status):
        result = subprocess.run(
            [sys.executable, str(CHECKER), str(self.root)],
            capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, status, result.stdout + result.stderr)
        return result.stdout + result.stderr

    def test_relative_links(self):
        self.write("target (one).md", "")
        self.write("docs/page.md", (
            '[existing](../target%20%28one%29.md#section "Title")\n'
            '[angle](<../target (one).md>)\n'
            '[balanced](../target%20(one).md)\n'
            '[external](https://example.com) [external](//example.com) [anchor](#section)\n'
            '`[example](missing.md)`\n'
            '```md\n[example](missing.md)\n```\n'
        ))
        self.check(0)
        self.write("docs/broken.md", "[missing](no.md#section)\n")
        self.assertIn("docs/broken.md:1", self.check(1))

    def test_windows_relative_path_in_diagnostic(self):
        self.write("docs/broken.md", "[missing](no.md)\n")
        path = self.root / "docs" / "broken.md"
        with patch.object(Path, "relative_to", return_value=PureWindowsPath("docs/broken.md")):
            errors = list(check_file(self.root, path))
        self.assertEqual(errors, ["docs/broken.md:1: missing relative link target 'no.md'"])

    def test_nested_parentheses_destination(self):
        self.write("target(a(b)).md", "")
        self.write("README.md", "[valid](target(a(b)).md)\n")
        self.check(0)
        self.write("README.md", "[broken](missing(a(b)).md)\n")
        self.assertIn("README.md:1", self.check(1))

    def test_title_on_next_line(self):
        self.write("target.md", "")
        self.write("README.md", (
            '[valid](target.md\n  "title")\n'
            '`[example](missing.md\n  "title")`\n'
            '```md\n[example](missing.md\n  "title")\n```\n'
        ))
        self.check(0)
        self.write("README.md", '[broken](missing.md\n  "title")\n')
        self.assertIn("README.md:1", self.check(1))

        titles = (
            '"first\nsecond"',
            "'first\nsecond'",
            "(first\nsecond)",
            '"first\\"quoted\\"\nsecond"',
            "'first\\'quoted\\'\nsecond'",
            "(first\\)\nsecond)",
        )
        for title in titles:
            with self.subTest(title=title):
                self.write("README.md", f"[valid](target.md {title})\n")
                self.check(0)
                self.write("README.md", f"[broken](missing.md {title})\n")
                self.assertIn("README.md:1", self.check(1))

    def test_trailing_whitespace(self):
        self.write("README.md", "fine\nspaces  \ntab\t\n")
        output = self.check(1)
        self.assertIn("README.md:2", output)
        self.assertIn("README.md:3", output)

    def test_adr_sections(self):
        path = "docs/adr/0001-example.md"
        headings = "".join(f"## {section}\n" for section in SECTIONS)
        self.write(path, headings)
        self.check(0)
        self.write(path, headings.replace("## 影響\n", "```md\n## 影響\n```\n"))
        self.assertIn("影響", self.check(1))

    def test_ignored_git_and_symlinks(self):
        self.write(".git/broken.md", "[missing](no.md)  \n")
        with tempfile.TemporaryDirectory() as outside:
            external = Path(outside) / "broken.md"
            external.write_text("[missing](no.md)  \n", encoding="utf-8")
            (self.root / "alias.md").symlink_to(external)
            (self.root / "alias").symlink_to(outside, target_is_directory=True)
            self.check(0)
            self.write("README.md", "[via alias](alias/broken.md)\n")
            self.assertIn("README.md:1", self.check(1))
