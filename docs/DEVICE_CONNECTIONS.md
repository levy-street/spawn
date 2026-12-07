# Shared device connections

SPAWN D opens one authenticated WebRTC connection per device and daemon while
its signed-in app is open. All terminal views and host operations reuse it.
The server still owns session creation, session metadata, and workspace layout;
this change does not move those authorities to the daemon.

## Wire and authorization

The existing `spawn.host.v1` signaling websocket accepts `rtc_version=2`.
Its signed transcript uses host scope, protocol `spawn.host.ctl`, and protocol
version 2. Both endpoints verify the expected identity and signed RTC session;
the outer binding nonce/generation are checked separately as routing and
lifecycle fields. Unsigned v2 offers and answers fail closed.
The daemon advertises `supports_device_connections` at registration and
`session.transport.v1` in its host hello. New clients show an update message
when the server or daemon lacks support; existing host-v1 and session-v2
clients remain compatible with the new server and daemon.

The root channel is `spawn.host.ctl`. Each host-operation consumer opens
`spawn.host.ctl/<consumer UUID>`. Each terminal attachment opens two reliable,
ordered channels:

- `spawn.pty/<session UUID>/<view UUID>/<attachment UUID>`
- `spawn.ctl/<session UUID>/<view UUID>/<attachment UUID>`

UUIDs use canonical lowercase spelling. The daemon resolves the session in its
local registry, binds the attachment to that worker generation, and applies the
existing replay, upload-capability, control, and readiness protocols. A session
channel never gets a separate signaling route or admission-budget charge.
A successor connection from the same authenticated device retires the previous
one; different devices are independent. Parent retirement or trust invalidation
fences child effects before closing their channels. A failed or closed attachment
cannot close its siblings' peer.

## Ownership and recovery

The browser app provider owns host connections across route changes. Web Locks
elect one owner across same-origin tabs, and BroadcastChannel carries bounded
channel traffic to it. Monotonic owner terms fence handovers, and child epochs
reject delayed opens after readiness loss on the same peer. Closing or
freezing the owner releases its lock; another tab connects and its views fetch
a fresh history seed, merging live output at its PTY offset. An owner that
stops announcing without releasing its lock (a hung tab, or one frozen without
its freeze event) loses it: a visible tab that hears nothing for ten seconds
steals the lock, and the silent owner stands down and follows when it resumes.
A tab whose own timers were suspended does not count that gap as the owner's
silence. The owner closes the channels of a tab it has not heard from for
twelve seconds; a waiting tab renews that lease whenever it hears the owner
announce, at most every four seconds, and again when it is shown, so a
background tab whose own timers run once a minute keeps its terminals open
rather than reopening them, two channels each, over and over; a tab that is
really gone still loses them twelve seconds after its last word. A connection
that retires itself is rebuilt by the provider rather than left closed until
a reload.

An owner can also keep announcing while it holds nothing usable — page code
from before a fix, or a client that lost track of its own peer — and every
other tab used to wait behind it for as long as it stayed open (one did for
four days). A link is stuck when its owner has spent thirty seconds trying
(connecting, or signalling with no working peer) with nothing to show for it:
no refusal or error, and no offer answered `failed` in the last fifteen
seconds, which is how a host that has not approved this device answers every
one (an owner on page code from before this rule does not report that, so its
refused link counts as trying). The host list this tab polls must also have
said since then, within the last 75 seconds, that the host is online. Only a
visible tab judges: hidden tabs do not poll the host list, and the tab a
person is looking at is the one worth the next attempt. A waiting tab that
sees a stuck link takes the lock, as from a silent owner, whatever page code
the owner runs. An owner that sees its own keeps the lock and replaces its
connection, under the same term with the epoch moved on; giving the lock up
would hand it to the tab that has waited longest, as likely as not a hidden
one on older page code. A take-over counts in the browser's one row of
replacements (below). It waits until the link has been stuck, and the row's
last action is as old, for thirty seconds when the row is empty, and twice
that for each replacement already in it: a minute after one, then two, four
and eight minutes, to at most ten. Every
tab reads the row from local storage and writes a take-over under a lock of
its own, so one tab acts per wait. Where local storage cannot
be used, the term and the row stay with the tab, and each tab backs off on its
own. A host the server calls offline, a network down for everyone (the host
list stops refreshing) and a machine that slept (the sleep is not counted)
cause no take-over, and a ready owner is never taken over. Each take-over logs
one line naming the host and the wait. A tab that fails while it holds the
lock, other than by losing it, asks for it again on its next heartbeat.

