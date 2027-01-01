# Native connection acceptance

`.github/workflows/native-acceptance.yml` builds the exact requested candidate
into a Release iOS simulator app and a Release Android emulator APK. It uses
standard GitHub-hosted platform runners without EAS credentials, Apple distribution credentials,
Play publication, production access, or paid test services. The parent acceptance
workflow calls it with full candidate and deployed-baseline commit SHAs; manual
`workflow_dispatch` accepts the same inputs. The native suite exercises the
candidate. Its baseline field records acceptance cohort provenance only.

What enters or builds the app lives in `mobile/e2e/`: the controller
(`native-controller.tsx`), the RTC observation hook (`native-peer-probe.js`),
the build copy's preparation (`prepare-native-acceptance.mjs`,
`instrument-worker.mjs`) and `build-native-acceptance.sh`, which runs it. A
change there changes the phone's tree. The runner that drives the installed app
(`run-native-acceptance.py`), the Android disk and build-cleanup tools, the
evidence sanitizer and their tests run only in CI and live in
`scripts/native-acceptance/`, beside the fixture and suite in `scripts/`;
changing them owes no phone update.

The real SPAWN D app runs with its normal providers, authenticated account gate,
shared daemon registry, `TerminalSurface`, `HostTransportSurface`, WebViews,
secure storage, crypto, and native app lifecycle. A fixture controller mounts
these surfaces and drives their public APIs. `adb` and `simctl` cause actual
background, foreground, and process termination/relaunch effects, so a separate
Maestro service is unnecessary. These tests cover the transport acceptance
boundary; they do not replace user interface navigation tests or physical
handset evidence.

The shared-transport case establishes the host first, then selects each existing
session for the first time and reopens a detached surface. `opening_measurements`
records selection-to-renderer, channel creation/open, actual replay content after
two animation frames, transport readiness and daemon-confirmed input readiness.
All timestamps use native bridge arrival time on the same device clock; network
conditions are local UDP TURN without injected faults during these measurements.
These are native surface-selection timings, excluding navigation animation and
metadata fetching. Browser navigation is measured separately by the live smoke.

On process relaunch, the controller reuses an identical stored fixture token
after validating its account with the API. It lets the real AuthGate restore
that account rather than resetting the ready identity during device registration.
Fresh logins and account switches still use the normal account-adoption path;
registration waits for the expected account to be ready.
Sign-out and account switches perform the same successful-logout cleanup as the
app's sign-out controls: reset connection state, clear account queries, and route
to login before installing another account's token. Calling only the logout API
leaves cached account data alive and does not represent the app's sign-out flow.

