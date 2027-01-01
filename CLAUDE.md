# Working agreements for spawn

Read this before changing anything. `AGENTS.md` is a symlink to this file, so
there is one copy and it cannot drift.

## The map

```
web/      Next.js browser app                → web/CLAUDE.md
mobile/   Expo / React Native app            → mobile/CLAUDE.md
desktop/  Tauri v2 macOS + Windows companion → desktop/CLAUDE.md
server/   FastAPI API + websockets + Alembic → server/CLAUDE.md
daemon/   Rust spawnd + spawn-worker         → daemon/CLAUDE.md
proto/    cross-runtime golden vectors shared by daemon and web crypto, and
          daemon-routes.json, the server routes the daemon calls
scripts/  deploy, health, smoke, and guard scripts; test-all.sh runs the lot;
          ci/ owns hosted-runner guards and isolated fixtures; retired pool tools remain for recovery;
          native-acceptance/ holds the native acceptance runner and its CI-only tools, outside
          mobile/ so changing them owes no phone update
infra/    docker-compose and nginx examples
docs/     design docs; docs/RELEASE.md — the release process,
          docs/WINDOWS_VALIDATION.md — the Windows evidence gate, and
          docs/AZURE_SIGNING_SETUP.md — the Windows signing identity, for
          whoever holds Azure
tools/    development utilities
.github/  CI workflows: tests, native connection acceptance and its promotion
          gate, the rolling daemon prebuilts, the Windows check
          and its unsigned packaging rehearsal, and the signed desktop
          artifacts; readme/ holds the README's press art, struck from
          web/public/brand/ink
```

Each product folder has its own `CLAUDE.md` (with an `AGENTS.md` symlink
beside it) describing its layout, where new things go, and its checks. Read
the one for the folder you are changing before you change it.

The default branch uses standard GitHub-hosted runners for CI. To run the full
repeatable suite and the Windows checks with unsigned packaging, dispatch
`gh workflow run test.yml --ref master` and
`gh workflow run windows.yml --ref master`. These validation workflows do not
deploy or publish a release.
Windows runs on every master push so a later web-only commit can still release
earlier undeployed daemon changes; pull-request Windows checks are path-filtered.
To retry a partial deployment, `deploy-prod.sh --resume` retains the original
acceptance evidence and accepts only the tested baseline/candidate identities;
see `docs/RELEASE.md` for the exact-candidate retry procedure. A deploy run by
hand publishes no mobile OTA unless `SPAWN_DEPLOY_MOBILE=1`, which is right only
when that candidate's release plan said `mobile_native_build=no`.
A push never starts an EAS store build. `scripts/release-plan.sh` compares each
platform's native fingerprint with its last production build; on a native
change, or a check that cannot answer, the release withholds the mobile OTA,
still deploys server/web/daemon, and fails at "require the owed store builds".
A person then starts only the owed platforms' builds, after reading the
runtime warning in `docs/RELEASE.md` ("The phone"): dispatch
`mobile-store-recovery.yml` on master with that `release_run` and
`operation=inspect` first, then `build-ios` or `build-android`, one at a time
while no release run is queued. Never "Re-run all jobs" on such a release. It
retains the original plan and acceptance identity, uses the protected
production Expo token, and refuses duplicate builds or submissions.
`docs/RELEASE.md` documents the per-platform recovery operations.
Daemon publication stages a complete signed snapshot under prebuilt `releases/`;
`scripts/activate-prebuilt.py` verifies it before atomically switching `current`.
The API resolves that pointer once per request; interrupted uploads leave the
previous release readable and resumable. Legacy flat releases remain supported.

## spawn has two frontends. A change to one is a change to both

`web/` (Next.js) and `mobile/` (Expo/React Native) are two clients of the same
API. They are not a primary and a port — a person signs in on the phone and
picks the session up in the browser an hour later, and anything present in one
place and missing from the other reads as a bug rather than a roadmap.

So any user-facing change ships in both, in the same commit:

- a new screen, control, or flow
- copy, labels, empty states, error messages
- validation rules and what counts as a valid input
- anything read from `/api/auth/config` or another shared endpoint

Both have their own idiom and neither should be a transliteration of the other.
Match the surrounding code — `web/` uses Tailwind and server components,
`mobile/` uses the `@/theme` tokens and the shared `ui/` primitives. Shared
*meaning* stays identical; shared *markup* is not a goal.

When something genuinely belongs to one platform — Face ID unlock, a
`WebAuthn` ceremony that needs a browser — say so in the commit message. An
unexplained one-sided change is indistinguishable from a forgotten one.

Check both before calling a change done:

```bash
cd web    && npm run lint && npx tsc --noEmit
cd mobile && npm run ci        # typecheck + lint + jest
cd server && .venv/bin/ruff check . && .venv/bin/python -m pytest -q
```

## The product is called SPAWN D

The folder is `spawn` and the daemon is `spawnd`; the product is neither. In
anything a person reads — screen copy, error messages, permission prompts,
notification text, passkey and OAuth labels — the name is **SPAWN D**, set
exactly like that: capitals, a space, no trailing period. So "SPAWN D needs
camera access", "Back to SPAWN D", "while SPAWN D is closed".

