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
BACKTICKS = re.compile(r"`+")
LINK_TITLE = re.compile(
    r"""[ \t\n]+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\))"""
    r"[ \t\n]*\)"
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


def link_destination(text, start):
    cursor = start
    while cursor < len(text) and text[cursor].isspace():
        cursor += 1
    start = cursor
    angle = text.startswith("<", cursor)
    if angle:
        start = cursor = cursor + 1

    depth = 0
    while cursor < len(text):
        char = text[cursor]
        if char == "\\" and cursor + 1 < len(text) and not text[cursor + 1].isspace():
            cursor += 2
            continue
        if angle:
            if char == ">":
                break
            if char in "<\n":
                return None
        else:
            if char.isspace() or (char == ")" and depth == 0):
                break
            if char == "(":
                depth += 1
            elif char == ")":
                depth -= 1
        cursor += 1

    if depth or cursor == len(text):
        return None
    destination = text[start:cursor]
    end = cursor + angle
    if text.startswith(")", end):
        return destination, end + 1
    title = LINK_TITLE.match(text, end)
    if title:
        return destination, title.end()
    while end < len(text) and text[end].isspace():
        end += 1
    if text.startswith(")", end):
        return destination, end + 1
    return None


def inline_links(lines):
    text = "\n".join(lines)
    code_ends = {}
    next_run = {}
    for run in reversed(list(BACKTICKS.finditer(text))):
        length = len(run[0])
        if length in next_run:
            code_ends[run.start()] = next_run[length]
        next_run[length] = run.end()

    labels = []
    cursor = line_index = 0
    while cursor < len(text):
        char = text[cursor]
        if cursor in code_ends:
            end = code_ends[cursor]
            line_index += text.count("\n", cursor, end)
            cursor = end
            continue
        if char == "\\" and cursor + 1 < len(text) and text[cursor + 1] in "\\[]`":
            cursor += 2
            continue
        if char == "\n":
            line_index += 1
        elif char == "[":
            labels.append(line_index)
        elif char == "]" and labels:
            label_line = labels.pop()
            if text.startswith("(", cursor + 1):
                link = link_destination(text, cursor + 2)
                if link:
                    destination, end = link
                    yield label_line, destination
                    line_index += text.count("\n", cursor, end)
                    cursor = end
                    continue
        cursor += 1


def check_file(root, path):
    relative = path.relative_to(root)
    display_path = relative.as_posix()
    sections = set()
    fence = None
    paragraph = []
    for number, line in enumerate(path.read_text(encoding="utf-8").split("\n") + [""], 1):
        if line != line.rstrip():
            yield f"{display_path}:{number}: trailing whitespace"

        marker = FENCE.match(line)
        if paragraph and (marker or not line.strip()):
            first_line = number - len(paragraph)
            for offset, destination in inline_links(paragraph):
                destination = re.sub(r"\\([#?()<>\\])", r"\1", destination)
                if EXTERNAL.match(destination):
                    continue
                target = unquote(re.split(r"[?#]", destination, maxsplit=1)[0])
                if target and (
                    target.startswith("/") or "\x00" in target
                    or not target_exists(root, path.parent, target)
                ):
                    yield (
                        f"{display_path}:{first_line + offset}: "
                        f"missing relative link target {destination!r}"
                    )
            paragraph.clear()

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
        if line.strip():
            paragraph.append(line)

    if relative.parts[:2] == ("docs", "adr"):
        for section in ADR_SECTIONS:
            if section not in sections:
                yield f"{display_path}: missing ADR section {section}"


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
