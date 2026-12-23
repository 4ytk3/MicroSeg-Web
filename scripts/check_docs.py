"""Check Markdown files under a local repository root."""

import argparse
import os
import re
import sys
from pathlib import Path
from urllib.parse import unquote

ADR_SECTIONS = ("背景", "決定案", "代替案", "影響", "受入・見直し条件")
FENCE = re.compile(r"^ {0,3}(`{3,}|~{3,})(.*)$")
HEADING = re.compile(r"^ {0,3}##[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$")
INLINE = re.compile(
    r'(?P<code>`+).*?(?<!`)(?P=code)(?!`)'
    r'|(?<!\\)\[(?:\\.|[^\[\]\\]|\[[^\[\]]*\])*\]\(\s*'
    r'(?:<(?P<angle>[^<>]*)>|(?P<bare>(?:\\.|[^\s()\\]|\([^\s()]*\))*))'
    r'''(?:\s+(?:"[^"]*"|'[^']*'|\([^()]*\)))?\s*\)'''
)
EXTERNAL = re.compile(r"^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|/)")


def target_exists(root, directory, destination):
    current = directory
    for part in Path(destination).parts:
        if part == "..":
            if current == root:
                return False
            current = current.parent
        else:
            current = current / part
            if part == ".git" or current.is_symlink() or not current.exists():
                return False
    return True


def check_file(root, path):
    relative = path.relative_to(root)
    sections = set()
    fence = None
    for number, line in enumerate(path.read_text(encoding="utf-8").split("\n"), 1):
        location = f"{relative}:{number}"
        if line != line.rstrip():
            yield f"{location}: trailing whitespace"

        marker = FENCE.match(line)
        if fence:
            if marker and marker[1].startswith(fence) and not marker[2].strip():
                fence = None
            continue
        if marker:
            fence = marker[1]
            continue

        heading = HEADING.fullmatch(line)
        if heading:
            sections.add(heading[1])
        for match in INLINE.finditer(line):
            if match["code"]:
                continue
            destination = match["angle"] if match["angle"] is not None else match["bare"]
            destination = re.sub(r"\\([#?()<>\\])", r"\1", destination)
            if EXTERNAL.match(destination):
                continue
            target = unquote(re.split(r"[?#]", destination, maxsplit=1)[0])
            if target and (
                target.startswith("/") or "\x00" in target
                or not target_exists(root, path.parent, target)
            ):
                yield f"{location}: missing relative link target {destination!r}"

    if relative.parts[:2] == ("docs", "adr"):
        for section in ADR_SECTIONS:
            if section not in sections:
                yield f"{relative}: missing ADR section {section}"


def raise_walk_error(error):
    raise error


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("root", nargs="?", type=Path, default=Path.cwd())
    root = parser.parse_args().root.absolute()
    if not root.is_dir() or any(path.is_symlink() for path in (root, *root.parents)):
        parser.error(f"expected a directory with no symlink components: {root}")

    failed = False
    for directory, subdirectories, files in os.walk(root, onerror=raise_walk_error):
        folder = Path(directory)
        subdirectories[:] = sorted(
            name for name in subdirectories
            if name != ".git" and not (folder / name).is_symlink()
        )
        for name in sorted(files):
            path = folder / name
            if path.suffix.lower() != ".md" or path.is_symlink() or not path.is_file():
                continue
            for error in check_file(root, path):
                print(error, file=sys.stderr)
                failed = True
    return int(failed)


if __name__ == "__main__":
    sys.exit(main())
