"""Check local runtime prerequisites without installing or starting MicroSeg."""

import argparse
import os
import re
import shutil
import subprocess
import sys

CUDA_CHECK = """\
import sys

try:
    import torch
except ModuleNotFoundError as error:
    if error.name == "torch":
        sys.exit(3)
    raise

sys.exit(0 if torch.cuda.is_available() else 4)
"""


class DoctorParser(argparse.ArgumentParser):
    def error(self, message):
        self.print_usage(sys.stderr)
        self.exit(2, "doctor.py: invalid arguments\n")


def probe(command, *, timeout):
    try:
        return subprocess.run(command, capture_output=True, timeout=timeout)
    except (OSError, subprocess.TimeoutExpired):
        return None


def node_status():
    node = shutil.which("node.exe" if os.name == "nt" else "node")
    if node is None:
        return "missing"
    result = probe([node, "--version"], timeout=5)
    if result is None or result.returncode != 0:
        return "check failed"
    version = re.fullmatch(rb"v([0-9]{1,9})\.([0-9]{1,9})\.[0-9]{1,9}", result.stdout.strip())
    if version is None or tuple(map(int, version.groups())) < (22, 12):
        return "requires a stable version >= 22.12"
    return "OK"


def cuda_status():
    # Keep import errors and native library output out of the report.
    result = probe([sys.executable, "-IB", "-c", CUDA_CHECK], timeout=30)
    if result is None:
        return "check failed"
    return {0: "OK", 3: "PyTorch missing", 4: "unavailable"}.get(
        result.returncode, "check failed"
    )


def main(argv=None):
    parser = DoctorParser(prog="doctor.py", description=__doc__, allow_abbrev=False)
    parser.add_argument("--build", action="store_true", help="also check Node.js")
    parser.add_argument("--cuda", action="store_true", help="also check PyTorch CUDA")
    args = parser.parse_args(argv)

    checks = [("Python 3.12", "OK" if sys.version_info[:2] == (3, 12) else "required")]
    if args.build:
        checks.append(("Node.js", node_status()))
    if args.cuda:
        checks.append(("CUDA", cuda_status()))
    for name, status in checks:
        print(f"{name}: {status}")
    return int(any(status != "OK" for _, status in checks))


if __name__ == "__main__":
    sys.exit(main())
