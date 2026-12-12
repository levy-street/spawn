# Working agreements for web/

The Next.js (App Router) browser frontend. `AGENTS.md` beside this file is a
symlink to it. Read the repo root `CLAUDE.md` first — `mobile/` is the other
frontend of the same product, and any user-facing change here ships with its
mobile counterpart in the same commit: screens, copy, validation, empty
states, error messages. A change that is genuinely browser-only (a WebAuthn
ceremony, a download page) says so in the commit message.

## Layout

```
src/
  app/            one directory per route (App Router)
                  [slug]/ admin/ app/ claude-plan-calculator/ desktop-build/
                  device/ docs/ download/ forgot-password/ hosts/ llms.txt/
                  login/ onboarding/ reset-password/ security/ sessions/
                  signup/ tmux-cheatsheet/ verify-email/ w/
                  ([slug]/ renders the SEO page catalogue — see "SEO pages";
                  claude-plan-calculator/ and tmux-cheatsheet/ are its two
                  hand-built tool pages; docs/ renders design documents from
                  ../docs on-site; llms.txt/ serves the AI-crawler summary;
                  hosts/ is the Hosts page, each host's page and its files —
                  `/legion` is a redirect to it in next.config.ts)
  components/     UI grouped by product area
                  access/ auth/ brand/ files/ grimoire/ hosts/ icons/ nav/
                  release/ onboarding/ profile/ session/ settings/ terminal/
                  trust/ ui/ workspace/
                  (grimoire/ is the frame and templates of the SEO pages;
                  hosts/ holds the sidebar's Hosts strip, the Hosts page's
                  cards and the shared host connection provider)
  fonts/          the two brand faces (latin woff2 + OFL), loaded by
                  lib/fonts.ts through next/font/local; the build fetches no font
  hooks/          React hooks shared across areas (useHostControl, …)
  lib/            framework-free logic: API client, crypto, ceremonies,
                  alerts — with colocated *.test.ts files (lib/files/ is
                  the file browser's pure core: sort, filter, selection,
                  type-ahead, listing sources; components/files/FileBrowser
                  draws it in its page, pane and aside layouts)
  middleware.ts   request middleware (+ its test beside it)
tests/e2e/        Playwright end-to-end specs
scripts/          build wrappers (next-with-proxy-target.mjs) and helpers
                  (og-shots.mjs renders SEO pages' OG images from a dev server;
                  measure-session-opening.mjs records first/repeat terminal
                  navigation timings in the isolated live browser smoke)
public/           static assets (og/ holds the per-page OG images)
```

The retired production mockup paths `src/trust-ux/` and
`src/app/trust-ux-demo/` were deleted; trust UI belongs with its live product
area and must not be reintroduced through a public demo route.

## Where things go

- A new route: `src/app/<route>/page.tsx`. Components used by only that route
  stay in its directory.
- Reusable UI for a product area: `src/components/<area>/`. Primitives with no
  area (buttons, menus, dialogs): `src/components/ui/` — look there before
  writing a new one.
- Logic that does not touch React: `src/lib/`, with a `*.test.ts` next to it.
  Unit tests colocate with the code they test; there is no parallel test tree.
- A hook used by more than one area: `src/hooks/`.
- A keyboard chord: `src/lib/keyboard-chords.ts` decides who owns one, the
  app or the shell inside the terminal, and the answer differs by platform —
  on a Mac ⌥ is the terminal's word key, so the grid asks for ⌃⌥ or ⌘⌥
  wherever a terminal is listening, while on Windows and Linux Alt is the
  app's and Ctrl is the shell's, except Ctrl+V on Windows, which the
  terminal leaves to the browser's paste (`isPasteChord`) so what was copied
  on this machine arrives, as Windows Terminal does. Read it before binding
  anything with a modifier: a document-level capture listener quietly
  taking ⌥+Arrow from a focused terminal is the exact bug that module
  exists to prevent, and the same file states the arrow sequences the
  terminal sends for itself, because xterm.js's own platform detection is
  wrong inside this bundle.
