#!/usr/bin/env python3
"""Run the installed acceptance shell with real adb/simctl lifecycle effects."""
from __future__ import annotations

import argparse
from datetime import datetime, timedelta, timezone
import json
import os
from pathlib import Path
import re
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from urllib.parse import urlparse
import uuid

APP_ID = "dev.spawnd.acceptance"
SIMULATOR_BOOT_TIMEOUT_SECONDS = 300
SIMULATOR_INSTALL_TIMEOUT_SECONDS = 600
# iOS backgrounds the app by bringing the home screen forward, as Android
# presses Home. SpringBoard is already running once the simulator has booted.
# The lane used to launch Settings instead, warmed up once at setup, but that
# first cold launch hung for its whole 120 seconds on three hosted runs in two
# days, and a second try hung too; restarting the simulator before the second
# try was tested on the pull request that added it, and the launch hung again
# after the fresh boot. So no cold app takes part in backgrounding.
IOS_BACKGROUND_TARGET = "com.apple.springboard"
# A backstop behind the fixture's own deadlines, never shorter than them: the
# fixture gives its daemon DAEMON_REGISTRATION_SECONDS (180) to register inside
# PROVISION_TIMEOUT_SECONDS (240) for all of provisioning, both in
# scripts/native-acceptance-fixture.py, and reports `failed` with its reason
# when either runs out. The margin lets a status poll (15-second request
# timeout) see that report. test-native-runner.py keeps the two apart.
FIXTURE_START_TIMEOUT_SECONDS = 300
# After a refused request, how long a recorded pass waits for the fixture
# to record its cleanup, and how often the evidence is read meanwhile.
CLEANUP_RECORD_TIMEOUT_SECONDS = 30
CLEANUP_RECORD_POLL_SECONDS = 0.5
DIAGNOSTIC_STREAM_LIMIT = 32_768
ACCESSIBILITY_DUMP_LIMIT = 262_144
# What the runner collects when the app's first iOS launch hangs, and, without
# the samples, after one that worked, to compare. Every command has a limit in
# time and size, and the whole capture ends at its own deadline.
HUNG_CAPTURE_SECONDS = 240
HUNG_STATE_SECONDS = 35
HUNG_SAMPLE_SECONDS = 20
HUNG_LOG_SECONDS = 60
HEALTHY_STATE_SECONDS = 5
HEALTHY_LOG_SECONDS = 10
CAPTURE_RAW_LIMIT = 32 * 1024 * 1024
CAPTURE_TEXT_LIMIT = 262_144
CAPTURE_LOG_LIMIT = 3 * 1024 * 1024
TOP_PROCESSES = 25
# Simulator services the app does not use, stopped after boot. In the capture
# of a hung launch (2027-01-01) they logged thousands of failed requests or
# were respawned every ten seconds. Nothing the product path may use belongs
# here: not trustd, securityd, apsd, nsurlsessiond or mobileassetd, for example.
UNUSED_SIMULATOR_SERVICES = ("com.apple.amsengagementd", "com.apple.passd", "com.apple.managedappdistributiond")
SERVICE_COMMAND_SECONDS = 10
# Before the fixture starts, the runner waits for a booted simulator's first
# burst of work to end. In that capture 129 processes were waiting for 3 CPUs,
# 0% was idle, and the app's launch never got its turn. Calm is judged from
# what `top` measures between two samples; the load average lags by minutes.
SETTLE_SECONDS = 480
SETTLE_INTERVAL_SECONDS = 5
SETTLE_SAMPLE_SECONDS = 20
SETTLE_IDLE_PERCENT = 20
SETTLE_RUNNING_PROCESSES = 10
SETTLE_CALM_SAMPLES = 2
SETTLE_UNREADABLE_SAMPLES = 3
SIMULATOR_LOG_PREDICATE = (
    'process IN {"SpringBoard", "runningboardd", "launchd_sim", "installd", "trustd", "amfid", "backboardd"}'
    ' OR process BEGINSWITH "SPAWND" OR subsystem BEGINSWITH "com.apple.FrontBoard"'
    ' OR sender CONTAINS "FrontBoard" OR messageType == error OR messageType == fault'
)
HOST_LOG_PREDICATE = (
    'process CONTAINS "CoreSimulator" OR process IN {"simctl", "launchd_sim", "syspolicyd", "amfid", "trustd"}'
    ' OR process BEGINSWITH "SimRender" OR process BEGINSWITH "SimMetal"'
    ' OR subsystem BEGINSWITH "com.apple.CoreSimulator" OR subsystem BEGINSWITH "com.apple.Metal"'
    ' OR sender CONTAINS "ParavirtGPU" OR (process == "kernel" AND'
    ' (eventMessage CONTAINS[c] "GPU" OR eventMessage CONTAINS[c] "AMFI"))'
)


