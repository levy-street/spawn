# Working agreements for mobile/

The Expo / React Native app. `AGENTS.md` beside this file is a symlink to it.
Read the repo root `CLAUDE.md` first — `web/` is the other frontend of the
same product, and any user-facing change here ships with its web counterpart
in the same commit: screens, copy, validation, empty states, error messages.
A change that is genuinely native-only (Face ID, push registration) says so in
the commit message.

## Layout

```
src/
  app/            expo-router screens
    (auth)/       signed-out stack: login, signup, invites
    (drawer)/     signed-in shell and everything inside it
    onboarding/   first-run flow
    terminal/     full-screen terminal route
    __tests__/    route-level tests
    _layout.tsx   root providers and navigation shell
    index.tsx     entry redirect
  components/     UI grouped by product area
                  admin/ alerts/ auth/ brand/ files/ gestures/ hosts/
                  launcher/ layout/ longtail/ media/ nav/ onboarding/
                  release/ settings/ terminal-ui/ trust/ ui/
                  workspace-detail/ workspaces/
  data/           everything that talks to the server or holds client state
    api/          HTTP client and endpoints
    queries/      TanStack Query hooks; keys live in queryKeys.ts
    realtime/     websocket and live-update plumbing
    selectors/    derived data
    stores/       zustand stores for client-only state
    trust/        device identity and endorsement state
    types/        shared types for the data layer
    layout/       persisted layout state
    __tests__/    data-layer tests
  lib/            platform glue: crypto/, oauth, apple-auth, push,
                  notifications, release-watcher, updates, secure-storage,
                  haptics, linking, motion/, providers, share, validation,
                  app-active
  terminal/       terminal surface components
  theme/          design tokens — every colour, spacing, and type value
assets/           icons and splash
patches/          versioned native dependency fixes applied by npm postinstall
e2e/, tests/      end-to-end and fixture suites
scripts/, docs/   build helpers and app-specific notes
```

## Where things go

- A new screen: `src/app/` in the right group; route-private pieces stay next
  to it.
- Area UI: `src/components/<area>/`. Primitives: `src/components/ui/` — look
  there before writing a new one.
- Server data: an endpoint in `data/api/` plus a query hook in
  `data/queries/` with its key in `queryKeys.ts`. Components never fetch
  directly.