A deposed owner stands down when its lock request rejects or when it hears
the newer term, and follows. Page code from before #101 does neither: it
copies the newer term it hears and goes on announcing its own old name under
it, answering every new tab's hello, and it keeps its own peer — the daemon
keeps only a device's newest offer, so that tab's next offer displaces the new
owner's peer until it closes. Every owner since the first shared connection
names itself `<tab>:<term>` and announces under that term while it leads, so
a snapshot whose owner's name does not end in its term is no owner's: no tab
follows it, including one that has followed no one yet.

A connection is ready only while a child channel can open on it. A peer can
stay connected, its root channel answering, while no new channel opens: a
daemon built before #122 lost its channel acceptor to one reset stream and
never noticed (#120). Whoever holds the physical peer — the browser's owner
tab (`web/src/lib/channel-watch.ts`), the phone's host worker
(`mobile/src/terminal/worker/worker-channel-watch.js`) — watches the channels
the daemon speaks on first, a terminal's `spawn.ctl/…` and a tool's
`spawn.host.ctl/<id>`. One the daemon neither speaks on nor closes for ten
seconds (in the browser, also one a view gave up on after five) makes the peer
suspect. The holder then opens a host-control channel of its own as a probe,
which the daemon greets on accept without any session involved, and ten
seconds later, still silent, a second one beside it, pinging the root as it
does; both probes keep listening, and a hello from either stands the watch
down however late it comes. One silent probe is not proof: a hello waits on
work a ping does not (the daemon-wide admission lock, a filesystem lookup), so
on a starved host it can trail the pong by more than ten seconds. Once both
probes have been silent for their full ten seconds, the holder replaces the
peer if the root answered (channels are not being accepted), or if the root
stayed silent through two pings of twenty seconds each (an old daemon's
association stops acknowledging anything once channels pile up behind its
dead acceptor; two pings because a starved host can be slow on the root too).
It sends `rtc.close` for the old binding and offers a fresh peer on the same
signalling socket; views and tools attach again as after any reconnect. Only
an answer stands the watch down: a refusal is one — the daemon closes a
channel it refuses at once. A host briefly unreachable loses ICE consent and
leaves readiness, which resets the watch. A real wedge is replaced about
thirty seconds after the first unanswered open (ten to suspect, twenty for the
two probes), or about sixty when the root has gone silent too. A channel the
holder cannot create while its peer is ready is a reason too (#184): on a
connected peer `createDataChannel` throws, for the channels the app opens, when
it has nothing left to give a new one (in Chrome, when no stream id is free or
when the labels and protocols of the channels it still holds, closing ones
included, would pass 1 MiB with the new one's), so the holder replaces the
peer at once (within the backoff below), without a probe, whose shorter label
could still fit. That goes for a terminal's channels, a tool's and a probe's
alike, in the browser's owner tab and in the phone's host worker; a creation
refused because the peer is not ready says nothing. One proof at a time. A
rebuild counts in the holder's row of replacements (below), which a new peer
inherits: the first in a row is made at once, the second thirty seconds after
the first, each further one twice the wait before, to at most ten minutes. For
a fault every new peer has, the browser rebuilds at once and then 30 seconds,
1, 2, 4 and 8 minutes apart, then every 10 minutes. Each rebuild logs one
line naming the host and what each step found (how long it waited, or that a
channel could not be created), and nothing a terminal carries: the browser
console, the phone's device log. The phone's terminal Diagnostics sheet shows
the reason's code and message, not those timings. Meanwhile a terminal that
has drawn nothing yet, the browser's Hosts row for that host and the phone's
host card all say "The connection stopped opening new terminals and tools.
SPAWN D is making a new one." A probe
is an ordinary host-control channel to a daemon that accepts it, so on a
current daemon its hello also makes the daemon publish one content-free
`rtc.status connected` for the device's binding through the server; nothing
else about the watch reaches the server beyond the rebuild's `rtc.close` and
offer.

The browser counts every replacement of a host's connection that is not
working in one row: a take-over and the owner tab's rebuild. Retry is not
counted and never waits, and neither is a change to this browser's host
approvals, which retries every host's connection. The row is kept in local
storage as `<count>:<when>`, the format tabs on older page code read and write
too, so a new owner tab, a new connection and a new watch inherit it instead
of starting from nothing, and a rebuild followed by a take-over, or the
reverse, is paced as two in a row. A tab still open on older page code deletes
the stored row whenever its link becomes ready; the tab that last wrote the
row keeps its own copy of it for twenty minutes while it leads, so that does
not start the row again from nothing. A tab that loses the lead forgets its
copy, since the tab that leads next reads or writes the stored row itself. The row ends when the connection has demonstrably
worked for five minutes: ready, a channel the daemon speaks on first answered
since the row's last action, and no suspicion or replacement since. Becoming
ready is not enough, since a peer can be ready while no channel opens on it.
A row twenty minutes old counts as none. On the phone the row is the host
worker's own, kept for its worker document's life (a new WebView owner, an
account switch or a reload starts a new one), so new peers, signalling
sockets and a return from the background inherit it: the second replacement
waits thirty seconds after the first, each further one twice the wait before,
to at most ten minutes; it ends once a peer has worked for five minutes.
Retry does not count in it.

Once three replacements in a row have not given the host a connection that
works (the row's count is three or more and no channel the daemon speaks on
first has been answered since its last action), the browser owner's snapshot
says so (`cannotOpen`): while the link is not ready, and on a ready link once
something has failed on it since it came up (a channel unanswered, given up
on or not created), since a ready link with no trouble is not known to be
failing. A terminal that has drawn nothing yet and the
host's Hosts row and card say "SPAWN D can't open terminals on this host right
now. It keeps trying." with Retry, in place of "making a new one" and "taking
longer than usual", in every tab; a tab on older page code ignores it. Retry
replaces the connection at once, even one that reads as ready. The slow
attempts go on at the bound while something keeps opening channels on the
host (a terminal or a tool retrying) or, before the link is ready, while the
rules above allow a take-over; a link that is ready with nothing opened on it
is not tried again until something is. The text goes the moment a channel is
answered, or when the row is twenty minutes old. From the third replacement in a row, or when a lost connection's
three minutes of quick reconnects are spent, the phone says the same sentence
on the host's card with Retry, and in a terminal that has drawn nothing yet.
Its worker reports once per peer when the daemon first speaks on a channel;
the text goes then, not on ready, Retry or a return from the background.

Nothing else ever ages a connection, and Chrome refuses a new data channel
once the labels and protocols of the channels a peer still holds pass 1 MiB,
about 8,700 channels at this app's label size (#184). So the browser's owner
tab retires its own peer, by the same road as a rebuild, once it has created
4,000 channels on it or the peer has been ready for 20 hours, at a quiet
moment: no channel on it has carried data either way for 30 seconds. With no
quiet moment it retires the peer anyway at 6,000 channels or 24 hours. A
retirement is not a failure: it is not counted in the row, shows neither
replacement text, and waits while the row has a replacement for failure in
it. It logs one console line naming the host and the limit reached, and views
attach again as after any rebuild. The phone needs no such rule: it gives its
connection up whenever the app leaves the foreground.

`signalling_lost` and `rebound` describe the daemon's control socket to the
server, not the peer, which survives both by design; clients do not act on
them. They act on the `unavailable` that ends a binding whose daemon did not
come back within the orphan window, and the server sends that, like
`signalling_lost`, as the binding's current owner, so it still arrives after a
rebind. A binding that was rebound once therefore ends at orphan expiry like
any other: when its daemon then stays off the server for more than the sixty
seconds of the orphan window, the device is told `unavailable` and builds a
fresh peer, even if the direct path was still carrying data. Before, such a
binding's expiry went unheard and the device kept that peer.

An `rtc.status` can carry a `code` from a fixed list kept in `daemon/src` and
mirrored in the server's `ws/` package; older daemons and servers send none.
The browser acts on three (`RTC_STATUS_CODES_ACTED_ON` in
`web/src/lib/hostControl.ts`). `capacity`, with `failed` or `unavailable`,
means the host has no room for another connection: a terminal that has drawn
nothing yet and the host's Hosts row and card say "This host has no room for
another connection right now. SPAWN D keeps trying.", and the client retries
on its reconnect backoff, even when the answer comes during a resume or an
ICE restart. It is the host's answer, so it is not counted as a refused offer
and starts no take-over and no rebuild. The text stays until the host answers
otherwise, a peer says hello, the connection is started again, or the
signalling socket closes or fails; the host's next `capacity` brings it back. `host_offline`, the server's own
answer when no daemon is connected, is handled as `unavailable`.
`daemon_update_required` asks for the host's daemon to be updated, as before.
Any other code (`not_approved` among them), an unknown one and none are
handled as a status without a code always was. The phone acts on the same
codes (`RTC_STATUS_CODES` in `mobile/src/terminal/transport/types.ts`) with
the same words; a first connection answered with no room keeps trying,
quickly for 25 seconds, then every five minutes.

Unsupported coordination APIs produce an explicit error. Each account, registered device key,
and host has its own lock and connection. Registration finishes before
connection admission; replacing a
device key retires its connections and authenticates successors with the new key.

The mobile authenticated root retains a host WebView independently of terminal
screens. Terminal WebViews render locally and proxy channel operations through
the native bridge. Each host-tool surface has its own host-control channel,
request/stream state, a bounded send queue and receive credits; closing or
failing it leaves the root, other tools and terminal attachments intact. Three
seconds in the background may retire the transport; foreground reopening
also checks the deadline because native runtimes can pause JavaScript timers.
Reopening restores views. Neither backgrounding nor closing the last view
terminates a session. Signing out, changing accounts, or revoking host trust
retires the affected connections and pending work. Replacing the phone's signing
key also recreates its host and terminal workers, even within the same account.
A phone connection that has been ready is not given up when its quick
reconnects are spent: it tries every five minutes while in the foreground and
the host is listed online, and at once on Retry, when the host comes online,
when the network changes or when approval is reconfirmed. A network change
during its quick reconnects also makes the next one at once, under the same
conditions and at most once every 30 seconds, rather than asking the phone's
worker to restart a peer it no longer holds. A quick attempt still signalling
when the network changes is ended and retried with a fresh signalling socket
on the usual reconnect backoff, again without asking the worker. A first connection never answered, a tool's own channel, and the
failures that always ended a connection still fail.

Each host has one reconnect state and retry action, shown where that host
already appears rather than in an app-wide banner: its dot turns `warning` in
the where chip of every pane running on it, in its Hosts strip row and Hosts
page card (browser), and in its Hosts card (phone); the row or card carries the
reason and Retry. A host that is only asleep therefore never covers the work on
other hosts. Panes preserve their last
output for copying and indicate that input is paused. Input accepted before a
loss may have executed; unsent input is discarded at every application queue.
Leaving host readiness retires child channels even when ICE repair retains the
physical peer. Recovery creates fresh attachments and host consumers, so delayed
old dispatches cannot resume. Upload and file-write uncertainty continues to use
the existing reconciliation flows and stable operation IDs.

Reprocessing an already-active host approval does not restart healthy or recovering
connections or renew its approval timestamp. It can retry a refused root after
device approval; the browser owner checks its current state so repeated requests
from different tabs cannot restart recovery. Workspace navigation can replay signed
host introductions; only a real local trust or routing-binding change restarts a
healthy connection. New approvals, revocations and resets remain visible.

Opening a running session uses fresh session/host list metadata when available,
preserving its original cache timestamp. Authentication, attachment authorization
and control ownership still come from the shared transport and daemon. Mobile
starts the session channels while its terminal WebView loads; up to 512 events
and 2 MiB of encoded data wait for that renderer. Retirement, queue overflow or
account changes discard that attachment's pending events. Both channel proxies
also retain bounded data received before the native channel-open event, then
deliver it in order after open. In particular, an early daemon `ready` frame
must not be discarded and force a ten-second attachment retry.

Fast initial attachments have a 240 ms connecting-notice grace period. A slower
initial render on an already-ready host shows a compact opening status, while
host setup, failures and recovery retain their connection messages. Readiness,
replay completion and daemon-confirmed input control remain independent gates;
the grace period cannot enable input. Errors and recovery remain visible, and
host-wide failures include the host name in both clients.

A session remembers its controlling device in supervisor memory even when that
device has no attached views; the lease does not survive a supervisor restart.
Opening a session takes that lease silently — mounting a view in the
foreground or bringing one back to it, once the view is visible — so the view
a person is looking at is the one that controls the terminal. The view that
held it keeps its output and offers **Take control** to take it back.
Reconnecting is not opening: a recovered view never takes the lease on its
own, so two open devices do not trade it back and forth. An opening's claim
that never got through — the view failed before it was ready — stays owed
across reconnects. The phone's Retry is a reconnect: it carries such a claim
and makes no new one.
Focusing another view within the owning device transfers its active view and
geometry. The UI waits for daemon confirmation before enabling input.

A window can move to another host and keep its id (`POST
/api/sessions/{id}/move`). Each run of it — one worker and PTY on one host — is
an incarnation, `<session id>@<host id>`, and terminals are keyed by it: when
the window's host changes, the browser's warm terminal and the phone's terminal
surface for it are replaced rather than re-pointed, and the new one attaches
over the new host's connection with no replay offsets, lease or screen of the
old worker inside it. Following a moved window is a reconnect on every device
and never takes the lease. The exception is the device that moved it: the
browser marks the new incarnation as one it opened before its move request
leaves (it can hear of the move before its own response), and the phone opens
the window's terminal, so that view takes the lease and types the agent's
launch. A queued launch is typed only into a view open to the window's current
host that holds its lease; typed any earlier it would be dropped. It belongs to
the incarnation it was queued for: once a terminal is attached to the window on
another host, or the browser's warm terminal follows it there, the launch is
dropped rather than typed into what runs there, and one not typed within
fifteen minutes lapses. A device that missed the
move's data frame converges when its polled session list names the new host,
which refetches the window's row; the list alone never moves a terminal, since a
list response that left the server before the move can arrive after it.

## Bounds and verification

Channel proxies bound individual frames to 64 KiB, queued sends to 256 KiB and
1,024 messages per channel, and outstanding receive credit to 2 MiB and 1,024
messages. Scheduling visits channels independently with a small native send
buffer. The daemon caps a pair at 128 terminal attachments and 32 additional
host-control consumers. A request id reused while its request is in flight, or
among the channel's 4,096 most recently finished, still closes the channel;
older ids are forgotten, so only daemons older than this release close a
consumer channel at its 4,097th request id. The hello does not say which kind
a host runs, so both clients keep swapping a consumer's channel for a fresh
one while it is idle past 3,500 requests, hold new requests during the swap,
and never send more than 4,000 on one channel. A consumer refused twice in a
row before its hello says that too many views are open (web keeps retrying
slowly; mobile offers Retry). In the browser a tool's next channel after one
that failed or was lost, or was refused once, waits its turn: half a second,
doubling with each in a row to thirty seconds, starting again after a hello;
one refused twice in a row waits two seconds, doubling to thirty, as before.
The shared connection's frequent notices no longer open one early. Only a connection the tool has made no
attempt on yet (a new peer, or one that left ready and came back) opens one
at once.
Existing session replay and host-file streaming limits
continue to apply. SCTP still shares congestion across the peer, so bandwidth
contention must be measured with concurrent terminal and file traffic.

Behavioral coverage belongs in daemon native WebRTC tests, the browser connection
manager tests, mobile worker/transport tests, and `smoke-local-browser-live.sh`.
The live smoke checks signed shell output, input, uploads, same-device tab reuse,
typing in a second session during an 8 MiB upload, and owner handover against an
isolated API and daemon. It also measures first and repeat opens of three running
sessions, checking initial output, input, no connecting flash, exactly one
attachment on first open, and no replacement peer or ICE offer. Native mobile lifecycle, real network transitions,
and platform release gates still require their own
runtime evidence before release.

### Native acceptance

`.github/workflows/acceptance.yml` builds and runs a disposable Release app on
an iOS simulator and an Android emulator for the exact candidate commit. The
driver exists only in a disposable build copy; it uses the real authenticated
providers, terminal and host-tool surfaces, WebViews, daemon and session workers.
No production account, host or mobile signing identity is needed.
`docs/NATIVE_ACCEPTANCE.md` has the build, runner and controller rules.

The fixture checks two sessions and two host tools sharing one peer, surface
detach/reopen, short and long background intervals, process restart, account
and device-identity retirement, and interrupted/fresh uploads with file hashes.
Shell input and process survival are checked independently on the daemon host.
A private coturn listener and bounded UDP proxy force a relay path. Native
`getStats()` must identify relay/UDP, and TURN application-data counters must
advance before actual bidirectional outage, packet loss and delay are injected.
HTTP throttling or STUN keepalives cannot satisfy that evidence.

The release gate requires separate passing iOS, Android and isolated-canary
reports tied to the candidate and deployed baseline. Missing, skipped or failed
cases block promotion. Logs and screenshots accompany native reports; private
fixture credentials and the test app are excluded from artifacts.

This provides unattended native runtime and controlled network-failure
evidence. It does not establish physical-device memory pressure, real radio
handover between Wi-Fi and cellular, or production fleet behavior. The following
physical-device matrix remains useful supplemental evidence; label it separately
from simulator, emulator and Jest results.

| Case | Exercise | Required observation |
| --- | --- | --- |
| Reuse and detach | Open two sessions and a file browser on one host; close and reopen each surface. | One device-to-host peer serves them; closing a surface leaves its siblings and the session workers running. |
| Background and resume | Background briefly, then for more than three seconds; resume with both sessions open. | The short interruption and transport retirement both recover. Views reattach once, stale worker events cannot enable input or retire a new attachment, and session processes survive. |
| Network change | Switch Wi-Fi to mobile data and back while output is streaming; repeat with direct connectivity unavailable and UDP TURN available. | Recovery restores both sessions and tools. Each host shows one reconnect state where it appears (pane chips, Hosts); input stays paused until fresh attachment/control confirmation. |
| Queued input and files | Interrupt a backpressured paste and an upload while typing in the other session. | Unsent input is discarded. Already-dispatched input remains explicitly uncertain; interrupted writes follow the existing reconciliation flow without a blind duplicate write. |
| Process restart | Terminate and reopen the app while sessions are running. | A fresh connection restores history and live output; the daemon's session workers survive. Reopening a session is an opening and takes its control lease; transport recovery alone does not. |
| Identity retirement | In the isolated fixture, sign out, switch accounts, replace the device key, and revoke host trust. | Each action retires the affected connection and pending work. Delayed bridge events cannot revive it or reach the next identity. |

Retain device logs and the observed peer/attachment lifecycle with the review
evidence. Report failures and unavailable cases explicitly rather than treating
successful bundling, component tests, or a green CI lane as native acceptance.
