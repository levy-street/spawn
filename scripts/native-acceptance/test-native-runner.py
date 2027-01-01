#!/usr/bin/env python3
"""Native runner setup regressions without SDKs or a simulated acceptance pass."""

from __future__ import annotations

import argparse
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
import urllib.error
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location(
    "native_runner", Path(__file__).with_name("run-native-acceptance.py")
)
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)
fixture_spec = importlib.util.spec_from_file_location(
    "native_fixture", Path(__file__).resolve().parents[1] / "native-acceptance-fixture.py"
)
fixture_module = importlib.util.module_from_spec(fixture_spec)
fixture_spec.loader.exec_module(fixture_module)

RUNTIME = "com.apple.CoreSimulator.SimRuntime.iOS-18-5"
DEVICE = "simulator-fixture-uuid"


class NativeRunnerSetup(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="native-runner-test-")
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        build = root / "build"
        build.mkdir()
        self.artifact = build / "SPAWND.app"
        self.artifact.mkdir()
        (build / "native-artifact.txt").write_text(str(self.artifact))
        (build / "acceptance-build.json").write_text(
            json.dumps(
                {
                    "candidate_commit": "candidate",
                    "source_clean": True,
                    "platform": "ios",
                    "app_id": module.APP_ID,
                    "schema_kind": "native_simulator",
                }
            )
        )
        ready = root / "ready.json"
        ready.write_text(
            json.dumps({"candidateCommit": "candidate", "runId": "fixture-run", "token": "fixture-secret"})
        )
        self.runner = module.Runner(
            argparse.Namespace(
                build=build,
                output=root / "evidence",
                ready_file=ready,
                platform="ios",
                fixture_url="http://127.0.0.1:18100",
                device=None,
                timeout=60,
            )
        )
        self.ready_status = {
            "runId": "fixture-run", "candidateCommit": "candidate", "phase": "ready", "ready": True,
        }
        self.bootstrap = {
                **self.ready_status,
                "bearerToken": "first-account-secret",
                "secondAccount": {"bearerToken": "second-account-secret"},
        }
        self.runner.control = Mock(
            side_effect=lambda path, body=None: self.bootstrap if path == "bootstrap" else self.ready_status
        )
        self.runner.launch = Mock()
        self.runner.event = Mock()
        self.runner.collect_logs = Mock()
        # Setup tests run no host commands; the capture tests restore these.
        self.runner.capture_state = Mock(return_value=[])
        self.runner.capture_logs = Mock()
        self.runner.stop_unused_services = Mock(return_value={})
        self.runner.settle = Mock(return_value={"outcome": "calm"})

    def completed(self, command, **kwargs):
        if command[:4] == ("xcrun", "simctl", "list", "devices"):
            stdout = json.dumps(
                {
                    "devices": {
                        RUNTIME: [
                            {
                                "name": "iPhone fixture",
                                "state": "Shutdown",
                                "udid": DEVICE,
                            },
                        ]
                    }
                }
            )
        elif command[:4] == ("xcrun", "--sdk", "iphonesimulator", "--show-sdk-version"):
            stdout = "18.5"
        elif command[0] == "xcodebuild":
            stdout = "Xcode 16.4\nBuild version 16F6"
        else:
            stdout = "completed"
        return subprocess.CompletedProcess(command, 0, stdout, "diagnostic stderr")

    def test_selected_platform_exists_before_install_and_cold_install_has_bounded_budget(
        self,
    ):
        calls = []

        def subprocess_run(command, **kwargs):
            calls.append((command, kwargs))
            if command[:3] == ("xcrun", "simctl", "install"):
                info = json.loads(
                    (self.runner.args.output / "native-platform.json").read_text()
                )
                self.assertEqual(info["device"], DEVICE)
                self.assertEqual(info["runtime"], RUNTIME)
                self.assertEqual(info["phase"], "installing")
                self.assertGreater(info["disk_free_bytes"], 0)
                self.assertEqual(kwargs["timeout"], 600)
            return self.completed(command, **kwargs)

        with patch.object(module.subprocess, "run", side_effect=subprocess_run):
            self.runner.install()
        self.assertEqual(
            sum(command[:3] == ("xcrun", "simctl", "install") for command, _ in calls),
            1,
        )
        self.runner.launch.assert_called_once()
        self.runner.event.assert_called_once()

    def test_default_simulator_matches_sdk_even_when_a_newer_runtime_is_booted(self):
        def native(command, **kwargs):
            result = self.completed(command, **kwargs)
            if command[:4] == ("xcrun", "simctl", "list", "devices"):
                devices = json.loads(result.stdout)
                devices["devices"]["com.apple.CoreSimulator.SimRuntime.iOS-26-2"] = [
                    {"name": "iPhone newer", "state": "Booted", "udid": "newer-device"}
                ]
                result.stdout = json.dumps(devices)
            return result

        with patch.object(module.subprocess, "run", side_effect=native):
            self.runner.install()
        self.assertEqual(self.runner.device, DEVICE)
        platform = json.loads((self.runner.args.output / "native-platform.json").read_text())
        self.assertEqual(platform["runtime"], RUNTIME)
        self.assertEqual(platform["simulator_sdk"], "18.5")

    def setup_steps(self, app_launch=None):
        """Run iOS setup with the runner's own app launch.

        Returns the simulator steps in order (a launch by its target, any
        other step by its time limit, with the fixture start between them) and
        the error setup raised, if any. `app_launch` "timeout" makes every
        launch hang past its limit; "exit" makes every launch be refused.
        """
        steps = []

        def native(command, **kwargs):
            if command[:2] == ("xcrun", "simctl"):
                if command[2] == "launch":
                    steps.append(("launch", command[-1]))
                    if app_launch == "timeout":
                        raise subprocess.TimeoutExpired(command, kwargs["timeout"])
                    if app_launch == "exit":
                        raise subprocess.CalledProcessError(3, command, "", "launch refused")
                else:
                    steps.append((command[2], kwargs["timeout"]))
            return self.completed(command, **kwargs)

        self.runner.device = None
        self.runner.start_fixture = Mock(side_effect=lambda: steps.append(("fixture", None)))
        self.runner.launch = module.Runner.launch.__get__(self.runner)
        error = None
        # What a hung launch captures has its own tests below.
        def holding(command, timeout, on_timeout):
            return native(command, timeout=timeout)

        with patch.object(module.subprocess, "run", side_effect=native), \
                patch.object(module, "run_holding", side_effect=holding):
            try:
                self.runner.install()
            except Exception as caught:
                error = caught
        return steps, error

    def records(self):
        return [json.loads(line) for line in
                (self.runner.args.output / "native-runner.jsonl").read_text().splitlines()]

    def test_ios_setup_launches_nothing_before_the_fixture_but_the_app(self):
        # Setup used to warm Settings here for the background cases; that cold
        # launch hung for its whole limit on hosted runs, before and after a
        # simulator restart. Backgrounding no longer needs a cold app.
        steps, error = self.setup_steps()
        self.assertIsNone(error)
        self.assertEqual(steps, [
            ("list", 120), ("boot", 120), ("bootstatus", 300), ("install", 600),
            ("fixture", None), ("launch", module.APP_ID),
        ])
        self.assertEqual(
            [record["phase"] for record in self.records() if "phase" in record],
            ["selected", "booting", "stopping_unused_services", "installing", "settling",
             "starting_fixture", "launching", "launched"],
        )

    def test_ios_app_launch_that_times_out_or_is_refused_fails_setup_without_a_retry(self):
        for failure in ("timeout", "exit"):
            with self.subTest(failure=failure):
                steps, error = self.setup_steps(app_launch=failure)
                self.assertIsInstance(error, subprocess.SubprocessError)
                self.assertEqual(steps[-2:], [("fixture", None), ("launch", module.APP_ID)])
                self.assertEqual([step for step in steps if step[0] == "launch"],
                                 [("launch", module.APP_ID)])
                self.runner.event.assert_not_called()

    def test_ios_foreground_activates_without_url_prompt_or_process_termination(self):
        self.runner.device = DEVICE
        self.runner.simctl = Mock()
        self.runner.launch = module.Runner.launch.__get__(self.runner)
        self.runner.perform("foreground", {})
        self.runner.simctl.assert_called_once_with("launch", DEVICE, module.APP_ID)

    def test_background_cycle_returns_to_app_before_reporting_to_fixture(self):
        self.runner.device = DEVICE
        order = []
        self.runner.simctl = Mock(side_effect=lambda *args: order.append(args))
        self.runner.launch = Mock(side_effect=lambda: order.append("foreground"))
        with patch.object(module.time, "sleep", side_effect=lambda duration: order.append(duration)):
            self.runner.perform("background-cycle", {"durationMs": 0})
        self.assertEqual(order, [("launch", DEVICE, "com.apple.springboard"), 0, "foreground"])
        self.runner.control.assert_not_called()

    def test_ios_background_brings_springboard_forward_instead_of_launching_settings(self):
        # A cold Settings launch hung for its whole limit on hosted runs;
        # SpringBoard is already running once the simulator has booted.
        self.runner.device = DEVICE
        self.runner.simctl = Mock()
        with patch.object(module.time, "sleep") as sleep:
            self.runner.perform("background", {"durationMs": 5000})
        self.runner.simctl.assert_called_once_with("launch", DEVICE, "com.apple.springboard")
        sleep.assert_called_once_with(5)
        self.runner.launch.assert_not_called()

    def test_long_background_cycle_retains_requested_delay(self):
        self.runner.device = DEVICE
        self.runner.simctl = Mock()
        with patch.object(module.time, "sleep") as sleep:
            self.runner.perform("background-cycle", {"durationMs": 5000})
        sleep.assert_called_once_with(5)
        self.runner.launch.assert_called_once()

    def test_invalid_background_duration_refuses_before_any_native_effect(self):
        self.runner.simctl = Mock()
        for value in (-1, 30001, float("nan")):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.runner.perform("background-cycle", {"durationMs": value})
        self.runner.simctl.assert_not_called()
        self.runner.launch.assert_not_called()

    def test_missing_sdk_runtime_fails_before_boot_install_or_fixture_start(self):
        calls = []

        def native(command, **kwargs):
            calls.append(command)
            result = self.completed(command, **kwargs)
            if command[:4] == ("xcrun", "--sdk", "iphonesimulator", "--show-sdk-version"):
                result.stdout = "18.6"
            return result

        with patch.object(module.subprocess, "run", side_effect=native):
            with self.assertRaisesRegex(RuntimeError, "matching active SDK 18.6"):
                self.runner.install()
        self.assertFalse(any(command[:3] in [("xcrun", "simctl", "boot"),
                                            ("xcrun", "simctl", "install")] for command in calls))
        self.runner.control.assert_not_called()
        self.runner.launch.assert_not_called()

    def test_explicit_simulator_allows_intentional_other_sdk_coverage(self):
        self.runner.device = DEVICE

        def native(command, **kwargs):
            result = self.completed(command, **kwargs)
            if command[:4] == ("xcrun", "--sdk", "iphonesimulator", "--show-sdk-version"):
                result.stdout = "26.2"
            return result

        with patch.object(module.subprocess, "run", side_effect=native):
            self.runner.install()
        self.assertEqual(self.runner.device, DEVICE)

    def test_failed_setup_is_reported_without_launching_or_retrying(self):
        install_calls = 0

        def subprocess_run(command, **kwargs):
            nonlocal install_calls
            if command[:3] == ("xcrun", "simctl", "install"):
                install_calls += 1
                raise subprocess.TimeoutExpired(
                    command,
                    kwargs["timeout"],
                    output=b"fixture-secret installer started",
                    stderr=b"fixture-secret install service busy",
                )
            return self.completed(command, **kwargs)

        with patch.object(module.subprocess, "run", side_effect=subprocess_run):
            with self.assertRaises(subprocess.TimeoutExpired):
                self.runner.execute()
        self.assertEqual(install_calls, 1)
        self.runner.launch.assert_not_called()
        self.runner.collect_logs.assert_called_once()
        self.runner.event.assert_called_once_with(
            "runner-error", {"error": unittest.mock.ANY}, status="failed"
        )
        records = [
            json.loads(line)
            for line in (self.runner.args.output / "native-runner.jsonl")
            .read_text()
            .splitlines()
        ]
        failure = next(record for record in records
            if record.get("status") == "failed"
            and record.get("command", [])[:3] == ["xcrun", "simctl", "install"])
        self.assertEqual(failure["status"], "failed")
        self.assertEqual(failure["error_type"], "TimeoutExpired")
        self.assertIn("installer started", failure["stdout"])
        self.assertIn("install service busy", failure["stderr"])
        self.assertNotIn("account-secret", json.dumps(records))
        self.assertNotIn("fixture-secret", json.dumps(records))
        self.assertGreaterEqual(failure["elapsed_seconds"], 0)
        self.assertGreater(failure["disk_free_bytes"], 0)

    def test_nonzero_command_retains_both_streams_and_exit_status(self):
        error = subprocess.CalledProcessError(
            7,
            ("xcrun", "simctl", "boot"),
            output="boot stdout",
            stderr="boot stderr fixture-secret",
        )
        with patch.object(module.subprocess, "run", side_effect=error):
            with self.assertRaises(subprocess.CalledProcessError):
                self.runner.command("xcrun", "simctl", "boot", DEVICE)
        record = json.loads(
            (self.runner.args.output / "native-runner.jsonl")
            .read_text()
            .splitlines()[-1]
        )
        self.assertEqual(record["returncode"], 7)
        self.assertEqual(record["stdout"], "boot stdout")
        self.assertEqual(record["stderr"], "boot stderr [REDACTED]")

    def test_real_timed_out_child_keeps_partial_stdout_and_stderr(self):
        script = (
            "import sys, time; "
            "print('installer stdout fixture-secret', flush=True); "
            "print('installer stderr', file=sys.stderr, flush=True); "
            "time.sleep(60)"
        )
        with self.assertRaises(subprocess.TimeoutExpired):
            self.runner.command(sys.executable, "-c", script, timeout=1)
        record = json.loads(
            (self.runner.args.output / "native-runner.jsonl")
            .read_text()
            .splitlines()[-1]
        )
        self.assertIn("installer stdout [REDACTED]", record["stdout"])
        self.assertIn("installer stderr", record["stderr"])
        self.assertEqual(record["timeout_seconds"], 1)
        self.assertEqual(record["error_type"], "TimeoutExpired")

    def test_failure_reporting_cannot_replace_the_original_setup_error(self):
        error = RuntimeError("native setup failed")
        self.runner.install = Mock(side_effect=error)
        self.runner.event.side_effect = ConnectionError("fixture unavailable")
        with self.assertRaisesRegex(RuntimeError, "native setup failed"):
            self.runner.execute()

    def configure_android_capture(self):
        self.runner.args.platform = "android"
        self.runner.device = "emulator-5554"
        self.runner.validated_device = self.runner.device

    def test_android_failure_captures_screen_and_redacted_hierarchy_before_logs(self):
        self.configure_android_capture()
        failure = RuntimeError("original controller startup failure")
        self.runner.install = Mock(side_effect=failure)
        order, commands = [], []
        self.runner.collect_logs.side_effect = lambda: order.append("logs")
        raw = b'<hierarchy><node text="Controller: fixture-secret Bearer private-token" /></hierarchy>'

        def run(command, **kwargs):
            commands.append((list(command), kwargs))
            self.assertEqual(list(command)[:3], ["adb", "-s", "emulator-5554"])
            self.assertLessEqual(kwargs["timeout"], 30)
            if command[3:5] == ["exec-out", "screencap"]:
                order.append("screenshot")
                kwargs["stdout"].write(b"isolated-screenshot-fixture")
            elif list(command)[3:6] == ["shell", "uiautomator", "dump"]:
                order.append("dump")
            elif command[3:5] == ["exec-out", "head"]:
                order.append("read")
                return subprocess.CompletedProcess(command, 0, raw, b"")
            elif list(command)[3:6] == ["shell", "rm", "-f"]:
                order.append("cleanup")
            else:
                self.fail(f"unexpected native diagnostic command: {command}")
            return subprocess.CompletedProcess(command, 0, "completed", "")

        with patch.object(module.subprocess, "run", side_effect=run):
            with self.assertRaises(RuntimeError) as error:
                self.runner.execute()
        self.assertIs(error.exception, failure)
        self.assertEqual(order, ["screenshot", "dump", "read", "cleanup", "logs"])
        self.assertTrue((self.runner.args.output / "runner-failure.png").is_file())
        xml = (self.runner.args.output / "runner-failure-ui.xml").read_text()
        self.assertIn("Controller:", xml)
        self.assertNotIn("fixture-secret", xml)
        self.assertNotIn("private-token", xml)
        remote = commands[1][0][-1]
        self.assertRegex(remote, r"^/data/local/tmp/spawnd-acceptance-[0-9a-f]{32}\.xml$")
        self.assertEqual(commands[2][0][-1], remote)
        self.assertEqual(commands[3][0][-1], remote)
        self.assertEqual(commands[2][0][-2], str(module.ACCESSIBILITY_DUMP_LIMIT + 1))
        trace = (self.runner.args.output / "native-runner.jsonl").read_text()
        self.assertNotIn("fixture-secret", trace)
        self.assertNotIn("private-token", trace)

    def test_capture_errors_and_full_output_disk_preserve_original_exception(self):
        self.configure_android_capture()
        failure = TimeoutError("original native deadline")
        self.runner.install = Mock(side_effect=failure)
        self.runner.screenshot = Mock(side_effect=OSError("screenshot fixture-secret"))
        self.runner.accessibility_dump = Mock(side_effect=OSError("dump fixture-secret"))
        self.runner.diagnostic = Mock(side_effect=OSError("disk full"))
        self.runner.event.side_effect = ConnectionError("fixture offline")
        self.runner.collect_logs.side_effect = OSError("logs disk full")
        with self.assertRaises(TimeoutError) as error:
            self.runner.execute()
        self.assertIs(error.exception, failure)
        self.runner.screenshot.assert_called_once_with("runner-failure", timeout=30)
        self.runner.accessibility_dump.assert_called_once()
        self.runner.collect_logs.assert_called_once()

    def test_passed_finish_with_log_collection_failure_fails_the_job(self):
        self.configure_android_capture()
        failure = OSError("required log output could not be written")
        self.runner.install = Mock()
        self.runner.control = Mock(return_value={"id": "fixture-command", "action": "finish"})
        self.runner.perform = Mock(return_value={"status": "passed"})
        self.runner.collect_logs.side_effect = failure
        with self.assertRaises(OSError) as error:
            self.runner.execute()
        self.assertIs(error.exception, failure)

    def test_failed_finish_captures_best_effort_and_preserves_failure_exit(self):
        self.configure_android_capture()
        self.runner.install = Mock()
        self.runner.control = Mock(return_value={"id": "fixture-command", "action": "finish"})
        self.runner.perform = Mock(return_value={"status": "failed"})
        order = []

        def screenshot(*args, **kwargs):
            order.append("screenshot")
            raise OSError("screenshot failed")

        def dump():
            order.append("accessibility")
            raise OSError("accessibility failed")

        self.runner.screenshot = Mock(side_effect=screenshot)
        self.runner.accessibility_dump = Mock(side_effect=dump)
        self.runner.collect_logs.side_effect = lambda: order.append("logs")
        self.assertEqual(self.runner.execute(), 1)
        self.assertEqual(order, ["screenshot", "accessibility", "logs"])
        self.runner.screenshot.assert_called_once_with("runner-failure", timeout=30)
        self.runner.accessibility_dump.assert_called_once()
        self.runner.event.assert_called_once_with("finish", {"status": "failed"}, "fixture-command")

    def write_evidence(self, **fields):
        evidence = {"candidate_commit": "candidate", "run_id": "fixture-run", "status": "passed",
                    "completed_at": "2026-12-01T12:15:14+00:00", "cleanup_passed": True, **fields}
        evidence = {key: value for key, value in evidence.items() if value is not None}
        (self.runner.args.output / "evidence.json").write_text(json.dumps(evidence))

    def refused_after_final_screenshot(self):
        # Hosted evidence: the suite recorded a pass, asked for its final
        # screenshot with a 10 s wait, and stopped; the screenshot took 19 s.
        self.runner.device = self.runner.validated_device = DEVICE
        self.runner.collect_logs.reset_mock()
        self.runner.install = Mock()
        refused = urllib.error.URLError(ConnectionRefusedError(61, "Connection refused"))
        commands = iter([{"id": "final-screenshot", "action": "screenshot"}])
        self.runner.control = Mock(side_effect=lambda path, body=None: next(commands))
        self.runner.perform = Mock(return_value={"screenshot": "acceptance-final.png"})
        self.runner.event.side_effect = refused
        self.runner.capture_failure = Mock()
        return refused

    def test_refusal_after_the_suite_recorded_a_pass_ends_the_run_passed(self):
        self.refused_after_final_screenshot()
        self.write_evidence()
        self.assertEqual(self.runner.execute(), 0)
        self.runner.capture_failure.assert_not_called()
        self.runner.collect_logs.assert_called_once()
        trace = (self.runner.args.output / "native-runner.jsonl").read_text()
        self.assertIn("stopped after recording a passed verdict", trace)

    def test_refusal_without_a_completed_pass_for_this_candidate_still_fails(self):
        for evidence in (None, {"status": "running"}, {"status": "failed"},
                         {"completed_at": None}, {"candidate_commit": "other"},
                         {"run_id": "other-run"}, {"run_id": None}):
            with self.subTest(evidence=evidence):
                refused = self.refused_after_final_screenshot()
                path = self.runner.args.output / "evidence.json"
                if evidence is None:
                    path.unlink(missing_ok=True)
                else:
                    self.write_evidence(**evidence)
                with self.assertRaises(urllib.error.URLError) as error:
                    self.runner.execute()
                self.assertIs(error.exception, refused)
                self.runner.capture_failure.assert_called_once()

    def test_a_recorded_pass_waits_for_its_cleanup_record(self):
        # The fixture records cleanup only after its API has stopped refusing.
        self.refused_after_final_screenshot()
        self.write_evidence(cleanup_passed=None)
        waits = []

        def cleanup_recorded(seconds):
            waits.append(seconds)
            self.write_evidence()

        with patch.object(module.time, "sleep", side_effect=cleanup_recorded):
            self.assertEqual(self.runner.execute(), 0)
        self.assertEqual(waits, [module.CLEANUP_RECORD_POLL_SECONDS])

    def test_a_pass_whose_cleanup_is_never_recorded_fails_after_its_wait(self):
        refused = self.refused_after_final_screenshot()
        self.write_evidence(cleanup_passed=None)
        with patch.object(module, "CLEANUP_RECORD_TIMEOUT_SECONDS", 0.05), \
                patch.object(module, "CLEANUP_RECORD_POLL_SECONDS", 0.01):
            with self.assertRaises(urllib.error.URLError) as error:
                self.runner.execute()
        self.assertIs(error.exception, refused)
        self.runner.capture_failure.assert_called_once()

    def test_a_pass_rewritten_failed_by_cleanup_fails(self):
        refused = self.refused_after_final_screenshot()
        self.write_evidence(cleanup_passed=None)

        def cleanup_failed(seconds):
            self.write_evidence(status="failed", cleanup_passed=False,
                                failure_reason="cleanup: fixture worker cleanup failed")

        with patch.object(module.time, "sleep", side_effect=cleanup_failed):
            with self.assertRaises(urllib.error.URLError) as error:
                self.runner.execute()
        self.assertIs(error.exception, refused)

    def test_other_errors_after_a_recorded_pass_still_fail(self):
        self.refused_after_final_screenshot()
        self.write_evidence()
        failure = urllib.error.URLError(TimeoutError("timed out"))
        self.runner.event.side_effect = failure
        with self.assertRaises(urllib.error.URLError) as error:
            self.runner.execute()
        self.assertIs(error.exception, failure)

    def test_failed_action_reporting_cannot_replace_original_runtime_error(self):
        self.configure_android_capture()
        failure = RuntimeError("original native action failed")
        self.runner.install = Mock()
        self.runner.control = Mock(return_value={"id": "fixture-command", "action": "background"})
        self.runner.perform = Mock(side_effect=failure)
        self.runner.event.side_effect = ConnectionError("fixture offline")
        self.runner.capture_failure = Mock()
        with self.assertRaises(RuntimeError) as error:
            self.runner.execute()
        self.assertIs(error.exception, failure)
        self.runner.capture_failure.assert_called_once()
        self.runner.collect_logs.assert_called_once()

    def test_failed_android_dump_still_removes_only_its_own_remote_file(self):
        self.configure_android_capture()
        failure = subprocess.TimeoutExpired("uiautomator", 10)
        calls = []

        def command(*args, **kwargs):
            calls.append((args, kwargs))
            if args[3:6] == ("shell", "uiautomator", "dump"):
                raise failure
            return "removed"

        self.runner.command = Mock(side_effect=command)
        with self.assertRaises(subprocess.TimeoutExpired) as error:
            self.runner.accessibility_dump()
        self.assertIs(error.exception, failure)
        self.assertEqual(len(calls), 2)
        self.assertEqual(calls[1][0][:6], ("adb", "-s", "emulator-5554", "shell", "rm", "-f"))
        self.assertEqual(calls[0][0][-1], calls[1][0][-1])
        self.assertEqual(calls[1][1]["timeout"], 10)

    def test_oversized_hierarchy_is_not_written_or_logged_raw(self):
        self.configure_android_capture()
        self.runner.command = Mock(return_value="completed")
        raw = b"fixture-secret" + b"x" * module.ACCESSIBILITY_DUMP_LIMIT
        with patch.object(module.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, raw, b"")):
            with self.assertRaisesRegex(ValueError, "diagnostic limit"):
                self.runner.accessibility_dump()
        self.assertFalse((self.runner.args.output / "runner-failure-ui.xml").exists())
        self.assertEqual(self.runner.command.call_args.args[3:6], ("shell", "rm", "-f"))

    def test_rejected_physical_device_receives_no_failure_captures_or_logs(self):
        self.runner.args.platform = "android"
        self.runner.device = "physical-device-serial"
        self.runner.command = Mock(return_value="0")
        self.runner.screenshot = Mock()
        self.runner.accessibility_dump = Mock()
        with self.assertRaisesRegex(RuntimeError, "refuses physical Android"):
            self.runner.execute()
        self.assertEqual(self.runner.command.call_args_list, [unittest.mock.call(
            "adb", "-s", "physical-device-serial", "shell", "getprop", "ro.kernel.qemu")])
        self.runner.screenshot.assert_not_called()
        self.runner.accessibility_dump.assert_not_called()
        self.runner.collect_logs.assert_not_called()

    def test_device_changed_after_validation_is_not_captured(self):
        self.configure_android_capture()
        self.runner.device = "emulator-5556"
        self.runner.screenshot = Mock()
        self.runner.accessibility_dump = Mock()
        self.runner.capture_failure()
        self.runner.screenshot.assert_not_called()
        self.runner.accessibility_dump.assert_not_called()

    def test_live_fixture_starts_only_after_native_install_and_health_precedes_launch(self):
        order = []
        original_control = self.runner.control.side_effect

        def control(path, body=None):
            order.append(path)
            return original_control(path, body)

        def native(command, **kwargs):
            if command[:3] == ("xcrun", "simctl", "install"):
                order.append("installed")
            return self.completed(command, **kwargs)

        self.runner.control.side_effect = control
        self.runner.launch.side_effect = lambda **options: order.append("launched")
        with patch.object(module.subprocess, "run", side_effect=native):
            self.runner.install()
        self.assertEqual(order, ["installed", "start", "status", "health", "bootstrap", "launched"])

    def test_fixture_failure_prevents_native_launch_and_is_never_restarted(self):
        self.runner.control.side_effect = lambda path, body=None: {
            **self.bootstrap, "phase": "failed", "ready": False,
            "failure_reason": "owned daemon exited with status 1",
        }
        with patch.object(module.subprocess, "run", side_effect=self.completed):
            with self.assertRaisesRegex(RuntimeError, "owned daemon exited with status 1"):
                self.runner.install()
        self.runner.launch.assert_not_called()
        self.assertEqual(sum(call.args[0] == "start" for call in self.runner.control.call_args_list), 1)

    def test_dead_daemon_after_ready_prevents_launch(self):
        def control(path, body=None):
            if path == "health":
                raise RuntimeError("owned daemon exited before launch")
            return self.bootstrap

        self.runner.control.side_effect = control
        with patch.object(module.subprocess, "run", side_effect=self.completed):
            with self.assertRaisesRegex(RuntimeError, "exited before launch"):
                self.runner.install()
        self.runner.launch.assert_not_called()

    def test_ready_status_from_replacement_fixture_is_rejected(self):
        self.runner.control.side_effect = lambda path, body=None: {**self.bootstrap, "runId": "other-run"}
        with patch.object(module.subprocess, "run", side_effect=self.completed):
            with self.assertRaisesRegex(ValueError, "fixture run"):
                self.runner.install()
        self.runner.launch.assert_not_called()

    def test_provisioning_has_one_bounded_attempt(self):
        self.runner.control.side_effect = lambda path, body=None: {
            **self.ready_status, "phase": "starting", "ready": False,
        }
        with patch.object(
            module.time, "monotonic", side_effect=[0, 0, module.FIXTURE_START_TIMEOUT_SECONDS]
        ), patch.object(module.time, "sleep"):
            with self.assertRaisesRegex(TimeoutError, "startup budget"):
                self.runner.start_fixture()
        self.assertEqual([call.args[0] for call in self.runner.control.call_args_list], ["start", "status"])
        self.runner.launch.assert_not_called()

    def control_timing_out(self, *paths, error=None):
        """Let the first request to each of `paths` fail, by default unanswered."""
        waiting = list(paths)
        answer = self.runner.control.side_effect

        def control(path, body=None):
            if path in waiting:
                waiting.remove(path)
                raise error or TimeoutError("timed out")
            return answer(path, body)

        self.runner.control.side_effect = control

    def requests(self):
        return [call.args[0] for call in self.runner.control.call_args_list]

    def test_unanswered_fixture_reads_are_retried_and_start_is_sent_once(self):
        self.control_timing_out("start", "status", "health")
        with patch.object(module.time, "sleep"):
            self.runner.start_fixture()
        self.assertEqual(self.requests(),
                         ["start", "status", "status", "health", "health", "bootstrap"])

    def test_a_connection_that_times_out_is_retried_but_an_answer_is_not(self):
        self.control_timing_out("status", error=urllib.error.URLError(TimeoutError("timed out")))
        with patch.object(module.time, "sleep"):
            self.runner.start_fixture()
        self.assertEqual(self.requests().count("status"), 2)
        for path in ("start", "status", "health"):
            for error in (urllib.error.HTTPError("url", 503, "Unavailable", {}, None),
                          urllib.error.URLError(ConnectionRefusedError())):
                with self.subTest(path=path, error=error):
                    self.runner.control.reset_mock()
                    self.control_timing_out(path, error=error)
                    with self.assertRaises(urllib.error.URLError):
                        self.runner.start_fixture()
                    self.assertEqual(self.requests()[-1], path)
                    self.assertEqual(self.requests().count(path), 1)

    def test_reads_that_never_answer_end_with_the_startup_budget(self):
        self.runner.control.side_effect = TimeoutError("timed out")
        now = [0]

        def clock():
            now[0] += 100
            return now[0]

        with patch.object(module.time, "monotonic", side_effect=clock), \
                patch.object(module.time, "sleep"):
            with self.assertRaises(TimeoutError):
                self.runner.start_fixture()
        self.assertEqual(self.requests().count("start"), 1)
        self.assertLessEqual(len(self.requests()), 4)

    def test_fixture_wait_outlasts_the_fixtures_own_startup_deadlines(self):
        # A healthy slow start once registered at 103 seconds against a
        # 90-second wait. The fixture reports its own deadlines as `failed`,
        # so the runner's wait is only a backstop behind them.
        wait = module.FIXTURE_START_TIMEOUT_SECONDS
        self.assertGreaterEqual(wait, fixture_module.DAEMON_REGISTRATION_SECONDS + 30)
        self.assertGreaterEqual(wait, fixture_module.PROVISION_TIMEOUT_SECONDS + 30)

    PROCESSES = """  PID  PPID STAT ELAPSED  %CPU    RSS COMM
    1     0 Ss   10:00   0.1   9000 /sbin/launchd
  210     1 S    09:00   1.0   5000 /Runtimes/iOS.simruntime/Contents/launchd_sim
  220   210 R    08:00  88.5  70000 /Runtimes/iOS.simruntime/SpringBoard.app/SpringBoard
  230     1 S    09:30   2.0   6000 /XPCServices/com.apple.CoreSimulator.CoreSimulatorService
  240   210 S    01:00   0.0 900000 /Devices/simulator-fixture-uuid/data/Containers/Bundle/Application/X/A B.app/SPAWND
"""

    def capturing(self, output=None):
        """Use the real captures with system commands answered by `output`."""
        for name in ("capture_state", "capture_logs", "launch"):
            setattr(self.runner, name, getattr(module.Runner, name).__get__(self.runner))
        self.runner.device = self.runner.validated_device = DEVICE
        calls = []

        def bounded(command, limit):
            calls.append((command, limit))
            if output:
                return output(command, limit)
            return (self.PROCESSES if command[0] == "ps" else "fine\n"), "exit 0"

        patcher = patch.object(module, "bounded_output", side_effect=bounded)
        patcher.start()
        self.addCleanup(patcher.stop)
        return calls

    def hang(self):
        """A first launch that hangs: a real process past a real, short limit."""
        command = self.runner.command
        self.runner.command = lambda *args, timeout=120, **options: command(
            sys.executable, "-c", "import time; time.sleep(60)", timeout=0.2, **options)
        with self.assertRaises(subprocess.TimeoutExpired) as caught:
            self.runner.first_launch()
        self.runner.command = command
        return caught.exception

    def evidence(self, pattern="launch-*"):
        return {path.name: path.read_text() for path in self.runner.args.output.glob(pattern)}

    def test_a_hung_first_launch_captures_the_host_and_simulator_and_still_fails(self):
        calls = self.capturing()
        error = self.hang()
        self.assertEqual(error.timeout, 0.2)
        self.assertEqual(set(self.evidence()), {
            "launch-hung-processes.txt", "launch-hung-host.txt", "launch-hung-launchctl.txt",
            "launch-hung-sample-simctl.txt", "launch-hung-sample-app.txt",
            "launch-hung-sample-SpringBoard.txt", "launch-hung-sample-launchd_sim.txt",
            "launch-hung-sample-CoreSimulatorService.txt",
            "launch-hung-simulator.log", "launch-hung-system.log",
        })
        sampled = [command[1] for command, _ in calls if command[0] == "sample"]
        self.assertEqual(sorted(sampled[1:]), ["210", "220", "230", "240"])
        by_cpu = self.evidence()["launch-hung-processes.txt"].split("== by CPU\n")[1]
        self.assertEqual(by_cpu.splitlines()[0].split()[6], "SpringBoard")
        self.runner.event.assert_called_once()
        self.assertEqual(self.runner.event.call_args.args[0], "runner-error")
        # The launch was still hanging when it was sampled, and is gone now.
        self.assertEqual([record["hung_launch_after_capture"] for record in self.records()
                          if "hung_launch_after_capture" in record], ["still running"])
        self.assertIsNone(self.runner.healthy_launch)

    def test_a_refused_first_launch_captures_nothing(self):
        calls = self.capturing()
        command = self.runner.command
        self.runner.command = lambda *args, timeout=120, **options: command(
            sys.executable, "-c", "raise SystemExit(3)", timeout=30, **options)
        with self.assertRaises(subprocess.CalledProcessError):
            self.runner.first_launch()
        self.assertEqual((calls, self.evidence()), ([], {}))
        self.runner.event.assert_not_called()

    def test_hung_launches_in_cases_and_on_android_capture_nothing(self):
        calls = self.capturing()
        with patch.object(module.subprocess, "run", side_effect=subprocess.TimeoutExpired("launch", 120)), \
                patch.object(module.time, "sleep"):
            for action in ("foreground", "background"):
                with self.subTest(action=action), self.assertRaises(subprocess.TimeoutExpired):
                    self.runner.perform(action, {})
            self.runner.args.platform = "android"
            with self.assertRaises(subprocess.TimeoutExpired):
                self.runner.first_launch()
        self.assertEqual((calls, self.evidence()), ([], {}))

    def test_failing_captures_keep_the_launch_timeout(self):
        def broken(command, limit):
            raise FileNotFoundError("no such tool")

        self.capturing(broken)
        self.runner.event.side_effect = OSError("fixture unavailable")
        self.assertEqual(self.hang().timeout, 0.2)
        self.assertIn("FileNotFoundError", self.evidence()["launch-hung-host.txt"])
        for name in ("capture", "capture_state", "capture_logs", "diagnostic"):
            with self.subTest(name=name):
                original = getattr(self.runner, name)
                # command() writes its own diagnostics outside the capture.
                def failing(*args, name=name, **kwargs):
                    if name != "diagnostic" or "command" not in args[0]:
                        raise OSError("disk full")

                setattr(self.runner, name, failing)
                self.assertEqual(self.hang().timeout, 0.2)
                setattr(self.runner, name, original)

    def test_the_whole_capture_stays_inside_its_budget(self):
        # Each command uses all the time it is given, on a clock of its own.
        now = [1000.0]

        def slow(command, limit):
            if command[0] != "xcrun" or "log" not in command:  # the two logs run side by side
                now[0] += limit
            return (self.PROCESSES if command[0] == "ps" else ""), "timed out"

        calls = self.capturing(slow)
        self.runner.event.side_effect = lambda *args, **kwargs: now.__setitem__(0, now[0] + 15)
        with patch.object(module.time, "monotonic", side_effect=lambda: now[0]):
            self.runner.capture_hung_launch(module.datetime.now(), Mock(pid=7, poll=lambda: None),
                                            subprocess.TimeoutExpired("launch", 120))
        self.assertLessEqual(now[0] - 1000, module.HUNG_CAPTURE_SECONDS)
        self.assertEqual(sum(command[0] == "sample" for command, _ in calls), 5)
        self.assertEqual([limit for command, limit in calls if "show" in command], [module.HUNG_LOG_SECONDS] * 2)

    def test_a_healthy_first_launch_is_captured_cheaply_and_without_samples(self):
        calls = self.capturing()
        command = self.runner.command
        self.runner.command = lambda *args, timeout=120, **options: command(sys.executable, "-c", "", timeout=30, **options)
        self.runner.install = self.runner.first_launch
        self.runner.control = Mock(side_effect=[
            {"id": "1", "action": "finish", "payload": {"status": "passed"}}])
        self.runner.screenshot = Mock(return_value="final.png")
        # The logs are read only once the run is over.
        self.runner.collect_logs = Mock(side_effect=lambda: self.assertEqual(self.evidence("*.log"), {}))
        self.assertEqual(self.runner.execute(), 0)
        self.assertEqual(set(self.evidence()), {
            "launch-healthy-processes.txt", "launch-healthy-host.txt", "launch-healthy-launchctl.txt",
            "launch-healthy-simulator.log", "launch-healthy-system.log"})
        self.assertFalse([command for command, _ in calls if command[0] in {"sample", "top"}])
        self.assertTrue(all("--end" in command for command, _ in calls if "show" in command))
        self.assertLessEqual(module.HEALTHY_STATE_SECONDS + module.HEALTHY_LOG_SECONDS, 15)

    def test_a_failing_healthy_capture_does_not_fail_the_launch(self):
        self.capturing()
        self.runner.launch = Mock()
        self.runner.capture_state = Mock(side_effect=OSError("disk full"))
        self.runner.first_launch()
        self.runner.capture_state.assert_called_once()

    def test_captures_hold_no_credentials_environment_or_arguments(self):
        text = ("fixture-secret eyJhbGci.eyJzdWIi.c2lnbmF0 Bearer abc.def\n"
                'SPAWN_ACCEPTANCE_TOKEN=first "API_KEY" = "second value";\nPATH => /private/bin\n'
                "launching with arguments: --password third\nprocess 42 launched\n")
        self.capturing(lambda command, limit: (text, "exit 0"))
        self.runner.capture("launch-hung-x.log", [["log"]], module.time.monotonic() + 5)
        written = self.evidence()["launch-hung-x.log"]
        for secret in ("fixture-secret", "eyJ", "abc.def", "first", "second value", "/private/bin", "third"):
            self.assertNotIn(secret, written)
        self.assertIn("process 42 launched", written)

    def test_capture_commands_are_bounded_in_time_and_size(self):
        started = module.time.monotonic()
        text, outcome = module.bounded_output(
            [sys.executable, "-uc", "print('whole'); print('cut', end=''); import time; time.sleep(60)"], 1)
        self.assertEqual((text, outcome), ("whole\n", "timed out"))
        with patch.object(module, "CAPTURE_RAW_LIMIT", 10_000):
            text, outcome = module.bounded_output(
                [sys.executable, "-uc", "while True: print('x' * 99)"], 30)
            self.assertEqual(outcome, "too much output")
            self.assertLessEqual(len(text), 10_000)
        self.assertLess(module.time.monotonic() - started, 20)
        self.assertEqual(module.bounded_output([sys.executable, "-c", "print('done')"], 30), ("done\n", "exit 0"))
        short = module.shorten("a" * 5000 + "z" * 5000, 900)
        self.assertTrue(short.startswith("a" * 600) and short.endswith("z" * 300) and len(short) < 1000)

    def top(self, running, idle, load="50.00"):
        """Two samples as `top -l 2` prints them; only the second one counts."""
        return "".join(f"Processes: 700 total, {count} running, 500 sleeping, 2600 threads \n"
                       f"Load Avg: {load}, 228.92, 117.88 \n"
                       f"CPU usage: 50.0% user, 9.0% sys, {free}% idle \n\n"
                       for count, free in ((3, 99.0), (running, idle)))

    def settling(self, answers, seconds=2):
        """Settle on a clock of its own; the last of `answers` repeats."""
        self.runner.settle = module.Runner.settle.__get__(self.runner)
        now, limits = [1000.0], []

        def bounded(command, limit):
            limits.append((command, limit))
            now[0] += min(seconds, limit)
            answer = answers[min(len(limits), len(answers)) - 1]
            if isinstance(answer, Exception):
                raise answer
            return answer

        with patch.object(module, "bounded_output", side_effect=bounded), \
                patch.object(module.time, "monotonic", side_effect=lambda: now[0]), \
                patch.object(module.time, "sleep", side_effect=lambda wait: now.__setitem__(0, now[0] + wait)):
            result = self.runner.settle()
        self.assertTrue(all(command[0] == "top" for command, _ in limits))
        return result, now[0] - 1000, self.evidence("settle-timeline.txt").get("settle-timeline.txt")

    def test_settling_ends_early_after_two_calm_samples_in_a_row(self):
        busy, calm = (self.top(129, 0.0), "exit 0"), (self.top(4, 60.5), "exit 0")
        result, elapsed, timeline = self.settling([busy, calm, busy, calm, calm, busy])
        self.assertEqual((result["outcome"], result["samples"]), ("calm", 5))
        self.assertLess(elapsed, 60)
        self.assertEqual(timeline.splitlines()[1:], [
            "2 50.00 129 0.0", "9 50.00 4 60.5", "16 50.00 129 0.0", "23 50.00 4 60.5", "30 50.00 4 60.5",
            "# calm"])

    def test_settling_on_a_mac_that_stays_busy_ends_at_its_limit(self):
        for name, answer in {
            "many running": (self.top(40, 50.0), "exit 0"),
            "no idle CPU": (self.top(3, 1.0), "exit 0"),
            "top too slow": ("", "timed out"),
        }.items():
            with self.subTest(name):
                result, elapsed, timeline = self.settling([answer], seconds=20)
                self.assertEqual(result["outcome"], "limit reached")
                self.assertLessEqual(elapsed, module.SETTLE_SECONDS)
                self.assertEqual(len(timeline.splitlines()), result["samples"] + 2)

    def test_settling_never_fails_setup(self):
        result, elapsed, _ = self.settling([("unknown option", "exit 1")])
        self.assertEqual(result["outcome"], "top gave no readings")
        self.assertLess(elapsed, 60)
        result, _, _ = self.settling([FileNotFoundError("top")])
        self.assertIn("FileNotFoundError", result["outcome"])
        self.runner.args.output = self.runner.args.output / "missing"
        self.assertIn("FileNotFoundError", self.runner.settle()["outcome"])

    def stopping(self, answer):
        self.runner.stop_unused_services = module.Runner.stop_unused_services.__get__(self.runner)
        with patch.object(module, "bounded_output", side_effect=answer) as bounded:
            outcomes = self.runner.stop_unused_services()
        return outcomes, [call.args for call in bounded.call_args_list]

    def test_unused_services_are_stopped_only_in_the_validated_simulator(self):
        for device, validated in ((None, None), (DEVICE, None), ("other", DEVICE)):
            with self.subTest(device=device, validated=validated):
                self.runner.device, self.runner.validated_device = device, validated
                self.assertEqual(self.stopping(lambda *args: ("", "exit 0")), ({}, []))
        self.runner.device = self.runner.validated_device = DEVICE
        outcomes, calls = self.stopping(lambda *args: ("", "exit 0"))
        self.assertEqual(set(outcomes), {
            "com.apple.amsengagementd", "com.apple.passd", "com.apple.managedappdistributiond"})
        self.assertEqual(len(calls), 6)
        for command, limit in calls:
            self.assertEqual(command[:5], ["xcrun", "simctl", "spawn", DEVICE, "launchctl"])
            self.assertIn(command[5], {"disable", "bootout"})
            self.assertRegex(command[6], r"^user/\d+/com\.apple\.[a-z]+$")
            self.assertEqual(limit, module.SERVICE_COMMAND_SECONDS)

    def test_a_service_that_cannot_be_stopped_is_recorded_and_setup_goes_on(self):
        self.runner.device = self.runner.validated_device = DEVICE
        outcomes, calls = self.stopping([
            ("", "exit 0"), ("Boot-out failed: 5: fixture-secret\n", "exit 5"),
            OSError("no xcrun"), ("", "timed out"), ("", "exit 0"), ("", "exit 0")])
        self.assertEqual(len(calls), 6)
        self.assertEqual(outcomes["com.apple.amsengagementd"],
                         "disable: exit 0; bootout: exit 5 Boot-out failed: 5: [REDACTED]")
        self.assertIn("disable: OSError; bootout: timed out", outcomes["com.apple.passd"])

    def test_ios_setup_records_both_steps_and_goes_on_from_either(self):
        self.runner.stop_unused_services = Mock(return_value={"com.apple.passd": "disable: exit 5"})
        self.runner.settle = Mock(return_value={"outcome": "limit reached"})
        steps, error = self.setup_steps()
        self.assertIsNone(error)
        self.assertEqual([step[0] for step in steps].count("launch"), 1)
        platform = json.loads((self.runner.args.output / "native-platform.json").read_text())
        self.assertEqual(platform["settled"], {"outcome": "limit reached"})
        self.assertEqual(platform["stopped_services"], {"com.apple.passd": "disable: exit 5"})

    def test_bootstrap_from_replacement_fixture_is_rejected(self):
        self.runner.control.side_effect = lambda path, body=None: (
            {**self.bootstrap, "runId": "other-run"} if path == "bootstrap" else self.ready_status
        )
        with self.assertRaisesRegex(ValueError, "fixture run"):
            self.runner.start_fixture()
        self.assertNotIn("first-account-secret", self.runner.secrets)


if __name__ == "__main__":
    unittest.main()