- Client-only state: `data/stores/`.
- Realtime: the subprotocol names in `data/realtime/` (`spawn.v3`,
  `spawn.alerts.v1`) are the compatibility contract with the server, not a
  version — a server that requires a different one refuses the socket with a
  `protocol.required` frame, which is what routes into the update path. Read
  "The wire protocols" in `docs/RELEASE.md` before changing one.
  `ReconnectingSocket` (`data/realtime/socket.ts`) waits longer after each
  failed attempt and starts the wait over only on a frame its caller names as
  proof the socket is useful (`provesUseful`), never because it opened (#176):
  for the host and session signalling sockets a resume the server confirmed or
  the daemon's word that its peer connected, for alerts the server's keepalive
  (sent only after 25 seconds open) or any event. A 4010 close reopens at
  once, but not twice in a row without a useful socket in between. Opening on
  the owner's request (`connect`, `hardReconnect`) is still immediate. The
  host transport's own reconnect budget (`terminal/transport/`) is separate.
- Tests colocate in the nearest `__tests__/` directory (jest).
- `docs/NATIVE_ACCEPTANCE.md` (at the repository root) describes the GitHub-hosted
  iOS simulator and Android emulator acceptance job. Besides the local Expo Go
  screenshot tour (`run-verify.sh`, `flows/`), `e2e/` keeps only what enters or
  builds that job's app: the controller, the RTC observation hook,
  `prepare-native-acceptance.mjs`, `instrument-worker.mjs` with its test
  `instrument-worker.test.mjs`, and `build-native-acceptance.sh`. The controller and RTC observation hook enter only a
  disposable build copy, using the actual app providers and native WebViews.
  Opening measurements separate renderer, channel, replay paint and confirmed
  input readiness for never-viewed and reopened sessions on a ready parent.
  `e2e/instrument-worker.mjs` inserts fixture probes at real document boundaries
  and parses every script before compilation; its Node regression uses the
  generated worker, including the HTML strings inside bundled xterm code.
  The runner that drives the installed app, the Android disk and build-cleanup
  tools, the evidence sanitizer and their tests are CI-only and live in
  `scripts/native-acceptance/`, outside this tree, so changing them publishes
  no phone update. The Android job removes generated build directories after
  preserving the APK and metadata; `test-compact-android-build.py` there checks
  cleanup boundaries. Its hosted disk preflight reclaims only named unused tools
  on the disposable Ubuntu runner when less than 40 GiB is free and measures
  build/emulator headroom without recursively scanning tool trees. Local
  machines are refused; `test-android-disk-preflight.py` tests these boundaries.
  `test-native-runner.py` checks bounded installation, diagnostics and failure
  reporting. These checks run through the root test matrix.
  The restored-login regression uses the real AuthGate and verifies that the
  controller does not retire an already-restored account during process relaunch.
  Production routes and assets must never import this controller.

## Conventions

- Style only with `@/theme` tokens and the `ui/` primitives — no raw hex
  values, no inline magic numbers.
- Biome is the linter (`biome.json`).
- After login, use `adoptAuthenticatedAccount` in `data/queries/auth.ts` to clear
  prior account data and seed the new account while retaining mounted query
  observers, including disabled ones; removing them can strand `AuthGate`.
  The new account is seeded synchronously; the returned promise settles the
  active query reset. Acceptance automation awaits it before device registration
  so stale readiness cannot race native secure-storage operations.
- Polling idles when nothing is pending. A `refetchInterval` under ten seconds
  is for a state a person is waiting on right now — a live ceremony — and
  gives way to the idle cadence the moment that state clears
  (`data/trust/ceremony.ts`). The app runs these hooks for as long as it is
  signed in; at an always-fast cadence they were most of the server's request
  volume (2026-09-22).
- Exact host figures (`host.metrics`) travel only over the host's own E2E
  channel, and only for host cards on screen in the focused Hosts tab of a
  foregrounded app, every three seconds (`components/hosts/hosts-screen.tsx`).
  A card scrolled away, a card pushed over the tab, or a backgrounded app asks
  nothing and holds no channel open; there is no opt-in switch.
- Chat names (`data/chat-titles.ts`) — a Claude Code window's `/rename` name,
  else its written title — are read from the conversation file on the host
  (its last 512 KiB, then only what was appended) and never go to the
  server: never into a session's `name`, a tab name, a layout or any request.
  They live in `data/stores/chat-titles.ts` (AsyncStorage, under the account:
  `spawn.chatTitles.v1:<account id>`), cleared by every sign-out including
  the server's (`auth-gate.tsx`'s unauthenticated path); a sign-out starts a
  new generation, so an answer asked for before it is dropped.
  `terminal/chat-title-sync.ts`, mounted by `DaemonConnections` (which sets
  the account), refreshes them in the foreground from the sessions already in
  the query cache, one short consumer channel per ready host per round,
  written once per round, no window more often than every 15 seconds; a
  failing host backs off (doubling, up to five minutes) and a daemon without
  the operations is not asked again on that connection. Titles order: own
  name, chat name, then the old fallback; an unnamed "Tab N" shows its first
  window's title (`tabDisplayName`, display only). Rename fields start with
  the stored name (`windowRenameDraft`, `tabRenameDraft`: empty for a
  "<host> - <folder>" window name or a "Tab N" tab) with the displayed title
  as the placeholder, so a chat name is saved only if typed.
- The fleet is "Hosts" in copy and identifiers. The retired `/legion` address
  survives only as the `(drawer)/legion.tsx` redirect stub (one OTA cycle) and
  the `lib/linking.ts` alias; the profile client is `data/api/*/profile.ts`.
