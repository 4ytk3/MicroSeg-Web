import contextlib
import io
import subprocess
import unittest
from unittest.mock import patch

from scripts import doctor


class DoctorTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(doctor.sys, "version_info", (3, 12, 0)))
        self.which = self.enterContext(patch.object(doctor.shutil, "which", return_value="node"))
        self.run = self.enterContext(patch.object(doctor.subprocess, "run"))

    def check(self, *args):
        stdout, stderr = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
            status = doctor.main(list(args))
        return status, stdout.getvalue() + stderr.getvalue()

    def test_default_checks_only_python(self):
        self.assertEqual(self.check(), (0, "Python 3.12: OK\n"))
        self.which.assert_not_called()
        self.run.assert_not_called()

    def test_python_requires_exact_minor(self):
        for version in ((3, 11, 9), (3, 13, 0)):
            with self.subTest(version=version), patch.object(doctor.sys, "version_info", version):
                self.assertEqual(self.check()[0], 1)

    def test_build_checks_stable_node_version(self):
        for version, status in (
            (b"v22.11.9\n", 1),
            (b"v22.12.0\r\n", 0),
            (b"v23.0.0\n", 0),
            (b"v22.12.0-rc.1\n", 1),
            (b"v22.12.0\nprivate-identifier", 1),
        ):
            with self.subTest(version=version):
                self.run.return_value = subprocess.CompletedProcess([], 0, version, b"private-path")
                result, output = self.check("--build")
                self.assertEqual(result, status)
                self.assertNotIn("private", output)
        self.assertEqual(self.run.call_args.args[0], ["node", "--version"])

    def test_missing_node_and_command_errors_are_safe(self):
        self.which.return_value = None
        self.assertEqual(self.check("--build")[0], 1)
        self.run.assert_not_called()
        self.which.return_value = "node"
        for error in (OSError("private-path"), subprocess.TimeoutExpired("private-path", 10)):
            with self.subTest(error=type(error)):
                self.run.side_effect = error
                status, output = self.check("--build")
                self.assertEqual(status, 1)
                self.assertNotIn("private", output)

    def test_cuda_is_opt_in_and_reports_only_fixed_status(self):
        for exit_code, status, message in (
            (0, 0, "CUDA: OK"),
            (1, 1, "CUDA: check failed"),
            (3, 1, "CUDA: PyTorch missing"),
            (4, 1, "CUDA: unavailable"),
        ):
            with self.subTest(exit_code=exit_code):
                self.run.return_value = subprocess.CompletedProcess(
                    [], exit_code, b"private-device", b"private-path"
                )
                result, output = self.check("--cuda")
                self.assertEqual(result, status)
                self.assertEqual(output, f"Python 3.12: OK\n{message}\n")
        self.which.assert_not_called()
        self.assertEqual(
            self.run.call_args.args[0][:3], [doctor.sys.executable, "-IB", "-c"]
        )

    def test_invalid_argument_is_not_echoed(self):
        stderr = io.StringIO()
        with contextlib.redirect_stderr(stderr), self.assertRaises(SystemExit) as error:
            doctor.main(["private-argument"])
        self.assertEqual(error.exception.code, 2)
        self.assertNotIn("private", stderr.getvalue())


if __name__ == "__main__":
    unittest.main()
