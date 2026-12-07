# Interaction surface matrix

This is the current implementation-backed contract between `web/`, `server/`,
and `daemon/`. `proto/README.md` remains the exhaustive wire reference.

## Product objects

| Object | Meaning | Database / REST / web |
| --- | --- | --- |
| Session | one login-shell PTY on a host | `sessions` / `/api/sessions` / `/sessions/[id]` or a workspace tile |
| Agent | launchable CLI definition used as a shortcut inside a session; not a process | `agents` / `/api/agents` / Settings → Agents |
| Workspace | named packed grid of session tiles | `workspaces` / `/api/workspaces` / `/w/[id]` |
| Host | paired machine running `spawnd` | `hosts` / `/api/hosts` / `/hosts` and `/hosts/[id]` |
| Skill | managed content materialized for an allowed session | `skills` / `/api/skills` / Settings → Skills |

## HTTP and direct-channel capabilities

| Capability | Web surface | HTTP surface | Web helper | Daemon/direct surface |
| --- | --- | --- | --- | --- |
| Onboarding configuration | `/onboarding`, auth pages | `GET /api/auth/config` → `{providers, email_verification_required, invite_only}` | `auth.config` | none |
| Account lifecycle | auth pages, Settings → Account | `/api/auth/signup`, `/api/auth/login`, `/api/auth/logout`, `/api/me`, `/api/account/delete`, recovery and verification routes under `/api/auth` | `auth.*`, `account.remove` | none |
| Pair a host | onboarding, `/device`, `/hosts` → Possess a host | `/api/auth/device/{start,possession,poll,pending,approve}` | `auth.pendingDevice`, `auth.approveDevice` | device-code login and possession proof |
| List/get/rename/delete hosts | sidebar Hosts strip, `/hosts`, `/hosts/[id]` | `GET /api/hosts`, `GET/PATCH/DELETE /api/hosts/{id}` | `hosts.list/get/rename/remove` | registration and presence over daemon WS |
| Check/install configured agents on a host | `/hosts/[id]`, Settings → Agents, session shortcut bar | `GET /api/hosts/{id}/agents`; `POST /api/hosts/{id}/agents/{agent_id}/install`; `PATCH /api/hosts/{id}/agents/{agent_id}/policy` | `hosts.agents/installAgent/updateAgentPolicy` | `host.agents.check` / `check_result`; `host.agents.install` / `install_result` |
| Recent session directories | none — the folder browser answers "where" now; the route and its client helper remain | `GET /api/hosts/{id}/recent-dirs` → `{dirs:[{path,last_used_at}]}` (newest first, max 8) | `hosts.recentDirs` | none |
| Host files | folder picker, file explorer | none; only signaling is server-mediated | `HostControlClient` | capability-rooted `spawn.host.ctl` `fs.*` requests and bounded streams |
| Host file previews | file explorer hover card and viewer dialog | none; never server-visible | `HostControlClient.readRange/previewImage` | `fs.read.range` bounded slice; `fs.preview` host-rendered PNG (macOS only, advertised per host) |
| Reveal / open a host file on its desktop | file row menu, viewer toolbar | none | `HostControlClient.reveal/openDefault` | `desktop.reveal` / `desktop.open`; path-only payload, allowlisted and rate-limited on the host (macOS only, advertised per host) |
| Agent transcript | pane/full-session **Transcript** action (mobile: terminal menu and pane sheet); list, view, download; Restart, to learn whether a Claude Code conversation has a record yet | none; never server-visible | `HostControlClient.agentTranscripts`, then `readFile`/`saveFileToBrowser` | `agent.transcripts` locates the harness's own files for the window's `agent_session_id`/`cwd` (Claude Code `.jsonl`, Codex rollout, aider history); each is read with `fs.read` (advertised per daemon; older daemons answer `unsupported_operation`) |
| Live conversation | Restart (pane, full session, mobile terminal menu and pane sheet) | none; never server-visible, except that a changed Claude Code id the host named is written back with `PATCH /api/sessions/{id}` `agent_session_id` (a Codex id never is) | `HostControlClient.inspectConversation` (web), `HostTransport.inspectConversation` (mobile) | `conv.inspect {session_id}` → `{agent, conversation_id, state, cli_version, live_elsewhere, fresh, shared_server, source}`, read from the window's own process tree, Claude Code's `sessions/<pid>.json` registry, and the threads a Codex process holds open (its `thread-writer-locks/<id>.lock` files and rollouts: the primary thread written last, a subagent's told apart by its rollout's first line; one with nothing written yet answers `fresh` and no id); executes nothing. A Codex on its shared background server (`codex app-server`, which Codex 0.167.2 starts by default, `daemon_auto_start`) keeps its threads in that server's own process, outside the window: it is answered with no id and `shared_server: true` (its Codex holds no thread file and no Codex state database `state_<n>.sqlite`, while the server's record `<CODEX_HOME>/app-server-daemon/daemon.pid` names a live Codex), nothing is noted, and Restart opens Codex's own picker (`codex resume`); only a Codex run without that server (`--no-daemon`) is named. The host keeps the Codex thread it last saw each window in, or that the window was last on a fresh one (`<config>/conversations/<session id>.json` in spawnd's own folder, noted from every answer and from a look every 5 s at windows whose foreground may be Codex — `codex`, `codex-<release target>` such as `codex-aarch64-apple-darwin`, or `node` — the process table read once per look), and answers from it, `source: "remembered"` (a fresh one as `fresh` with no id), when no agent runs in the window or the window does not run there. A change made less than 5 s before Codex goes — a `/new`, a `/resume`, the first message in a new thread — can be missed, and the restart then goes back to what the host saw last: the thread before it, or plain `codex` where that was a fresh thread (a `/new` whose first message was missed). A fresh answer never replaces a noted thread of the same id: Codex closes a thread's rollout before its lock, so a thread being let go looks fresh for a moment. A window's note is deleted on every `session.kill` (the window deleted, archived, or moved to another host), archiving included, so a Codex window restored from an archived workspace restarts into Codex's own picker (`codex resume`). Advertised as the family capability `conv.v1`, on pair-admitted channels only (a legacy host channel answers `pair_required`); Linux and macOS daemons |
| List/create/get/rename/delete sessions | sidebar, workspace grid, `/sessions/[id]` | `GET/POST /api/sessions`, `GET/PATCH/DELETE /api/sessions/{id}`; list accepts only optional `host_id` | `sessions.*` | `session.create`, `session.kill`; terminal over direct channels |
| Restart a session | sidebar, pane/full-session actions, the agent's own "Update installed · Restart to update" notice, and by itself for a window whose host has lost the session (web and phone, `lost-session-restart.ts`; it always names the run, and shows nothing when it fails, a 409 `restart_conflict` included) | `POST /api/sessions/{id}/restart` `{expected_started_at?}`; `404` not yours, `409 host daemon is offline`, `409 restart_conflict` when `expected_started_at` (the `started_at` the client saw, sent back as served) is not the row's start instant, compared as instants with a zone-less time read as UTC and repeated in the write, so of two requests naming one run one passes; without it any run is restarted | `sessions.restart`; for an agent window the client queues the agent's resume command (`claude --resume <agent_session_id>`, or `--continue` when none was recorded; for Codex, `codex resume` alone, Codex's own picker; each Codex command with `--no-daemon` where the new shell's host says, just before it is typed, that its Codex takes it — "Start Codex in its own window"; for Antigravity CLI, always `agy --continue`, the folder's newest conversation: no host names one for it yet, and its recorded id is never used) and types it the moment the fresh shell's transport opens. Where the host advertises `conv.v1` the id comes from `conv.inspect` first — the conversation the window is actually in after `/clear`, `/branch`, `/resume` or agent view, and for Codex `codex resume <id>` of the thread it is in, or, once Codex has gone, of the one the host last saw it in. A Codex thread the host calls `fresh` (nothing written yet: just launched, or just after `/new`) relaunches as plain `codex`. When the host answers for the window's agent but names no conversation, the recorded id is not used in its place (`--continue`; Codex's picker); a recorded Codex id is never used. A Codex restart never types `resume --last`: that is the folder's last-written thread from any window, and with Codex's shared background server it attaches the window to a thread another window is live in. A conversation also held outside the window does not stop a restart: resuming a running background session attaches to it. Where the host also advertises `agent.transcripts`, a Claude Code id is first looked up there, on the same channel and within the same wait: one with no transcript yet (a window that has not had a message, or one just moved to this host) relaunches as `claude --session-id <id>`, a fresh conversation under the window's id; a host that cannot say keeps `--resume`. An id reaches a command line only as a canonical UUID, lower-cased: the server's record is not trusted with what a device types, so a recorded Claude Code id that is anything else is neither resumed nor `--continue`d — the agent starts as `claude --session-id <new UUID>`, which is written back — and a host answer or transcript naming a non-UUID id names none | `session.restart` ends the worker (the process tree goes with its PTY) and starts a login shell in the stored `cwd`; the resume command is client-typed input like any launch |
| Move a window to another host | pane where chip → **Where this runs** (phone: pane sheet → Move to another host…), then a confirmation that says the agent starts a new conversation | `POST /api/sessions/{id}/move` `{host_id, cwd, expected_host_id, agent_id?, agent_session_id?}`; `404` not yours, `400 same_host`, `409 target_offline`, `409 move_conflict` | `sessions.move` / `moveSession`; the same row, so tile, name, skills, mutes and alert settings stay; terminals are keyed by the incarnation `${id}@${host_id}`, and only the moving device takes the display and types the agent's launch (fresh `--session-id`, with `agent_id` so a hand-started agent is recorded); a launch queued for the old incarnation is dropped | rebinds the row, then best-effort `session.kill` to the old host (its late frames fail the `host_id` fence; an old host that is offline is told to stop the worker when it registers again) and `session.restart` to the new one; nothing of the conversation travels |
| Session skill access | Settings → Skills and session access consumers | `GET/PATCH /api/sessions/{id}/access` | `sessionAccess.get/update` | skills are included in `session.create` / `session.restart` and materialized per session |
| List/create/get/update/delete workspaces | sidebar and `/w/[id]` | `GET/POST /api/workspaces`, `GET/PATCH/DELETE /api/workspaces/{id}` | `workspaces.*` | deleting a workspace best-effort kills every session referenced by its tiles |
| Archive / restore a workspace | sidebar Archived drawer, `/w/[id]` | `POST /api/workspaces/{id}/{archive,unarchive}` | `workspaces.archive/unarchive` | archiving stops every session and keeps the rows, layout and sidebar slot; restoring restarts the same sessions in place |
| Manage agent definitions | Settings → Agents, shortcut bar | `GET/POST /api/agents`, `PATCH/DELETE /api/agents/{id}` | `agents.*` | definitions are typed into the shell; built-ins are immutable through write routes |
| Start Codex in its own window | every queued launch that types a Codex definition whose command is `codex` and whose environment sets no `PATH`: "+" menu launches, templates, duplicated workspaces, Restart and move (a Codex picked from a window's own agent menu is typed plain) | none | each queues both forms (`queuedLaunch`); the view that types it asks `HostControlClient.codexNoDaemon` (web `usePendingLaunchDrain`) or `HostTransport.codexNoDaemon` (mobile `observePendingLaunchDelivery`) before claiming the launch, waiting at most 1.5 s (web `deliverQueuedLaunch`) | `conv.launch {session_id}` → `{codex_no_daemon: true \| false \| null}`: the daemon runs `codex --no-daemon --version` with the environment it started that window's shell with, in its folder (`docs/DAEMON_COMMAND_AUTHORITY.md`). Only `true` types `codex --no-daemon …` (and `codex --no-daemon resume <id>`); `false`, `null` (a window it did not start, no `codex`, a timeout, a busy daemon), a late answer, an older daemon, a host without `conv.v1` and a host not reachable all type plain `codex`. An alias or shell hook the daemon cannot see can still make that `true` wrong: Codex's refusal as a whole line from column 0 within 10 s (`error: unexpected argument '--no-daemon' found`, wrapped rows joined; the `codex_no_daemon_refused` notice) types the plain command once, only while the view still holds the display on that host, the reported foreground is a shell, and `conv.inspect` finds no agent running there (web `retypeAfterRefusal`, mobile `observePendingLaunchDelivery`). The flag keeps the window's threads in its own process, where `conv.inspect` can name them, instead of Codex's shared background server |
| Yolo mode (skip an agent's permission prompts) | Settings → Agents, one switch per agent | `PATCH /api/agents/{id}/preferences` → `{yolo}`; the spelling rides on `AgentOut` as `yolo_args`/`yolo_env` | `agents.setPreferences`, `agentRunCommand` | per user, not per definition (`agent_preferences`), so the switch is live on read-only built-ins; folded into the command the browser types, never a hidden launch flag |
| Manage skills | Settings → Skills | `GET/POST /api/skills`, `PATCH/DELETE /api/skills/{id}` | `skills.*` | materialized into the session environment/config root |
| Browser devices and trust | Settings → Access | `/api/browser-devices/*`, `/api/trust/{bundle,passkeys,endorsements,hosts/.../pins}` | `browserDevices.*`, `trust.*` | signed signaling and daemon-local browser pins |
| Host capacity | sidebar Hosts strip, `/hosts`, profile dialog | on `GET /api/hosts`: static spec (`cpu_cores`, `cpu_physical_cores`, `cpu_model`, `memory_bytes`, `gpu`) plus `cpu_bucket`/`mem_bucket` in `0..=5` and `capacity_at`; buckets are withheld for an offline host | `summarizeFleet`, `useHostCapacity` (every 3 s, only for a host card on screen in a tab in front) | spec on `register`; buckets on `host.heartbeat`; **exact** figures only over `spawn.host.ctl` `host.metrics`, never server-visible. `SPAWND_NO_TELEMETRY=1` disables all three |
| Profile and activity history | account menu → Profile | `GET /api/profile` → identity, `totals`, `agents`, sparse `days`, `hosts`, `history_days`, `today` | `profile.get`, `calendar` | none — read from `legion_days`, an append-only per-owner-per-day counter table written beside the existing lifecycle writes |
| Support log storage | no app surface yet | `POST /api/support-log/uploads/{request_id}`; daemon bearer token, dispatched record bound to that host; 404 while storage is off | none; no download route | local operator request with a recorded reason, then a bounded NDJSON bundle or typed JSON refusal |
| Owner's support log choice and history | app controls pending | `GET /api/support-log` reads the owner's stored choice, hosts and recent collections. `PUT /api/support-log/consent` stores a device-signed choice. Both routes require a ready store and an account session. | none yet | The pump sends the stored choice to capable hosts. |
| Terminal input/output | workspace/session terminal | none | `useSessionSocket`, `LiveTerminalProvider` | ordered reliable `spawn.pty` DataChannel direct to the endpoint |
| Alerts on agent completion | Settings → Notifications, pane menu → Mute alerts | none; delivered over `/ws/alerts` (owner-scoped, subprotocol `spawn.alerts.v1`) | `subscribeToAlerts`, `useSessionAlerts`, `notify-prefs` | transitions are detected beside the lifecycle writes in `ws/daemon.py`; the daemon gains no new frame |
| Replay, resize, display ownership, upload | workspace/session terminal | none | `spawn.ctl` client | ordered reliable locked `spawn.ctl` v1 DataChannel direct to the endpoint |

`POST /api/sessions` accepts `host_id`, `cwd`, optional `name`, optional
`skill_ids`, and optional `workspace_id` plus `tile`. With a workspace and no
explicit tile, the server auto-places it. A workspace's windows may run on
any mix of hosts; creating one never writes a host or folder back onto the
workspace, and an unnamed window stays unnamed (`name` null). The daemon receives no user-supplied
argv, environment, or install command: it resolves and starts the host user's
login shell.

`POST /api/workspaces` accepts an optional name and optional
`first_session:{host_id,cwd,skill_ids}`. The atomic first session occupies the
full 12×12 canvas. Deleting a workspace kills and hard-deletes the sessions in
its tiles before deleting the workspace.

## WebSocket and DataChannel protocols

| Connection | URL / label | Required version | Purpose |
| --- | --- | --- | --- |
| Browser session signaling | `/ws/browser?session_id=<session UUID>` | WS subprotocol `spawn.v3` | RTC signaling and disclosed `session.status` / `session.exit`; no terminal-content fallback |
| Daemon control | `/ws/daemon` | WS subprotocol `spawn.control.v3` | registration, lifecycle, disclosed activity, agent availability, and RTC signaling |
| Browser host signaling | `/ws/host?host_id=<host UUID>` | WS subprotocol `spawn.host.v1` | RTC signaling for the host control channel; a device connection that gives up a peer before its offer sends `{"type": "rtc.abandon", "reason": …, "stage": …}`, the reason and the stage that peer had reached each from a fixed list and nothing else, which the server only logs (#182) |
| Session PTY | DataChannel `spawn.pty` | protocol version 2 | raw PTY bytes on an admitted channel |
| Session control | DataChannel `spawn.ctl` | locked protocol version 1 | replay, viewport/display ownership, and session uploads |
| Host control | DataChannel `spawn.host.ctl` | protocol version 1 | host filesystem and host-scoped protected operations |

On a shared host connection, either half of a refused terminal attachment can
close first. After discovery and admission, a host that finds no worker or
worker files for a window outside a lifecycle change can send one text event
on each channel before closing, with `version: 1`, `kind: "event"`,
`event: "attach_refused"` and `reason: "session_not_running"`. An ordinary
close also occurs before discovery finishes, when admission refuses, when the
filesystem check is uncertain, on timeout, or when the channel closes first.
Older devices ignore PTY text and unknown control events and retry on close.
Both apps keep retrying on close. For a running row, the waiting overlay
explains the last refusal and points to Restart in the window menu. This
exchange neither contacts a worker nor records a session change on the server.

`spawn.host.ctl` advertises what a daemon can do in its `hello`. A new
operation family is one versioned capability for the whole family (`conv.v1`
for every `conv.*` operation), never a name per operation. Families that
carry a device's intent — `conv.*`, then `session.launch.*`,
`agent.accounts.*`, `screen.*`, `box.*` — are answered only on channels
admitted through an authenticated device pair; a legacy protocol-1 host
channel neither advertises them nor answers them (`pair_required`).

The daemon control frames implemented in `daemon/src/proto.rs` are:

| Direction | Frames |
| --- | --- |
| daemon → server | `register` (`existing_sessions`, optional `spec`, `supports_support_log:true`, `reliable_exit_reports:true`), `host.heartbeat` (optional `cpu_bucket`/`mem_bucket`), `host.pong`, `session.started`, `session.exit` (`late: true` when sent after a later registration, applied only to a row still `running`; a daemon sends no exit twice to a server whose `registered` lacks `late_exit_reports`), `session.activity`, `session.input_activity`, `session.foreground`, `host.agents.check_result`, `host.agents.install_result`, `rtc.answer`, `rtc.candidate`, `rtc.status`, `error` |
| server → daemon | `registered` (ordinary trust data, `late_exit_reports:true`), `host.support_log_consent`, `support_log.collect`, `host.browser_pins`, `host.heartbeat`, `host.ping`, `host.agents.check`, `host.agents.install`, `session.create`, `session.restart`, `session.kill`, `rtc.offer`, `rtc.candidate`, `rtc.close` |

Every `rtc.status` the daemon sends with `failed` or `unavailable` carries a
`code`, one word from a fixed list (`RTC_STATUS_CODES` in `daemon/src/rtc.rs`:
`not_approved`, `capacity`, `never_connected`, `disconnected`, `ice_failed`,
`acceptor_ended`, `streams_failed`, `pending_full`, `superseded`,
`session_ended`, `daemon_stopping`, `bad_offer`, `other`), and no other status
does. The status and its `message` keep their meaning; the code says why.
`not_approved` is a verdict on the offering device (unsigned where signatures
are required, or admitted by no pin and no chain), never a fault of the host's
own, which is `other`. A daemon cannot tell a signed envelope it does not
understand from one that fails verification, so a client must not treat
`not_approved` as final for an envelope format or protocol version the daemon
has not advertised support for; gate such versions on a capability first, as
`supports_device_connections` gates protocol 2. `session_ended` means the session backend the peer
served, or would have, is gone — ended, restarted or replaced — not that the
session no longer exists. The server relays a code to the device only when it
is on its own copy of the list (`DAEMON_RTC_STATUS_CODES` in
`ws/host_signal.py`), and its own answers to an offer carry `host_offline`
(no daemon holds the host) or `capacity` (a binding cap reached). A peer that
does not know the field ignores it.

A daemon declaring `reliable_exit_reports: true` delivers every session exit
it sees whatever control connection the session started on, sending one again
marked `late` when no heartbeat answer confirmed it (applied only to a row
still `running`). `GET /api/hosts` carries `reliable_exit_reports_since`, the
first registration that declared it without a break since, null for an older
daemon. A session started since then that the server lists as running while
its host answers `session_not_running` was most likely lost. It was in fact
ended when the daemon restarted (a self-update, a crash, a service restart)
while holding a report the server had not yet been shown to have handled; when
the daemon was not running for more than the worker's 60-second linger as the
session ended; when the exit could not be read at adoption; when the report
went out on a connection that ended before confirming it and the next server
did not take late reports (a rollback); when the daemon's credentials changed
to another host or server address while it held the report; or when the
256-report or 24-hour
bound dropped the report (both times count only while the machine is awake, on
Linux and macOS). Acting on it can therefore, rarely, bring back a shell
someone ended. Web and phone do not read it yet.

With storage ready, the pump alone sends support frames to hosts declaring
`supports_support_log: true`. After ordinary `registered`, it sends the
account's current signed statement or null in `host.support_log_consent`,
normally within about ten seconds of a change. Only a current on sent to
that connection permits dispatch. The daemon accepts separate delivery. The
wire document describes delivery inside `registered` and should be aligned
when the daemon next changes. A collect can race the ordinary signer-removal
push. The daemon checks trust at request start and one bundle can be in flight.
The upload route checks sharing at arrival. Account deletion commits before
removing bundles, with the orphan sweep handling leftovers.
Only the local operator command can request collection. Sharing stays off
until an app can sign the owner's statement.
`support_log.collect` carries a UUID `request_id` and integer `since_seconds`, clamped to 60–259200. Responses
use a bounded HTTPS POST to the configured origin and path prefix, with bearer
daemon token, locally proven account/device consent and current actor generation.
The process-wide admission bucket survives reconnects; excess frames have no
POST/receipt. Only 2xx succeeds. The full frames, headers, refusal enum and limits
are in [`SUPPORT_LOG_CONSENT_V1.md`](../proto/SUPPORT_LOG_CONSENT_V1.md).

One optional sequential actor owns sharing across control reconnects. Its queue
exists immediately; startup opens no support storage. Dispatch for trust/consent
clones the parsed support payload, advances one generation with a compare-exchange
loop, clears the request-started bit, tries the bounded queue and notifies the
actor. It does no support filesystem or cryptographic work. Queue operations may
allocate and payload destruction may occur. Actual trust changes, failed or
timed-out credential observations, consent, teardown and shutdown advance the
generation; unchanged observations deliver nothing.

The actor takes one input at a time, in arrival order, and finishes it before
taking another. A combined trust/consent update stays one input. Received trust
and revocations are retained before writes. Collection runs inside that same
loop: one preparation job (statement existence, authorization, durable reservation,
snapshot and encoding), one final disk authorization job, atomic start claim,
request selected against generation change, then one final receipt job. During
collection, delivery still advances the generation immediately, while queued
updates wait for collection to finish. Every filesystem job is awaited to
completion or its deadline; healthy work is never abandoned. Lock waits are
bounded at about two seconds. No job queues behind unfinished work. The dedicated
thread is not joined at daemon shutdown. The collector's custom HTTP resolver
runs OS lookup as one job on that same thread, under the collection deadline;
no lookup uses Tokio's blocking pool. An unfinished lookup prevents any later
job, enters terminal denial, and cannot hold runtime shutdown. This client
ignores environment proxies; ordinary daemon HTTP clients are unchanged.

Collection admission is charged at delivery, before enqueueing (one per minute,
burst three). A busy gate or full queue drops/counts a collection and never
triggers overflow denial. At dequeue, an expired usable deadline or stale
generation is dropped/counts without a storage job or POST. Before any other
collection work, absence of the instance's consent file drops/counts the frame:
no write, receipt, DNS lookup, connection or POST. Counts stay in memory for the
current UTC day; a running daemon exposes them through its normal heartbeat and
`spawnd status`. A stopped daemon shows no count.

Any update failure enters terminal `Denied(reason)` for the rest of this process:
storage I/O failure, lock wait expiry, storage job deadline, stopped/panicked
storage worker, the consent write budget, the 256-key support revocation floor,
consent/trust delivery queue overflow or gate contention, invalid support update, or
generation exhaustion (a terminal atomic word prevents any start claim). Collection storage-job deadlines, worker death and receipt
write failures also deny. Later inputs are drained and ignored, and stored consent
is removed once, best-effort; a dead or unfinished worker can prevent that removal.
No collection is admitted in `Denied`. Status gives the reason in plain words and
says restarting SPAWN D on that machine clears the process denial. The normal
heartbeat can be up to 30 seconds old, and storage failure can prevent reporting.

An account whose server delivers more than 256 removed devices cannot share from
that host. Restart does not cure it while that history is redelivered. Connection
revocations remain uncapped, as on master. More than 30 sharing changes in ten
minutes pauses sharing on that host until restart; ordinary toggles across devices
can reach this budget. Unchanged effective state skips writes, including a
comparison of the carried approvals: a refreshed approval path is persisted.

Successful persistence survives restart; terminal process denial and the admission
bucket do not. Removing the statement also removes its timestamp/revocation floor;
failed removal can leave an old on. An honest server must redeliver current consent
after registration and before collection. A dishonest server can withhold withdrawal or
replay an old valid on after state loss. There is no host acknowledgement that it
applied a turn-off; apps must not claim one. Capability, silence and collection
receipts do not provide that confirmation.

Request start means the single atomic compare-exchange from
`(collection generation, not started)` to `(collection generation, started)`,
after the final disk authorization job returns and immediately before `send()`
is created and polled. Generation and started bit occupy one atomic word.
Delivery before this transition makes the claim fail: no request is created,
and the receipt is `cancelled`. Delivery after it abandons the request best-effort.

A collection may begin sending only when this process's final disk read finds a
valid, enabled statement, not switched off, with its signer still admitted for
the locally proven account. An input received before request start prevents it.
After request start, cancellation is best effort: one bundle, at most 900 KiB,
may still arrive within the 15-second request timeout. Another process's change
is seen at the next authorization read. A `cancelled` receipt does not prove
that nothing arrived.

As implemented:

- RTC frames route a session by `scope_type:"session"` plus `scope_id`; there
  is no redundant process-record ID in the v3 signaling frame.
- `host.agents.check_result` returns its list under `agents`.
- Agent availability targets use `agent_id`, `agent_name`, `agent_kind`, and a
  server-derived first command word because those IDs describe CLI
  definitions, not sessions.
- The private worker wire remains protocol version 5. Its `Hello` serializes
  `session_id` and accepts the pre-overhaul key as a serde alias so the new
  daemon can adopt already-running workers.
- The `spawn.ctl` v1 field `agent_generation` and its related error codes are
  frozen compatibility vocabulary inside that locked DataChannel protocol.
  They name the session worker generation in current code.

`session.foreground` contains only the foreground executable basename: at
most 64 characters, no arguments, paths, titles, or output. It is emitted on
change at no more than once per second and stored as
`sessions.foreground_command` for pane/sidebar labeling and for whether the
pane header's agent switcher can switch.

## Workspace layout v2

```json
{
  "version": 2,
  "tiles": [
    {"session_id": "uuid", "x": 0, "y": 0, "w": 6, "h": 12}
  ]
}
```

The canvas is 12 columns × 12 rows. Geometry is integer-only; tiles remain in
bounds, have `w >= 3` and `h >= 3`, do not overlap, and use unique owned
session IDs. A workspace has at most eight tiles. On layout writes, the server
prunes missing, unowned, and duplicate session references before validating
the remaining geometry. Auto-placement returns HTTP 409 `workspace_full` when it cannot
legally add another tile.

The canonical algebra is implemented in `server/spawn_server/grid.py` and
`web/src/lib/grid.ts`; both consume `proto/layout-v3-fixtures.json`. Reading
order is `(y, x)` and drives the mobile stack and keyboard focus order.

## Web routes

| Route | Current content |
| --- | --- |
| `/` | signed-out marketing page; signed-in onboarding/workspace redirect and first-workspace creation |
| `/onboarding` | derived account → email verification (when enforced) → host → done flow |
| `/w/[id]` | main workspace grid |
| `/sessions/[id]` | full-page single session |
| `/login`, `/signup`, `/forgot-password`, `/reset-password`, `/verify-email` | account flows |
| `/device` | daemon device-code approval |
| `/hosts` | every host, its capacity, and what is running on it; exact figures over the host control channel for the cards on screen |
| `/hosts/[id]`, `/hosts/[id]/files` | host detail and full host file explorer; the folder on screen is never in the URL (kept in the tab's `history.state`; an inbound `?path=` is read once and dropped) |
| `/legion` | redirect to `/hosts` (the page's name before the rename) |
| `/download`, `/security` | public product/support pages |
| `/admin` | administrator-only accounts, invites, and email operations |

Account, appearance, notifications, agents, skills, workspace templates, and
access (browser devices and device trust) are tabs in the settings dialog
opened from the app shell; they are not standalone app routes. Hosts are not a
setting: they have the `/hosts` page. The profile is likewise a dialog rather
than a route, opened from the account menu in the sidebar footer, so it
overlays a workspace of live panes without detaching any of them.

Capacity resolution is deliberate and is documented in docs/TRUST.md: the
server holds a five-level bucket refreshed per heartbeat, the browser gets
exact figures directly from the daemon, and a host can decline both with
`SPAWND_NO_TELEMETRY=1` — which also removes `host.metrics` from the channel's
advertised capabilities, so an opted-out host is indistinguishable from an old
one.

The proposed endpoint-local protected-data design remains review-pending and
unimplemented; its pre-overhaul object model is retained in
`DURABLE_SENSITIVE_DATA.md` and requires redesign before runtime work.