- Anything that touches the native layer — a dependency with native code, a
  config plugin, entitlements, icons, `app.json` version — changes what can
  ship over-the-air. Read `docs/RELEASE.md` before touching it.
- `npm ci` applies `patches/` with `patch-package --error-on-fail` before any
  native build. Keep patched dependencies pinned and retain the upstream source
  and removal condition in `docs/native-dependency-patches.md`. Expo fingerprints
  include this directory; a native patch requires a store build.

## Running it against a local server

```bash
npm run dev --onboarding      # from the repo root: server, web, daemon reset, Metro
npm run dev --mobile          # Metro alongside a normal dev run
```

Both print `exp://<this machine's LAN address>:8081` to type into Expo Go. The
address is the point: `src/data/api/config.ts` derives the dev API URL from the
Metro host it connected to, because in Expo Go "localhost" is the *phone*. So a
LAN Metro is what aims the app at the machine running the server, and `--tunnel`
or a Metro on `127.0.0.1` silently falls back to a localhost the phone cannot
reach. `scripts/dev.sh` clears `EXPO_PUBLIC_API_URL` before starting Metro for
the same reason — set, it outranks that derivation and would point a local app
at production. `SPAWN_DEV_MOBILE=0` leaves Metro out of an onboarding run.

- Device transport: `terminal/DaemonConnections.tsx` mounts the persistent
  host workers under the authenticated app. `transport/host-transport-registry.ts`
  scopes them by account and host identity; `session-transport.ts` owns only
  view attachments. Host-tool surfaces own separate consumer channels;
  `worker/worker-host-consumers.js` isolates their queues and protocol failures
  from the root and sibling consumers. `worker/worker-pair.js` proxies terminal
  channels through the native bridge. `worker/worker-channel-watch.js` is the
  browser's `channel-watch.ts` rule for the host worker's peer; when it finds
  one on which no channel opens, native `host-transport.ts` replaces the peer.
  Those replacements make one row, kept by the watch for the life of the worker
  document, so it outlasts every peer and signalling socket: the first goes at
  once, the second waits 30 seconds after it and each further one twice the
  wait before, up to ten minutes, and the row ends only once a peer has worked
  (a channel heard opening, nothing wrong since) for five minutes. Each request
  tells native how many the row holds; native adds no pacing of its own.
  Running out of quick reconnects no longer fails a host connection that has
  been ready: after three minutes of them it tries once every five minutes
  while the app is in the foreground and the server lists the host as online.
  Retry (the host card's, or an empty terminal's) tries at once; so, in place
  of the waiting attempt and only in the foreground for a host listed online,
  do the host being listed online again, a network change and a reconfirmed
  approval. A network change while waiting for a quick reconnect likewise makes
  it now, under the same conditions and at most once every 30 seconds per
  connection. A quick attempt still signalling is ended by a network change
  and retried on the usual backoff with a fresh signalling socket, since its
  socket may be on the network that went; a slow one is left to finish. While
  waiting or signalling the worker holds no peer for the attempt, and the
  change never reaches it (`networkChanged`); once the worker holds the
  attempt's peer (connecting or ready), a network change is still an ICE
  restart. A first connection that
  was never answered still fails after 25 seconds, a host tool's own channel
  that cannot be restored still fails, and what always failed at once still
  does: the signalling socket failing or the
  server signing this device out, a configuration, answer or hello that fails
  verification, a device the host has not approved, a host or server that must
  be updated, and any error the worker reports as not retryable. At the third
  replacement in a row, and when the three minutes
  are spent, the host card (with Retry) and a terminal that has drawn nothing
  yet say "SPAWN D can't open terminals on this host right now. It keeps
  trying." (`CANNOT_OPEN_MESSAGE`, the browser's words). Ready does not end
  it: the worker's `connection-works`, sent once per peer when the daemon
  first speaks on one of its channels, does (`on("working")`). The
  `rtc.status` codes the phone acts on are `RTC_STATUS_CODES` in
  `transport/types.ts`: `capacity` (with `failed` or `unavailable`) is no
  room, never a refusal and never a replacement; the phone retries on its
  reconnect backoff with the patience it has after `unavailable` (three
  minutes for a connection that has been ready, then an attempt every five
  minutes) and says "This host has no room for another connection right now.
  SPAWN D keeps trying." A first connection answered that way gets its 25
  seconds, then an attempt every five minutes, instead of failing.
  `host_offline` is `unavailable`; any other code, or none, means what it
  always did.
  Rebuild `worker.html` and `worker-html.ts` with
  `node src/terminal/worker/build-worker.mjs` after worker source edits.
  Terminal preparation opens session channels while its renderer loads; a bounded
  native queue holds attachment-scoped events until the renderer can consume them.
  It never grants readiness or input control before replay and daemon confirmation.
  Read `docs/DEVICE_CONNECTIONS.md` before changing lifecycle or control rules.
  Native surfaces check the three-second background deadline on foreground as
  well as in the timer callback, because the runtime can pause background timers.
  Native close retires the root synchronously; its delayed WebView acknowledgement
  must not close a replacement connection opened on the same bridge.
  Root initialization waits for the owning WebView document to load, including
  early approval/pin-change retries. A retired document rejects its readiness
  waiters; a stale owner's load event cannot activate a replacement worker.
  The root's signalling socket opens before that document loads, and an
  account switch on a busy phone can keep it loading for most of a minute
  (#201): until the worker has started, no signalling frame (the server's
  25-second keepalive among them) is sent to it. A host or terminal surface
  loads its document again (`worker/worker-document.ts`) when it has not
  loaded within 50 seconds, reports an error or loses its process: three loads
  in a row, 2 and 8 seconds between them, always in a new WebView with a new
  `key`. Never `reload()`: WebKit restores nothing for a page made from inline
  HTML whose process is gone, and reports nothing. A document that stayed
  loaded for a minute starts a fresh row, at once. Nothing is loaded in the
  background; returning without a document starts a fresh row, and so do Retry
  and a tool or terminal opened on the failed connection
  (`retryWorkerDocument`). Events of a replaced WebView are ignored by key.
  Until the row is spent screens show their connecting state; then the root
  fails with `worker_not_ready` ("SPAWN D couldn't start its connection on
  this device…"), or the terminal alone says `terminal_not_ready`.
  Native acceptance selects an iPhone runtime matching the active Xcode simulator
  SDK; an explicit `--device UUID` opts into another installed runtime.
  Identity retirement repeats five account-switch round trips with live WebViews,
  checking account isolation and fresh terminal input after every return. This
  also exercises native view removal during navigation; Reanimated 4.1.7 or newer
  in the supported 4.1 line is required for its Android draw-pass mounting fix.
  The screens 4.16.0 patch also prevents a stale pull-to-refresh drawing index
  when nested screens are removed during account switching.
  The acceptance driver mirrors the app's complete sign-out cleanup, including
  connection-state reset, account-query clearing and navigation to login, before
  adopting another account.
  It warms Settings before timed background cases and foregrounds the disposable
  app directly with `simctl launch` to avoid URL confirmation dialogs. A single
  background cycle returns to the app within one native command, keeping fixture
  HTTP/polling outside the measured interval. The short case requests immediate
  return and still requires real callbacks proving a nonzero gap below three
  seconds, with the parent the judged cycle started with still in place. A
  cycle measured at three seconds or longer is repeated, not judged; the suite
  measures the app's own lifecycle callbacks, so it cannot tell OS latency from
  app latency. It checks that shells survived and the app recovered, then
  repeats the cycle (eight cycles at most, none started after the case's
  first six minutes) and judges the first short one. It fails if every cycle
  is too slow. On a run that repeated a cycle, the case does not cover a fault
  that only the app's first background after opening its sessions would show.
  The bounded lifecycle journal retains actual callbacks through suspension; missing,
  reordered or replaced observations fail
  acceptance rather than depending on diagnostic HTTP delivery.
  The interrupted-upload case holds its source after the first transmitted chunk
  until measured background retirement; releasing that source must not resume the
  old upload. A slow OS transition cannot accidentally complete the test upload.
- A terminal whose host answers `session_not_running` while the server's row
  says `running` shows "This session is no longer running on <host>". The
  terminal screen restarts it by itself, through the menu's Restart, once,
  when the host refused the very run the row names, the host is online and
  its `reliable_exit_reports_since` is at or before the session's
  `started_at`, the run is at least 15 seconds old (a run lost younger than
  that shows the notice and is never restarted by itself; there is no timer),
  the app is in the foreground on that screen, this phone has
  not done so for the session in ten minutes
  (`data/stores/lost-session-restarts.ts`, AsyncStorage, kept a day), and the
  row fetched again (`useSessionRecheck`) still says `running` with the same
  start time. The restart names that run (`expected_started_at`); the
  server's 409 `restart_conflict` means another device got there first. Any
  failure of an automatic restart shows nothing. An agent it brings back does
  not raise the keyboard. The
  rule is one pure function,
  `data/selectors/lost-session-restart.ts`, with its switch
  `LOST_SESSION_RESTARTS`; `components/terminal-ui/lost-session-restart.ts`
  only acts on it. The browser has the same rule and numbers. Otherwise the
  notice and Restart show as before.

## Account settings

“Link an app” creates a five-minute account code for the destination domain
entered by the user. `POST /api/identity-codes/account` runs only on request.
Keep the code out of URLs, persistent storage and logs. It gives the other
app a domain-specific identifier, with no access to files or sessions.

Diagnostic logs appear before account deletion when the support log route answers.
Opening Account, returning to it, or receiving a `support-log` data event there
refreshes the setting and collection history. A device with a registered identity can sign a change.
The app attaches available approvals and reads the setting before signing and after saving.
Each machine decides whether the signing device is approved. If it declines a log
request because it did not take the setting, the collection list says so.

## Before calling a change done

```bash
npm run ci                    # typecheck + lint + jest
bash e2e/build-native-acceptance.sh ios /tmp/spawn-native-ios  # local fixture required
```

The native command requires Xcode (or use `android` with the Android SDK), an
authenticated loopback acceptance fixture, and the environment described in
`docs/NATIVE_ACCEPTANCE.md` at the repository root.
`.github/workflows/native-acceptance.yml` runs both
platforms against an exact candidate commit with real UDP relay faults. Jest,
Metro exports, Expo Go, and generated native projects do not satisfy that gate.
Fixture preparation copies the daemon pair and exposes build configuration;
the native runner activates live accounts, daemon and sessions only after app
installation. Startup and liveness failures fail evidence without restarting
fixture processes. The fixture daemon has 180 seconds to register (the macOS
runner hashes the unoptimized pair into its release store first); the
lifecycle log records how long it took.
After fixture readiness, app boot has a separate 180-second deadline. The
controller retries its first bootstrap request while the request gets no HTTP
answer (a hosted emulator's network can come up after the app starts); a
refusal is an answer and fails boot at once. The last attempt is scheduled to
start within 60 seconds of the first, and each attempt can wait out its
15-second request timeout, so retrying can take about 75 seconds. That fits
inside the 180-second deadline of the first launch only; after the relaunch in
the `process_restart` case the suite waits 60 seconds for the new boot, less
than retrying can take. Local
startup diagnostics and validated-device failure captures remain available
when the acceptance control channel cannot report an error.

## Keeping this file true

Agents and people plan work from this file, so a stale version misroutes every
change that follows it. A commit that adds, renames, or moves a directory
under `src/`, changes a convention, or changes a command above updates this
file in the same commit. `scripts/check-claude-md.sh` (run by
`scripts/test-all.sh`) fails when a tracked directory here is not named in
this file.