def local_origin(value: str) -> str:
    url = urlparse(value)
    if (url.scheme != "http" or url.hostname not in {"localhost", "127.0.0.1"}
            or url.username or url.password or url.path not in {"", "/"} or url.query or url.fragment):
        raise ValueError("Native runner requires a local fixture origin")
    return value.rstrip("/")


def timed_out(error: OSError) -> bool:
    """Whether a fixture request got no answer in time; a refusal is an answer."""
    reason = error.reason if isinstance(error, urllib.error.URLError) else error
    return isinstance(reason, TimeoutError)


def scrub(value: str) -> str:
    """Remove environment variables and argument lists from system output."""
    value = re.sub(r"(?im)\b(environment|arguments|argv|args)\b(\W{0,4}[:=]).*$", r"\1\2 [REMOVED]", value)
    return re.sub(r'(\b(?:[A-Z][A-Z0-9]*_[A-Z0-9_]+|PATH|HOME|USER|LOGNAME|SHELL|PWD|TMPDIR)"?\s*=>?\s*)'
                  r'(?:"[^"\n]*"|\S+)', r"\1[REMOVED]", value)


def shorten(value: str, limit: int) -> str:
    """Keep the beginning and the end: a log window starts with the launch."""
    data = value.encode()
    if len(data) <= limit:
        return value
    head, tail = limit * 2 // 3, limit // 3
    return (data[:head].decode(errors="ignore") + f"\n[... {len(data) - head - tail} bytes left out ...]\n"
            + data[-tail:].decode(errors="ignore"))


def bounded_output(args: list[str], limit: float) -> tuple[str, str]:
    """A command's output and how it ended, never longer than `limit` seconds."""
    with tempfile.TemporaryFile() as output:
        process = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=output,
            stderr=subprocess.STDOUT, start_new_session=True)
        deadline = time.monotonic() + limit
        outcome = None
        try:
            while process.poll() is None:
                if time.monotonic() >= deadline:
                    outcome = "timed out"
                elif os.fstat(output.fileno()).st_size > CAPTURE_RAW_LIMIT:
                    outcome = "too much output"
                if outcome:
                    break
                time.sleep(0.05)
        finally:
            if process.poll() is None:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                    process.wait(timeout=2)
                except (OSError, subprocess.TimeoutExpired):
                    pass
        # The child shares this file's offset, so read without moving it.
        data = os.pread(output.fileno(), CAPTURE_RAW_LIMIT, 0)
    if outcome or len(data) == CAPTURE_RAW_LIMIT:
        # The cut may run through a secret, which would no longer be recognized.
        data = data[:data.rfind(b"\n") + 1]
    return data.decode(errors="replace"), outcome or f"exit {process.returncode}"


