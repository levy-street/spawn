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

    def setup_steps(self, *app_launch):
        """Run iOS setup with the runner's own app launch.

        Returns the simulator steps in order (a launch by its target, any
        other step by its time limit, with the fixture start between them) and
        the error setup raised, if any. `app_launch` is the outcome of each
        launch in turn, the last one repeating: "timeout" hangs past its limit,
        "exit" is refused, None succeeds.
        """
        steps = []
        outcomes = list(app_launch or [None])

        def native(command, **kwargs):
            if command[:2] == ("xcrun", "simctl"):
                if command[2] == "launch":
                    steps.append(("launch", command[-1]))
                    outcome = outcomes.pop(0) if len(outcomes) > 1 else outcomes[0]
                    if outcome == "timeout":
                        raise subprocess.TimeoutExpired(command, kwargs["timeout"])
                    if outcome == "exit":
                        raise subprocess.CalledProcessError(3, command, "", "launch refused")
                else:
                    steps.append((command[2], kwargs["timeout"]))
            return self.completed(command, **kwargs)

        self.runner.device = None
        self.runner.start_fixture = Mock(side_effect=lambda: steps.append(("fixture", None)))
        self.runner.launch = module.Runner.launch.__get__(self.runner)
        error = None
        with patch.object(module.subprocess, "run", side_effect=native):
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
            ["selected", "booting", "installing", "starting_fixture", "launching", "launched"],
        )

    RESTART = [("shutdown", 120), ("boot", 120), ("bootstatus", 300)]
    LAUNCH = ("launch", module.APP_ID)

    def test_a_refused_ios_app_launch_fails_setup_without_a_restart(self):
        steps, error = self.setup_steps("exit")
        self.assertIsInstance(error, subprocess.CalledProcessError)
        self.assertEqual(steps[-2:], [("fixture", None), self.LAUNCH])
        self.runner.event.assert_not_called()

    def test_a_hung_first_ios_launch_restarts_the_simulator_and_launches_once_more(self):
        steps, error = self.setup_steps("timeout", None)
        self.assertIsNone(error)
        self.assertEqual(steps[-6:], [("fixture", None), self.LAUNCH, *self.RESTART, self.LAUNCH])
        self.assertEqual([call.args[0] for call in self.runner.event.call_args_list],
                         ["simulator-restart", "launch"])
        self.assertIn("timed out", self.runner.event.call_args_list[0].args[1]["error"])
        phases = [record for record in self.records() if "phase" in record]
        self.assertEqual([record["phase"] for record in phases[-4:]],
                         ["launching", "restarting_simulator", "launching_after_restart", "launched"])
        self.assertIn("timed out", phases[-1]["simulator_restarted_after"])

    def test_a_second_hung_or_refused_launch_fails_setup_after_the_one_restart(self):
        for second, kind in (("timeout", subprocess.TimeoutExpired), ("exit", subprocess.CalledProcessError)):
            with self.subTest(second=second):
                self.runner.event.reset_mock()
                steps, error = self.setup_steps("timeout", second)
                self.assertIsInstance(error, kind)
                self.assertEqual(steps[-5:], [self.LAUNCH, *self.RESTART, self.LAUNCH])
                self.runner.event.assert_called_once()

    def test_an_app_that_reported_to_the_fixture_is_not_launched_again(self):
        self.ready_status["events"] = 1
        steps, error = self.setup_steps("timeout", None)
        self.assertIsInstance(error, subprocess.TimeoutExpired)
        self.assertEqual(steps[-2:], [("fixture", None), self.LAUNCH])
        self.runner.event.assert_not_called()

    def test_a_hung_android_launch_gets_no_restart(self):
        self.runner.args.platform = "android"
        self.runner.device = self.runner.validated_device = "emulator-5554"
        self.runner.launch.side_effect = subprocess.TimeoutExpired("adb", 120)
        self.runner.simctl = Mock()
        with self.assertRaises(subprocess.TimeoutExpired):
            self.runner.first_launch({})
        self.runner.launch.assert_called_once()
        self.runner.simctl.assert_not_called()

    def test_a_hung_launch_inside_a_case_gets_no_restart(self):
        self.runner.device = self.runner.validated_device = DEVICE
        self.runner.launch = module.Runner.launch.__get__(self.runner)
        for action in ("foreground", "relaunch", "background", "background-cycle"):
            with self.subTest(action=action):
                def simctl(command, *args, **kwargs):
                    if command == "launch":
                        raise subprocess.TimeoutExpired("simctl", 120)
                    return ""

                self.runner.simctl = Mock(side_effect=simctl)
                with patch.object(module.time, "sleep"):
                    with self.assertRaises(subprocess.TimeoutExpired):
                        self.runner.perform(action, {})
                commands = [call.args[0] for call in self.runner.simctl.call_args_list]
                self.assertEqual(commands.count("launch"), 1)
                self.assertFalse({"shutdown", "boot"} & set(commands))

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
        self.runner.launch.side_effect = lambda: order.append("launched")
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

    def test_the_suite_waits_out_a_simulator_restart(self):
        path = Path(__file__).resolve().parents[1] / "native-acceptance-suite.py"
        suite_spec = importlib.util.spec_from_file_location("native_suite", path)
        suite = importlib.util.module_from_spec(suite_spec)
        suite_spec.loader.exec_module(suite)
        command = module.SIMULATOR_COMMAND_TIMEOUT_SECONDS
        self.assertGreaterEqual(suite.SIMULATOR_RESTART_TIMEOUT_SECONDS,
                                3 * command + module.SIMULATOR_BOOT_TIMEOUT_SECONDS)
        # The report has to arrive before the suite's ordinary limit ends.
        self.assertLess(command + module.RESTART_REPORT_TIMEOUT_SECONDS,
                        suite.NATIVE_BOOT_TIMEOUT_SECONDS)

    def test_fixture_wait_outlasts_the_fixtures_own_startup_deadlines(self):
        # A healthy slow start once registered at 103 seconds against a
        # 90-second wait. The fixture reports its own deadlines as `failed`,
        # so the runner's wait is only a backstop behind them.
        wait = module.FIXTURE_START_TIMEOUT_SECONDS
        self.assertGreaterEqual(wait, fixture_module.DAEMON_REGISTRATION_SECONDS + 30)
        self.assertGreaterEqual(wait, fixture_module.PROVISION_TIMEOUT_SECONDS + 30)

    def test_bootstrap_from_replacement_fixture_is_rejected(self):
        self.runner.control.side_effect = lambda path, body=None: (
            {**self.bootstrap, "runId": "other-run"} if path == "bootstrap" else self.ready_status
        )
        with self.assertRaisesRegex(ValueError, "fixture run"):
            self.runner.start_fixture()
        self.assertNotIn("first-account-secret", self.runner.secrets)


if __name__ == "__main__":
    unittest.main()