Identity retirement repeats five account-switch round trips after replacing the
revoked identity. Every round verifies that the second account has no hosts or
first-account attachments, then remounts both sessions and host tools and checks
terminal input after returning to the first account. The report records
`account_switch_rounds`. Repeated navigation and WebView removal exercise the
Android draw-pass crash fixed by Reanimated 4.1.7 and the pull-to-refresh drawing
index crash addressed by the screens 4.16.0 patch; a terminated app fails the case.
The disposable build runs the same `npm ci` postinstall patching as store builds.
Fixture shutdown finishes worker/API cleanup and records its result even if the
runner sends SIGTERM after the cases finish. Cancellation is deferred until this
cleanup completes; the workflow's existing cleanup deadline still applies.
The suite writes its verdict to `evidence.json` before it asks the runner for
the final screenshot and `finish`, waits 10 seconds for each, and then stops
the fixture. A screenshot on a loaded macOS runner has taken 19 seconds, so the
runner's next request can be refused after the suite has finished. A refused
connection ends the run with the verdict only when `evidence.json` holds a
completed verdict for this candidate and this fixture run (`run_id`, matching
the ready file's `runId`). A pass counts only once the fixture has also recorded
`cleanup_passed: true`, which it writes after its API has stopped: the runner
reads the file for up to 30 seconds and exits 0 when it appears. A failed
verdict, a pass whose cleanup is not recorded in time or is rewritten as failed,
any other error, or a refusal without such a verdict still fails the job.

## Build isolation

`mobile/e2e/prepare-native-acceptance.mjs` copies `mobile/` into a **new directory outside
mobile/** and runs `npm ci` there. It requires a clean tracked checkout at the
candidate SHA and copies only tracked files; ignored local configuration and
credentials cannot enter the bundle. It leaves the source checkout and its existing
`node_modules` untouched. Only this disposable copy receives:

- Application identifier `dev.spawnd.acceptance`, scheme `spawn-acceptance`,
  disabled OTA updates, and local HTTP permission.
- An iOS simulator keychain group for that application identifier. Xcode uses
  its local ad-hoc signing identity (`-`) and embeds the simulator entitlements;
  the build verifies the signature and entitlement sections before installation.
  No Apple team, certificate, or provisioning profile is used. Android's Release
  APK uses the template's disposable debug keystore. Neither app is published.
- The controller in `src/terminal/`, mounted inside the real `AuthGate`. A fresh
  login waits for the account query reset before registering the device;
  process relaunch preserves an identical restored login without resetting it.
- A worker bridge observation hook and an RTC wrapper. The wrapper creates real
  native `RTCPeerConnection` objects, replaces ICE configuration before peer
  construction with the isolated client TURN proxy, and samples `getStats()`
  and real data channel counters. It does not rewrite signed SDP or replace
  channels, transport readiness, or received data with simulations.
- A random fixture control token in private generated config. Never publish the
  build or upload this config, the fixture ready file, or bundled app assets.

The source app has no controller import or acceptance route. Source sentinels
fail preparation if the authenticated mount or worker bridge changes. Both the
build and running controller refuse external fixture origins. Runtime events
include the embedded candidate SHA, and the fixture rejects mismatched evidence.

The Android acceptance build keeps a 2 GiB JVM heap and raises the metaspace
limit to 1 GiB because Release lint exhausted the template's 512 MiB limit in
CI. `ExitOnOutOfMemoryError` makes the Gradle JVM exit if memory is
exhausted again. The build still runs Release lint and targets only x86_64.
After the isolated fixture prepares its private executable copies, the
Android job cleans its Cargo compilation outputs. After a successful APK build,
`scripts/native-acceptance/compact-android-build.py` stages the APK beside its build metadata and removes
only that run's generated `android/` and `node_modules/` directories before SDK
installation. It requires the disposable `RUNNER_TEMP/native-app` directory;
required SDKs, fixture executables and evidence remain available.

`scripts/native-acceptance/android-disk-preflight.py` requires 15 GiB before either compilation and
16 GiB before emulator setup on every involved filesystem. On the disposable
Ubuntu 24.04 runner it reclaims only the explicitly named unused preinstalled
tools when less than 40 GiB is free. Before/after free-space measurements avoid
recursive tool-size scans; the guard refuses other hosts. Android uses the hosted SDK and KVM;
macOS uses the installed Xcode and simulator runtimes. The workflow installs
coturn on both platforms and Ninja for Android compilation. No persistent CI
account, operator home or production credential is involved. See
[`CI_RUNNERS.md`](CI_RUNNERS.md) for the current runner map.

The emulator threshold reserves room for downloads, extraction, writable AVD
data and logs. On 2026-09-11 the official API 35 Google APIs x86_64 r9 image and
Linux emulator 37.1.11 archives totaled 1.93 GiB compressed and 4.30 GiB expanded
(measured from ZIP central directories); simultaneous staging alone needs
about 6.23 GiB. The [pinned emulator action installs both after the app build](https://github.com/ReactiveCircus/android-emulator-runner/blob/a421e43855164a8197daf9d8d40fe71c6996bb0d/src/sdk-installer.ts).
The headroom checks fail the job early if available space is insufficient;
they do not replace native runtime acceptance.

The iOS runner allows one 600-second installation attempt after its bounded
300-second boot wait; a cold hosted run exceeded the previous 120-second
installation limit. The cause of that timeout was not captured. Setup launches
no app before the fixture starts; the test app's own launch follows it. Simulator
selection is now saved before boot/install in `native-platform.json`, and
`native-runner.jsonl` records command timing, free disk space, separate stdout
and stderr, and failures with credentials redacted. Setup failures report a
failed `runner-error` event to the fixture and still fail the job; product cases
are not retried or accepted when setup fails.

Before the first iOS launch the runner gives a hosted Mac room, because a freshly
booted simulator can swamp it. In the capture of a launch that hung for its whole
120 seconds (2027-01-01: 3 CPUs, load average 376, 129 processes running, 0%
idle) the simulator had accepted the request to open the app, and two minutes
later the app still had no process.

- The fixture, which starts before the build, puts `.metadata_never_index` in the
  hosted Mac's temporary directory, above the build output, so that Spotlight
  leaves it alone (`spotlight_marker` in `fixture-lifecycle.jsonl`).
- After `bootstatus`, the runner disables and boots out three simulator services
  the app does not use: `amsengagementd`, `passd` and `managedappdistributiond`.
  A failure is recorded as `stopped_services` in `native-platform.json` and
  changes nothing else. The host's own services are not touched.
- After installation and before the fixture starts its daemon, the runner samples
  `top` every few seconds until two samples in a row show at least 20% idle CPU
  and at most 10 running processes, or 8 minutes have passed. It goes on either
  way. `settle-timeline.txt` holds the time, load, running count and idle
  percentage of every sample, and `settled` in `native-platform.json` the outcome.

None of this is a proven cure, and the launch keeps its 120 seconds and its
single attempt. A simulator restart was tried on hosted runs for both Settings and
our app, and the next launch hung both times. So a hung launch fails setup, and the
runner first spends at most about four minutes on separate `launch-hung-*`
files in the evidence folder:

- `-processes.txt`, `-host.txt`, `-launchctl.txt`: the busiest processes by CPU
  and memory (name and path of the executable, never arguments), load and memory pressure, the
  simulator's jobs, and whether the installed app has a process;
- `-sample-*.txt`: a three-second `sample` of the still hanging `simctl`, and of
  the app, SpringBoard, `launchd_sim` and CoreSimulatorService where they exist
  and can be read without `sudo`;
- `-simulator.log`, `-system.log`: the simulator's and the host's unified logs
  since the launch began, for the system services involved and not only our app.

Each command is bounded in time and size, and each file is redacted, including
environment variables and argument lists. `native-runner.jsonl` records how each
capture ended. No capture failure replaces the launch timeout, which is reported
to the fixture before the slow captures. After a first launch that worked, the
runner writes the same files without the samples and `top` as `launch-healthy-*`
for comparison: the state in at most about 5 seconds right after the launch, and
the logs of that launch in at most about 10 seconds once the run is over. A file
cut off by its limit says so in its first line. Other launches capture nothing.

The controller records fixed startup phases and redacted local failures in
`native.log`, even when fixture event reporting is unavailable. The bounded
HTTP trace includes known control routes and token-presence flags without
recording tokens or request content. Provisioning gives the fixture daemon
180 seconds to register (`daemon_registered` in `fixture-lifecycle.jsonl`
records how long it took; the macOS runner hashes the unoptimized pair into
its release store before the daemon's first log line). Once provisioning is
ready, app boot has its own 180-second limit. The runner launches the app once.
When the first boot report fails because one of the app's requests to the
fixture got no answer (`ControlUnanswered`; on a loaded runner the fixture once
answered the app's device request after 20 seconds, past the app's 15-second
request timeout), the suite has the runner relaunch it once inside the same
limit and records the first failure as `boot_relaunched_after`. The release
gate keeps that note in `acceptance.json` and prints it as a workflow warning.
Any other failed boot is the product's and fails at once: a relaunch keeps
storage and takes the restored-login path, so it could hide a fault only a
first launch reaches. A second failed boot, or none, fails the run and starts
no connection cases. A hosted emulator can still be bringing its network up when the app
starts, so the controller retries its first bootstrap request (backoff from
0.5 to 4 seconds) while the request gets no HTTP answer, and logs each retry as
a `bootstrap-retry` startup phase. The last attempt is scheduled to start
within 60 seconds of the first, and each attempt can wait out its 15-second
request timeout, so retrying can take about 75 seconds. That fits inside the
180-second limit of the first launch only; after the relaunch in the
`process_restart` case the suite waits 60 seconds for the new boot, less than
retrying can take. Any HTTP answer ends the retries: a refusal such as 403 or
503 fails boot at once. Runner
failures capture a screenshot and a bounded, redacted Android accessibility
dump on the validated emulator. Diagnostic failures preserve the original
failure, and temporary accessibility files are removed from that emulator.

Fixture preparation starts the API and relay and copies the exact daemon/worker
pair. Its authenticated build configuration contains the run, candidate and ICE
configuration, without requiring live accounts or sessions. After compilation,
emulator boot and app installation, the runner activates the daemon and sessions
once and waits up to 300 seconds for readiness, longer than the fixture's own
240-second provisioning limit, so a slow start that the fixture still accepts
is not cut off and a fixture that misses its deadlines reports its own failure
first. A `status` or `health` request that gets no answer in its 15 seconds is
asked again within those 300 seconds; the activation is sent only once, and its
effect is read from the status. The runner checks process liveness and
fresh API host/session readiness before launching the app. Unexpected daemon or
relay exits permanently fail the run and produce timestamped diagnostics; the
fixture never restarts a failed process to obtain passing evidence. This keeps
cold build work outside live daemon acceptance without changing the daemon's
fail-closed credential deadline.

## Running with an isolated fixture

The runner needs Node 22, Python 3.13 for the fixture, Rust for the real daemon
pair, coturn, and either Xcode with an iOS Simulator runtime or the Android SDK
with an x86_64 emulator. See the workflow for exact setup commands. From the
repository root, prepare the API and relay before building; the fixture timeout
includes build time, while daemon activation waits until installation finishes:

```bash
cargo build --locked --manifest-path daemon/Cargo.toml --bin spawnd --bin spawn-worker
server/.venv/bin/python scripts/native-acceptance-fixture.py \
  --output /tmp/spawn-native-evidence --ready-file /tmp/spawn-native-ready.json \
  --client-host 127.0.0.1 --port 18100 --transport relay --timeout 7200 \
  --baseline "$BASELINE_COMMIT"
```

For Android use `--client-host 10.0.2.2`. Export `SPAWN_ACCEPTANCE_API_URL` and
`SPAWN_ACCEPTANCE_TOKEN` from the private ready file (`apiUrl` and `token`), then:

```bash
bash mobile/e2e/build-native-acceptance.sh ios /tmp/spawn-native-ios
python3 scripts/native-acceptance/run-native-acceptance.py --platform ios \
  --build /tmp/spawn-native-ios --ready-file /tmp/spawn-native-ready.json \
  --output /tmp/spawn-native-evidence
```

Use `android` and a fresh build directory for Android. `--fixture-url` defaults
to the runner's `http://127.0.0.1:18100`; the app uses the platform host alias.
The native runner selects an installed iPhone simulator matching the active
Xcode simulator SDK's major/minor version, or the single running Android
emulator. A missing matching iPhone runtime fails setup; use `--device UUID`
for intentional coverage of another installed iPhone runtime. It refuses
physical Android devices. Background brings the home screen forward: Android
presses Home, and iOS launches SpringBoard (`com.apple.springboard`), which is
already running once the simulator has booted. iOS used to launch Settings
instead, warmed up once at setup, but that first cold launch hung for its whole
120 seconds on three hosted runs, a second try hung too, and so did a try after
restarting the simulator; no cold app now takes part in backgrounding. The
background cases still require the app's own lifecycle callbacks, so a
SpringBoard launch that did not background the app would fail them.
Foreground resumes the existing app directly with `simctl launch`; URL
activation can leave it behind an iOS confirmation dialog. Only the explicit
process-restart case terminates the app before launching it again.
The suite continues to require actual native lifecycle callbacks and a measured
short background interval below three seconds (see the end of this file for how
an over-long cycle is repeated). It records the actual runtime,
simulator SDK, app build metadata, screenshots and sanitized native logs. The fixture
writes the acceptance verdict and verifies real shell input, upload hashes and
UDP fault counters. A native build, typecheck, Expo export, Jest result, or Expo
Go smoke alone does not produce a passing native verdict.

## Controller contract

All control HTTP requests use `X-Acceptance-Token`. Bootstrap supplies the exact
candidate, fixture account tokens, pinned host identity, two session IDs and
client TURN configuration. `/__acceptance/device` endorses the real registered
native public key through the fixture's normal signed account authority.

App commands from `GET /__acceptance/command` are `{id, action, payload}`:

| Action | Payload / effect |
| --- | --- |
| `mount` | `{sessions:["a","b"],tools:2}`; wait for real attachments to become ready |
| `unmount` | Detach all terminal and host-tool views |
| `snapshot` | Sample actual session/tool states and latest native peer observation |
| `retry-host` | Close/open the retained root through the public retry API without replacing or registering the device identity |
| `input` | `{session,text,takeControl}`; optionally await daemon-confirmed control, then write |
| `host-request` | `{tool,operation,payload}`; fixture permits `fs.home` / `fs.list` |
| `upload` | `{session,uploadId,name,totalBytes,readDelayMs,pauseAfterFirstChunk}`; start real byte source upload and return its SHA-256 |
| `upload-status` | `{uploadId}`; latest actual upload progress/result |
| `upload-release-source` | `{uploadId}`; release fixture-only source backpressure after retirement |
| `rotate-identity` | Reset native identity and register/endorse the replacement |
| `sign-out` / `sign-in` | Real logout and fresh fixture account login |
| `switch-account` | `{account:"a"|"b"}`; account B owns no fixture hosts or sessions |

The interruption case requires `sourceReadPaused` after a non-empty first chunk.
That fixture source remains blocked while the suite measures a long background
interval and verifies replacement of the peer. The upload must already have
failed or cancelled before its source is released, must stay stopped afterward,
and must not create its final file. Cleanup releases any held source reads. This
avoids a race where a fast upload finishes while iOS is still moving the app into
the background; the product's upload coordinator and transports remain real.

The native runner consumes `GET /__acceptance/native-command`: `background`
(optional `durationMs` up to 30000), `background-cycle` (the same delay followed
by immediate foreground activation before reporting completion), `foreground`, `relaunch`, `screenshot`
(optional `name`), and `finish` (`status:"passed"|"failed"`, optional `reason`).
It exits with the fixture's finish verdict, or, when the fixture has stopped and
refuses it, with the verdict and cleanup record in `evidence.json` as described
above. HTTP control stays outside the UDP
proxy, so a broken RTC path remains observable and recoverable by the suite.

Events POST to `/__acceptance/event` with `type`, optional `commandId`, `status`,
and `details:{schema_kind,candidate_commit,platform,os_version?,launchId?,values}`.
App command values contain `{action,result}` or `{action,error,snapshot}`. Boot
values contain `{runId,snapshot}`. Native command values contain `{action,result}`.
The schema kinds are `native_simulator` and `native_emulator`; neither means a
physical phone passed.

A snapshot has `appState`, `launchId`, `lifecycleSequence`, `lifecycleTransitions`,
`accountReady`, `accountId`, `deviceId`, `identityGeneration`,
`sessions:{a|b:{sessionId,state,daemonState,owner}}`, `tools:[{index,state}]`,
`uploads`, `peer`, `peerAgeMs`, and `nativeDateMs`. The peer observation has `workerId`, `sampledAtMs`,
`livePeerCount`, `createdPeerCount`, and `peers`. Each peer includes its ID,
connection/ICE state, actual channel states/byte counters, and selected candidate
pair fields (`localCandidateType`, `remoteCandidateType`, `protocol`,
`relayProtocol`, bytes and RTT). Counts are per worker; compare `workerId` as
well as counts across lifecycle transitions. Destroyed/background workers can
leave stale observations, so readiness requires a fresh sample, and retirement
also needs independent daemon evidence.
App-state events include `nativeDateMs`, captured with the actual lifecycle
notification. The controller synchronously retains the last 64 observations as
`{sequence,state,nativeDateMs}` before attempting diagnostic HTTP delivery, which
can be interrupted during suspension. After foregrounding, snapshots supply this
journal for measured intervals. The suite requires contiguous observations after
the case's starting sequence, the same app launch, and actual background then
active callbacks; missing, overflowed or reversed evidence cannot pass. Background
case `recovery_ms` measures the full control round trip, including the background
wait and command overhead. `deviceId`
supports revoking the registered key through the normal browser-device API.

GitHub artifacts are `acceptance-native-ios` and `acceptance-native-android`.
They contain fixture `evidence.json`/events/logs and runner metadata/screenshots.
`api-requests.jsonl` records bounded API and acceptance-control response metadata:
route templates, methods, status codes, and whether bearer/client headers or a
control token were present. It omits header and token values, URL parameters,
query strings and request/response bodies.
The aggregate acceptance gate validates both candidate-bound verdicts. No
physical-device, Wi-Fi/cellular handover, production canary or user interface
navigation pass is implied by these simulator/emulator artifacts.

The build follows the official [Expo local native build commands](https://docs.expo.dev/more/expo-cli/#compiling-android)
and [Android Emulator Runner configuration](https://github.com/ReactiveCircus/android-emulator-runner).
Apple documents the application identifier's role in the
[default keychain access group](https://developer.apple.com/documentation/security/sharing-access-to-keychain-items-among-a-collection-of-apps).

The short-background case uses a `background-cycle` command with no added
sleep, removing fixture acknowledgements and polling from the interval. It
requires retained native callbacks proving a nonzero background interval below
three seconds and the same peer afterward. A cycle measured at three seconds
or longer is repeated, not judged. The interval comes from the app's own
lifecycle callbacks, so the suite cannot tell OS latency, such as a slow hosted
simulator leaving and re-entering the app, from app latency. The app may retire
its parent after such a cycle, but the shells must survive and the app must
recover to one measured ready peer with fresh input before the case repeats
the cycle from that peer, for at most eight cycles, starting none after the
case's first six minutes; a cycle under way then still completes and is
judged. The first cycle measured below three seconds is judged: it must keep
the parent it started with. On a run that repeated a cycle, the judged cycle
is not the app's first background and may start from a parent created during
recovery, so the case does not cover a fault that only the app's first
background after opening its sessions would show. The case fails if every
cycle it ran was too slow, naming how many ran and what each measured. If the
cycles pass the case's checks, the case's metrics record
`background_attempts`: each cycle's measured
interval, whether it was inside the interval, and whether it kept its parent.
Otherwise no metrics are written; an assertion failure's message names the
intervals of the cycles that completed, and any other error is reported as
raised, without them. Long cases keep their five-second delay and are not
repeated.