def run_holding(args: tuple[str, ...], timeout: int, on_timeout) -> subprocess.CompletedProcess:
    """Like subprocess.run, but a command that hangs is still alive in on_timeout."""
    process = subprocess.Popen(args, text=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    try:
        stdout, stderr = process.communicate(timeout=timeout)
    except BaseException as error:
        try:
            if isinstance(error, subprocess.TimeoutExpired):
                on_timeout(process, error)
        except Exception:
            pass  # Diagnostics never replace the timeout.
        finally:
            process.kill()
            try:
                process.communicate(timeout=10)
            except Exception:
                pass
        raise
    if process.returncode:
        raise subprocess.CalledProcessError(process.returncode, args, stdout, stderr)
    return subprocess.CompletedProcess(args, 0, stdout, stderr)


class Runner:
    def __init__(self, args: argparse.Namespace):
        self.args = args
        self.ready = json.loads(args.ready_file.read_text())
        self.manifest = json.loads((args.build / "acceptance-build.json").read_text())
        if self.manifest["candidate_commit"] != self.ready["candidateCommit"]:
            raise ValueError("Native artifact and fixture candidates differ")
        if self.manifest.get("source_clean") is not True:
            raise ValueError("Native artifact lacks clean candidate source provenance")
        if self.manifest["platform"] != args.platform or self.manifest["app_id"] != APP_ID:
            raise ValueError("Native artifact platform/application mismatch")
        self.origin = local_origin(args.fixture_url)
        self.device = args.device
        self.validated_device: str | None = None
        self.secrets = [self.ready["token"]]
        self.healthy_launch: tuple[datetime, datetime] | None = None
        for server in self.ready.get("iceServers", []):
            self.secrets.extend(str(server[key]) for key in ("username", "credential") if key in server)
        self.args.output.mkdir(parents=True, exist_ok=True)
        (self.args.output / "native-build.json").write_text(json.dumps(self.manifest, indent=2) + "\n")

    def control(self, path: str, body: object | None = None) -> object:
        request = urllib.request.Request(self.origin + "/__acceptance/" + path,
            data=None if body is None else json.dumps(body).encode(),
            headers={"X-Acceptance-Token": self.ready["token"], "Content-Type": "application/json"})
        with urllib.request.urlopen(request, timeout=15) as response:
            return json.load(response)

    def retry_timeouts(self, request, deadline: float):
        # Only for requests the fixture may safely see twice.
        while True:
            try:
                return request()
            except OSError as error:
                if not timed_out(error) or time.monotonic() >= deadline:
                    raise
                self.diagnostic({"fixture_request": "timed out, asking again"})
                time.sleep(0.25)

    def redact(self, value: str) -> str:
        for secret in self.secrets:
            if secret:
                value = value.replace(secret, "[REDACTED]")
        value = re.sub(r"eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+", "[REDACTED_JWT]", value)
        return re.sub(r"(?i)(Bearer\s+)[A-Za-z0-9._~+-]+", r"\1[REDACTED]", value)

    def event(self, action: str, result: object, command_id: str | None = None, status: str = "passed") -> None:
        self.control("event", {"type": "native-command", "status": status,
            **({"commandId": command_id} if command_id else {}), "details": {
                "schema_kind": self.manifest["schema_kind"],
                "candidate_commit": self.manifest["candidate_commit"],
                "source_clean": True,
                "platform": self.args.platform,
                "values": {"action": action, "result": result}}})

    def command(self, *args: str, timeout: int = 120, on_timeout=None) -> str:
        started = time.monotonic()
        record = {"command": list(args), "timeout_seconds": timeout, "device": self.device}
        self.diagnostic({**record, "status": "started"})

        def stream(value: str | bytes | None) -> str:
            if isinstance(value, bytes):
                value = value.decode("utf-8", errors="replace")
            # Redact before truncation so an output boundary cannot split a token.
            return self.redact(value or "")[-DIAGNOSTIC_STREAM_LIMIT:]

        try:
            if on_timeout:
                result = run_holding(args, timeout, on_timeout)
            else:
                result = subprocess.run(args, text=True, capture_output=True, timeout=timeout, check=True)
        except (OSError, subprocess.SubprocessError) as error:
            self.diagnostic({**record, "status": "failed", "error_type": type(error).__name__,
                "error": self.redact(str(error)), "returncode": getattr(error, "returncode", None),
                "stdout": stream(getattr(error, "stdout", None)),
                "stderr": stream(getattr(error, "stderr", None)),
                "elapsed_seconds": round(time.monotonic() - started, 3)})
            raise
        self.diagnostic({**record, "status": "completed", "returncode": result.returncode,
            "stdout": stream(result.stdout), "stderr": stream(result.stderr),
            "elapsed_seconds": round(time.monotonic() - started, 3)})
        return result.stdout.strip()

    def diagnostic(self, record: dict) -> None:
        entry = {**record, "at": datetime.now(timezone.utc).isoformat(),
            "disk_free_bytes": shutil.disk_usage(self.args.output).free}
        with (self.args.output / "native-runner.jsonl").open("a") as output:
            output.write(self.redact(json.dumps(entry)) + "\n")

    def platform_phase(self, info: dict, phase: str) -> None:
        info.update(phase=phase, at=datetime.now(timezone.utc).isoformat(),
            disk_free_bytes=shutil.disk_usage(self.args.output).free)
        (self.args.output / "native-platform.json").write_text(json.dumps(info, indent=2) + "\n")
        self.diagnostic({"platform": self.args.platform, **info})

    def adb(self, *args: str) -> str:
        return self.command("adb", "-s", self.device, *args)

    def simctl(self, *args: str, timeout: int = 120, **options) -> str:
        return self.command("xcrun", "simctl", *args, timeout=timeout, **options)

    def require_fixture_identity(self, state: dict) -> None:
        if (state.get("runId") != self.ready["runId"]
                or state.get("candidateCommit") != self.manifest["candidate_commit"]):
            raise ValueError("Native runner observed a different fixture run or candidate")

    def start_fixture(self) -> None:
        # Cold compilation, emulator boot and app installation precede the live
        # daemon. Activation happens once; a dead fixture is never restarted.
        deadline = time.monotonic() + FIXTURE_START_TIMEOUT_SECONDS
        try:
            self.control("start", {})
        except OSError as error:
            if not timed_out(error):
                raise
            # Never sent again: the status below tells whether it arrived.
            self.diagnostic({"fixture_start": "request timed out, polling status"})
        while time.monotonic() < deadline:
            status = self.retry_timeouts(lambda: self.control("status"), deadline)
            self.require_fixture_identity(status)
            if status.get("phase") == "failed":
                raise RuntimeError("Native fixture failed: " + str(status.get("failure_reason")))
            if status.get("phase") == "ready" and status.get("ready") is True:
                break
            time.sleep(0.25)
        else:
            raise TimeoutError("Native fixture did not become ready within its startup budget")
        health = self.retry_timeouts(lambda: self.control("health"), deadline)
        self.require_fixture_identity(health)
        if health.get("phase") != "ready" or health.get("ready") is not True:
            raise RuntimeError("Native fixture lost readiness before app launch")
        bootstrap = self.control("bootstrap")
        self.require_fixture_identity(bootstrap)
        self.secrets.append(bootstrap["bearerToken"])
        if bootstrap.get("secondAccount"):
            self.secrets.append(bootstrap["secondAccount"]["bearerToken"])

    def install(self) -> None:
        artifact = Path((self.args.build / "native-artifact.txt").read_text().strip()).resolve(strict=True)
        if not artifact.is_relative_to(self.args.build.resolve()):
            raise ValueError("Native artifact must belong to the disposable build")
        if self.args.platform == "android":
            if not self.device:
                devices = [line.split()[0] for line in self.command("adb", "devices").splitlines()[1:]
                           if line.endswith("\tdevice") and line.startswith("emulator-")]
                if len(devices) != 1:
                    raise RuntimeError("Exactly one Android emulator is required")
                self.device = devices[0]
            if self.adb("shell", "getprop", "ro.kernel.qemu") != "1":
                raise RuntimeError("Acceptance runner refuses physical Android devices")
            self.validated_device = self.device
            platform_info = {"sdk": self.adb("shell", "getprop", "ro.build.version.sdk"),
                "release": self.adb("shell", "getprop", "ro.build.version.release"),
                "model": self.adb("shell", "getprop", "ro.product.model"), "device": self.device}
            self.platform_phase(platform_info, "installing")
            self.adb("install", "-r", str(artifact))
            self.adb("logcat", "-c")
        else:
            devices = json.loads(self.simctl("list", "devices", "available", "--json"))["devices"]
            available = [(runtime, device) for runtime, entries in devices.items() for device in entries
                         if "iOS" in runtime and device["name"].startswith("iPhone")]
            simulator_sdk = self.command("xcrun", "--sdk", "iphonesimulator", "--show-sdk-version")
            if not self.device:
                # Hosted images contain runtimes for several Xcode versions.
                # Do not silently run a newer OS than the SDK used to build.
                sdk_parts = simulator_sdk.split(".")
                if len(sdk_parts) < 2 or not all(part.isdigit() for part in sdk_parts):
                    raise RuntimeError("Cannot identify the active iOS simulator SDK")
                runtime_prefix = "com.apple.CoreSimulator.SimRuntime.iOS-" + "-".join(sdk_parts[:2])
                matching = [(runtime, device) for runtime, device in available
                            if runtime == runtime_prefix or runtime.startswith(runtime_prefix + "-")]
                matching.sort(key=lambda item: (item[1]["state"] == "Booted", item[0], item[1]["name"]), reverse=True)
                if not matching:
                    raise RuntimeError(f"No installed iPhone simulator matching active SDK {simulator_sdk}")
                self.device = matching[0][1]["udid"]
            selected = next(((runtime, device) for runtime, device in available if device["udid"] == self.device), None)
            if not selected:
                raise RuntimeError("Requested device is not an available iPhone simulator")
            self.validated_device = self.device
            platform_info = {"runtime": selected[0], "device": self.device, "model": selected[1]["name"],
                "initial_state": selected[1]["state"], "simulator_sdk": simulator_sdk}
            self.platform_phase(platform_info, "selected")
            platform_info["xcode"] = self.command("xcodebuild", "-version")
            self.platform_phase(platform_info, "booting")
            if selected[1]["state"] != "Booted":
                self.simctl("boot", self.device)
            self.simctl("bootstatus", self.device, "-b", timeout=SIMULATOR_BOOT_TIMEOUT_SECONDS)
            self.platform_phase(platform_info, "stopping_unused_services")
            platform_info["stopped_services"] = self.stop_unused_services()
            self.platform_phase(platform_info, "installing")
            # Installation exceeded the default 120s on a cold hosted run.
            # Give setup one larger bounded attempt; product cases are not retried.
            self.simctl("install", self.device, str(artifact), timeout=SIMULATOR_INSTALL_TIMEOUT_SECONDS)
            self.platform_phase(platform_info, "settling")
            platform_info["settled"] = self.settle()
        self.platform_phase(platform_info, "starting_fixture")
        self.start_fixture()
        self.platform_phase(platform_info, "launching")
        self.first_launch()
        self.platform_phase(platform_info, "launched")
        self.event("launch", platform_info)

    def stop_unused_services(self) -> dict[str, str]:
        """Stop UNUSED_SIMULATOR_SERVICES in the validated simulator, best effort."""
        outcomes: dict[str, str] = {}
        if not self.device or self.device != self.validated_device:
            return outcomes
        for label in UNUSED_SIMULATOR_SERVICES:
            results = []
            # Disabled first, so that nothing starts it again once it is out.
            for action in ("disable", "bootout"):
                try:
                    text, outcome = bounded_output(["xcrun", "simctl", "spawn", self.device, "launchctl",
                        action, f"user/{os.getuid()}/{label}"], SERVICE_COMMAND_SECONDS)
                    detail = "" if outcome == "exit 0" else " " + " ".join(text.split())[:200]
                except Exception as error:
                    outcome, detail = type(error).__name__, ""
                results.append(f"{action}: {outcome}{detail}")
            outcomes[label] = self.redact("; ".join(results))
        return outcomes

    def settle(self) -> dict[str, object]:
        """Wait, never longer than SETTLE_SECONDS, until the Mac has CPU to spare.

        Each sample is a line of settle-timeline.txt. Whatever happens here,
        setup goes on.
        """
        started = time.monotonic()
        deadline = started + SETTLE_SECONDS
        calm = unreadable = samples = 0
        outcome = "limit reached"
        try:
            with (self.args.output / "settle-timeline.txt").open("w", buffering=1) as timeline:
                timeline.write("seconds load-1m running-processes idle-percent\n")
                while time.monotonic() < deadline:
                    # The first sample of `top` covers the time since boot.
                    text, ended = bounded_output(["top", "-l", "2", "-s", "2", "-n", "0"],
                        min(SETTLE_SAMPLE_SECONDS, deadline - time.monotonic()))
                    samples += 1
                    load, running, idle = (re.findall(pattern, text) for pattern in (
                        r"Load Avg: ([\d.]+)", r"Processes: .*?(\d+) running", r"([\d.]+)% idle"))
                    at = round(time.monotonic() - started)
                    if len(running) >= 2 and len(idle) >= 2:
                        unreadable = 0
                        timeline.write(f"{at} {load[-1] if load else '?'} {running[-1]} {idle[-1]}\n")
                        quiet = (float(idle[-1]) >= SETTLE_IDLE_PERCENT
                            and int(running[-1]) <= SETTLE_RUNNING_PROCESSES)
                        calm = calm + 1 if quiet else 0
                    else:
                        calm = 0
                        timeline.write(f"{at} ? ? ? (top: {ended})\n")
                        # Too slow an answer is a busy Mac; a useless one is not.
                        unreadable += ended != "timed out"
                    if calm >= SETTLE_CALM_SAMPLES:
                        outcome = "calm"
                        break
                    if unreadable >= SETTLE_UNREADABLE_SAMPLES:
                        outcome = "top gave no readings"
                        break
                    time.sleep(max(0, min(SETTLE_INTERVAL_SECONDS, deadline - time.monotonic())))
                timeline.write(f"# {outcome}\n")
        except Exception as error:
            outcome = f"{type(error).__name__}: {self.redact(str(error))}"[:200]
        return {"outcome": outcome, "seconds": round(time.monotonic() - started), "samples": samples}

    def first_launch(self) -> None:
        """Launch the app at setup; on iOS, collect what the system was doing.

        On hosted Macs this launch has hung for its whole limit with the home
        screen showing and nothing logged by the app. Nothing is retried.
        """
        if self.args.platform != "ios" or not self.device or self.device != self.validated_device:
            self.launch()
            return
        began = datetime.now()
        self.launch(on_timeout=lambda process, error: self.capture_hung_launch(began, process, error))
        try:
            # The logs of this window are read after the run, not beside it.
            self.healthy_launch = (began, datetime.now())
            self.capture_state("launch-healthy", time.monotonic() + HEALTHY_STATE_SECONDS)
        except Exception:
            pass

    def capture_hung_launch(self, began: datetime, launch: subprocess.Popen, error: Exception) -> None:
        deadline = time.monotonic() + HUNG_CAPTURE_SECONDS
        processes = []
        try:
            processes = self.capture_state("launch-hung", time.monotonic() + HUNG_STATE_SECONDS, top=True)
        except Exception:
            pass
        try:
            # The suite's own boot limit ends during this capture. Told now, it
            # records this failure rather than an app that never booted.
            self.event("runner-error", {"error": self.redact(str(error))}, status="failed")
        except Exception:
            pass
        targets = {"simctl": launch.pid}
        for pid, path in processes:
            name = self.sampled_process(path)
            if name:
                targets.setdefault(name, pid)
        for name, pid in targets.items():
            with tempfile.TemporaryDirectory() as directory:
                report = Path(directory) / "sample.txt"
                self.capture(f"launch-hung-sample-{name}.txt",
                    [["sample", str(pid), "3", "-mayDie", "-file", str(report)]],
                    min(deadline, time.monotonic() + HUNG_SAMPLE_SECONDS), report=report)
        self.capture_logs("launch-hung", began, None, min(deadline, time.monotonic() + HUNG_LOG_SECONDS))
        returncode = launch.poll()
        self.diagnostic({"hung_launch_after_capture":
            "still running" if returncode is None else f"exit {returncode}"})

    def sampled_process(self, path: str) -> str | None:
        if f"/Devices/{self.device}/data/Containers/Bundle/Application/" in path:
            return "app"
        name = path.rsplit("/", 1)[-1]
        if name in {"SpringBoard", "launchd_sim"}:
            return name
        return "CoreSimulatorService" if name.endswith("CoreSimulatorService") else None

    def capture_state(self, prefix: str, deadline: float, *, top: bool = False) -> list[tuple[int, str]]:
        """Host load, processes and simulator jobs; returns each pid with its path."""
        # `comm` is the executable alone: arguments can hold credentials.
        listing = self.capture(f"{prefix}-processes.txt",
            [["ps", "-A", "-ww", "-o", "pid,ppid,stat,etime,pcpu,rss,comm"]], deadline,
            limit=5, render=self.busiest)
        host = [["uptime"], ["sysctl", "hw.ncpu", "hw.memsize", "vm.loadavg", "vm.swapusage",
                "kern.memorystatus_vm_pressure_level"], ["vm_stat"], ["memory_pressure", "-Q"]]
        if top:
            host.append(["top", "-l", "2", "-n", str(TOP_PROCESSES), "-o", "cpu",
                "-stats", "pid,cpu,mem,state,command"])
        self.capture(f"{prefix}-host.txt", host, deadline, limit=10)
        self.capture(f"{prefix}-launchctl.txt",
            [["xcrun", "simctl", "spawn", self.device, "launchctl", "list"]], deadline, limit=10)
        return [(int(row[0]), row[6]) for row in self.process_rows(listing)]

    @staticmethod
    def process_rows(listing: str) -> list[list[str]]:
        rows = [line.split(None, 6) for line in listing.splitlines()]
        return [row for row in rows if len(row) == 7 and row[0].isdigit()]

    def busiest(self, listing: str) -> str:
        rows = self.process_rows(listing)
        apps = [row for row in rows if self.sampled_process(row[6]) == "app"]
        groups = {
            "installed app": apps or [["none"]],
            "by CPU": sorted(rows, key=lambda row: float(row[4]), reverse=True)[:TOP_PROCESSES],
            "by memory": sorted(rows, key=lambda row: int(row[5]), reverse=True)[:TOP_PROCESSES],
            "sampled when a launch hangs": [row for row in rows if self.sampled_process(row[6])],
        }
        return f"{len(rows)} processes: pid ppid stat etime %cpu rss-KiB name executable\n" + "".join(
            f"\n== {title}\n" + "".join("  ".join([*row[:6], row[-1].rsplit("/", 1)[-1], *row[6:]]) + "\n" for row in group)
            for title, group in groups.items())

    def capture_logs(self, prefix: str, began: datetime, ended: datetime | None, deadline: float) -> None:
        window = ["--style", "compact", "--start",
            (began - timedelta(seconds=1)).strftime("%Y-%m-%d %H:%M:%S")]
        if ended:
            window += ["--end", (ended + timedelta(seconds=2)).strftime("%Y-%m-%d %H:%M:%S")]
        sources = {
            "simulator": ["xcrun", "simctl", "spawn", self.device, "log", "show", *window,
                "--predicate", SIMULATOR_LOG_PREDICATE],
            # By its path: zsh has a `log` of its own, and so may a runner's PATH.
            "system": ["/usr/bin/log", "show", *window, "--predicate", HOST_LOG_PREDICATE],
        }
        # Side by side, so that a slow one cannot use up the other's time.
        threads = [threading.Thread(target=self.capture, daemon=True,
            args=(f"{prefix}-{name}.log", [command], deadline), kwargs={"size": CAPTURE_LOG_LIMIT})
            for name, command in sources.items()]
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join(max(0, deadline - time.monotonic()) + 5)

    def capture(self, name: str, commands: list[list[str]], deadline: float, *,
                limit: float = HUNG_CAPTURE_SECONDS, size: int = CAPTURE_TEXT_LIMIT, render=None,
                report: Path | None = None) -> str:
        """Write one redacted evidence file; returns the raw output and never raises."""
        started = time.monotonic()
        raw, written, outcomes = [], [], []
        try:
            for command in commands:
                remaining = min(limit, deadline - time.monotonic())
                try:
                    if remaining <= 0:
                        raise TimeoutError("no time left")
                    text, outcome = bounded_output(command, remaining)
                except Exception as error:
                    text, outcome = "", f"{type(error).__name__}: {error}"
                if report and report.exists():
                    with report.open("rb") as file:
                        text += file.read(CAPTURE_RAW_LIMIT).decode(errors="replace")
                raw.append(text)
                outcomes.append(f"{Path(command[0]).name}: {outcome}")
                written.append(f"# {outcomes[-1]}\n" + (render(text) if render else text))
            (self.args.output / name).write_text(shorten(scrub(self.redact("\n".join(written))), size))
        except Exception as error:
            outcomes.append(f"{type(error).__name__}: {error}")
        try:
            self.diagnostic({"launch_capture": name, "outcomes": outcomes,
                "elapsed_seconds": round(time.monotonic() - started, 3)})
        except Exception:
            pass
        return "\n".join(raw)

    def launch(self, on_timeout=None) -> None:
        if self.args.platform == "android":
            self.adb("shell", "am", "start", "-W", "-n", APP_ID + "/.MainActivity")
        else:
            self.simctl("launch", self.device, APP_ID, **({"on_timeout": on_timeout} if on_timeout else {}))

    def screenshot(self, label: str, *, timeout: int = 120) -> str:
        safe = re.sub(r"[^A-Za-z0-9_.-]", "_", label)[:80]
        path = self.args.output / (safe + ".png")
        if self.args.platform == "android":
            with path.open("wb") as output:
                subprocess.run(["adb", "-s", self.device, "exec-out", "screencap", "-p"],
                    stdout=output, stderr=subprocess.PIPE, check=True, timeout=min(timeout, 30))
        else:
            self.simctl("io", self.device, "screenshot", str(path), timeout=timeout)
        return path.name

    def accessibility_dump(self) -> str:
        if self.args.platform != "android" or not self.device or self.device != self.validated_device:
            raise RuntimeError("Accessibility capture requires the validated Android emulator")
        remote = f"/data/local/tmp/spawnd-acceptance-{uuid.uuid4().hex}.xml"
        try:
            self.command("adb", "-s", self.device, "shell", "uiautomator", "dump", remote, timeout=10)
            # Bound bytes before decoding, and never log/persist raw hierarchy
            # content. A too-large dump fails this optional diagnostic instead.
            result = subprocess.run(
                ["adb", "-s", self.device, "exec-out", "head", "-c",
                 str(ACCESSIBILITY_DUMP_LIMIT + 1), remote],
                capture_output=True, check=True, timeout=10,
            )
            if len(result.stdout) > ACCESSIBILITY_DUMP_LIMIT:
                raise ValueError("Android accessibility dump exceeds its diagnostic limit")
            redacted = self.redact(result.stdout.decode("utf-8", errors="replace"))
            if len(redacted.encode()) > ACCESSIBILITY_DUMP_LIMIT:
                raise ValueError("Redacted accessibility dump exceeds its diagnostic limit")
            path = self.args.output / "runner-failure-ui.xml"
            path.write_text(redacted)
            return path.name
        finally:
            try:
                self.command("adb", "-s", self.device, "shell", "rm", "-f", remote, timeout=10)
            except Exception:
                # Cleanup is scoped to this unique file on the validated
                # emulator and cannot replace the original runner failure.
                pass

    def capture_failure(self) -> None:
        if not self.device or self.device != self.validated_device:
            return
        captures = [("screenshot", lambda: self.screenshot("runner-failure", timeout=30))]
        if self.args.platform == "android":
            captures.append(("accessibility", self.accessibility_dump))
        for kind, capture in captures:
            try:
                artifact = capture()
                record = {"failure_capture": kind, "status": "completed", "artifact": artifact}
            except Exception as error:
                record = {"failure_capture": kind, "status": "failed",
                    "error_type": type(error).__name__, "error": self.redact(str(error))}
            try:
                self.diagnostic(record)
            except Exception:
                pass

    def perform(self, action: str, payload: dict) -> dict:
        if action in {"background", "background-cycle"}:
            duration = float(payload.get("durationMs", 0)) / 1000
            if not 0 <= duration <= 30:
                raise ValueError("Native background duration must be between 0 and 30000 ms")
            if self.args.platform == "android":
                self.adb("shell", "input", "keyevent", "KEYCODE_HOME")
            else:
                self.simctl("launch", self.device, IOS_BACKGROUND_TARGET)
            time.sleep(duration)
            if action == "background-cycle":
                # Keep fixture HTTP acknowledgements and polling outside the
                # measured interval. The app's actual lifecycle journal still
                # must prove background -> active within the product deadline.
                self.launch()
        elif action == "foreground":
            # Activate the existing app directly. iOS URL activation can stop
            # at an OS "Open in" confirmation instead of resuming the app.
            self.launch()
        elif action == "relaunch":
            if self.args.platform == "android":
                self.adb("shell", "am", "force-stop", APP_ID)
            else:
                self.simctl("terminate", self.device, APP_ID)
            time.sleep(1)
            self.launch()
        elif action == "screenshot":
            return {"screenshot": self.screenshot(str(payload.get("name", "native")))}
        elif action == "finish":
            if payload.get("status") not in {"passed", "failed"}:
                raise ValueError("Finish needs a passed/failed fixture verdict")
            return {"status": payload["status"], "reason": payload.get("reason"),
                "screenshot": self.screenshot("final")}
        else:
            raise ValueError(f"Unknown native runner action: {action}")
        return {"completed": True}

    def recorded_verdict(self, error: BaseException) -> str | None:
        """The suite's own verdict, when the fixture refused because it had finished.

        The suite writes its verdict to evidence.json before it asks for the
        final screenshot and `finish`, gives each of those 10 seconds, and then
        stops the fixture. A slow screenshot outlives that wait, so the runner's
        next request is refused although the suite has finished. Only a refused
        connection, with a completed verdict for this fixture run and
        candidate, counts here; a pass counts once its cleanup is recorded.
        """
        reason = error.reason if isinstance(error, urllib.error.URLError) else error
        if not isinstance(reason, ConnectionRefusedError):
            return None
        # The release gate also requires `cleanup_passed`, which the fixture
        # records only after its API has stopped: a pass waits for it, and a
        # cleanup failure rewrites the verdict as failed.
        deadline = time.monotonic() + CLEANUP_RECORD_TIMEOUT_SECONDS
        while True:
            try:
                evidence = json.loads((self.args.output / "evidence.json").read_text())
            except (OSError, ValueError):
                return None
            if (not isinstance(evidence, dict)
                    or evidence.get("run_id") != self.ready["runId"]
                    or evidence.get("candidate_commit") != self.manifest["candidate_commit"]
                    or not evidence.get("completed_at")
                    or evidence.get("status") not in {"passed", "failed"}):
                return None
            if evidence["status"] == "failed" or evidence.get("cleanup_passed") is True:
                return evidence["status"]
            if time.monotonic() >= deadline:
                return None
            time.sleep(CLEANUP_RECORD_POLL_SECONDS)

    def collect_logs(self) -> None:
        try:
            if self.args.platform == "android":
                logs = self.adb("logcat", "-d", "-v", "threadtime")
            else:
                logs = self.command("xcrun", "simctl", "spawn", self.device, "log", "show", "--last", "30m",
                    "--style", "compact", "--predicate", 'processImagePath CONTAINS "SPAWND"', timeout=60)
            (self.args.output / "native.log").write_text(self.redact(logs))
        except Exception as error:
            (self.args.output / "native-log-error.txt").write_text(self.redact(str(error)))

    def execute(self) -> int:
        try:
            self.install()
            deadline = time.monotonic() + self.args.timeout
            while time.monotonic() < deadline:
                command = self.control("native-command")
                if command is None:
                    time.sleep(0.5)
                    continue
                try:
                    result = self.perform(command["action"], command.get("payload", {}))
                    self.event(command["action"], result, command["id"])
                    if command["action"] == "finish":
                        if result["status"] == "passed":
                            return 0
                        try:
                            self.capture_failure()
                        except Exception:
                            pass
                        return 1
                except Exception as error:
                    try:
                        self.event(command["action"], {"error": self.redact(str(error))}, command["id"], "failed")
                    except Exception:
                        pass
                    raise
            raise TimeoutError("Native acceptance fixture did not finish within the runner budget")
        except Exception as error:
            if self.recorded_verdict(error) == "passed":
                try:
                    self.diagnostic({"fixture": "stopped after recording a passed verdict",
                        "error": self.redact(str(error))})
                except Exception:
                    pass
                return 0
            try:
                self.capture_failure()
            except Exception:
                # Even a failed screenshot/dump or full output disk must leave
                # the original setup/runtime exception as the job failure.
                pass
            try:
                self.event("runner-error", {"error": self.redact(str(error))}, status="failed")
            except Exception:
                # Keep the native setup/runtime failure even if the fixture is unavailable.
                pass
            raise
        finally:
            failure_in_flight = sys.exc_info()[0] is not None
            if self.device and self.device == self.validated_device:
                try:
                    self.collect_logs()
                except Exception:
                    if not failure_in_flight:
                        raise
            if self.healthy_launch:
                try:
                    self.capture_logs("launch-healthy", *self.healthy_launch,
                        time.monotonic() + HEALTHY_LOG_SECONDS)
                except Exception:
                    pass


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--platform", choices=["ios", "android"], required=True)
    parser.add_argument("--build", type=Path, required=True)
    parser.add_argument("--ready-file", type=Path, required=True)
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--fixture-url", default="http://127.0.0.1:18100")
    parser.add_argument("--device")
    parser.add_argument("--timeout", type=int, default=1800)
    args = parser.parse_args()
    if not 60 <= args.timeout <= 7200:
        parser.error("timeout must be between 60 and 7200 seconds")
    runner = Runner(args)
    try:
        raise SystemExit(runner.execute())
    except Exception as error:
        print(runner.redact(str(error)), flush=True)
        raise SystemExit(1) from None


if __name__ == "__main__":
    main()