Lower-case `spawnd` is still right where it names a technical thing: the
daemon and its CLI (`spawnd login`), the server it talks to ("a spawnd
server"), and the domain `spawnd.dev`. Identifiers never change for this:
the URL scheme, the storage keys, package names and paths stay `spawn`.

Bare lower-case "spawn" as the product name is a bug, in either frontend.

The fleet is **Hosts**: the page, the tab, the sidebar strip, and the
frontends' own names for them. Attaching one is "Possess a host"; the
possession flourishes ("cores possessed", "sessions summoned") belong to the
profile and its share card only. "Legion" was the old name. In `web/src` and
`mobile/src` it survives only as the `/legion` alias (the web redirect, the
phone's deep link and its one-cycle stub screen), the server's `legion_days`
table, and the `spawn.sidebar.legionOpen` storage key;
`scripts/check-product-vocabulary.sh` enforces this there. The server's profile
accounting keeps its names (`legion.py`, `LegionDay`, `legion_days`, the
`Legion*Out` schemas): renaming a table mid-deploy breaks old code reading the
new schema.

## Releasing

Before deploying or releasing anything — server, web, a mobile update or
build, daemon prebuilts — read `docs/RELEASE.md` in full. It is the entire
release process: what ships together, what the deploy script refuses and why,
and how to verify what actually reached production.

Connection acceptance runs through `.github/workflows/acceptance.yml`: exact
candidate iOS/Android native runs plus the isolated daemon canary. Missing or
failed evidence blocks promotion. `docs/CONNECTION_CANARY.md` describes the
canary, and `docs/DEVICE_CONNECTIONS.md` distinguishes automated native
evidence from physical-device and production observations. The lightweight
fixture, UDP fault-proxy and evidence-validator regressions run in
`scripts/test-all.sh`; the real native builds run on standard GitHub-hosted platform runners.
Native fixtures prepare build configuration before compilation and activate
their daemon only after app installation. Unexpected fixture process exits
permanently fail acceptance; they are not silently restarted. The fixture
daemon has 180 seconds to register: on the macOS runner it spends half a
minute hashing the unoptimized pair into its release store before its first
log line, and the lifecycle log records how long it took.
After fixture readiness, native app boot has a separate 180-second budget;
a first boot that failed only because a request to the fixture got no answer
gets one relaunch inside it, and the release gate warns about it. Any other
failed boot fails at once. Before the fixture activates, an iOS run stops three
unused simulator services and waits up to 8 minutes for the Mac to be calm;
neither can fail the run. A first iOS `simctl launch` that hangs fails, after
at most about four minutes of bounded, redacted `launch-hung-*` captures.
The app retries an unanswered first bootstrap request (a refusal still fails
at once); the last attempt is scheduled to start within 60 seconds of the
first, and each attempt can wait out its 15-second request timeout, so
retrying can take about 75 seconds. That fits inside the 180-second budget of
the first launch only; after the relaunch in the `process_restart` case the
suite waits 60 seconds for the new boot, less than retrying can take.
Local startup diagnostics and scoped device captures preserve setup failures.
A short-background cycle measured at three seconds or longer is repeated,
eight cycles at most and none started after the case's first six minutes,
before the case fails; the suite cannot tell OS latency from app latency.
`docs/NATIVE_ACCEPTANCE.md` has the rules.
Fixture shutdown defers cancellation until worker/API cleanup and its evidence
write finish; the workflow still enforces a bounded cleanup deadline. A
runner refused by a fixture that has already recorded, for its own run, a passed
verdict and then passed cleanup (it waits up to 30 seconds for that record)
exits passed; refused without both, it fails.

Every workflow uses standard GitHub-hosted runners, as mapped in
`docs/CI_RUNNERS.md`. `scripts/ci/check-hosted-runners.py` rejects paid runner
sizes, self-hosted labels and unreviewed dynamic runner expressions. Runner and
disk regressions run in `scripts/test-all.sh`. Vendored ICE route recovery
regressions run there and in native Windows CI using the daemon's lockfile.
Signing environments,
exact-commit checks and release evidence remain required.
Linux CI uses disposable PostgreSQL 16 and Redis 7 fixtures and a networkless
systemd VM.
CI's Bun version is the root `package.json` `packageManager` field, which the
setup action reads; without it the runner takes the newest Bun, and a new
release can fail master for everyone. Raise it on purpose, in its own change. `SPAWN_E2E_WORKERS=2` leaves resources for the browser test server.
Dispatch `test.yml` with `arm64_only=true` for native ARM64 binary validation
without publication; the Ubuntu 22.04 build preserves the glibc 2.35 floor.
The former pool controllers and machine installers in `scripts/ci/` are retired
recovery tools. Do not register self-hosted runners or restart those pools.

## These files stay true, or they are worse than nothing

People and agents plan work from the CLAUDE.md files, so a stale one misroutes
every change that follows it. Two rules keep them honest:

- A commit that changes structure — a directory added, renamed, or moved — or
  changes a convention or a command, updates the owning CLAUDE.md **in the
  same commit**. The tree change and its documentation are one change, never
  two.
- `scripts/check-claude-md.sh` enforces the structural half mechanically:
  every git-tracked directory under a documented root must be named in the
  CLAUDE.md that owns it. `scripts/test-all.sh` runs it with the other
  guards. When it fails, the fix is updating the CLAUDE.md — not widening the
  guard.