- The release watcher (`components/release/ReleaseWatcher.tsx`) checks
  `/api/release` every five minutes, when the page is shown, on `online` and on
  `spawn:client-stale`. A page whose build is not the server's gets the
  "SPAWN D has been updated" prompt (Later snoozes it for 30 minutes); a
  protocol refusal gets the forced update's full-screen countdown, the only
  update ever forced. A page nobody is looking at reloads itself instead
  (`lib/quiet-reload.ts`), only when it has known for six hours that it is
  behind, has been hidden for five minutes, has nothing in flight, a fresh
  check still says so, it is not itself a reload that did not change the
  build (the latch the forced path shares), and after a random wait of up to
  five minutes; the reload is called off if the page is shown while the
  service worker updates. A snooze does not stop it; being shown does. What a
  reload would lose is known in one place, `lib/in-flight.ts`: code that runs
  a transfer or holds input a person has not sent counts there, with
  `holdInFlight` in a `try`/`finally` or `askInFlight` where it already keeps
  its own account. A new kind of transfer, or a new place that holds unsent
  input outside a dialog or text field, adds itself there. Other tabs of the
  browser do notice when the reloading page owns a host's connection: they
  lose it for one fresh connect. So an owner (`SharedDaemonConnection`, via
  `askOwnsConnection`) counts as busy while any tab's channel on it has
  carried data within `RETIRE_QUIET_MS`, and waits 10 to 15 minutes where the
  others wait 0 to 5, so it reloads after the stale tabs that own nothing.
- A websocket change: the subprotocol names in `src/lib/ws.ts` and
  `src/lib/alerts.ts` (`spawn.v3`, `spawn.alerts.v1`) are the compatibility
  contract with the server, not a version — a server that requires a different
  one refuses the socket, and the refusal is what raises the hard reload
  prompt. Read "The wire protocols" in `docs/RELEASE.md` before changing one.

## SEO pages

The landing pages prescribed by the keyword grimoire (`spawnd-seo-grimoire.html`
at the repo root; `docs/SEO.md` is the short guide). Pages are data, not JSX:
one entry per page in `src/lib/grimoire/` — `articles/*.ts` (one file per
keyword cluster, each headed by the vendor pages its facts were checked
against), `hubs.ts`, `comparisons.ts` — catalogued by `src/lib/grimoire/catalogue.ts`
and rendered by `app/[slug]/` through `src/components/grimoire/` (the frame in
the pressroom's ink, and the article, hub, and comparison templates).
`catalogue.test.ts` holds the invariants: a slug never shadows a static route
or a public asset, every link inline or related resolves, titles and
descriptions stay inside snippet budgets, a guide has steps. Paragraph strings
accept the inline markup of `src/lib/grimoire/inline.ts` (`code` spans and
`[text](href)` links). The sitemap, the `/guides` rack, and `/llms.txt` follow
from the catalogue. Every claim about spawnd survives a diff against
`docs/TRUST.md`.

## Conventions

- Tailwind for styling. Server components by default; `"use client"` only
  where interaction requires it.
- Biome is the linter and formatter (`biome.json`). No eslint, no prettier.
- The app is single-origin: `/api/*`, `/ws/*`, and `/healthz` are Next
  rewrites to the FastAPI server, baked into the build from
  `SPAWN_API_PROXY_TARGET`. `scripts/next-with-proxy-target.mjs` wraps
  build/start and refuses a silent default outside `dev`. Never call the API
  cross-origin.
- This app is also the macOS desktop app's product face, loaded into its
  window. `useDesktopShell()` (`src/hooks/`) says so, read from the webview's
  user agent in an effect — never during render, or the first client render
  will not match the HTML it hydrates. Inside that window there is no address
  bar and no way back, so anything that leads to the marketing site is a dead
  end: a link to `/`, the masthead, the colophon, a brand mark that goes home.
  New chrome that leaves the product has to answer for itself there. That
  window is also the app's own device: on the way in the app leaves its
  Ed25519 identity in `sessionStorage` and `src/lib/desktop-device-handover.ts`
  takes it (once, only under that user agent) before the page registers as
  anything, so the product runs as "SPAWN D on Mac" — the device that
  possessed the computer — and never as a second device of its own.

- The fleet is "Hosts" — the page, the sidebar strip, the code that draws
  them (`components/hosts/`, `lib/fleet.ts`). "Legion" was its old name and
  survives only where something outside the frontend still uses it: the
  `/legion` redirect, the server's `legion_days` table, and the
  `spawn.sidebar.legionOpen` storage key. `scripts/check-product-vocabulary.sh`
  enforces this across `src/` here and in `mobile/`.
- Polling idles when nothing is pending. A `refetchInterval` under ten seconds
  is for a state a person is waiting on right now — a live ceremony, a blocked
  session — and gives way to the idle cadence the moment that state clears
  (`lib/approve-ceremony.ts`, `components/access/session-approval-gate.tsx`).
  Every signed-in tab runs these hooks for as long as it is open; at an
  always-fast cadence they were most of the server's request volume
  (2026-09-22). Prefer a `refetchInterval` function or a ref read at
  schedule time over remounting the query.
- A host path never goes into a URL — not a `?path=`, not a fragment. A URL
  reaches the server's request logs, every prefetch and RSC request, the
  browser's history and the next site's Referer, and a host path is protected
  content (`docs/TRUST.md`). To open a host's Files at a folder, call
  `useOpenHostFolder()` (`components/files/`), which hands the folder over in
  memory; the Files page keeps the folder on screen in the tab's
  `history.state` (`lib/files/folder-handoff.ts`). An inbound `?path=` (a
  phone's universal link) is still read once and dropped from the address.
- Chat names (`lib/chat-titles.ts`) — a Claude Code window's `/rename` name,
  else its written title — are read from the conversation file on the host
  (`agent.transcripts`, then `fs.read.range` of its last 512 KiB and then
  only what was appended) and never go to the server: never into a session's
  `name`, a tab name, a layout or any request. They live in this browser's
  storage under the signed-in account (`spawn.chatTitles.v1:<user id>`), set
  from `useAuth`; `logout()`, a 401 from `/api/me` and another tab removing
  them (the `storage` event) clear them and start a new generation, so an
  answer asked for before is dropped. `hooks/useChatTitles.ts`, mounted by
  the app shell, refreshes them while the page is shown, writing once per
  round; no window is looked at more often than every 15 seconds, a failing
  host backs off (doubling, up to five minutes) and a daemon without the
  operations is not asked again on that connection. Titles order: own name,
  chat name, then the old fallback; an unnamed "Tab N" shows its first
  window's title (`tabDisplayName`, display only). Rename fields start with
  the stored name (`windowRenameDraft`, `tabRenameDraft`: empty for a
  "<host> - <folder>" window name or a "Tab N" tab) with the displayed title
  as the placeholder, so a chat name is saved only if typed. The phone keeps
  the same rules (`mobile/CLAUDE.md`).
- Device transport: `DaemonConnectionsProvider` owns one signed host connection
  per registered device and host. Identity replacement retires its connections.
  `lib/daemon-connection.ts` shares it across tabs with
  Web Locks and BroadcastChannel; terminal hooks and host/file consumers own
  channels only. Never create a peer or signaling websocket in a terminal.
  A host tool's next channel (`HostControlClient` on a shared connection)
  after a failed or lost one opens only from its wait, 0.5 s doubling to 30 s
  (2 s doubling for one refused twice), never on a snapshot notice; only a
  connection generation it has not tried opens one at once.
  The owner treats a peer as ready only while a child channel can open on it:
  `lib/channel-watch.ts` probes a peer whose daemon-first channels go
  unanswered and has `HostControlClient.rebuildPeer` replace it, and replaces
  one on which the browser cannot create a channel while it is ready at once,
  without a probe (#184). A link that an
  owner of any page-code age keeps announcing without it ever becoming usable
  gets a fresh attempt from a visible tab (`stuck` in `lib/daemon-connection.ts`):
  a waiting tab takes the lock, the owner replaces its own connection. Only on
  the server's recent word that the host is online. A snapshot whose owner's
  name does not end in its term comes from
  a deposed tab on page code from before #101 and is never followed.
  Those rebuilds and take-overs count in one row in local storage
  (`spawn.daemon.takeover:<key>`, `<count>:<when>`, the format older page code
  shares), which a new owner, root or watch inherits. A rebuild is due
  `stuckBound(count - 1)` after the row's last action (at once, then 30 s
  doubling to 10 minutes); a take-over as `stuck` says. Retry and host
  approval changes are not counted and never wait. The tab that wrote the row
  keeps its own copy (`ownRow`, 20 minutes), because older page code deletes
  the stored row whenever its link becomes ready. The row ends only after five
  minutes of a ready connection on which a daemon-first channel was answered
  since its last action, with no suspicion since; becoming ready does not end
  it. At three
  in a row with nothing answered since the last, the snapshot carries
  `cannotOpen` (on a ready link only after trouble since it came up) and the
  terminal overlay and host status show `CANNOT_OPEN_MESSAGE` with Retry
  until a channel is answered or the row is twenty minutes old. A tab that
  loses the lead forgets its own copy of the row. The owner
  also retires a working peer before it is old (`RETIRE_*`: 4,000 channels
  created or 20 hours ready, at 30 quiet seconds; anyway at 6,000 or 24
  hours), outside the row and never while the row has a failure in it.
  The owner's signalling socket (`/ws/host`, in `lib/hostControl.ts`) waits
  longer after each failed attempt, up to 30 seconds, and starts the wait
  over only once the connection has worked: the daemon's hello, a resume the
  server confirmed, or a peer that has said hello connecting again after an
  ICE restart. A peer merely connecting is not enough, and being accepted
  proves nothing —
  the server sends `rtc.config` at once, daemon or no daemon — and neither
  does a ping or an error frame (#176). Retry, a pin change and a wake still
  try at once, without starting the wait over. A 4010 close reopens at once,
  but not twice in a row without a working connection in between.
  The `rtc.status` codes it acts on are `RTC_STATUS_CODES_ACTED_ON` (the
  whole list lives in `daemon/src`, mirrored in `server/spawn_server/ws/`):
  `capacity` shows `HOST_FULL_MESSAGE` and retries on the backoff, never as a
  refused offer, take-over or rebuild, until another answer, a hello or a
  socket that closes or fails; `host_offline` is `unavailable`; any other
  code, or none, behaves as a status without one always did.
  An owner that gives up a peer before its offer goes out says why on that
  socket, once per peer: `{"type": "rtc.abandon", "reason": …, "stage": …}`,
  the reason from `RTC_ABANDON_REASONS`, the stage that peer had reached from
  `RTC_ABANDON_STAGES`, and nothing else (#182). The server's lists in
  `ws/host.py` must match them; `lib/hostControl.test.ts` compares the two.
  The account's endorsements an offer carries come from
  `lib/carried-endorsements.ts`, whose fetch React Query never pauses or
  retries, and which fails a request still unanswered after 10 seconds: with
  the app's `retry: 1`, a failure in a hidden tab waited for the tab to be
  shown, and every host's next attempt waited on it; a request that never
  answered held them the same way (#182). Any `fetchQuery` a connection waits
  on needs the same care.
  Read `docs/DEVICE_CONNECTIONS.md` before changing attachment or control rules.
- A terminal whose host answers `session_not_running` while the server's row
  says `running` shows "This session is no longer running on <host>". The
  pane and the session page restart it by themselves, through the menu's
  Restart, once, when the host refused the very run the row names (the
  terminal reports which, `notRunningRun`), the host is online and its
  `reliable_exit_reports_since` is at or before the session's `started_at`,
  the run is at least 15 seconds old (a run lost younger than that shows the
  notice and is never restarted by itself; there is no timer), the terminal
  is on screen in the tab in front, this browser has not done so
  for the session in ten minutes (`spawn.lostSessionRestarts` in local
  storage, and in the page's memory when storage is refused, kept a day), and
  the row fetched again still says `running` with the same start time. The
  restart names that run (`expected_started_at`); the server's 409
  `restart_conflict` means another device got there first. Any failure of an
  automatic restart shows nothing. It leaves keyboard focus where it is, and so does typing an
  agent's resume it queued (`launchTakesFocus`). The rule is one pure
  function, `lib/lost-session-restart.ts`, with its switch
  `LOST_SESSION_RESTARTS`; `hooks/useLostSessionRestart.ts` only acts on it.
  The phone has the same rule and numbers. Otherwise the notice and Restart
  show as before.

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
npm run lint && npx tsc --noEmit
npx bun test src              # unit tests run under bun, not jest
npm run test:e2e              # Playwright, when the change warrants it
```

An end-to-end test that starts another Next server gives it its own disposable
`SPAWN_NEXT_DIST_DIR`. Sharing `.next` overwrites the running suite's build.
Use `SPAWN_NEXT_TSCONFIG_PATH` with a disposable config copy as well, so Next's
generated type paths never rewrite the tracked `tsconfig.json`.

## Keeping this file true

Agents and people plan work from this file, so a stale version misroutes every
change that follows it. A commit that adds, renames, or moves a directory
under `src/`, changes a convention, or changes a command above updates this
file in the same commit. `scripts/check-claude-md.sh` (run by
`scripts/test-all.sh`) fails when a tracked directory here is not named in
this file.
