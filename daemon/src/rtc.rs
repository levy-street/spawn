//! WebRTC direct terminal transport.
//!
//! The central websocket remains the authenticated, content-free control and
//! signaling plane. Raw PTY input/output and replay are endpoint-only.

use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::future::Future;
use std::net::IpAddr;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicU8, AtomicUsize, Ordering};
use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use anyhow::{Context, Result};
use arc_swap::ArcSwapOption;
use bytes::Bytes;
#[cfg(test)]
use serde_json::json;
use serde_json::Value;
use tokio::sync::{mpsc, oneshot, Mutex, Notify, OwnedSemaphorePermit, Semaphore};
use uuid::Uuid;
use webrtc::api::media_engine::MediaEngine;
use webrtc::api::setting_engine::{SctpMaxMessageSize, SettingEngine};
use webrtc::api::APIBuilder;
use webrtc::data_channel::data_channel_message::DataChannelMessage;
use webrtc::data_channel::data_channel_state::RTCDataChannelState;
use webrtc::data_channel::RTCDataChannel;
use webrtc::ice::mdns::MulticastDnsMode;
use webrtc::ice::udp_network::{EphemeralUDP, UDPNetwork};
use webrtc::ice_transport::ice_candidate::RTCIceCandidateInit;
use webrtc::ice_transport::ice_candidate_type::RTCIceCandidateType;
use webrtc::ice_transport::ice_server::RTCIceServer;
use webrtc::peer_connection::configuration::RTCConfiguration;
use webrtc::peer_connection::peer_connection_state::RTCPeerConnectionState;
use webrtc::peer_connection::policy::ice_transport_policy::RTCIceTransportPolicy;
use webrtc::peer_connection::sdp::session_description::RTCSessionDescription;
use webrtc::peer_connection::{
    OnDataChannelHdlrFn, OnPeerConnectionStateChangeHdlrFn, RTCPeerConnection,
};

#[path = "rtc_pair.rs"]
mod pair;

use crate::host_files::HostFileService;
use crate::host_signal::HostConnectedSignal;
use crate::proto::{LiveRtcBinding, Outbound, RtcIceServerConfig};
use crate::pty::{ForwarderControl, WsOutbound};
use crate::session_ctl::{
    self, ControlOperation, ControlOutbound, ControlRequest, ControlSender, ProtocolError,
    SessionControlHub,
};
use crate::sessions::{SessionBinding, SessionRegistry};
use crate::upload::{
    UploadChunkOutcome, UploadChunkRequest, UploadHub, UploadManifest, UploadStartOutcome,
    UPLOAD_CLOSE_TIMEOUT,
};

/// Signs a negotiated answer SDP, returning the opaque signed-signal wire
/// envelope. Present only for a verified signed offer; absent leaves the answer
/// as raw SDP. Owned and `Send + Sync` so it can move into the negotiation task.
pub type RtcAnswerSigner = Arc<dyn Fn(&str) -> Result<String> + Send + Sync>;

const PTY_DATA_CHANNEL_LABEL: &str = "spawn.pty";
const CONTROL_DATA_CHANNEL_LABEL: &str = "spawn.ctl";
const SESSION_RTC_PROTOCOL_VERSION: u16 = 2;
const HOST_CONTROL_LABEL: &str = "spawn.host.ctl";
const RTC_PROTOCOL_VERSION: u16 = 1;
#[cfg(test)]
const HOST_CONTROL_MAX_FRAME_BYTES: usize = 16 * 1024;
#[cfg(test)]
const HOST_CONTROL_MAX_REQUEST_ID_BYTES: usize = 128;
const MAX_RTC_PEERS: usize = 128;
const MAX_HOST_RTC_PEERS: usize = 64;
const MAX_SAFE_SIGNAL_GENERATION: u64 = 9_007_199_254_740_991;

fn upload_teardown_deadline() -> tokio::time::Instant {
    let timeout = if cfg!(test) {
        Duration::from_millis(100)
    } else {
        UPLOAD_CLOSE_TIMEOUT
    };
    tokio::time::Instant::now() + timeout
}

/// Peer connections that never reach `Connected` within this window are
/// reaped. Closing is the daemon's own defense: `rtc.close` delivery from the
/// browser/server is best-effort, and every unreaped peer connection holds
/// multiple UDP sockets (ICE host candidates + mDNS) until closed — webrtc-rs
/// does NOT release them on drop.
const RTC_CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

/// Grace period for a connected peer that reports `Disconnected` (transient
/// network blips) before the daemon closes it.
const RTC_DISCONNECTED_GRACE: Duration = Duration::from_secs(15);
/// How long a peer's teardown may run before the operator hears about it,
/// and how often they hear about it after that. The teardown keeps going;
/// this only names a peer whose transport close or callback fence has stopped
/// answering, so a stuck peer is visible while it is one peer and not once it
/// is a hundred, and stays visible for as long as it is stuck.
const RTC_TEARDOWN_WATCHDOG: Duration = Duration::from_secs(30);
const RTC_TEARDOWN_REMINDER: Duration = Duration::from_secs(300);

/// Await a teardown, calling `stalled` with the time it has been pending once
/// it outlives the watchdog and again at every reminder after that, and
/// `settled_late` if it then settles. The teardown is never abandoned: a
/// transport that stops answering is a leak to find, and cancelling its close
/// would hide it behind a half-closed peer connection.
async fn settle_with_watchdog<T>(
    started: tokio::time::Instant,
    teardown: impl Future<Output = T>,
    mut stalled: impl FnMut(Duration),
    settled_late: impl FnOnce(Duration),
) -> T {
    tokio::pin!(teardown);
    let mut next = RTC_TEARDOWN_WATCHDOG;
    loop {
        tokio::select! {
            output = &mut teardown => {
                let elapsed = started.elapsed();
                if elapsed >= RTC_TEARDOWN_WATCHDOG {
                    settled_late(elapsed);
                }
                return output;
            }
            () = tokio::time::sleep_until(started + next) => {
                stalled(started.elapsed());
                next += RTC_TEARDOWN_REMINDER;
            }
        }
    }
}
// Exercise the production grace in real-peer tests too: a shorter test-only
// deadline can reap a partial peer before its negative probes reach the gate
// on a loaded runner, so the test never exercises the boundary it asserts.
const REQUIRED_SESSION_CHANNEL_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the daemon waits for one obfuscated `<name>.local` candidate to
/// resolve.
///
/// A hit is immediate once the responder has answered once, but the first
/// query of a connection is a multicast round trip and was measured taking
/// over a second and a half on a quiet LAN — a shorter bound than this threw
/// away the first candidate of every connection and left ICE waiting for the
/// client to try again. macOS gives up on a name nobody answers for after
/// five seconds, so the cost of a miss is bounded either way, and the peer
/// connection has [`RTC_CONNECT_TIMEOUT`] to spare.
const MDNS_CANDIDATE_RESOLVE_TIMEOUT: Duration = Duration::from_secs(4);
/// How long a viewer's replay waits on the session's worker: for the worker's
/// answer (every step of the `viewer_replay` ladder included), then for the
/// live stream to reach the answer's watermark. A worker that is alive
/// answers in milliseconds. A `history` or `snapshot` request waits holding
/// its session's control transaction, which a restart's removal of the
/// session waits for, so a worker that has stopped answering costs a request
/// this long and no longer; the viewer is told `request_timeout`, as it
/// always was at this bound. The attach barrier waits this long for each of
/// the same two things.
const WORKER_REPLAY_DEADLINE: Duration = Duration::from_secs(10);
const DATA_CHANNEL_MESSAGE_BYTES: usize = 16 * 1024;
const DATA_CHANNEL_BUFFER_LOW: usize = 64 * 1024;
const DATA_CHANNEL_BUFFER_HIGH: usize = 512 * 1024;
/// The UDP range every host and server-reflexive ICE socket is pinned to, so
/// a host firewall can admit direct candidates with one rule. It is also the
/// budget for direct paths: each peer connection binds one server-reflexive
/// socket per STUN/TURN URL per address family that resolves, plus one host
/// socket per address of every interface [`interface_is_allowed`] admits —
/// VPN interfaces on purpose, since a peer on the same VPN reaches the daemon
/// through them. Measured on a two-interface Linux host: five a peer. The
/// TURN client binds an OS-ephemeral port outside the range, so a peer that
/// finds the range full is relay-only rather than dead; the relay then pays
/// for what direct would have carried (#71, #80). At 101 ports a laptop with
/// Wi-Fi and its tunnel interfaces went relay-only at about a dozen sessions;
/// a thousand holds a hundred and more. What makes a peer gather nothing at
/// all is `bind()` failing outright, which is the open-file limit, raised when
/// the daemon starts to run, in `run.rs`.
const RTC_UDP_PORT_MIN: u16 = 50_000;
const RTC_UDP_PORT_MAX: u16 = 50_999;
static RTC_NETWORK_POLICY_LOGGED: AtomicBool = AtomicBool::new(false);
static TURN_UDP_WARNING_LOGGED: AtomicBool = AtomicBool::new(false);

type SessionCloserMap = HashMap<(Uuid, u64), Weak<Mutex<()>>>;
#[cfg(test)]
type TestEffectGateMap = HashMap<(String, TestEffectPoint), Arc<TestEffectGate>>;
#[cfg(test)]
type TestSenderCloseGateMap = HashMap<(String, SessionChannel), Arc<TestSenderCloseGate>>;

#[derive(Clone, Default)]
pub struct RtcSessions {
    peers: Arc<Mutex<HashMap<String, RtcPeer>>>,
    host_peers: Arc<Mutex<HashMap<String, HostRtcPeer>>>,
    admission: Arc<Mutex<()>>,
    /// Changes before trust-reload teardown. Offers capture this value before
    /// RTC construction and must still match while admission is serialized.
    trust_epoch: Arc<AtomicU64>,
    registered_host_id: Arc<Mutex<Option<Uuid>>>,
    session_closers: Arc<Mutex<SessionCloserMap>>,
    controls: SessionControlHub,
    uploads: UploadHub,
    peer_cleanup_tasks: Arc<Mutex<tokio::task::JoinSet<()>>>,
    closing_peers: Arc<Mutex<HashMap<usize, ClosingPeer>>>,
    /// Host peers whose transport close is still running after they left the
    /// host map. They are in no map, so they are counted.
    host_closing: Arc<AtomicUsize>,
    /// Retirements and refusals by code, for `spawnd status`.
    outcomes: Arc<RtcOutcomes>,
    peer_admission: RtcPeerAdmission,
    api: Arc<OnceLock<webrtc::api::API>>,
    signaling: RtcWsSender,
    deferred_statuses: Arc<std::sync::Mutex<HashMap<String, DeferredStatuses>>>,
    /// Set once this connection's registration is acknowledged and its
    /// replay has pruned what the server dropped; cleared with the control
    /// connection. No status goes out before it — the server refuses frames
    /// before `register`, and one refused would be one never deferred — and
    /// the heartbeat flush waits for it.
    deferred_pruned: Arc<AtomicBool>,
    #[cfg(test)]
    peer_insert_attempted: Arc<tokio::sync::Notify>,
    #[cfg(test)]
    pty_send_gates: Arc<Mutex<HashMap<String, Arc<tokio::sync::Notify>>>>,
    #[cfg(test)]
    effect_gates: Arc<Mutex<TestEffectGateMap>>,
    #[cfg(test)]
    slow_close_all_gate: Arc<Mutex<Option<Arc<TestEffectGate>>>>,
    #[cfg(test)]
    injected_cleanup_panics: Arc<Mutex<HashSet<String>>>,
    #[cfg(test)]
    sender_close_gates: Arc<Mutex<TestSenderCloseGateMap>>,
    /// The connection states a test reported, by transport address, for
    /// the reaper to read in place of the transport's own.
    #[cfg(test)]
    reported_states: Arc<std::sync::Mutex<HashMap<usize, RTCPeerConnectionState>>>,
}

#[derive(Clone, Default)]
pub(crate) struct RtcWsSender {
    current: Arc<ArcSwapOption<mpsc::Sender<WsOutbound>>>,
}

impl RtcWsSender {
    fn install(&self, sender: mpsc::Sender<WsOutbound>) {
        self.current.store(Some(Arc::new(sender)));
    }

    fn clear(&self) {
        self.current.store(None);
    }

    fn load(&self) -> Option<Arc<mpsc::Sender<WsOutbound>>> {
        self.current.load_full()
    }

    pub(crate) fn try_send(&self, frame: Outbound) -> bool {
        let Ok(text) = serde_json::to_string(&frame) else {
            return false;
        };
        let Some(sender) = self.load() else {
            return true;
        };
        match sender.try_send(WsOutbound::json(text)) {
            Ok(())
            | Err(tokio::sync::mpsc::error::TrySendError::Full(_))
            | Err(tokio::sync::mpsc::error::TrySendError::Closed(_)) => true,
        }
    }
}

#[derive(Clone)]
struct RtcPeerAdmission {
    slots: Arc<Semaphore>,
}

impl Default for RtcPeerAdmission {
    fn default() -> Self {
        Self {
            slots: Arc::new(Semaphore::new(MAX_RTC_PEERS)),
        }
    }
}

/// One slot of the peer cap.
///
/// The slot is returned by `release`, which the owning peer's teardown calls
/// once its close deadline passes — not by the last clone of the peer
/// dropping. Clones of a peer ride along in the closing-peer map, the fenced
/// cleanup task, and stored callbacks, and any of those may outlive the
/// deadline by as long as a remote that will never answer keeps a transport
/// close pending. None of them may keep the slot charged: that is how dream
/// refused every offer for a day with `capacity exhausted` while its own
/// status said `connected`. Dropping the last holder still returns the slot,
/// so an exit path that never reaches teardown cannot strand it either.
struct RtcPeerAdmissionPermit {
    permit: std::sync::Mutex<Option<OwnedSemaphorePermit>>,
}

impl RtcPeerAdmissionPermit {
    fn release(&self) {
        self.take_over();
    }

    fn take_over(&self) -> Option<OwnedSemaphorePermit> {
        self.permit
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
    }
}

/// How a peer relates to the cap. A session or host peer charged one slot
/// and returns it at teardown; a pair session rides on its host peer's slot
/// and never returns it — only the host peer does, when it leaves the host
/// map.
#[derive(Clone)]
enum AdmissionSlot {
    Owned(Arc<RtcPeerAdmissionPermit>),
    Inherited(Arc<RtcPeerAdmissionPermit>),
}

impl AdmissionSlot {
    fn inherit(&self) -> Self {
        match self {
            Self::Owned(permit) | Self::Inherited(permit) => Self::Inherited(Arc::clone(permit)),
        }
    }

    /// Return the slot to the cap if this peer owns it. Idempotent.
    fn retire(&self) {
        if let Self::Owned(permit) = self {
            permit.release();
        }
    }

    /// Move an owned slot to a new owner, leaving this one empty: the
    /// connection that supersedes a device's pair takes its slot, so a device
    /// reconnecting at the cap is never refused for want of the slot its own
    /// old connection was holding.
    fn transfer(&self) -> Option<Self> {
        match self {
            Self::Owned(permit) => permit.take_over().map(|permit| {
                Self::Owned(Arc::new(RtcPeerAdmissionPermit {
                    permit: std::sync::Mutex::new(Some(permit)),
                }))
            }),
            Self::Inherited(_) => None,
        }
    }
}

impl RtcPeerAdmission {
    fn try_acquire(&self) -> Option<AdmissionSlot> {
        Arc::clone(&self.slots)
            .try_acquire_owned()
            .ok()
            .map(|permit| {
                AdmissionSlot::Owned(Arc::new(RtcPeerAdmissionPermit {
                    permit: std::sync::Mutex::new(Some(permit)),
                }))
            })
    }

    /// Slots currently charged: peers in the live maps plus closing peers
    /// still inside their close deadline.
    fn charged(&self) -> usize {
        MAX_RTC_PEERS - self.slots.available_permits()
    }
}

impl RtcSessions {
    /// The cap as it stands. Read by the daemon's own state timer (and once
    /// at connect), which writes it to the state file for `spawnd status`.
    /// The read takes the closing-map lock for a moment; the write, an fsync,
    /// happens on that timer and never on the offer path.
    pub async fn admission_gauge(&self) -> crate::state::RtcPeerGauge {
        let closing = self.closing_peers.lock().await.len();
        crate::state::RtcPeerGauge {
            in_use: self.peer_admission.charged(),
            closing,
            host_closing: self.host_closing.load(Ordering::Acquire),
            cap: MAX_RTC_PEERS,
        }
    }

    /// What the peers have come to: the age of the oldest peer connection
    /// still live — a host peer, or a session peer of its own (a device
    /// connection's attachments ride on their host peer's) — and the
    /// retirements and refusals so far, by code. Read by the same timer as
    /// the gauge; each map is held for a look.
    pub async fn outcomes(&self) -> crate::state::RtcPeerOutcomes {
        let oldest_host = self
            .host_peers
            .lock()
            .await
            .values()
            .map(|peer| peer.life.born)
            .min();
        let oldest_session = self
            .peers
            .lock()
            .await
            .values()
            .filter(|peer| peer.pair_channels.is_none())
            .map(|peer| peer.life.born)
            .min();
        let oldest = oldest_host.into_iter().chain(oldest_session).min();
        let (retired, refused) = self.outcomes.counts();
        crate::state::RtcPeerOutcomes {
            oldest_secs: oldest.map(|born| born.elapsed().as_secs()),
            retired,
            refused,
        }
    }

    /// A peer the daemon retired on its own, its `unavailable` sent or held
    /// under `code`. Counted; and one warning if it had been connected — a
    /// connection that served and was lost, which a peer that never
    /// connected was not — with how long it lived and, when its connect line
    /// named the pair, whether its path was relayed.
    fn note_retired(&self, scope: &'static str, signal_id: &str, code: RtcCode, life: &PeerLife) {
        self.outcomes.retired[code as usize].fetch_add(1, Ordering::Relaxed);
        if !life.has_connected() {
            return;
        }
        let lived_secs = life.born.elapsed().as_secs();
        let rtc_code = code.as_str();
        match life.relayed() {
            Some(relayed) => tracing::warn!(
                scope,
                signal_id,
                rtc_code,
                lived_secs,
                relayed,
                "rtc peer retired"
            ),
            None => tracing::warn!(scope, signal_id, rtc_code, lived_secs, "rtc peer retired"),
        }
    }

    /// An offer or attach the daemon refused, its `failed` sent under
    /// `code`. Counted; a refusal at the door keeps its own log line, but
    /// one for want of room is also warned of, at most once a minute, with
    /// how many were refused for it since: a full cap is the failure that
    /// once went unseen for a day.
    pub(crate) fn note_refused(&self, code: RtcCode) {
        self.outcomes.refused[code as usize].fetch_add(1, Ordering::Relaxed);
        if code != RtcCode::Capacity {
            return;
        }
        if let Some(refused) = self.outcomes.capacity_warning_due() {
            tracing::warn!(
                refused,
                "rtc offers refused for want of room: the peer cap or the host peer cap is full"
            );
        }
    }
}

/// When a peer was admitted, and whether and how it has connected since:
/// what `spawnd status` ages and a retirement's warning says. The path is the
/// selected candidate pair its connect line already names.
struct PeerLife {
    born: tokio::time::Instant,
    connected: AtomicBool,
    /// `PATH_UNKNOWN`, `PATH_DIRECT` or `PATH_RELAYED`.
    path: AtomicU8,
}

const PATH_UNKNOWN: u8 = 0;
const PATH_DIRECT: u8 = 1;
const PATH_RELAYED: u8 = 2;

impl Default for PeerLife {
    fn default() -> Self {
        Self {
            born: tokio::time::Instant::now(),
            connected: AtomicBool::new(false),
            path: AtomicU8::new(PATH_UNKNOWN),
        }
    }
}

impl PeerLife {
    /// The peer connected; `relayed` is its selected pair, when there is one.
    fn connected(&self, relayed: Option<bool>) {
        self.connected.store(true, Ordering::Release);
        if let Some(relayed) = relayed {
            let path = if relayed { PATH_RELAYED } else { PATH_DIRECT };
            self.path.store(path, Ordering::Release);
        }
    }

    fn relayed(&self) -> Option<bool> {
        match self.path.load(Ordering::Acquire) {
            PATH_DIRECT => Some(false),
            PATH_RELAYED => Some(true),
            _ => None,
        }
    }

    /// Whether the peer has connected at any time since it was admitted.
    fn has_connected(&self) -> bool {
        self.connected.load(Ordering::Acquire)
    }
}

/// The retirements and refusals since the daemon started, by code, and the
/// pacing of the capacity warning.
#[derive(Default)]
struct RtcOutcomes {
    retired: [AtomicU64; RTC_STATUS_CODES.len()],
    refused: [AtomicU64; RTC_STATUS_CODES.len()],
    /// When a capacity refusal was last warned of, and how many have been
    /// refused for it since. A plain mutex, held for a load and a store.
    capacity_warning: std::sync::Mutex<(Option<tokio::time::Instant>, u64)>,
}

/// The least time between two capacity warnings.
const CAPACITY_WARNING_WINDOW: Duration = Duration::from_secs(60);

impl RtcOutcomes {
    /// Count one capacity refusal for the warning. `Some(refused)` when a
    /// warning is due: how many were refused since the last one, this one
    /// included.
    fn capacity_warning_due(&self) -> Option<u64> {
        let now = tokio::time::Instant::now();
        let mut window = self
            .capacity_warning
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let (warned, refused) = &mut *window;
        *refused = refused.saturating_add(1);
        if warned.is_some_and(|at| now.saturating_duration_since(at) < CAPACITY_WARNING_WINDOW) {
            return None;
        }
        *warned = Some(now);
        Some(std::mem::take(refused))
    }

    /// The counts by code, codes never seen left out.
    fn counts(&self) -> (BTreeMap<String, u64>, BTreeMap<String, u64>) {
        let by_code = |counts: &[AtomicU64; RTC_STATUS_CODES.len()]| {
            RtcCode::ALL
                .iter()
                .filter_map(|code| {
                    let count = counts[*code as usize].load(Ordering::Relaxed);
                    (count > 0).then(|| (code.as_str().to_owned(), count))
                })
                .collect::<BTreeMap<_, _>>()
        };
        (by_code(&self.retired), by_code(&self.refused))
    }
}

#[derive(Default)]
struct PeerCloseCoordinator {
    deadline: OnceLock<tokio::time::Instant>,
    /// Exactly one teardown owns a peer: the first caller to claim it runs
    /// the detach and the awaited settle; every later close of the same peer
    /// finds it out of the live map and does nothing — in particular it never
    /// touches the transport, whose close is not cancel-safe.
    claimed: AtomicBool,
}

impl PeerCloseCoordinator {
    fn initiate(&self) -> tokio::time::Instant {
        *self.deadline.get_or_init(upload_teardown_deadline)
    }

    fn claim(&self) -> bool {
        !self.claimed.swap(true, Ordering::AcqRel)
    }

    fn is_claimed(&self) -> bool {
        self.claimed.load(Ordering::Acquire)
    }

    #[cfg(test)]
    fn initiated_deadline(&self) -> Option<tokio::time::Instant> {
        self.deadline.get().copied()
    }
}

#[cfg(test)]
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum TestEffectPoint {
    CloseAllSnapshot,
    ControlRequest,
    RefusalSend,
    RefusalClose,
    /// Under the admission lock, before the device's own pair is taken;
    /// keyed by the device key in hex.
    HostAdmissionTake,
    HostRetire,
    HostTransportClose,
    PtyInput,
    PtySink,
    Ready,
}

#[cfg(test)]
#[derive(Default)]
pub(crate) struct TestEffectGate {
    entered: Notify,
    release: Notify,
}

#[cfg(test)]
impl TestEffectGate {
    pub(crate) async fn wait_entered(&self) {
        self.entered.notified().await;
    }

    pub(crate) fn release(&self) {
        self.release.notify_one();
    }
}

#[cfg(test)]
#[derive(Default)]
struct TestSenderCloseGate {
    exit: Notify,
    entered: Notify,
    release: Notify,
    failure_at: OnceLock<tokio::time::Instant>,
    deadline: OnceLock<tokio::time::Instant>,
}

#[cfg(test)]
async fn wait_test_sender_exit(gate: &Option<Arc<TestSenderCloseGate>>) {
    match gate {
        Some(gate) => {
            gate.exit.notified().await;
            let _ = gate.failure_at.set(tokio::time::Instant::now());
        }
        None => std::future::pending().await,
    }
}

#[cfg(test)]
async fn pause_test_sender_close(
    gate: &Option<Arc<TestSenderCloseGate>>,
    close: &PeerCloseCoordinator,
) {
    if let Some(gate) = gate {
        gate.deadline
            .set(close.initiated_deadline().expect("sender close deadline"))
            .expect("sender close deadline only recorded once");
        gate.entered.notify_one();
        gate.release.notified().await;
    }
}

#[derive(Clone)]
struct HostRtcPeer {
    pc: Arc<RTCPeerConnection>,
    binding: HostRtcBinding,
    pair: Option<Arc<pair::PairContext>>,
    admission: AdmissionSlot,
    life: Arc<PeerLife>,
}

/// What happens the moment a host peer leaves the host map, under the map
/// lock: its pair stops admitting attachments. The transport close that
/// follows may take as long as an unreachable remote makes it; nothing about
/// admission waits for it.
fn fence_host_peer(peer: &HostRtcPeer) {
    if let Some(pair) = &peer.pair {
        pair.retire();
    }
}

/// `fence_host_peer`, and the admission slot back to the cap.
fn retire_host_peer(peer: &HostRtcPeer) {
    fence_host_peer(peer);
    peer.admission.retire();
}

/// A peer between its claim and its settlement. The closing map is keyed by
/// `closing_key` — the peer's close coordinator, the one handle unique to a
/// peer — so a view re-attached under the same id and generation while its
/// predecessor settles never displaces it there, and every lookup of a
/// closing peer is exact.
#[derive(Clone)]
struct ClosingPeer {
    signal_id: String,
    peer: RtcPeer,
}

fn closing_key(close: &Arc<PeerCloseCoordinator>) -> usize {
    Arc::as_ptr(close) as usize
}

/// What a cleanup task owes whatever becomes of it: the peer's slot back to
/// the cap and the peer out of the closing map. Paid on the task's normal
/// exit and on a panic's unwind alike, so a panic inside a teardown cannot
/// strand a slot — a hundred and twenty-eight of those would be the outage
/// again, by yet another door.
struct TeardownSettlement {
    admission: AdmissionSlot,
    closing_peers: Arc<Mutex<HashMap<usize, ClosingPeer>>>,
    close: Arc<PeerCloseCoordinator>,
    done: Option<oneshot::Sender<()>>,
    paid: bool,
}

impl TeardownSettlement {
    /// Everything paid in order: the slot back, the closing map taken
    /// properly, and `done` sent only once the peer is out of it. The task's
    /// one exit, after a teardown that finished and after one that panicked
    /// alike.
    async fn settle(mut self) {
        self.admission.retire();
        self.closing_peers
            .lock()
            .await
            .remove(&closing_key(&self.close));
        if let Some(done) = self.done.take() {
            let _ = done.send(());
        }
        self.paid = true;
    }
}

impl Drop for TeardownSettlement {
    /// Reached unpaid only if the task is dropped before `settle` — the
    /// runtime shutting down with the teardown still pending. The slot goes
    /// back regardless; nothing waits on the closing map then.
    fn drop(&mut self) {
        if !self.paid {
            self.admission.retire();
        }
    }
}

/// Collect the tracked cleanup tasks that have finished, so the set never
/// grows with settled ones. A cleanup task that panicked is the one leak the
/// watchdog cannot name, so it is named here.
fn reap_finished(tasks: &mut tokio::task::JoinSet<()>) {
    while let Some(finished) = tasks.try_join_next() {
        if let Err(error) = finished {
            if error.is_panic() {
                tracing::error!(%error, "an rtc cleanup task panicked; its peer may not have settled");
            }
        }
    }
}

/// What becomes of a host peer's admission slot as it leaves the host map:
/// back to the cap, or kept for the connection superseding it to take.
#[derive(Clone, Copy)]
enum SlotDisposition {
    Release,
    Keep,
}

/// A host peer that has left the host map, with the attachments taken out of
/// service as it left. Its awaited teardown — settling those attachments,
/// then the transport close — runs in a tracked cleanup task, which takes
/// it through `into_parts`. Dropped before that, it closes itself: the
/// attachments are claimed and in the closing map from the moment it was
/// taken, and a path that returned early between taking it and closing it
/// must not leave them there for good.
struct RetiredHost {
    signal_id: String,
    peer: HostRtcPeer,
    /// Complete: taken as the peer left the host map, after which nothing
    /// attaches to it.
    children: Vec<(String, RtcPeer)>,
    sessions: RtcSessions,
    handed_off: bool,
}

impl RetiredHost {
    /// What the tracked close takes; nothing is left for the drop path.
    fn into_parts(mut self) -> (String, HostRtcPeer, Vec<(String, RtcPeer)>) {
        self.handed_off = true;
        (
            std::mem::take(&mut self.signal_id),
            self.peer.clone(),
            std::mem::take(&mut self.children),
        )
    }
}

impl Drop for RetiredHost {
    fn drop(&mut self) {
        if self.handed_off {
            return;
        }
        tracing::error!(
            signal_id = %self.signal_id,
            "retired host rtc peer dropped before its close was spawned; closing it from here"
        );
        // A slot kept for a successor to take over (`SlotDisposition::Keep`)
        // has no taker now; it goes back to the cap here, not when the
        // transport close — against a device that may never answer — lets
        // go of the last clone.
        self.peer.admission.retire();
        let host = RetiredHost {
            signal_id: std::mem::take(&mut self.signal_id),
            peer: self.peer.clone(),
            children: std::mem::take(&mut self.children),
            sessions: self.sessions.clone(),
            handed_off: true,
        };
        let sessions = self.sessions.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move { sessions.close_retired_host_peer(host).await });
        }
    }
}

/// One host peer tearing down after leaving the host map, for the gauge.
struct HostClosing<'a>(&'a AtomicUsize);

impl<'a> HostClosing<'a> {
    fn begin(counter: &'a AtomicUsize) -> Self {
        counter.fetch_add(1, Ordering::AcqRel);
        Self(counter)
    }
}

impl Drop for HostClosing<'_> {
    fn drop(&mut self) {
        self.0.fetch_sub(1, Ordering::AcqRel);
    }
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct HostRtcBinding {
    pub(crate) host_id: Uuid,
    pub(crate) binding_nonce: String,
    /// Zero only for a legacy server that did not include the daemon-owner
    /// generation on host-scope frames. New servers provide the exact value so
    /// the binding can be reconciled across control-WebSocket reconnects.
    pub(crate) binding_generation: u64,
    pub(crate) protocol: String,
    pub(crate) protocol_version: u16,
}

/// Immutable host-scope identity supplied on offer/candidate/close frames.
#[derive(Clone)]
pub struct HostRtcSignal {
    pub signal_id: String,
    pub binding_nonce: Option<String>,
    pub binding_generation: Option<u64>,
    pub scope_type: Option<String>,
    pub scope_id: Option<Uuid>,
    pub protocol: Option<String>,
    pub protocol_version: Option<u16>,
}

impl HostRtcSignal {
    fn binding(&self) -> Option<HostRtcBinding> {
        let nonce = self.binding_nonce.as_ref()?;
        let generation = self.binding_generation.unwrap_or(0);
        if nonce.len() != 32
            || !nonce
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
            || self.scope_type.as_deref() != Some("host")
            || self.protocol.as_deref() != Some(HOST_CONTROL_LABEL)
            || !matches!(self.protocol_version, Some(RTC_PROTOCOL_VERSION | 2))
            || generation > MAX_SAFE_SIGNAL_GENERATION
        {
            return None;
        }
        Some(HostRtcBinding {
            host_id: self.scope_id?,
            binding_nonce: nonce.clone(),
            binding_generation: generation,
            protocol: HOST_CONTROL_LABEL.to_string(),
            protocol_version: self.protocol_version?,
        })
    }
}

#[derive(Clone)]
struct RtcPeer {
    pc: Arc<RTCPeerConnection>,
    pair_channels: Option<Arc<pair::SessionChannels>>,
    session: SessionBinding,
    generation: String,
    active: Arc<AtomicBool>,
    control: ForwarderControl,
    channels: Arc<RequiredSessionChannels>,
    close: Arc<PeerCloseCoordinator>,
    offer_key: Option<[u8; 32]>,
    remote_ufrags: Arc<Mutex<HashSet<String>>>,
    restart_lock: Arc<Mutex<()>>,
    admission: AdmissionSlot,
    /// A device connection's attachment shares its host peer's.
    life: Arc<PeerLife>,
    /// Replacement sets `active` false, closes the PC, then takes this write
    /// lock. Every callback holds a read lock while touching its backend, so
    /// `close_for_session` does not return until old-generation work has drained.
    fence: Arc<tokio::sync::RwLock<()>>,
}

/// Immutable identity assigned by the signaling broker to one RTC attempt.
///
/// Keeping the three binding fields together makes it difficult to
/// accidentally validate a session ID while forwarding a stale generation or
/// a different session ID.
#[derive(Clone)]
pub struct RtcSignalBinding {
    signal_id: String,
    binding_nonce: String,
    generation: String,
    session_id: Uuid,
}

impl RtcSignalBinding {
    pub(crate) fn signal_id(&self) -> &str {
        &self.signal_id
    }

    #[cfg(test)]
    pub fn new(signal_id: String, generation: String, session_id: Uuid) -> Self {
        Self {
            signal_id,
            binding_nonce: "a".repeat(32),
            generation,
            session_id,
        }
    }

    /// Bind a session RTC attempt to both the browser nonce and the durable
    /// daemon-owner generation selected by the signaling server. The
    /// composite key is daemon-local only; signaling responses echo the nonce
    /// and the server restores its own generation token.
    pub fn from_server(
        signal_id: String,
        binding_nonce: String,
        binding_generation: u64,
        session_id: Uuid,
    ) -> Option<Self> {
        if !valid_binding_nonce(&binding_nonce)
            || binding_generation == 0
            || binding_generation > MAX_SAFE_SIGNAL_GENERATION
        {
            return None;
        }
        Some(Self {
            signal_id,
            generation: format!("{binding_generation}:{binding_nonce}"),
            binding_nonce,
            session_id,
        })
    }

    pub fn into_routing_parts(self) -> (String, String, Uuid) {
        (self.signal_id, self.generation, self.session_id)
    }
}

fn valid_binding_nonce(nonce: &str) -> bool {
    nonce.len() == 32
        && nonce
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
}

#[derive(Clone)]
struct BoundRtcSession {
    signaling: RtcSignalBinding,
    session: SessionBinding,
    control: ForwarderControl,
    trust_epoch: u64,
}

struct HostRtcAdmissionContext {
    pair: Option<Arc<pair::PairContext>>,
    trust_epoch: u64,
    out_tx: mpsc::Sender<WsOutbound>,
}

#[derive(Clone)]
struct RtcCallbackGuard {
    active: Arc<AtomicBool>,
    fence: Arc<tokio::sync::RwLock<()>>,
}

#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
enum SessionChannel {
    Pty,
    Control,
}

#[derive(Default)]
struct SessionChannelState {
    pty_seen: bool,
    control_seen: bool,
    pty_open: bool,
    control_open: bool,
    failed: bool,
}

#[derive(Default)]
struct RequiredSessionChannels {
    state: Mutex<SessionChannelState>,
    changed: Notify,
    ready: AtomicBool,
    failed: AtomicBool,
    effects: Arc<tokio::sync::RwLock<()>>,
    control_sender: std::sync::Mutex<Option<ControlSender>>,
}

struct SessionEffectPermit {
    channels: Arc<RequiredSessionChannels>,
    _guard: tokio::sync::OwnedRwLockReadGuard<()>,
}

impl SessionEffectPermit {
    fn valid(&self) -> bool {
        self.channels.ready.load(Ordering::SeqCst) && !self.channels.failed.load(Ordering::SeqCst)
    }
}

struct SessionFailurePermit {
    _guard: tokio::sync::OwnedRwLockWriteGuard<()>,
}

impl RequiredSessionChannels {
    fn ready(&self) -> bool {
        self.ready.load(Ordering::SeqCst) && !self.failed.load(Ordering::SeqCst)
    }

    fn stop(&self) {
        self.failed.store(true, Ordering::SeqCst);
        self.ready.store(false, Ordering::SeqCst);
        self.changed.notify_waiters();
    }

    fn set_control_sender(&self, sender: ControlSender) {
        *self.control_sender.lock().expect("control sender lock") = Some(sender);
    }

    fn control_sender(&self) -> Option<ControlSender> {
        self.control_sender
            .lock()
            .expect("control sender lock")
            .clone()
    }

    async fn permit(self: &Arc<Self>) -> Option<SessionEffectPermit> {
        if !self.ready() {
            return None;
        }
        let guard = Arc::clone(&self.effects).read_owned().await;
        if !self.ready() {
            return None;
        }
        Some(SessionEffectPermit {
            channels: Arc::clone(self),
            _guard: guard,
        })
    }

    async fn register(&self, channel: SessionChannel) -> bool {
        let mut state = self.state.lock().await;
        let seen = match channel {
            SessionChannel::Pty => &mut state.pty_seen,
            SessionChannel::Control => &mut state.control_seen,
        };
        if *seen {
            state.failed = true;
            self.stop();
            return false;
        }
        *seen = true;
        true
    }

    async fn mark_open(&self, channel: SessionChannel) {
        let mut state = self.state.lock().await;
        match channel {
            SessionChannel::Pty => state.pty_open = true,
            SessionChannel::Control => state.control_open = true,
        }
        if !state.failed
            && !self.failed.load(Ordering::SeqCst)
            && state.pty_open
            && state.control_open
        {
            self.ready.store(true, Ordering::SeqCst);
            if self.failed.load(Ordering::SeqCst) {
                self.ready.store(false, Ordering::SeqCst);
            }
        }
        self.changed.notify_waiters();
    }

    async fn fail(self: &Arc<Self>) -> SessionFailurePermit {
        self.stop();
        let mut state = self.state.lock().await;
        state.failed = true;
        self.ready.store(false, Ordering::SeqCst);
        self.changed.notify_waiters();
        drop(state);
        SessionFailurePermit {
            _guard: Arc::clone(&self.effects).write_owned().await,
        }
    }

    async fn wait_ready(&self) -> bool {
        loop {
            let changed = self.changed.notified();
            {
                let state = self.state.lock().await;
                if state.failed || self.failed.load(Ordering::SeqCst) {
                    return false;
                }
                if self.ready() {
                    return true;
                }
            }
            changed.await;
        }
    }
}

fn viewer_id(signal_id: &str, generation: &str) -> String {
    format!("{signal_id}:{generation}")
}

impl RtcSessions {
    pub fn new() -> Self {
        let sessions = Self::default();
        sessions
            .api
            .set(build_api().expect("static WebRTC API configuration"))
            .ok();
        sessions
    }

    pub fn install_ws_sender(&self, sender: mpsc::Sender<WsOutbound>) {
        self.signaling.install(sender);
    }

    pub fn clear_ws_sender(&self) {
        self.signaling.clear();
        self.deferred_pruned.store(false, Ordering::Release);
    }

    pub async fn live_bindings(&self) -> Vec<LiveRtcBinding> {
        let sessions = self.peers.lock().await;
        let mut live = sessions
            .iter()
            .filter(|(_, peer)| peer.pair_channels.is_none())
            .map(|(signal_id, peer)| LiveRtcBinding {
                session_id: signal_id.clone(),
                binding_nonce: generation_nonce(&peer.generation).to_string(),
                binding_generation: peer
                    .generation
                    .split_once(':')
                    .and_then(|(generation, _)| generation.parse().ok())
                    .unwrap_or(0),
                scope_type: "session".to_string(),
                scope_id: peer.session.session_id(),
                protocol: PTY_DATA_CHANNEL_LABEL.to_string(),
                protocol_version: SESSION_RTC_PROTOCOL_VERSION,
            })
            .collect::<Vec<_>>();
        drop(sessions);
        live.extend(
            self.host_peers
                .lock()
                .await
                .iter()
                .map(|(signal_id, peer)| LiveRtcBinding {
                    session_id: signal_id.clone(),
                    binding_nonce: peer.binding.binding_nonce.clone(),
                    binding_generation: peer.binding.binding_generation,
                    scope_type: "host".to_string(),
                    scope_id: peer.binding.host_id,
                    protocol: peer.binding.protocol.clone(),
                    protocol_version: peer.binding.protocol_version,
                }),
        );
        live
    }

    fn deferred(&self) -> std::sync::MutexGuard<'_, HashMap<String, DeferredStatuses>> {
        self.deferred_statuses
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Retry every status held for want of channel room. Runs on the control
    /// connection's heartbeat as the backstop; a status that goes straight
    /// through flushes the rest at once, since the channel has room again.
    /// Waits for registration's ack, which prunes what the server dropped
    /// at reconcile; until then a held goodbye may be for a binding the
    /// server no longer has.
    pub fn flush_deferred_statuses(&self) {
        if !self.deferred_pruned.load(Ordering::Acquire) {
            return;
        }
        self.flush_pending();
    }

    /// Under the lock throughout — a send is a `try_send` — so nothing is
    /// taken out and put back over a goodbye a reaper held meanwhile, or
    /// brought back after a peer leaving service forgot it. The live status
    /// goes first; the goodbye follows only once it has.
    fn flush_pending(&self) {
        self.deferred().retain(|_, slot| {
            if slot.live.as_ref().is_some_and(|frame| self.send_now(frame)) {
                slot.live = None;
            }
            if slot.live.is_none()
                && slot
                    .goodbye
                    .as_ref()
                    .is_some_and(|frame| self.send_now(frame))
            {
                slot.goodbye = None;
            }
            !slot.is_empty()
        });
    }

    /// After registration: replay the goodbyes that still matter, then say
    /// `connected` for every peer that is. `registered` names the bindings
    /// the register frame carried — the server kept exactly those and
    /// dropped the rest — so a held goodbye is replayed only for one of them
    /// (a peer reaped between the frame and its ack is among them, and the
    /// server still holds its binding). A held live status is not: the pass
    /// below says `connected` for every peer that is connected, and for any
    /// other it would only earn an `invalid_frame`.
    pub async fn reannounce_live_statuses(&self, registered: &HashSet<String>) {
        let pending = std::mem::take(&mut *self.deferred());
        self.deferred_pruned.store(true, Ordering::Release);
        for (signal_id, slot) in pending {
            if let Some(goodbye) = slot.goodbye {
                if registered.contains(&signal_id) {
                    self.send_or_defer_status(goodbye);
                }
            }
        }
        let peers = self.peers.lock().await.clone();
        for (signal_id, peer) in peers {
            if peer.pair_channels.is_none() && peer.channels.ready() {
                self.send_or_defer_status(session_status_frame(
                    &signal_id,
                    generation_nonce(&peer.generation),
                    peer.session.session_id(),
                    "connected",
                    None,
                    None,
                ));
            }
        }
        let hosts = self.host_peers.lock().await.clone();
        for (signal_id, peer) in hosts {
            if peer.pc.connection_state() == RTCPeerConnectionState::Connected {
                self.send_or_defer_status(host_status_frame(
                    signal_id,
                    &peer.binding,
                    "connected",
                    None,
                    None,
                ));
            }
        }
    }

    /// Send `frame` now if this connection is registered and its channel has
    /// room. No status goes out before registration is acknowledged: the
    /// server refuses frames before `register`, and one refused would be one
    /// never held.
    fn send_now(&self, frame: &Outbound) -> bool {
        if !self.deferred_pruned.load(Ordering::Acquire) {
            return false;
        }
        let Some(sender) = self.signaling.load() else {
            return false;
        };
        let Ok(text) = serde_json::to_string(frame) else {
            return true;
        };
        sender.try_send(WsOutbound::json(text)).is_ok()
    }

    /// The control connection a frame may go out on now: the live one, once
    /// its registration is acknowledged (the same two conditions as
    /// `send_now`). A peer outlives the control connection its offer
    /// arrived on, so nothing a peer says later may go through a sender
    /// captured at admission — after a reconnect that is a socket nobody
    /// reads.
    fn registered_sender(&self) -> Option<Arc<mpsc::Sender<WsOutbound>>> {
        if !self.deferred_pruned.load(Ordering::Acquire) {
            return None;
        }
        self.signaling.load()
    }

    /// Send a status, or hold it for the next chance. Synchronous: a status
    /// is on its way or held by the time this returns, so nothing that sends
    /// one can be dropped part-way.
    fn send_or_defer_status(&self, frame: Outbound) {
        let key = match &frame {
            Outbound::RtcStatus { session_id, .. } => session_id.clone(),
            _ => return,
        };
        if !self.send_now(&frame) {
            self.defer_status(key, frame);
            return;
        }
        // What went out supersedes what was held: a live status the live
        // slot, a goodbye both. The channel has room, so whatever else is
        // held goes now rather than at the next heartbeat.
        let more = {
            let mut pending = self.deferred();
            if let Some(slot) = pending.get_mut(&key) {
                slot.live = None;
                if status_is_terminal(&frame) {
                    slot.goodbye = None;
                }
                if slot.is_empty() {
                    pending.remove(&key);
                }
            }
            !pending.is_empty()
        };
        if more {
            self.flush_pending();
        }
    }

    /// Hold a status for the next chance to send it, in its slot.
    fn defer_status(&self, key: String, frame: Outbound) {
        self.deferred().entry(key).or_default().hold(frame);
    }

    fn capture_trust_epoch(&self) -> u64 {
        self.trust_epoch.load(Ordering::SeqCst)
    }

    fn trust_epoch_is_current(&self, captured: u64) -> bool {
        self.capture_trust_epoch() == captured
    }

    #[cfg(test)]
    async fn stall_effect(&self, signal_id: &str, point: TestEffectPoint) -> Arc<TestEffectGate> {
        let gate = Arc::new(TestEffectGate::default());
        self.effect_gates
            .lock()
            .await
            .insert((signal_id.to_string(), point), Arc::clone(&gate));
        gate
    }

    #[cfg(test)]
    pub(crate) async fn stall_refusal_send(&self, id: Uuid) -> Arc<TestEffectGate> {
        self.stall_effect(&id.to_string(), TestEffectPoint::RefusalSend)
            .await
    }

    #[cfg(test)]
    pub(crate) async fn stall_next_close_all_for_test(&self) -> Arc<TestEffectGate> {
        let gate = Arc::new(TestEffectGate::default());
        *self.slow_close_all_gate.lock().await = Some(Arc::clone(&gate));
        gate
    }

    #[cfg(test)]
    async fn pause_effect(&self, signal_id: &str, point: TestEffectPoint) {
        let gate = self
            .effect_gates
            .lock()
            .await
            .remove(&(signal_id.to_string(), point));
        if let Some(gate) = gate {
            gate.entered.notify_one();
            gate.release.notified().await;
        }
    }

    #[cfg(test)]
    async fn stall_sender_close(
        &self,
        signal_id: &str,
        channel: SessionChannel,
    ) -> Arc<TestSenderCloseGate> {
        let gate = Arc::new(TestSenderCloseGate::default());
        self.sender_close_gates
            .lock()
            .await
            .insert((signal_id.to_string(), channel), Arc::clone(&gate));
        gate
    }

    pub async fn bind_registered_host_id(&self, host_id: Uuid) -> bool {
        let mut registered = self.registered_host_id.lock().await;
        if registered.is_some_and(|current| current != host_id) {
            return false;
        }
        *registered = Some(host_id);
        true
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn handle_offer(
        &self,
        binding: RtcSignalBinding,
        sdp: String,
        ice_servers: Vec<RtcIceServerConfig>,
        ice_transport_policy: Option<String>,
        ice_restart: bool,
        offer_key: Option<[u8; 32]>,
        registry: SessionRegistry,
        out_tx: mpsc::Sender<WsOutbound>,
        answer_signer: Option<RtcAnswerSigner>,
    ) {
        let trust_epoch = self.capture_trust_epoch();
        let Some(session) = registry.binding_for(binding.session_id) else {
            self.note_refused(RtcCode::SessionEnded);
            send_status(
                &out_tx,
                binding.signal_id,
                binding.binding_nonce,
                binding.session_id,
                "failed",
                Some("session is not running on this daemon"),
                RtcCode::SessionEnded,
            )
            .await;
            return;
        };
        let Some(control) = registry.control_for_binding(session) else {
            self.note_refused(RtcCode::SessionEnded);
            send_status(
                &out_tx,
                binding.signal_id,
                binding.binding_nonce,
                binding.session_id,
                "failed",
                Some("session backend was replaced while binding RTC"),
                RtcCode::SessionEnded,
            )
            .await;
            return;
        };
        let bound = BoundRtcSession {
            signaling: binding,
            session,
            control,
            trust_epoch,
        };

        if let Err(e) = self
            .create_answer(
                bound.clone(),
                sdp,
                ice_servers,
                ice_transport_policy,
                ice_restart,
                offer_key,
                registry,
                out_tx.clone(),
                answer_signer,
            )
            .await
        {
            tracing::warn!(
                session_id = %bound.signaling.session_id,
                signal_id = %bound.signaling.signal_id,
                class = "negotiation",
                "rtc offer failed"
            );
            tracing::debug!(
                session_id = %bound.signaling.session_id,
                signal_id = %bound.signaling.signal_id,
                error = %e,
                "rtc offer failure detail"
            );
            let code = code_of(&e, RtcCode::Other);
            self.note_refused(code);
            send_status(
                &out_tx,
                bound.signaling.signal_id,
                bound.signaling.binding_nonce,
                bound.signaling.session_id,
                "failed",
                Some("RTC negotiation failed"),
                code,
            )
            .await;
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn create_answer(
        &self,
        binding: BoundRtcSession,
        sdp: String,
        ice_servers: Vec<RtcIceServerConfig>,
        ice_transport_policy: Option<String>,
        ice_restart: bool,
        offer_key: Option<[u8; 32]>,
        registry: SessionRegistry,
        out_tx: mpsc::Sender<WsOutbound>,
        answer_signer: Option<RtcAnswerSigner>,
    ) -> Result<()> {
        let remote_ufrag = ice_ufrag(&sdp)
            .ok_or_else(|| refused(RtcCode::BadOffer, "offer SDP has no ICE ufrag"))?;
        // Its own statement: a guard made in an `if let` scrutinee lives to
        // the end of the block (edition 2021), and this one would hold the
        // peer map across a renegotiation and the answer's send.
        let existing = self
            .peers
            .lock()
            .await
            .get(&binding.signaling.signal_id)
            .cloned();
        if let Some(existing) = existing {
            let _restart = existing.restart_lock.lock().await;
            let ufrags = existing.remote_ufrags.lock().await;
            if !restart_offer_is_acceptable(
                ice_restart,
                existing.generation == binding.signaling.generation,
                existing.session == binding.session,
                existing.offer_key,
                offer_key,
                restart_ufrag_is_fresh(&ufrags, &remote_ufrag),
            ) {
                return Err(refused(RtcCode::BadOffer, "rtc restart offer was rejected"));
            }
            drop(ufrags);
            let local_sdp = negotiate(&existing.pc, sdp)
                .await
                .map_err(coded(RtcCode::BadOffer))?;
            existing.remote_ufrags.lock().await.insert(remote_ufrag);
            let (answer_sdp, answer_signed_envelope) = sign_answer(&local_sdp, &answer_signer)
                .context("signing restarted session RTC answer")?;
            send_json(
                &out_tx,
                Outbound::RtcAnswer {
                    session_id: binding.signaling.signal_id,
                    binding_nonce: Some(binding.signaling.binding_nonce),
                    scope_type: Some("session".to_string()),
                    scope_id: Some(binding.signaling.session_id),
                    protocol: Some(PTY_DATA_CHANNEL_LABEL.to_string()),
                    protocol_version: Some(SESSION_RTC_PROTOCOL_VERSION),
                    sdp: answer_sdp,
                    signed_envelope: answer_signed_envelope,
                },
            )
            .await;
            return Ok(());
        }
        if ice_restart {
            return Err(refused(
                RtcCode::BadOffer,
                "rtc restart refers to an unknown binding",
            ));
        }

        let admission_permit = self.peer_admission.try_acquire().ok_or_else(|| {
            refused(
                RtcCode::Capacity,
                "rtc session admission capacity exhausted",
            )
        })?;
        warn_if_no_udp_turn(&ice_servers);
        let api = self.api.get().context("WebRTC API was not initialized")?;
        let pc = Arc::new(
            api.new_peer_connection(RTCConfiguration {
                ice_servers: ice_servers.into_iter().map(to_webrtc_ice_server).collect(),
                ice_transport_policy: parse_ice_transport_policy(ice_transport_policy.as_deref())
                    .map_err(coded(RtcCode::BadOffer))?,
                ..Default::default()
            })
            .await
            .context("creating peer connection")?,
        );
        let life = Arc::new(PeerLife::default());
        let active = Arc::new(AtomicBool::new(true));
        let fence = Arc::new(tokio::sync::RwLock::new(()));
        let channels = Arc::new(RequiredSessionChannels::default());
        let close = Arc::new(PeerCloseCoordinator::default());

        // Linearize peer insertion with backend replacement. Construction and
        // SDP work stay outside this guard, but the captured binding is
        // revalidated while insertion is protected by the same per-session lock
        // used to invalidate the registry entry and scan old peers.
        #[cfg(test)]
        self.peer_insert_attempted.notify_waiters();
        // The transition before the admission lock, as in
        // `attach_pair_channel` and for its reason: a restart holds the
        // transition for seconds, and nothing waits that long holding the
        // lock every offer on the daemon serializes on. One order in both
        // places, or the two deadlock against each other.
        let transition = registry
            .lock_generation_transition(binding.signaling.session_id)
            .await;
        let _admission = self.admission.lock().await;
        if !self.trust_epoch_is_current(binding.trust_epoch) {
            drop(_admission);
            drop(transition);
            let _ = pc.close().await;
            anyhow::bail!("credential trust changed during RTC negotiation");
        }
        if !registry.is_current(binding.session) {
            drop(_admission);
            drop(transition);
            let _ = pc.close().await;
            return Err(refused(
                RtcCode::SessionEnded,
                "session backend was replaced during RTC negotiation",
            ));
        }

        // Track the peer connection BEFORE SDP negotiation so every exit path
        // below can reach it and close it.
        let host_collision = self
            .host_peers
            .lock()
            .await
            .contains_key(&binding.signaling.signal_id);
        let cleanup_collision = self.closing_peers.lock().await.values().any(|closing| {
            closing.signal_id == binding.signaling.signal_id
                && closing.peer.generation == binding.signaling.generation
        });
        let collision_or_capacity = {
            let mut peers = self.peers.lock().await;
            if host_collision
                || cleanup_collision
                || peers.contains_key(&binding.signaling.signal_id)
            {
                true
            } else {
                peers.insert(
                    binding.signaling.signal_id.clone(),
                    RtcPeer {
                        pc: Arc::clone(&pc),
                        pair_channels: None,
                        session: binding.session,
                        generation: binding.signaling.generation.clone(),
                        active: Arc::clone(&active),
                        control: binding.control.clone(),
                        channels: Arc::clone(&channels),
                        close: Arc::clone(&close),
                        offer_key,
                        remote_ufrags: Arc::new(Mutex::new(HashSet::from([remote_ufrag]))),
                        restart_lock: Arc::new(Mutex::new(())),
                        admission: admission_permit,
                        life: Arc::clone(&life),
                        fence: Arc::clone(&fence),
                    },
                );
                false
            }
        };
        drop(_admission);
        drop(transition);
        if collision_or_capacity {
            let _ = pc.close().await;
            anyhow::bail!("rtc session admission rejected");
        }
        self.forget_held_statuses(&binding.signaling.signal_id);

        install_ice_handler(&pc, binding.signaling.clone(), self.signaling.clone());
        #[cfg(test)]
        let pty_send_gate = self
            .pty_send_gates
            .lock()
            .await
            .remove(&binding.signaling.signal_id);
        #[cfg(test)]
        let pty_sender_close_gate = self
            .sender_close_gates
            .lock()
            .await
            .remove(&(binding.signaling.signal_id.clone(), SessionChannel::Pty));
        #[cfg(test)]
        let control_sender_close_gate = self
            .sender_close_gates
            .lock()
            .await
            .remove(&(binding.signaling.signal_id.clone(), SessionChannel::Control));
        pc.on_data_channel(session_data_channel_handler(
            &pc,
            self.clone(),
            binding.clone(),
            registry,
            self.controls.clone(),
            RtcCallbackGuard {
                active: Arc::clone(&active),
                fence,
            },
            channels,
            Arc::clone(&close),
            #[cfg(test)]
            pty_send_gate,
            #[cfg(test)]
            pty_sender_close_gate,
            #[cfg(test)]
            control_sender_close_gate,
            out_tx.clone(),
        ));
        self.install_reaper(&pc, binding.signaling.clone(), Arc::clone(&close), life);

        let local_sdp = match negotiate(&pc, sdp).await {
            Ok(local_sdp) => local_sdp,
            Err(e) => {
                self.close_if_same(
                    &binding.signaling.signal_id,
                    &binding.signaling.generation,
                    &close,
                )
                .await;
                return Err(coded(RtcCode::BadOffer)(e));
            }
        };

        // Sign the negotiated answer when the offer was verified-signed, and
        // never emit a raw sibling SDP alongside it. A signing failure seals
        // the peer rather than downgrading to an unauthenticated answer.
        let (answer_sdp, answer_signed_envelope) = match &answer_signer {
            Some(sign) => match sign(&local_sdp) {
                Ok(wire) => (None, Some(wire)),
                Err(e) => {
                    self.close_if_same(
                        &binding.signaling.signal_id,
                        &binding.signaling.generation,
                        &close,
                    )
                    .await;
                    return Err(e.context("signing session RTC answer"));
                }
            },
            None => (Some(local_sdp), None),
        };

        send_json(
            &out_tx,
            Outbound::RtcAnswer {
                session_id: binding.signaling.signal_id,
                binding_nonce: Some(binding.signaling.binding_nonce),
                scope_type: Some("session".to_string()),
                scope_id: Some(binding.signaling.session_id),
                protocol: Some(PTY_DATA_CHANNEL_LABEL.to_string()),
                protocol_version: Some(SESSION_RTC_PROTOCOL_VERSION),
                sdp: answer_sdp,
                signed_envelope: answer_signed_envelope,
            },
        )
        .await;
        Ok(())
    }

    pub async fn handle_host_offer(
        &self,
        signal: HostRtcSignal,
        sdp: String,
        ice_servers: Vec<RtcIceServerConfig>,
        ice_transport_policy: Option<String>,
        out_tx: mpsc::Sender<WsOutbound>,
        answer_signer: Option<RtcAnswerSigner>,
    ) {
        if signal.protocol_version != Some(1) {
            return;
        }
        let trust_epoch = self.capture_trust_epoch();
        let Some(binding) = signal.binding() else {
            tracing::warn!(signal_id = %signal.signal_id, "rejecting invalid host rtc offer binding");
            return;
        };
        if *self.registered_host_id.lock().await != Some(binding.host_id) {
            tracing::warn!(signal_id = %signal.signal_id, "rejecting host rtc offer for another daemon");
            return;
        }
        if let Err(error) = self
            .create_host_answer(
                signal.signal_id.clone(),
                binding.clone(),
                sdp,
                ice_servers,
                ice_transport_policy,
                HostRtcAdmissionContext {
                    pair: None,
                    trust_epoch,
                    out_tx: out_tx.clone(),
                },
                answer_signer,
            )
            .await
        {
            tracing::warn!(signal_id = %signal.signal_id, class = "negotiation", "host rtc offer failed");
            tracing::debug!(signal_id = %signal.signal_id, %error, "host rtc offer failure detail");
            let code = code_of(&error, RtcCode::Other);
            self.note_refused(code);
            send_host_status(&out_tx, signal.signal_id, &binding, "failed", code).await;
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn create_host_answer(
        &self,
        signal_id: String,
        binding: HostRtcBinding,
        sdp: String,
        ice_servers: Vec<RtcIceServerConfig>,
        ice_transport_policy: Option<String>,
        admission: HostRtcAdmissionContext,
        answer_signer: Option<RtcAnswerSigner>,
    ) -> Result<()> {
        if let Some(pair) = &admission.pair {
            if self
                .restart_pair(
                    &signal_id,
                    &binding,
                    pair,
                    &sdp,
                    &answer_signer,
                    &admission.out_tx,
                )
                .await?
            {
                return Ok(());
            }
        }
        // What would refuse this offer under the admission lock below is
        // checked here first, before a peer connection is built for nothing:
        // a signal id already in use, and the cap — a slot from it if one is
        // free, failing that the slot the device's own superseded connection
        // holds, taken below. The checks under the lock are the ones that
        // decide.
        anyhow::ensure!(
            !self.signal_id_in_use(&signal_id).await,
            "host rtc session admission rejected"
        );
        let mut admission_permit = self.peer_admission.try_acquire();
        if admission_permit.is_none() {
            let device_has_pair = match &admission.pair {
                Some(pair) => self.device_has_pair(pair.device_key).await,
                None => false,
            };
            if !device_has_pair {
                return Err(refused(
                    RtcCode::Capacity,
                    "rtc session admission capacity exhausted",
                ));
            }
        }
        warn_if_no_udp_turn(&ice_servers);
        let api = self.api.get().context("WebRTC API was not initialized")?;
        let pc = Arc::new(
            api.new_peer_connection(RTCConfiguration {
                ice_servers: ice_servers.into_iter().map(to_webrtc_ice_server).collect(),
                ice_transport_policy: parse_ice_transport_policy(ice_transport_policy.as_deref())
                    .map_err(coded(RtcCode::BadOffer))?,
                ..Default::default()
            })
            .await
            .context("creating host peer connection")?,
        );

        let _admission = self.admission.lock().await;
        if !self.trust_epoch_is_current(admission.trust_epoch) {
            drop(_admission);
            let _ = pc.close().await;
            anyhow::bail!("credential trust changed during host RTC negotiation");
        }
        // The previous connection for this device leaves the host map here,
        // under the admission lock, so the new one is the only pair for the
        // device from the first observable moment. Its transport closes in a
        // tracked task once the lock is released: every offer on this daemon
        // serializes on that lock, this offer's answer is queued behind this
        // function, and a close waiting on a device that will never answer
        // must stall neither.
        // A collision refuses this offer whatever else is true; it must not
        // cost the device the connection it already has.
        if self.signal_id_in_use(&signal_id).await {
            drop(_admission);
            let _ = pc.close().await;
            anyhow::bail!("host rtc session admission rejected");
        }
        // A slot may have come free since the check above — the device's
        // own previous connection reaped meanwhile, say — and one from the
        // cap is taken before the superseded connection's, so that device
        // is not refused for a slot that is there.
        if admission_permit.is_none() {
            admission_permit = self.peer_admission.try_acquire();
        }
        #[cfg(test)]
        if let Some(pair) = &admission.pair {
            self.pause_effect(
                &pair::device_key_hex(&pair.device_key),
                TestEffectPoint::HostAdmissionTake,
            )
            .await;
        }
        let superseded = match &admission.pair {
            Some(pair) => self.take_device_pair(pair.device_key).await,
            None => Vec::new(),
        };
        if admission_permit.is_none() {
            admission_permit = superseded
                .iter()
                .find_map(|host| host.peer.admission.transfer());
        }
        if admission_permit.is_none() {
            // The device's own connection may have been reaped since the
            // cap was last asked — the reaper takes it without this lock,
            // and its slot went back to the cap with nothing here to take
            // over — so the cap is asked once more before this offer is
            // refused for a slot that is there.
            admission_permit = self.peer_admission.try_acquire();
        }
        let Some(admission_permit) = admission_permit else {
            // The cap is full and the device held no slot: what was taken
            // is closed, not dropped.
            drop(_admission);
            for host in &superseded {
                host.peer.admission.retire();
            }
            self.spawn_host_closes(superseded).await;
            let _ = pc.close().await;
            return Err(refused(
                RtcCode::Capacity,
                "rtc session admission capacity exhausted",
            ));
        };
        let life = Arc::new(PeerLife::default());
        let admitted = {
            let mut hosts = self.host_peers.lock().await;
            // A collision was refused above under the admission lock, which
            // every inserter into either map takes; the host cap is all
            // that is left to ask.
            if hosts.len() >= MAX_HOST_RTC_PEERS {
                false
            } else {
                hosts.insert(
                    signal_id.clone(),
                    HostRtcPeer {
                        pc: Arc::clone(&pc),
                        binding: binding.clone(),
                        pair: admission.pair.clone(),
                        admission: admission_permit,
                        life: Arc::clone(&life),
                    },
                );
                true
            }
        };
        drop(_admission);
        // Whatever slot the superseded pair still holds — none, if it moved to
        // this peer — goes back to the cap now; its transport closes later.
        for host in &superseded {
            host.peer.admission.retire();
        }
        self.spawn_host_closes(superseded).await;
        if !admitted {
            let _ = pc.close().await;
            return Err(refused(
                RtcCode::Capacity,
                "host rtc session admission rejected",
            ));
        }
        self.forget_held_statuses(&signal_id);

        install_host_ice_handler(
            &pc,
            signal_id.clone(),
            binding.clone(),
            self.signaling.clone(),
        );
        if let Some(pair) = admission.pair.clone() {
            self.install_pair_channels(&pc, signal_id.clone(), binding.clone(), pair);
        } else {
            install_host_data_channel_handler(
                &pc,
                signal_id.clone(),
                binding.clone(),
                self.signaling.clone(),
                None,
            );
        }
        self.install_host_reaper(&pc, signal_id.clone(), life);
        self.install_host_acceptor_watch(&pc, signal_id.clone());

        let local_sdp = match negotiate(&pc, sdp).await {
            Ok(sdp) => sdp,
            Err(error) => {
                self.retire_host_if_same(&signal_id, &pc, None).await;
                return Err(coded(RtcCode::BadOffer)(error));
            }
        };
        // Sign the negotiated host answer when the offer was verified-signed;
        // never emit a raw sibling SDP. A signing failure seals the peer.
        let (answer_sdp, answer_signed_envelope) = match &answer_signer {
            Some(sign) => match sign(&local_sdp) {
                Ok(wire) => (None, Some(wire)),
                Err(e) => {
                    self.retire_host_if_same(&signal_id, &pc, None).await;
                    return Err(e.context("signing host RTC answer"));
                }
            },
            None => (Some(local_sdp), None),
        };
        send_json(
            &admission.out_tx,
            Outbound::RtcAnswer {
                session_id: signal_id,
                binding_nonce: Some(binding.binding_nonce),
                scope_type: Some("host".to_string()),
                scope_id: Some(binding.host_id),
                protocol: Some(binding.protocol),
                protocol_version: Some(binding.protocol_version),
                sdp: answer_sdp,
                signed_envelope: answer_signed_envelope,
            },
        )
        .await;
        Ok(())
    }

    fn install_host_reaper(
        &self,
        pc: &Arc<RTCPeerConnection>,
        signal_id: String,
        life: Arc<PeerLife>,
    ) {
        let weak = Arc::downgrade(pc);
        {
            let sessions = self.clone();
            let signal_id = signal_id.clone();
            let weak = weak.clone();
            let life = Arc::clone(&life);
            tokio::spawn(async move {
                tokio::time::sleep(RTC_CONNECT_TIMEOUT).await;
                let Some(pc) = weak.upgrade() else { return };
                if sessions.never_connected(&pc, &life) {
                    let reason = RetireReason {
                        code: RtcCode::NeverConnected,
                        message: "never connected",
                    };
                    sessions
                        .retire_host_if_same(&signal_id, &pc, Some(reason))
                        .await;
                }
            });
        }
        pc.on_peer_connection_state_change(self.host_reaper_handler(signal_id, weak, life));
    }

    /// The host reaper's half that follows the connection's state, and owns
    /// every peer that has connected: a failed connection is retired at
    /// once, a disconnected one if it is still disconnected after the grace,
    /// and one that closed while its peer is still in the host map at once.
    /// The daemon's own closes take a peer out of the map before they close
    /// it, so the last is a protocol-1 host peer whose handler refused a
    /// channel (`install_host_data_channel_handler`), which the acceptor
    /// watch retires too when it hears first; both say the same. An ICE
    /// restart that never completes is `failed` in ICE's own time.
    fn host_reaper_handler(
        &self,
        signal_id: String,
        weak: Weak<RTCPeerConnection>,
        life: Arc<PeerLife>,
    ) -> OnPeerConnectionStateChangeHdlrFn {
        let sessions = self.clone();
        Box::new(move |state| {
            let sessions = sessions.clone();
            let signal_id = signal_id.clone();
            let weak = weak.clone();
            let life = Arc::clone(&life);
            Box::pin(async move {
                if state == RTCPeerConnectionState::Connected {
                    life.connected(None);
                    if let Some(pc) = weak.upgrade() {
                        let relayed = log_selected_candidate_pair(&pc, "host", &signal_id).await;
                        life.connected(relayed);
                    }
                }
                let (delay, reason) = match state {
                    RTCPeerConnectionState::Failed => (
                        Duration::ZERO,
                        RetireReason {
                            code: RtcCode::IceFailed,
                            message: "failed",
                        },
                    ),
                    RTCPeerConnectionState::Disconnected => (
                        RTC_DISCONNECTED_GRACE,
                        RetireReason {
                            code: RtcCode::Disconnected,
                            message: "stayed disconnected",
                        },
                    ),
                    RTCPeerConnectionState::Closed => (
                        Duration::ZERO,
                        RetireReason {
                            code: RtcCode::AcceptorEnded,
                            message: "data channel acceptor ended",
                        },
                    ),
                    _ => return,
                };
                let Some(pc) = weak.upgrade() else { return };
                // From a task of its own: a close's state change is reported
                // from inside that close.
                tokio::spawn(async move {
                    tokio::time::sleep(delay).await;
                    // A close the daemon started took its peer out of the map
                    // first and owns it: nothing to say, not even at debug.
                    if state == RTCPeerConnectionState::Closed
                        && !sessions
                            .host_peers
                            .lock()
                            .await
                            .get(&signal_id)
                            .is_some_and(|peer| Arc::ptr_eq(&peer.pc, &pc))
                    {
                        return;
                    }
                    if state != RTCPeerConnectionState::Disconnected
                        || sessions.reaper_state(&pc) == RTCPeerConnectionState::Disconnected
                    {
                        sessions
                            .retire_host_if_same(&signal_id, &pc, Some(reason))
                            .await;
                    }
                });
            })
        })
    }

    /// Whether the connect timer retires this peer: it has never connected
    /// and is not connected now (the handler that marks a connection may
    /// not have run yet). A peer that has connected is never the connect
    /// timer's, whatever its state when the timer fires; it is the state
    /// handler's.
    fn never_connected(&self, pc: &Arc<RTCPeerConnection>, life: &PeerLife) -> bool {
        !life.has_connected() && self.reaper_state(pc) != RTCPeerConnectionState::Connected
    }

    /// A peer's connection state as its reaper reads it. A test reports the
    /// states of a transport that never leaves `new` on its own
    /// (`report_state`), and the reaper reads what it reported.
    fn reaper_state(&self, pc: &Arc<RTCPeerConnection>) -> RTCPeerConnectionState {
        #[cfg(test)]
        if let Some(state) = self
            .reported_states
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .get(&(Arc::as_ptr(pc) as usize))
        {
            return *state;
        }
        pc.connection_state()
    }

    /// Retire a host peer whose data channel acceptor has ended. The
    /// acceptor ends when the SCTP association does, and an association can
    /// end under a transport that stays connected: the device's SCTP went
    /// away, or this side's write loop closed it over a send error ICE
    /// itself recovers from. Nothing opens on such a peer again, and the
    /// reaper, which watches the connection state, never hears of it — the
    /// device goes on retrying channels on a connection it believes healthy.
    /// So the peer leaves the host map here and the server hears
    /// `unavailable`, which a device answers with a new connection. A peer
    /// this daemon is closing has, as a rule, left the map before its
    /// association stopped, and for it this does nothing. The exception is
    /// a protocol-1 host peer whose handler refuses a channel
    /// (`install_host_data_channel_handler`): it closes the connection with
    /// the peer still in the map, and whichever of this and the reaper hears
    /// first retires it and says `unavailable`, which is true of a
    /// connection that is gone, with the same code and message. Whether this
    /// hears of it depends on whether the acceptor sees its association
    /// close before the transport's stop wakes it; the reaper hears of it
    /// once the close reports `closed`, which that close, stopping the
    /// association first, does without the device's help. A device's own
    /// close ends the association too when word of it arrives — an SCTP
    /// ABORT or SHUTDOWN, a DTLS close_notify — so this is also what retires
    /// such a peer, ahead of the reaper's grace, logged at info and as
    /// `acceptor_ended`. Nothing here tells that close from one of this
    /// side's: the handler is given `ErrStreamClosed` however the association
    /// ended, the vendored SCTP keeps no cause (it warns of an ABORT and of a
    /// read that failed, and of a SHUTDOWN not at all), and the DTLS crate
    /// ends a read on a close_notify with the error it gives any fatal
    /// alert, one this side raised included.
    fn install_host_acceptor_watch(&self, pc: &Arc<RTCPeerConnection>, signal_id: String) {
        let sessions = self.clone();
        let weak = Arc::downgrade(pc);
        pc.sctp().on_error(Box::new(move |error| {
            let sessions = sessions.clone();
            let signal_id = signal_id.clone();
            let weak = weak.clone();
            Box::pin(async move {
                let Some(pc) = weak.upgrade() else { return };
                let reason = RetireReason {
                    code: RtcCode::AcceptorEnded,
                    message: "data channel acceptor ended",
                };
                if sessions
                    .retire_host_if_same(&signal_id, &pc, Some(reason))
                    .await
                {
                    tracing::info!(
                        signal_id = %signal_id,
                        %error,
                        "host rtc peer retired: its data channel acceptor ended while the peer was in service"
                    );
                }
            })
        }));
    }

    /// Whether `signal_id` names a host or session peer already — what
    /// refuses an offer under the admission lock, and what a precheck asks
    /// before a peer connection is built.
    async fn signal_id_in_use(&self, signal_id: &str) -> bool {
        let hosts = self.host_peers.lock().await;
        hosts.contains_key(signal_id) || self.peers.lock().await.contains_key(signal_id)
    }

    /// Whether a host peer paired with `device_key` is in the host map — the
    /// slot a device at the cap reconnects on.
    async fn device_has_pair(&self, device_key: [u8; 32]) -> bool {
        self.host_peers.lock().await.values().any(|peer| {
            peer.pair
                .as_ref()
                .is_some_and(|held| held.device_key == device_key)
        })
    }

    /// Remove `signal_id` from the host map if `keep` says it is still the
    /// peer the caller means, retiring it and taking its attachments out of
    /// service as it leaves — all under the host lock, so nothing attaches
    /// to it afterwards. Returns it for the caller to close.
    async fn take_host_where(
        &self,
        signal_id: &str,
        keep: impl FnOnce(&HostRtcPeer) -> bool,
        slot: SlotDisposition,
    ) -> Option<RetiredHost> {
        let mut hosts = self.host_peers.lock().await;
        let peer = hosts
            .get(signal_id)
            .is_some_and(keep)
            .then(|| hosts.remove(signal_id))
            .flatten()?;
        match slot {
            SlotDisposition::Release => retire_host_peer(&peer),
            SlotDisposition::Keep => fence_host_peer(&peer),
        }
        // The retire flag is set; the sweep needs only the peer-map lock, and
        // the attach path checks the flag under that same lock. Nothing else
        // on the host map has to wait for a sweep of up to a hundred
        // attachments.
        drop(hosts);
        self.forget_held_live_status(signal_id);
        let children = self.detach_pair_children(&peer.pc).await;
        Some(RetiredHost {
            signal_id: signal_id.to_string(),
            peer,
            children,
            sessions: self.clone(),
            handed_off: false,
        })
    }

    /// Take every host peer, each through `take_host_where`, so each leaves
    /// with its attachments detached and its slot returned.
    async fn take_all_hosts(&self) -> Vec<RetiredHost> {
        let ids = self
            .host_peers
            .lock()
            .await
            .keys()
            .cloned()
            .collect::<Vec<_>>();
        let mut retired = Vec::with_capacity(ids.len());
        for id in ids {
            if let Some(host) = self
                .take_host_where(&id, |_| true, SlotDisposition::Release)
                .await
            {
                retired.push(host);
            }
        }
        retired
    }

    async fn take_host_if_same(
        &self,
        signal_id: &str,
        pc: &Arc<RTCPeerConnection>,
    ) -> Option<RetiredHost> {
        self.take_host_where(
            signal_id,
            |peer| Arc::ptr_eq(&peer.pc, pc),
            SlotDisposition::Release,
        )
        .await
    }

    /// Take `signal_id` out of the host map if it is still `pc`, and close
    /// it in a tracked task. Without a `reason` — a negotiation that failed
    /// after admission — nothing is announced: the offer's own `failed` says
    /// it all. With one — the reaper's — the server hears `unavailable`
    /// for its binding first, for the same reason as `reap_session_peer` —
    /// and here it matters more, since a shared device connection's browser
    /// never sends `rtc.close` for it at all. Not `failed`: to the device
    /// that is a refusal of its offer and it drops its trust verdict;
    /// `unavailable` is a connection that is gone, which it answers by
    /// building a new one. Returns whether this call was the one that took
    /// the peer out of the map.
    async fn retire_host_if_same(
        &self,
        signal_id: &str,
        pc: &Arc<RTCPeerConnection>,
        reason: Option<RetireReason>,
    ) -> bool {
        let Some(retired) = self.take_host_if_same(signal_id, pc).await else {
            tracing::debug!(
                signal_id,
                reason = ?reason.map(|reason| reason.message),
                "host rtc peer already left the map; its teardown is owned elsewhere"
            );
            return false;
        };
        if let Some(RetireReason { code, message }) = reason {
            tracing::debug!(signal_id, reason = message, "host rtc peer reaped");
            self.note_retired("host", signal_id, code, &retired.peer.life);
            self.send_or_defer_status(host_status_frame(
                signal_id.to_string(),
                &retired.peer.binding,
                "unavailable",
                Some(message),
                Some(code),
            ));
        }
        self.spawn_host_closes(vec![retired]).await;
        true
    }

    /// The whole of a retired host peer's teardown, in order: its
    /// attachments settle, then its transport closes. Runs in a tracked
    /// cleanup task — never on the offer path, never under the admission
    /// lock — and is counted in the gauge's `host_closing` throughout.
    async fn close_retired_host_peer(&self, retired: RetiredHost) {
        let _counted = HostClosing::begin(&self.host_closing);
        let (signal_id, peer, children) = retired.into_parts();
        // The attachments are claimed and in the closing map from the moment
        // their host was taken; they settle whatever becomes of this
        // teardown, a panic in it included — the panic is caught, and what
        // it left unsettled settles after it.
        let children = std::sync::Mutex::new(Some(children));
        let take_children = || {
            children
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
                .take()
                .unwrap_or_default()
        };
        let teardown = std::panic::AssertUnwindSafe(async {
            #[cfg(test)]
            self.pause_effect(&signal_id, TestEffectPoint::HostRetire)
                .await;
            #[cfg(test)]
            if self.injected_cleanup_panics.lock().await.remove(&signal_id) {
                panic!("injected host teardown panic");
            }
            // The association stops before the attachments settle: each
            // one's channel close queues behind whatever writer the peer
            // left stuck, and only the closed association lets that writer
            // go. Otherwise every attachment waits out its whole deadline
            // against a silent peer. The transport close below stops it
            // again, harmlessly.
            settle_with_watchdog(
                tokio::time::Instant::now(),
                async {
                    let _ = peer.pc.sctp().stop().await;
                },
                |pending| {
                    tracing::warn!(
                        signal_id = %signal_id,
                        pending_secs = pending.as_secs(),
                        "host rtc peer association stop still pending; its admission slot was returned when it left the host map"
                    );
                },
                |elapsed| {
                    tracing::info!(
                        signal_id = %signal_id,
                        elapsed_secs = elapsed.as_secs(),
                        "host rtc peer association stop settled late"
                    );
                },
            )
            .await;
            self.settle_detached_peers(take_children()).await;
            self.close_host_transport(&signal_id, &peer.pc).await;
        });
        if futures_util::FutureExt::catch_unwind(teardown)
            .await
            .is_err()
        {
            tracing::error!(
                signal_id = %signal_id,
                "host rtc peer teardown panicked; its attachments settle and its transport closes regardless"
            );
            self.settle_detached_peers(take_children()).await;
            self.close_host_transport(&signal_id, &peer.pc).await;
        }
    }

    /// Close a host peer's transport, naming it in the journal while the
    /// close outlives the teardown watchdog. The peer's admission slot is
    /// already back in the cap by the time this runs.
    async fn close_host_transport(&self, signal_id: &str, pc: &Arc<RTCPeerConnection>) {
        #[cfg(test)]
        self.pause_effect(signal_id, TestEffectPoint::HostTransportClose)
            .await;
        settle_with_watchdog(
            tokio::time::Instant::now(),
            pair::stop_then_close(pc),
            |pending| {
                tracing::warn!(
                    signal_id,
                    pending_secs = pending.as_secs(),
                    "host rtc peer transport close still pending; its admission slot was returned when it left the host map"
                );
            },
            |elapsed| {
                tracing::info!(
                    signal_id,
                    elapsed_secs = elapsed.as_secs(),
                    "host rtc peer transport close settled late"
                );
            },
        )
        .await;
    }

    /// Close retired host peers in tracked tasks. Returns one receiver per
    /// peer that completes when that peer's close settles, for a caller that
    /// wants to wait a bounded time for them.
    async fn spawn_host_closes(&self, retired: Vec<RetiredHost>) -> Vec<oneshot::Receiver<()>> {
        if retired.is_empty() {
            return Vec::new();
        }
        let mut settled = Vec::with_capacity(retired.len());
        let mut tasks = self.peer_cleanup_tasks.lock().await;
        reap_finished(&mut tasks);
        for host in retired {
            let (done_tx, done_rx) = oneshot::channel();
            settled.push(done_rx);
            let sessions = self.clone();
            tasks.spawn(async move {
                sessions.close_retired_host_peer(host).await;
                let _ = done_tx.send(());
            });
        }
        settled
    }

    /// Close retired host peers in tracked tasks and wait for them until
    /// `deadline`. Whatever is still closing afterwards is counted in the
    /// gauge and named by the watchdog; nothing here waits for it.
    async fn close_host_peers_until(
        &self,
        retired: Vec<RetiredHost>,
        deadline: tokio::time::Instant,
    ) {
        for settled in self.spawn_host_closes(retired).await {
            let _ = tokio::time::timeout_at(deadline, settled).await;
        }
    }

    pub async fn handle_host_candidate(&self, signal: HostRtcSignal, candidate: Value) {
        let Some(binding) = signal.binding() else {
            return;
        };
        let Some(peer) = self.host_peers.lock().await.get(&signal.signal_id).cloned() else {
            return;
        };
        if peer.binding != binding {
            tracing::warn!(signal_id = %signal.signal_id, "ignoring stale host rtc candidate binding");
            return;
        }
        if let Ok(candidate) = serde_json::from_value::<RTCIceCandidateInit>(candidate) {
            let candidate = resolve_mdns_candidate(candidate).await;
            if let Err(error) = peer.pc.add_ice_candidate(candidate).await {
                tracing::debug!(signal_id = %signal.signal_id, %error, "adding host rtc candidate failed");
            }
        }
    }

    pub async fn close_host(&self, signal: HostRtcSignal) {
        let Some(binding) = signal.binding() else {
            return;
        };
        if let Some(retired) = self
            .take_host_where(
                &signal.signal_id,
                |peer| peer.binding == binding,
                SlotDisposition::Release,
            )
            .await
        {
            self.spawn_host_closes(vec![retired]).await;
        }
    }

    /// Self-defense against missed `rtc.close` signals: close the peer if it
    /// fails, stays disconnected past a grace period, or never connects at
    /// all. The handlers hold only weak references so they don't keep the
    /// peer connection (and its sockets) alive on their own.
    fn install_reaper(
        &self,
        pc: &Arc<RTCPeerConnection>,
        binding: RtcSignalBinding,
        close: Arc<PeerCloseCoordinator>,
        life: Arc<PeerLife>,
    ) {
        let weak = Arc::downgrade(pc);

        {
            let sessions = self.clone();
            let binding = binding.clone();
            let weak = weak.clone();
            let close = Arc::clone(&close);
            let life = Arc::clone(&life);
            tokio::spawn(async move {
                tokio::time::sleep(RTC_CONNECT_TIMEOUT).await;
                let Some(pc) = weak.upgrade() else { return };
                if sessions.never_connected(&pc, &life) {
                    tracing::debug!(
                        session_id = %binding.session_id,
                        signal_id = %binding.signal_id,
                        "rtc peer never connected; reaping"
                    );
                    let deadline = close.initiate();
                    let reason = RetireReason {
                        code: RtcCode::NeverConnected,
                        message: "never connected",
                    };
                    sessions
                        .reap_session_peer(&binding, &close, deadline, reason)
                        .await;
                }
            });
        }

        pc.on_peer_connection_state_change(self.session_reaper_handler(binding, weak, close, life));
    }

    /// The session reaper's half that follows the connection's state, and
    /// owns every peer that has connected: a failed connection is retired at
    /// once and a disconnected one if it is still disconnected after the
    /// grace. An ICE restart that never completes is `failed` in ICE's own
    /// time. A session peer's connection closes only after a close has
    /// claimed the peer, so a closed one is that close's.
    fn session_reaper_handler(
        &self,
        binding: RtcSignalBinding,
        weak: Weak<RTCPeerConnection>,
        close: Arc<PeerCloseCoordinator>,
        life: Arc<PeerLife>,
    ) -> OnPeerConnectionStateChangeHdlrFn {
        let sessions = self.clone();
        Box::new(move |state| {
            let sessions = sessions.clone();
            let binding = binding.clone();
            let weak = weak.clone();
            let close = Arc::clone(&close);
            let life = Arc::clone(&life);
            let initiating_deadline =
                (state == RTCPeerConnectionState::Failed).then(|| close.initiate());
            Box::pin(async move {
                if state == RTCPeerConnectionState::Connected {
                    life.connected(None);
                    if let Some(pc) = weak.upgrade() {
                        let relayed =
                            log_selected_candidate_pair(&pc, "session", &binding.signal_id).await;
                        life.connected(relayed);
                    }
                }
                match state {
                    RTCPeerConnectionState::Failed => {
                        if weak.upgrade().is_none() {
                            return;
                        }
                        let deadline = initiating_deadline.expect("failed state deadline");
                        // Close from a separate task: closing the peer from
                        // inside its own event handler can deadlock.
                        tokio::spawn(async move {
                            tracing::debug!(
                                session_id = %binding.session_id,
                                signal_id = %binding.signal_id,
                                "rtc peer failed; reaping"
                            );
                            let reason = RetireReason {
                                code: RtcCode::IceFailed,
                                message: "failed",
                            };
                            sessions
                                .reap_session_peer(&binding, &close, deadline, reason)
                                .await;
                        });
                    }
                    RTCPeerConnectionState::Disconnected => {
                        let Some(pc) = weak.upgrade() else { return };
                        tokio::spawn(async move {
                            tokio::time::sleep(RTC_DISCONNECTED_GRACE).await;
                            if sessions.reaper_state(&pc) == RTCPeerConnectionState::Disconnected {
                                let deadline = close.initiate();
                                tracing::debug!(
                                    session_id = %binding.session_id,
                                    signal_id = %binding.signal_id,
                                    "rtc peer stayed disconnected; reaping"
                                );
                                let reason = RetireReason {
                                    code: RtcCode::Disconnected,
                                    message: "stayed disconnected",
                                };
                                sessions
                                    .reap_session_peer(&binding, &close, deadline, reason)
                                    .await;
                            }
                        });
                    }
                    _ => {}
                }
            })
        })
    }

    /// The reaper's close of a session peer that died on its own: the server
    /// hears `unavailable` for the binding, once this call has claimed the
    /// peer — a peer the browser already closed is the server's to forget,
    /// and a second word about it only earns an `invalid_frame`. The browser
    /// never says so for a connection that is already gone, and the server's
    /// binding — which counts against its per-browser and per-user caps —
    /// would otherwise outlive the peer until its TTL or this daemon's next
    /// registration.
    async fn reap_session_peer(
        &self,
        binding: &RtcSignalBinding,
        close: &Arc<PeerCloseCoordinator>,
        deadline: tokio::time::Instant,
        reason: RetireReason,
    ) {
        // Reapers are installed on session peers only; a pair's attachments
        // live and die with their host peer.
        debug_assert!(!pair::is_session(&binding.signal_id));
        let announce = SessionRetirement {
            frame: session_status_frame(
                &binding.signal_id,
                &binding.binding_nonce,
                binding.session_id,
                "unavailable",
                Some(reason.message),
                Some(reason.code),
            ),
            code: reason.code,
        };
        self.close_if_same_until_announcing(
            &binding.signal_id,
            &binding.generation,
            close,
            deadline,
            Some(announce),
        )
        .await;
    }

    /// The claim, the word to the server, and the awaited settle, in that
    /// order: the announcement goes out only if this call is the one that
    /// claims the peer. Returns whether it was.
    async fn detach_announce_settle(
        &self,
        signal_id: &str,
        peer: RtcPeer,
        upload_deadline: tokio::time::Instant,
        announce: Option<SessionRetirement>,
    ) -> bool {
        if !self.detach_peer(signal_id, &peer).await {
            return false;
        }
        if let Some(SessionRetirement { frame, code }) = announce {
            self.note_retired("session", signal_id, code, &peer.life);
            self.send_or_defer_status(frame);
        }
        self.settle_detached_peer(signal_id, peer, upload_deadline)
            .await;
        true
    }

    /// Close `pc`, removing its map entry only if the entry still refers to
    /// this same instance (a newer offer may have replaced it).
    fn schedule_close_if_same(
        &self,
        signal_id: &str,
        generation: &str,
        close: &Arc<PeerCloseCoordinator>,
    ) {
        let upload_deadline = close.initiate();
        let sessions = self.clone();
        let signal_id = signal_id.to_string();
        let generation = generation.to_string();
        let close = Arc::clone(close);
        tokio::spawn(async move {
            sessions
                .close_if_same_until_announcing(
                    &signal_id,
                    &generation,
                    &close,
                    upload_deadline,
                    None,
                )
                .await;
        });
    }

    /// Close the peer `close` belongs to, announcing nothing. The
    /// coordinator is per peer, so initiating a deadline for one that has
    /// already left the maps is inert.
    async fn close_if_same(
        &self,
        signal_id: &str,
        generation: &str,
        close: &Arc<PeerCloseCoordinator>,
    ) {
        self.close_if_same_until_announcing(signal_id, generation, close, close.initiate(), None)
            .await;
    }

    /// `close_if_same_until`, sending `announce` to the server if — and only
    /// if — this call is the one that claims the peer's teardown. The peer is
    /// the one `close` belongs to: the close coordinator is the one handle
    /// unique to a peer. A pair's attachments share their host's transport
    /// and generation, and a view re-attached under the same id while its old
    /// attachment was still closing is a different peer, which this call
    /// leaves alone.
    async fn close_if_same_until_announcing(
        &self,
        signal_id: &str,
        generation: &str,
        close: &Arc<PeerCloseCoordinator>,
        upload_deadline: tokio::time::Instant,
        announce: Option<SessionRetirement>,
    ) {
        let active_session = {
            let peers = self.peers.lock().await;
            peers
                .get(signal_id)
                .filter(|current| Arc::ptr_eq(&current.close, close))
                .map(|peer| peer.session)
        };
        let closing_peer = if active_session.is_none() {
            self.closing_peers
                .lock()
                .await
                .get(&closing_key(close))
                .map(|closing| closing.peer.clone())
        } else {
            None
        };
        // A peer in neither map, or already closing, has a teardown that some
        // other caller owns: it runs the transport close, counts it, and
        // watches it. A second close of the same transport would not be
        // cancel-safe — `RTCPeerConnection::close` marks the connection
        // closed before it does anything, so a duplicate dropped at a deadline
        // would turn the owner's close into a no-op and leak the sockets
        // silently. Nothing here touches the transport.
        let Some(session) =
            active_session.or_else(|| closing_peer.as_ref().map(|peer| peer.session))
        else {
            return;
        };
        if let Some(peer) = closing_peer {
            debug_assert_eq!(peer.close.initiate(), upload_deadline);
            self.uploads
                .cancel_viewer_now(peer.session, &viewer_id(signal_id, &peer.generation));
            return;
        }
        let closer = self.session_closer(session).await;
        let _closing = closer.lock().await;
        let peer = {
            let peers = self.peers.lock().await;
            peers
                .get(signal_id)
                .filter(|current| Arc::ptr_eq(&current.close, close))
                .cloned()
        };
        if let Some(peer) = peer {
            debug_assert_eq!(peer.generation, generation);
            self.detach_announce_settle(signal_id, peer, upload_deadline, announce)
                .await;
            self.remove_if_same(signal_id, close).await;
        }
    }

    /// Remove `signal_id` from the peer map if its entry is still the peer
    /// `close` belongs to — not a replacement admitted under the same id
    /// while that peer settled.
    async fn remove_if_same(&self, signal_id: &str, close: &Arc<PeerCloseCoordinator>) {
        let mut peers = self.peers.lock().await;
        if peers
            .get(signal_id)
            .is_some_and(|current| Arc::ptr_eq(&current.close, close))
        {
            peers.remove(signal_id);
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn send_session_peer_status(
        &self,
        out_tx: &mpsc::Sender<WsOutbound>,
        signal_id: &str,
        generation: &str,
        close: &Arc<PeerCloseCoordinator>,
        active: &Arc<AtomicBool>,
        channels: &Arc<RequiredSessionChannels>,
        binding_nonce: &str,
        session_id: Uuid,
        status: &str,
        message: Option<&str>,
        code: Option<RtcCode>,
    ) -> bool {
        if status == "failed" {
            // A failed attach was silent at info level: the browser saw only
            // a pane that never opened. Name the reason where the operator
            // looks first.
            tracing::warn!(
                %session_id,
                signal_id,
                reason = message.unwrap_or("unspecified"),
                "session peer attach failed"
            );
        } else {
            tracing::debug!(%session_id, signal_id, status, "session peer status");
        }
        let current = self
            .peers
            .lock()
            .await
            .get(signal_id)
            .is_some_and(|current| {
                current.generation == generation
                    && Arc::ptr_eq(&current.close, close)
                    && current.session.session_id() == session_id
            });
        if !current {
            // Not the resident peer any more: whoever replaced or removed it
            // owns its teardown and its transport close.
            channels.stop();
            active.store(false, Ordering::Release);
            return false;
        }
        let _ = out_tx;
        if pair::is_session(signal_id) {
            return true;
        }
        if let Some(code) = code {
            self.note_refused(code);
        }
        self.send_or_defer_status(session_status_frame(
            signal_id,
            binding_nonce,
            session_id,
            status,
            message,
            code,
        ));
        true
    }

    pub async fn handle_candidate(
        &self,
        signal_id: String,
        generation: String,
        session_id: Uuid,
        candidate: serde_json::Value,
    ) {
        let Some(peer) = self.peers.lock().await.get(&signal_id).cloned() else {
            tracing::debug!(%signal_id, "ignoring rtc candidate for unknown session");
            return;
        };
        if peer.session.session_id() != session_id || peer.generation != generation {
            tracing::warn!(%signal_id, %session_id, "ignoring rtc candidate with stale binding");
            return;
        }
        let pc = peer.pc;
        match serde_json::from_value::<RTCIceCandidateInit>(candidate) {
            Ok(candidate) => {
                let candidate = resolve_mdns_candidate(candidate).await;
                if let Err(e) = pc.add_ice_candidate(candidate).await {
                    tracing::debug!(%signal_id, error = %e, "adding rtc candidate failed");
                }
            }
            Err(e) => {
                tracing::debug!(%signal_id, error = %e, "decoding rtc candidate failed");
            }
        }
    }

    pub async fn close(&self, signal_id: &str, generation: &str, session_id: Uuid) {
        let active = {
            let peers = self.peers.lock().await;
            peers
                .get(signal_id)
                .filter(|peer| {
                    peer.session.session_id() == session_id && peer.generation == generation
                })
                .cloned()
        };
        let closing = if active.is_none() {
            self.closing_peers
                .lock()
                .await
                .values()
                .find(|closing| {
                    closing.signal_id == signal_id
                        && closing.peer.generation == generation
                        && closing.peer.session.session_id() == session_id
                })
                .map(|closing| closing.peer.clone())
        } else {
            None
        };
        let Some(initial) = active.or_else(|| closing.clone()) else {
            return;
        };
        let session = initial.session;
        let upload_deadline = initial.close.initiate();
        if let Some(peer) = closing {
            // Already closing: its owner runs the transport close (see
            // `close_if_same_until`). Only the upload cancellation is repeated.
            self.uploads
                .cancel_viewer_now(peer.session, &viewer_id(signal_id, &peer.generation));
            return;
        }
        let closer = self.session_closer(session).await;
        let _closing = closer.lock().await;
        let peer = {
            let peers = self.peers.lock().await;
            peers
                .get(signal_id)
                .filter(|peer| {
                    peer.session.session_id() == session_id && peer.generation == generation
                })
                .cloned()
        };
        if let Some(peer) = peer {
            let close = Arc::clone(&peer.close);
            self.detach_announce_settle(signal_id, peer, upload_deadline, None)
                .await;
            self.remove_if_same(signal_id, &close).await;
        }
    }

    /// Close peers attached to one concrete backend generation. A replacement
    /// using the same UUID is deliberately not matched.
    /// Returns the `unavailable` announcements for the peers it claimed, for
    /// the caller to send once the server has heard the session's exit or
    /// replacement: sent earlier, a device answers `unavailable` on its
    /// active binding with an immediate re-offer, which the daemon must
    /// refuse (`failed`) while the session is not running, and the device
    /// reads that refusal as the host dropping it.
    pub async fn close_for_session(
        &self,
        session_id: Uuid,
        generation: u64,
        reason: &str,
    ) -> Announcements {
        let session = SessionBinding::new(session_id, generation);
        let closing = {
            let peers = self.peers.lock().await;
            peers
                .iter()
                .filter(|(_, peer)| peer.session == session)
                .map(|(signal_id, peer)| {
                    let deadline = peer.close.initiate();
                    (signal_id.clone(), peer.clone(), deadline)
                })
                .collect::<Vec<_>>()
        };
        let retained_cleanup_deadline = {
            let closing_peers = self.closing_peers.lock().await;
            closing_peers
                .values()
                .filter(|closing| closing.peer.session == session)
                .map(|closing| closing.peer.close.initiate())
                .min()
        };
        let upload_deadline = closing
            .iter()
            .map(|(_, _, deadline)| *deadline)
            .chain(retained_cleanup_deadline)
            .min()
            .unwrap_or_else(upload_teardown_deadline);
        // Publish cancellation before transport/fence draining. Every later
        // upload cleanup wait for this generation shares this one deadline.
        self.uploads.remove_generation_now(session);
        let closer = self.session_closer(session).await;
        let _closing = closer.lock().await;
        let mut announcements = Vec::new();
        for (signal_id, peer, peer_deadline) in closing {
            let close = Arc::clone(&peer.close);
            let life = Arc::clone(&peer.life);
            let announce = peer.pair_channels.is_none().then(|| {
                session_status_frame(
                    &signal_id,
                    generation_nonce(&peer.generation),
                    peer.session.session_id(),
                    "unavailable",
                    Some(reason),
                    Some(RtcCode::SessionEnded),
                )
            });
            if self
                .detach_announce_settle(&signal_id, peer, peer_deadline, None)
                .await
            {
                if let Some(frame) = announce {
                    self.note_retired("session", &signal_id, RtcCode::SessionEnded, &life);
                    announcements.push(frame);
                }
            }
            self.remove_if_same(&signal_id, &close).await;
        }
        // The peers are settled; what is left is session-wide, and nothing
        // here needs this generation's closer any more. Release it before the
        // wait below, so no close of the session's peers — trust
        // invalidation's, which holds the admission lock — waits that long.
        drop(_closing);
        // An old exit task can race a replacement using the same UUID: a new
        // generation either prevents the cleanup of the session's hub state
        // or registers only after it. Decided twice: here, so a session with
        // a peer never waits for its transaction at all, and again by
        // `remove_session_unless` once it holds the transaction, which every
        // registration takes. Never while holding the peer map: a viewer
        // request holds the transaction through its replay — on the
        // session's worker up to `WORKER_REPLAY_DEADLINE`, then while its
        // reply is queued — and every offer and attach on the daemon takes
        // the peer map, under admission.
        if !self.session_has_peers(session_id).await {
            self.controls
                .remove_session_unless(session_id, self.session_has_peers(session_id))
                .await;
        }
        self.uploads
            .remove_generation_until(session, upload_deadline)
            .await;
        Announcements {
            frames: announcements.into(),
            sessions: self.clone(),
        }
    }

    /// Whether any peer of any generation of `session_id` is in the peer
    /// map. The lock is held for the look and nothing else.
    async fn session_has_peers(&self, session_id: Uuid) -> bool {
        self.peers
            .lock()
            .await
            .values()
            .any(|peer| peer.session.session_id() == session_id)
    }

    /// Send statuses a caller held back until the moment was right.
    fn announce_statuses(&self, frames: impl IntoIterator<Item = Outbound>) {
        for frame in frames {
            self.send_or_defer_status(frame);
        }
    }
}

/// The `unavailable` a session peer's retirement sends, once its close has
/// claimed it, and the code it is counted under.
struct SessionRetirement {
    frame: Outbound,
    code: RtcCode,
}

/// Statuses a session close holds back for its caller to send once the
/// session's exit or replacement is on the wire. Sent on drop if the caller
/// never does: an early return must not lose the word that frees the
/// server's bindings, only mistime it.
#[must_use = "call `send` once the session's exit or replacement is on the wire"]
pub struct Announcements {
    frames: VecDeque<Outbound>,
    sessions: RtcSessions,
}

impl Announcements {
    /// Synchronous, like every send of a status: no caller is dropped
    /// between two frames, and each leaves the guard as it goes. The drop
    /// path is for a caller that never gets here.
    pub fn send(mut self) {
        while let Some(frame) = self.frames.pop_front() {
            self.sessions.send_or_defer_status(frame);
        }
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.frames.len()
    }
}

impl Drop for Announcements {
    fn drop(&mut self) {
        if self.frames.is_empty() {
            return;
        }
        let frames = std::mem::take(&mut self.frames);
        let sessions = self.sessions.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move { sessions.announce_statuses(frames) });
        }
    }
}

impl RtcSessions {
    /// Take a peer out of service at once, and in that order: its channels
    /// stop, its callbacks go inactive, its uploads are cancelled, and its
    /// close deadline starts. Nothing here waits on a transport or a fence,
    /// so it can run under the admission and host locks. Returns false if
    /// another teardown already claimed the peer.
    fn take_out_of_service(&self, signal_id: &str, peer: &RtcPeer) -> bool {
        if !peer.close.claim() {
            return false;
        }
        self.fence_peer(signal_id, peer);
        true
    }

    /// Stop a peer's effects at once, in this order: its close deadline
    /// starts, its channels stop, its callbacks go inactive, its uploads are
    /// cancelled. What a claim does to a peer, and what trust invalidation
    /// does to every peer before any claim.
    fn fence_peer(&self, signal_id: &str, peer: &RtcPeer) {
        peer.close.initiate();
        peer.channels.stop();
        peer.active.store(false, Ordering::Release);
        self.uploads
            .cancel_viewer_now(peer.session, &viewer_id(signal_id, &peer.generation));
    }

    async fn detach_peer(&self, signal_id: &str, peer: &RtcPeer) -> bool {
        if !self.take_out_of_service(signal_id, peer) {
            return false;
        }
        self.forget_held_live_status(signal_id);
        self.closing_peers.lock().await.insert(
            closing_key(&peer.close),
            ClosingPeer {
                signal_id: signal_id.to_string(),
                peer: peer.clone(),
            },
        );
        true
    }

    /// Forget the live status held for `signal_id`: a peer leaving service
    /// has no `connected` left to say, and one replayed for a binding the
    /// server freed on the browser's word would only earn an
    /// `invalid_frame` — rate-limited, hiding the next real error. A goodbye
    /// held for it stays.
    fn forget_held_live_status(&self, signal_id: &str) {
        let mut pending = self.deferred();
        if let Some(slot) = pending.get_mut(signal_id) {
            slot.live = None;
            if slot.is_empty() {
                pending.remove(signal_id);
            }
        }
    }

    /// Forget everything held for `signal_id`: a status held for a peer is
    /// that peer's, and the id is admitted again — its binding resumed and
    /// re-offered — so the predecessor's goodbye must not go out behind the
    /// successor's `connected` and end the binding it now stands on.
    fn forget_held_statuses(&self, signal_id: &str) {
        self.deferred().remove(signal_id);
    }

    /// Take every attachment of a host peer out of service and out of the
    /// peer map, the moment the host peer leaves the host map — so a device
    /// re-attaching the same view finds nothing stale, and the old transport
    /// feeds no PTY past this point. Their awaited teardown is the caller's,
    /// through `settle_detached_peers`.
    async fn detach_pair_children(&self, pc: &Arc<RTCPeerConnection>) -> Vec<(String, RtcPeer)> {
        let mut detached = Vec::new();
        {
            let mut peers = self.peers.lock().await;
            let ids = peers
                .iter()
                .filter(|(_, peer)| peer.pair_channels.is_some() && Arc::ptr_eq(&peer.pc, pc))
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            for id in ids {
                let claimed = peers
                    .get(&id)
                    .is_some_and(|peer| self.take_out_of_service(&id, peer));
                if !claimed {
                    // Another teardown owns it and removes it.
                    continue;
                }
                if let Some(peer) = peers.remove(&id) {
                    detached.push((id, peer));
                }
            }
            // Into the closing map before the peer lock goes: a claimed
            // child is in one map or the other at every moment, never in
            // neither.
            let mut closing = self.closing_peers.lock().await;
            for (id, peer) in &detached {
                self.forget_held_live_status(id);
                closing.insert(
                    closing_key(&peer.close),
                    ClosingPeer {
                        signal_id: id.clone(),
                        peer: peer.clone(),
                    },
                );
            }
        }
        detached
    }

    /// Settle detached peers together, each until its own close deadline.
    async fn settle_detached_peers(&self, children: Vec<(String, RtcPeer)>) {
        futures_util::future::join_all(children.into_iter().map(|(id, peer)| async move {
            let deadline = peer.close.initiate();
            self.settle_detached_peer(&id, peer, deadline).await;
        }))
        .await;
    }

    /// The awaited half of a detached peer's teardown. Registry removal is
    /// published at once; the transport close and the fence drain run in a
    /// tracked cleanup task that this waits on only until `upload_deadline`.
    async fn settle_detached_peer(
        &self,
        signal_id: &str,
        peer: RtcPeer,
        upload_deadline: tokio::time::Instant,
    ) {
        let upload_viewer_id = viewer_id(signal_id, &peer.generation);
        // Publish removal from the viewer/control registries immediately as
        // well. The fenced late-cleanup task repeats both operations after all
        // already-admitted callbacks drain, closing the narrow race where an
        // on-open callback passed its final active check just before teardown.
        let _ = tokio::time::timeout_at(upload_deadline, async {
            peer.control.remove_direct_sink(&upload_viewer_id).await;
            self.controls.unregister_viewer(&upload_viewer_id).await;
        })
        .await;
        // Closing transports wakes bounded WebRTC sends and control replies.
        // Own the complete late-cleanup sequence in the session registry, but
        // wait for it only until the one deadline created by the initiating
        // close event. A slow transport/fence cannot grant a second upload
        // cleanup window or keep the peer map resident; the tracked task still
        // removes generation-scoped sinks when it eventually unblocks.
        let (done_tx, done_rx) = oneshot::channel();
        let controls = self.controls.clone();
        let uploads = self.uploads.clone();
        let closing_peers = Arc::clone(&self.closing_peers);
        #[cfg(test)]
        let injected_panic = self.injected_cleanup_panics.lock().await.remove(signal_id);
        {
            let mut tasks = self.peer_cleanup_tasks.lock().await;
            reap_finished(&mut tasks);
            let signal_id = signal_id.to_string();
            let admission = peer.admission.clone();
            tasks.spawn(async move {
                let started = tokio::time::Instant::now();
                let settlement = TeardownSettlement {
                    admission,
                    closing_peers,
                    close: Arc::clone(&peer.close),
                    done: Some(done_tx),
                    paid: false,
                };
                let session_id = peer.session.session_id();
                let transport = peer.clone();
                let transport_settled = Arc::new(AtomicBool::new(false));
                let cleanup_settled = Arc::new(AtomicBool::new(false));
                let cleanup = {
                    let cleanup_settled = Arc::clone(&cleanup_settled);
                    async move {
                        let _lifecycle = peer.channels.fail().await;
                        let _drained = peer.fence.write().await;
                        peer.control.remove_direct_sink(&upload_viewer_id).await;
                        controls.unregister_viewer(&upload_viewer_id).await;
                        uploads
                            .cancel_viewer_and_wait(peer.session, &upload_viewer_id)
                            .await;
                        cleanup_settled.store(true, Ordering::Release);
                    }
                };
                let close_transport = {
                    let transport_settled = Arc::clone(&transport_settled);
                    async move {
                        pair::close_session_transport(&transport).await;
                        transport_settled.store(true, Ordering::Release);
                    }
                };
                // A panic anywhere in the teardown is caught here so the one
                // settlement below still runs — the slot back to the cap, the
                // peer out of the closing map, `done` said — with no unwind
                // path of its own to get subtly wrong.
                let teardown = std::panic::AssertUnwindSafe(async {
                    #[cfg(test)]
                    if injected_panic {
                        panic!("injected cleanup panic");
                    }
                    let teardown = async { tokio::join!(close_transport, cleanup) };
                    tokio::pin!(teardown);
                    // The slot is charged for the close deadline at most. This
                    // task is the one thing nothing cancels, so the deadline
                    // release lives here and not with a caller whose own future
                    // may be dropped. Whatever the teardown is still waiting on
                    // past the deadline — a device that will never acknowledge a
                    // transport close, a callback that never lets go of the fence
                    // — is a peer to find in the journal, not a reason to refuse
                    // the next offer. Neither half is ever abandoned.
                    if let Err(_elapsed) = tokio::time::timeout_at(upload_deadline, &mut teardown).await
                    {
                        settlement.admission.retire();
                        settle_with_watchdog(
                            started,
                            &mut teardown,
                            |pending| {
                                tracing::warn!(
                                    %session_id,
                                    signal_id,
                                    transport_pending = !transport_settled.load(Ordering::Acquire),
                                    cleanup_pending = !cleanup_settled.load(Ordering::Acquire),
                                    pending_secs = pending.as_secs(),
                                    "rtc peer teardown still pending; its admission slot was returned at its close deadline"
                                );
                            },
                            |elapsed| {
                                tracing::info!(
                                    %session_id,
                                    signal_id,
                                    elapsed_secs = elapsed.as_secs(),
                                    "rtc peer teardown settled late"
                                );
                            },
                        )
                        .await;
                    }
                });
                if futures_util::FutureExt::catch_unwind(teardown).await.is_err() {
                    tracing::error!(
                        %session_id,
                        signal_id,
                        "rtc peer teardown panicked; its slot and closing-map entry are settled regardless"
                    );
                }
                settlement.settle().await;
            });
        }
        let _ = tokio::time::timeout_at(upload_deadline, done_rx).await;
    }

    #[cfg(test)]
    async fn peer_cleanup_task_count(&self) -> usize {
        let mut tasks = self.peer_cleanup_tasks.lock().await;
        reap_finished(&mut tasks);
        tasks.len()
    }

    async fn session_closer(&self, session: SessionBinding) -> Arc<Mutex<()>> {
        let key = (session.session_id(), session.generation());
        let mut closers = self.session_closers.lock().await;
        closers.retain(|_, closer| closer.strong_count() > 0);
        if let Some(closer) = closers.get(&key).and_then(Weak::upgrade) {
            closer
        } else {
            let closer = Arc::new(Mutex::new(()));
            closers.insert(key, Arc::downgrade(&closer));
            closer
        }
    }

    pub async fn close_all(&self) {
        let host_peers = self.take_all_hosts().await;
        #[cfg(test)]
        if let Some(gate) = self.slow_close_all_gate.lock().await.take() {
            gate.entered.notify_one();
            gate.release.notified().await;
        }
        let peers = self.peers.lock().await.clone();
        for peer in peers.values() {
            peer.close.initiate();
        }
        let retained_cleanup = self
            .closing_peers
            .lock()
            .await
            .values()
            .map(|closing| (closing.signal_id.clone(), closing.peer.clone()))
            .collect::<Vec<_>>();
        for (signal_id, peer) in retained_cleanup {
            let _ = peer.close.initiate();
            self.uploads
                .cancel_viewer_now(peer.session, &viewer_id(&signal_id, &peer.generation));
        }
        #[cfg(test)]
        for signal_id in peers.keys() {
            self.pause_effect(signal_id, TestEffectPoint::CloseAllSnapshot)
                .await;
        }
        for (signal_id, peer) in peers {
            let closer = self.session_closer(peer.session).await;
            let _closing = closer.lock().await;
            let current = {
                let peers = self.peers.lock().await;
                peers
                    .get(&signal_id)
                    .filter(|current| {
                        current.generation == peer.generation
                            && current.session == peer.session
                            && Arc::ptr_eq(&current.pc, &peer.pc)
                    })
                    .cloned()
            };
            let Some(current) = current else { continue };
            let close = Arc::clone(&current.close);
            let upload_deadline = close.initiate();
            self.detach_announce_settle(&signal_id, current, upload_deadline, None)
                .await;
            self.remove_if_same(&signal_id, &close).await;
        }
        self.close_host_peers_until(host_peers, upload_teardown_deadline())
            .await;
    }

    /// Linearize credential invalidation against both session and host RTC
    /// insertion. Once this returns, every peer admitted under the prior
    /// whole-record credential revision is closed, and any offer that began
    /// before the revision change will fail its epoch check at admission.
    pub async fn invalidate_trust_and_close_all(&self) {
        let _admission = self.admission.lock().await;
        self.trust_epoch.fetch_add(1, Ordering::SeqCst);

        // Publish fail-closed state to every session callback before awaiting
        // any transport/fence cleanup. `close_all` has intentionally careful
        // bounded per-peer teardown, but a slow first peer must not leave a
        // later stale peer authorized after credential revocation.
        let peers = self.peers.lock().await.clone();
        for (signal_id, peer) in &peers {
            self.fence_peer(signal_id, peer);
        }

        // Remove host peers from admission immediately as well. Close their
        // transports alongside the more involved session cleanup so neither
        // class delays fail-closed publication for the other — and, since the
        // admission lock is held for the whole of this function and every
        // offer on the daemon waits on it, wait for those closes only until
        // the teardown deadline. A host transport that never answers is
        // counted and named; it does not hold the lock.
        let host_peers = self.take_all_hosts().await;
        let close_hosts = self.close_host_peers_until(host_peers, upload_teardown_deadline());
        let (_, ()) = tokio::join!(self.close_all(), close_hosts);
    }

    #[cfg(test)]
    pub(crate) async fn resident_session_count(&self) -> usize {
        let hosts = self.host_peers.lock().await.len();
        hosts + self.peers.lock().await.len()
    }

    #[cfg(test)]
    pub(crate) fn trust_epoch_for_test(&self) -> u64 {
        self.trust_epoch.load(Ordering::SeqCst)
    }

    #[cfg(test)]
    async fn stall_first_pty_send(&self, signal_id: &str) -> Arc<tokio::sync::Notify> {
        let gate = Arc::new(tokio::sync::Notify::new());
        self.pty_send_gates
            .lock()
            .await
            .insert(signal_id.to_string(), Arc::clone(&gate));
        gate
    }
}

async fn negotiate(pc: &Arc<RTCPeerConnection>, sdp: String) -> Result<String> {
    let offer = RTCSessionDescription::offer(sdp).context("decoding offer sdp")?;
    pc.set_remote_description(offer)
        .await
        .context("setting remote offer")?;
    let answer = pc.create_answer(None).await.context("creating answer")?;
    pc.set_local_description(answer)
        .await
        .context("setting local answer")?;
    let local = pc
        .local_description()
        .await
        .context("local answer missing")?;
    Ok(local.sdp)
}

fn ice_ufrag(sdp: &str) -> Option<String> {
    sdp.lines()
        .find_map(|line| line.strip_prefix("a=ice-ufrag:"))
        .map(str::trim)
        .filter(|value| !value.is_empty() && value.len() <= 256)
        .map(str::to_string)
}

fn restart_ufrag_is_fresh(seen: &HashSet<String>, candidate: &str) -> bool {
    !seen.contains(candidate)
}

fn restart_offer_is_acceptable(
    restart_requested: bool,
    same_generation: bool,
    same_session: bool,
    pinned_key: Option<[u8; 32]>,
    offered_key: Option<[u8; 32]>,
    fresh_ufrag: bool,
) -> bool {
    restart_requested
        && same_generation
        && same_session
        && offered_key.is_some()
        && offered_key == pinned_key
        && fresh_ufrag
}

fn sign_answer(
    local_sdp: &str,
    answer_signer: &Option<RtcAnswerSigner>,
) -> Result<(Option<String>, Option<String>)> {
    match answer_signer {
        Some(sign) => Ok((None, Some(sign(local_sdp)?))),
        None => Ok((Some(local_sdp.to_string()), None)),
    }
}

async fn configure_data_channel_pacing(dc: &Arc<RTCDataChannel>) -> Arc<Notify> {
    let buffered_low = Arc::new(Notify::new());
    dc.set_buffered_amount_low_threshold(DATA_CHANNEL_BUFFER_LOW)
        .await;
    let notify = Arc::clone(&buffered_low);
    dc.on_buffered_amount_low(Box::new(move || {
        notify.notify_waiters();
        Box::pin(async {})
    }))
    .await;
    buffered_low
}

async fn wait_for_data_channel_capacity(
    dc: &Arc<RTCDataChannel>,
    buffered_low: &Arc<Notify>,
) -> bool {
    let ready_dc = Arc::clone(dc);
    let amount_dc = Arc::clone(dc);
    let stall_dc = Arc::clone(dc);
    let wait_notify = Arc::clone(buffered_low);
    let mut waits: u32 = 0;
    wait_for_pacing_capacity(
        move || ready_dc.ready_state() == RTCDataChannelState::Open,
        move || {
            let dc = Arc::clone(&amount_dc);
            async move { dc.buffered_amount().await }
        },
        move || {
            let notify = Arc::clone(&wait_notify);
            let dc = Arc::clone(&stall_dc);
            waits += 1;
            let waited = waits;
            async move {
                tokio::select! {
                    _ = notify.notified() => {}
                    _ = tokio::time::sleep(Duration::from_secs(1)) => {}
                }
                // Each wait is at most a second. A viewer that has not drained
                // for five of them is the peer every later attach on this
                // session would queue behind; say so while it is happening.
                if waited.is_multiple_of(5) {
                    let buffered = dc.buffered_amount().await;
                    tracing::debug!(
                        label = dc.label(),
                        buffered,
                        waited_secs = waited,
                        "data channel has not drained below the pacing threshold"
                    );
                }
            }
        },
    )
    .await
}

async fn wait_for_pacing_capacity<Ready, Amount, AmountFuture, Wait, WaitFuture>(
    mut is_open: Ready,
    mut buffered_amount: Amount,
    mut wait_for_low: Wait,
) -> bool
where
    Ready: FnMut() -> bool,
    Amount: FnMut() -> AmountFuture,
    AmountFuture: Future<Output = usize>,
    Wait: FnMut() -> WaitFuture,
    WaitFuture: Future<Output = ()>,
{
    loop {
        if !is_open() {
            return false;
        }
        if buffered_amount().await < DATA_CHANNEL_BUFFER_HIGH {
            return true;
        }
        wait_for_low().await;
    }
}

/// Log the pair a peer connected on, and say whether either end of it is a
/// relay — the path a retirement's warning names. `None` with no pair.
async fn log_selected_candidate_pair(
    pc: &Arc<RTCPeerConnection>,
    scope: &'static str,
    signal_id: &str,
) -> Option<bool> {
    let pair = pc
        .sctp()
        .transport()
        .ice_transport()
        .get_selected_candidate_pair()
        .await?;
    tracing::info!(
        scope,
        signal_id,
        local_type = %pair.local.typ,
        local_protocol = %pair.local.protocol,
        remote_type = %pair.remote.typ,
        remote_protocol = %pair.remote.protocol,
        "selected RTC ICE candidate pair"
    );
    Some([pair.local.typ, pair.remote.typ].contains(&RTCIceCandidateType::Relay))
}

fn install_ice_handler(
    pc: &Arc<RTCPeerConnection>,
    binding: RtcSignalBinding,
    signaling: RtcWsSender,
) {
    pc.on_ice_candidate(Box::new(move |candidate| {
        let signaling = signaling.clone();
        let binding = binding.clone();
        Box::pin(async move {
            let candidate = match candidate {
                Some(candidate) => match candidate.to_json() {
                    Ok(candidate) => candidate,
                    Err(e) => {
                        tracing::debug!(session_id = %binding.session_id, error = %e, "encoding rtc candidate failed");
                        return;
                    }
                },
                None => RTCIceCandidateInit {
                    candidate: String::new(),
                    ..Default::default()
                },
            };
            match serde_json::to_value(candidate) {
                Ok(candidate) => {
                    send_json_dynamic(
                        &signaling,
                        Outbound::RtcCandidate {
                            session_id: binding.signal_id,
                            binding_nonce: Some(binding.binding_nonce),
                            scope_type: Some("session".to_string()),
                            scope_id: Some(binding.session_id),
                            protocol: Some(PTY_DATA_CHANNEL_LABEL.to_string()),
                            protocol_version: Some(SESSION_RTC_PROTOCOL_VERSION),
                            candidate,
                        },
                    )
                    .await;
                }
                Err(e) => {
                    tracing::debug!(session_id = %binding.session_id, error = %e, "serializing rtc candidate failed");
                }
            }
        })
    }));
}

#[allow(clippy::too_many_arguments)]
fn session_data_channel_handler(
    pc: &Arc<RTCPeerConnection>,
    sessions: RtcSessions,
    binding: BoundRtcSession,
    registry: SessionRegistry,
    controls: SessionControlHub,
    guard: RtcCallbackGuard,
    channels: Arc<RequiredSessionChannels>,
    close: Arc<PeerCloseCoordinator>,
    #[cfg(test)] pty_send_gate: Option<Arc<tokio::sync::Notify>>,
    #[cfg(test)] pty_sender_close_gate: Option<Arc<TestSenderCloseGate>>,
    #[cfg(test)] control_sender_close_gate: Option<Arc<TestSenderCloseGate>>,
    out_tx: mpsc::Sender<WsOutbound>,
) -> OnDataChannelHdlrFn {
    {
        let active = Arc::clone(&guard.active);
        let channels = Arc::clone(&channels);
        let close = Arc::clone(&close);
        let sessions = sessions.clone();
        let out_tx = out_tx.clone();
        let signal_id = binding.signaling.signal_id.clone();
        let generation = binding.signaling.generation.clone();
        let binding_nonce = binding.signaling.binding_nonce.clone();
        let session_id = binding.signaling.session_id;
        tokio::spawn(async move {
            if !matches!(
                tokio::time::timeout(REQUIRED_SESSION_CHANNEL_TIMEOUT, channels.wait_ready()).await,
                Ok(true)
            ) {
                channels.fail().await;
                let _ = sessions
                    .send_session_peer_status(
                        &out_tx,
                        &signal_id,
                        &generation,
                        &close,
                        &active,
                        &channels,
                        &binding_nonce,
                        session_id,
                        "failed",
                        Some("spawn.pty and spawn.ctl are both required"),
                        Some(RtcCode::NeverConnected),
                    )
                    .await;
                let deadline = close.initiate();
                sessions
                    .close_if_same_until_announcing(&signal_id, &generation, &close, deadline, None)
                    .await;
            }
        });
    }
    // Handlers a peer owns must never own the peer back. A strong handle in a
    // closure the peer stores is a reference cycle `close()` does not break:
    // the peer is never dropped, and a peer that is never dropped never gives
    // its ICE sockets back — the pinned ports, lost one browser reconnect at
    // a time, until every new session can only reach the TURN relay.
    let handler_pc = Arc::downgrade(pc);
    Box::new(move |dc: Arc<RTCDataChannel>| {
        let Some(pc) = handler_pc.upgrade() else {
            return Box::pin(async {});
        };
        let binding = binding.clone();
        let registry = registry.clone();
        let controls = controls.clone();
        let active = Arc::clone(&guard.active);
        let fence = Arc::clone(&guard.fence);
        #[cfg(test)]
        let pty_send_gate = pty_send_gate.clone();
        #[cfg(test)]
        let pty_sender_close_gate = pty_sender_close_gate.clone();
        #[cfg(test)]
        let control_sender_close_gate = control_sender_close_gate.clone();
        let out_tx = out_tx.clone();
        let channels = Arc::clone(&channels);
        let close = Arc::clone(&close);
        let sessions = sessions.clone();
        let reliable =
            dc.ordered() && dc.max_packet_lifetime().is_none() && dc.max_retransmits().is_none();
        let label = if pair::is_session(&binding.signaling.signal_id) {
            dc.label().split('/').next().unwrap_or("")
        } else {
            dc.label()
        }
        .to_string();
        let known_label = matches!(
            label.as_str(),
            CONTROL_DATA_CHANNEL_LABEL | PTY_DATA_CHANNEL_LABEL
        );
        if !reliable || !known_label {
            let _ = close.initiate();
        }
        Box::pin(async move {
            let viewer_id = viewer_id(&binding.signaling.signal_id, &binding.signaling.generation);
            if !reliable {
                tracing::warn!(session_id = %binding.signaling.session_id, label = %dc.label(), "rejecting unreliable rtc data channel");
                channels.fail().await;
                sessions.schedule_close_if_same(
                    &binding.signaling.signal_id,
                    &binding.signaling.generation,
                    &close,
                );
                return;
            }
            if label == CONTROL_DATA_CHANNEL_LABEL {
                if !channels.register(SessionChannel::Control).await {
                    sessions.schedule_close_if_same(
                        &binding.signaling.signal_id,
                        &binding.signaling.generation,
                        &close,
                    );
                    return;
                }
                install_control_data_channel(
                    dc,
                    viewer_id,
                    binding.signaling.signal_id.clone(),
                    binding.session,
                    registry,
                    controls,
                    active,
                    fence,
                    channels,
                    pc,
                    sessions,
                    Arc::clone(&close),
                    binding.signaling.generation.clone(),
                    #[cfg(test)]
                    control_sender_close_gate,
                );
                return;
            }
            if label != PTY_DATA_CHANNEL_LABEL {
                tracing::warn!(session_id = %binding.signaling.session_id, label = %dc.label(), "rejecting unknown rtc data channel");
                channels.fail().await;
                sessions.schedule_close_if_same(
                    &binding.signaling.signal_id,
                    &binding.signaling.generation,
                    &close,
                );
                return;
            }
            if !channels.register(SessionChannel::Pty).await {
                sessions.schedule_close_if_same(
                    &binding.signaling.signal_id,
                    &binding.signaling.generation,
                    &close,
                );
                return;
            }

            let session = binding.session;
            let session_id = session.session_id();

            let input_registry = registry.clone();
            let input_live = sessions.clone();
            let input_active = Arc::clone(&active);
            let input_fence = Arc::clone(&fence);
            let input_channels = Arc::clone(&channels);
            let input_controls = controls.clone();
            let input_viewer = viewer_id.clone();
            let require_owner = pair::is_session(&binding.signaling.signal_id);
            #[cfg(test)]
            let input_sessions = sessions.clone();
            #[cfg(test)]
            let input_session_id = binding.signaling.signal_id.clone();
            dc.on_message(Box::new(move |msg: DataChannelMessage| {
                let registry = input_registry.clone();
                let live = input_live.clone();
                let active = Arc::clone(&input_active);
                let fence = Arc::clone(&input_fence);
                let channels = Arc::clone(&input_channels);
                let controls = input_controls.clone();
                let viewer = input_viewer.clone();
                #[cfg(test)]
                let sessions = input_sessions.clone();
                #[cfg(test)]
                let signal_id = input_session_id.clone();
                Box::pin(async move {
                    let Some(effect) = channels.permit().await else {
                        return;
                    };
                    let _callback = fence.read().await;
                    #[cfg(test)]
                    sessions
                        .pause_effect(&signal_id, TestEffectPoint::PtyInput)
                        .await;
                    if !effect.valid()
                        || !active.load(Ordering::Acquire)
                        || !registry.is_current(session)
                    {
                        return;
                    }
                    let write = || {
                        // Ownership can be contended across parent retirement.
                        // Revalidate after that await, at the worker dispatch.
                        if !effect.valid()
                            || !active.load(Ordering::Acquire)
                            || !registry.is_current(session)
                        {
                            return None;
                        }
                        // Reported on the control connection that is
                        // live at this keystroke. The sender this handler
                        // was built with is the offer's, and the peer
                        // outlives it: after a control reconnect every
                        // activity ping from a surviving peer went to a
                        // socket nobody read.
                        let out_tx = live.registered_sender();
                        forward_bound_data_channel_input(
                            session,
                            msg.is_string,
                            &msg.data,
                            &registry,
                            out_tx.as_deref(),
                        )
                    };
                    let result = if require_owner {
                        controls
                            .with_input_owner(session_id, &viewer, write)
                            .await
                            .flatten()
                    } else {
                        write()
                    };
                    if result.is_none() {
                        tracing::debug!(%session_id, "ignoring rtc stdin for unknown session");
                    } else if let Some(Err(e)) = result {
                        tracing::warn!(%session_id, error = %e, "rtc PTY stdin write failed");
                    }
                })
            }));

            let open_registry = registry.clone();
            let open_binding_nonce = binding.signaling.binding_nonce.clone();
            let open_viewer_id = viewer_id.clone();
            let open_out_tx = out_tx.clone();
            let open_dc = Arc::downgrade(&dc);
            let open_active = Arc::clone(&active);
            let open_fence = Arc::clone(&fence);
            let open_control = binding.control.clone();
            let open_channels = Arc::clone(&channels);
            let open_pc = Arc::downgrade(&pc);
            let open_sessions = sessions.clone();
            let open_close = Arc::clone(&close);
            let open_signal_id = binding.signaling.signal_id.clone();
            let open_generation = binding.signaling.generation.clone();
            dc.on_open(Box::new(move || {
                let registry = open_registry.clone();
                let binding_nonce = open_binding_nonce.clone();
                let viewer_id = open_viewer_id.clone();
                let out_tx = open_out_tx.clone();
                let dc = open_dc.upgrade();
                let active = Arc::clone(&open_active);
                let fence = Arc::clone(&open_fence);
                let control = open_control.clone();
                let channels = Arc::clone(&open_channels);
                let pc = open_pc.clone();
                let sessions = open_sessions.clone();
                let close = Arc::clone(&open_close);
                let signal_id = open_signal_id.clone();
                let generation = open_generation.clone();
                Box::pin(async move {
                    let Some(dc) = dc else { return };
                    if pc.upgrade().is_none() {
                        return;
                    }
                    if !active.load(Ordering::Acquire) || !registry.is_current(session) {
                        let _ = dc.close().await;
                        return;
                    }
                    channels.mark_open(SessionChannel::Pty).await;
                    if !channels.wait_ready().await {
                        sessions.schedule_close_if_same(
                            &signal_id,
                            &generation,
                            &close,
                        );
                        return;
                    }
                    let Some(effect) = channels.permit().await else {
                        sessions.schedule_close_if_same(
                            &signal_id,
                            &generation,
                            &close,
                        );
                        return;
                    };
                    let _callback = fence.read().await;
                    if !effect.valid()
                        || !active.load(Ordering::Acquire)
                        || !registry.is_current(session)
                    {
                        return;
                    }
                    let mut replay_rx = None;
                    registry.with_bound_handle(session, |handle| {
                        replay_rx = handle.viewer_replay(64 * 1024);
                    });
                    let Some(replay_rx) = replay_rx else {
                        let _ = sessions
                            .send_session_peer_status(
                                &out_tx,
                                &signal_id,
                                &generation,
                                &close,
                                &active,
                                &channels,
                                &binding_nonce,
                                session_id,
                                "failed",
                                Some("worker replay is unavailable"),
                                Some(RtcCode::Other),
                            )
                            .await;
                        channels.stop();
                        active.store(false, Ordering::Release);
                        sessions.schedule_close_if_same(
                            &signal_id,
                            &generation,
                            &close,
                        );
                        return;
                    };
                    let Ok(Some(Ok(replay))) =
                        tokio::time::timeout(WORKER_REPLAY_DEADLINE, replay_rx).await
                    else {
                        let _ = sessions
                            .send_session_peer_status(
                                &out_tx,
                                &signal_id,
                                &generation,
                                &close,
                                &active,
                                &channels,
                                &binding_nonce,
                                session_id,
                                "failed",
                                Some("worker replay barrier failed"),
                                Some(RtcCode::Other),
                            )
                            .await;
                        channels.stop();
                        active.store(false, Ordering::Release);
                        sessions.schedule_close_if_same(
                            &signal_id,
                            &generation,
                            &close,
                        );
                        return;
                    };
                    let watermark = replay.watermark();
                    tracing::debug!(
                        %session_id,
                        signal_id = %signal_id,
                        watermark,
                        source_offset = control.source_offset(),
                        "session replay captured; waiting for the live-stream barrier"
                    );
                    if !effect.valid()
                        || !active.load(Ordering::Acquire)
                        || !registry.is_current(session)
                    {
                        tracing::debug!(
                            %session_id,
                            signal_id = %signal_id,
                            effect_valid = effect.valid(),
                            active = active.load(Ordering::Acquire),
                            current = registry.is_current(session),
                            "pty attach abandoned after replay"
                        );
                        let _ = dc.close().await;
                        return;
                    }
                    if tokio::time::timeout(
                        WORKER_REPLAY_DEADLINE,
                        control.wait_source_offset(watermark),
                    )
                    .await
                    .is_err()
                    {
                        let _ = sessions
                            .send_session_peer_status(
                                &out_tx,
                                &signal_id,
                                &generation,
                                &close,
                                &active,
                                &channels,
                                &binding_nonce,
                                session_id,
                                "failed",
                                Some("worker live-stream barrier timed out"),
                                Some(RtcCode::Other),
                            )
                            .await;
                        channels.stop();
                        active.store(false, Ordering::Release);
                        sessions.schedule_close_if_same(
                            &signal_id,
                            &generation,
                            &close,
                        );
                        return;
                    }
                    if !effect.valid()
                        || !active.load(Ordering::Acquire)
                        || !registry.is_current(session)
                    {
                        let _ = dc.close().await;
                        return;
                    }

                    #[cfg(test)]
                    sessions
                        .pause_effect(&signal_id, TestEffectPoint::PtySink)
                        .await;
                    if !effect.valid()
                        || !active.load(Ordering::Acquire)
                        || !registry.is_current(session)
                    {
                        return;
                    }
                    let mut direct = control.add_direct_sink(viewer_id.clone()).await;
                    if !effect.valid()
                        || !active.load(Ordering::Acquire)
                        || !registry.is_current(session)
                    {
                        control.remove_direct_sink(&viewer_id).await;
                        let _ = dc.close().await;
                        return;
                    }
                    if !sessions
                        .send_session_peer_status(
                            &out_tx,
                            &signal_id,
                            &generation,
                            &close,
                            &active,
                            &channels,
                            &binding_nonce,
                            session_id,
                            "connected",
                            None,
                            None,
                        )
                        .await
                    {
                        return;
                    }
                    if !effect.valid()
                        || !active.load(Ordering::Acquire)
                        || !registry.is_current(session)
                    {
                        control.remove_direct_sink(&viewer_id).await;
                        let _ = dc.close().await;
                        return;
                    }
                    let output_registry = registry.clone();
                    let output_active = Arc::clone(&active);
                    let output_fence = Arc::clone(&fence);
                    let output_channels = Arc::clone(&channels);
                    let output_sessions = sessions.clone();
                    let output_close = Arc::clone(&close);
                    let output_signal_id = signal_id.clone();
                    let output_generation = generation.clone();
                    let output_control = control.clone();
                    let output_viewer_id = viewer_id.clone();
                    drop(_callback);
                    drop(effect);
                    tokio::spawn(async move {
                        let buffered_low = configure_data_channel_pacing(&dc).await;
                        #[cfg(test)]
                        let mut pty_send_gate = pty_send_gate;
                        #[cfg(test)]
                        let sender_exit = wait_test_sender_exit(&pty_sender_close_gate);
                        #[cfg(not(test))]
                        let sender_exit = std::future::pending::<()>();
                        tokio::pin!(sender_exit);
                        loop {
                            let chunk = tokio::select! {
                                changed = direct.disconnected.changed() => {
                                    if changed.is_ok()
                                        && direct.gap_offset.load(Ordering::Acquire) > 0
                                        && output_active.load(Ordering::Acquire)
                                        && rtc_output_allowed(&output_registry, session)
                                    {
                                        let gap_offset = direct.gap_offset.load(Ordering::Acquire);
                                        if let Some(sender) = output_channels.control_sender() {
                                            let _ = session_ctl::send_pty_gap(&sender, gap_offset).await;
                                        }
                                        let origin = direct.source_origin;
                                        direct = output_control
                                            .add_direct_sink_from(output_viewer_id.clone(), origin)
                                            .await;
                                        continue;
                                    }
                                    None
                                }
                                chunk = direct.receiver.recv() => chunk,
                                _ = &mut sender_exit => None,
                            };
                            if chunk.is_none()
                                && direct.gap_offset.load(Ordering::Acquire) > 0
                                && output_active.load(Ordering::Acquire)
                                && rtc_output_allowed(&output_registry, session)
                            {
                                let gap_offset = direct.gap_offset.load(Ordering::Acquire);
                                if let Some(sender) = output_channels.control_sender() {
                                    let _ = session_ctl::send_pty_gap(&sender, gap_offset).await;
                                }
                                let origin = direct.source_origin;
                                direct = output_control
                                    .add_direct_sink_from(output_viewer_id.clone(), origin)
                                    .await;
                                continue;
                            }
                            let Some(chunk) = chunk else { break };
                            #[cfg(test)]
                            if let Some(gate) = pty_send_gate.take() {
                                gate.notified().await;
                            }
                            let Some(effect) = output_channels.permit().await else {
                                break;
                            };
                            let _callback = output_fence.read().await;
                            if !effect.valid()
                                || !output_active.load(Ordering::Acquire)
                                || !rtc_output_allowed(&output_registry, session)
                            {
                                break;
                            }
                            if !wait_for_data_channel_capacity(&dc, &buffered_low).await {
                                break;
                            }
                            if let Err(error) = dc.send(&Bytes::copy_from_slice(&chunk)).await {
                                tracing::debug!(%session_id, %error, "rtc data channel send failed");
                                break;
                            }
                        }
                        output_channels.stop();
                        output_active.store(false, Ordering::Release);
                        output_sessions.schedule_close_if_same(
                            &output_signal_id,
                            &output_generation,
                            &output_close,
                        );
                        #[cfg(test)]
                        pause_test_sender_close(&pty_sender_close_gate, &output_close).await;
                        let _ = dc.close().await;
                    });
                })
            }));

            let close_active = Arc::clone(&active);
            let close_channels = Arc::clone(&channels);
            let close_pc = Arc::downgrade(&pc);
            let close_sessions = sessions;
            let close_coordinator = Arc::clone(&close);
            let close_session_id = binding.signaling.signal_id.clone();
            let close_generation = binding.signaling.generation.clone();
            dc.on_close(Box::new(move || {
                let active = Arc::clone(&close_active);
                let channels = Arc::clone(&close_channels);
                let pc = close_pc.clone();
                let sessions = close_sessions.clone();
                let close = Arc::clone(&close_coordinator);
                let signal_id = close_session_id.clone();
                let generation = close_generation.clone();
                let initiating_deadline = close.initiate();
                Box::pin(async move {
                    channels.stop();
                    active.store(false, Ordering::Release);
                    debug_assert_eq!(close.initiate(), initiating_deadline);
                    if pc.upgrade().is_some() {
                        sessions.schedule_close_if_same(&signal_id, &generation, &close);
                    }
                })
            }));
        })
    })
}

#[allow(clippy::too_many_arguments)]
fn install_control_data_channel(
    dc: Arc<RTCDataChannel>,
    viewer_id: String,
    signal_id: String,
    session: SessionBinding,
    registry: SessionRegistry,
    controls: SessionControlHub,
    active: Arc<AtomicBool>,
    fence: Arc<tokio::sync::RwLock<()>>,
    channels: Arc<RequiredSessionChannels>,
    pc: Arc<RTCPeerConnection>,
    sessions: RtcSessions,
    close: Arc<PeerCloseCoordinator>,
    generation: String,
    #[cfg(test)] sender_close_gate: Option<Arc<TestSenderCloseGate>>,
) {
    let session_id = session.session_id();
    let upload_capability = Uuid::new_v4();
    let uploads = sessions.uploads.clone();
    let (sender, mut receiver) = mpsc::channel(session_ctl::OUTBOUND_QUEUE_DEPTH);
    channels.set_control_sender(sender.clone());
    let (display_sender, mut display_receiver) = tokio::sync::watch::channel(None::<String>);
    let (close_tx, mut close_rx) = oneshot::channel();
    let close_tx = Arc::new(Mutex::new(Some(close_tx)));
    let send_dc = Arc::clone(&dc);
    let send_viewer_id = viewer_id.clone();
    let send_registry = registry.clone();
    let send_active = Arc::clone(&active);
    let send_fence = Arc::clone(&fence);
    let send_channels = Arc::clone(&channels);
    let send_sessions = sessions.clone();
    let send_close = Arc::clone(&close);
    let send_generation = generation.clone();
    tokio::spawn(async move {
        let buffered_low = configure_data_channel_pacing(&send_dc).await;
        #[cfg(test)]
        let sender_exit = wait_test_sender_exit(&sender_close_gate);
        #[cfg(not(test))]
        let sender_exit = std::future::pending::<()>();
        tokio::pin!(sender_exit);
        loop {
            let message = tokio::select! {
                message = receiver.recv() => message,
                changed = display_receiver.changed() => {
                    if changed.is_err() {
                        None
                    } else {
                        display_receiver
                            .borrow_and_update()
                            .clone()
                            .map(ControlOutbound::Text)
                    }
                },
                _ = &mut close_rx => None,
                _ = &mut sender_exit => None,
            };
            let Some(mut message) = message else {
                break;
            };
            let Some(effect) = send_channels.permit().await else {
                break;
            };
            let _callback = send_fence.read().await;
            if !effect.valid()
                || !send_active.load(Ordering::Acquire)
                || !send_registry.is_current(session)
            {
                break;
            }
            let message_len = match &message {
                ControlOutbound::Text(text) => text.len(),
                ControlOutbound::Binary(bytes) => bytes.len(),
            };
            if message_len > DATA_CHANNEL_MESSAGE_BYTES {
                tracing::warn!(%session_id, %send_viewer_id, "dropping oversized spawn.ctl outbound message");
                continue;
            }
            if !wait_for_data_channel_capacity(&send_dc, &buffered_low).await {
                break;
            }
            let send = async {
                match &mut message {
                    ControlOutbound::Text(text) => send_dc.send_text(std::mem::take(text)).await,
                    ControlOutbound::Binary(bytes) => {
                        send_dc.send(&Bytes::copy_from_slice(bytes)).await
                    }
                }
            };
            match send.await {
                Ok(_) => {}
                Err(error) => {
                    tracing::debug!(%session_id, %send_viewer_id, %error, "spawn.ctl send failed");
                    break;
                }
            }
        }
        send_channels.stop();
        send_active.store(false, Ordering::Release);
        send_sessions.schedule_close_if_same(&send_viewer_id, &send_generation, &send_close);
        #[cfg(test)]
        pause_test_sender_close(&sender_close_gate, &send_close).await;
        let _ = send_dc.close().await;
    });

    // webrtc-rs may invoke multiple message callbacks concurrently. Serialize
    // each viewer's requests so state-changing operations and their replies
    // retain the ordered DataChannel's request order.
    let request_lock = Arc::new(Mutex::new(()));
    let message_registry = registry.clone();
    let message_controls = controls.clone();
    let message_sender = sender.clone();
    let message_display_sender = display_sender.clone();
    let message_viewer_id = viewer_id.clone();
    let message_uploads = uploads.clone();
    #[cfg(test)]
    let message_sessions = sessions.clone();
    #[cfg(test)]
    let message_signal_id = signal_id.clone();
    let message_active = Arc::clone(&active);
    let message_fence = Arc::clone(&fence);
    let message_channels = Arc::clone(&channels);
    // Whether this attach has been handed an empty replay that asked for a
    // repaint (`asks_for_repaint`).
    let message_repaint_asked = Arc::new(AtomicBool::new(false));
    dc.on_message(Box::new(move |msg: DataChannelMessage| {
        let registry = message_registry.clone();
        let controls = message_controls.clone();
        let sender = message_sender.clone();
        let display_sender = message_display_sender.clone();
        let viewer_id = message_viewer_id.clone();
        let uploads = message_uploads.clone();
        let request_lock = request_lock.clone();
        let active = Arc::clone(&message_active);
        let fence = Arc::clone(&message_fence);
        let channels = Arc::clone(&message_channels);
        let repaint_asked = Arc::clone(&message_repaint_asked);
        #[cfg(test)]
        let sessions = message_sessions.clone();
        #[cfg(test)]
        let signal_id = message_signal_id.clone();
        Box::pin(async move {
            let Some(effect) = channels.permit().await else {
                return;
            };
            let _callback = fence.read().await;
            if !effect.valid() || !active.load(Ordering::Acquire) || !registry.is_current(session) {
                return;
            }
            let _guard = request_lock.lock().await;
            #[cfg(test)]
            sessions
                .pause_effect(&signal_id, TestEffectPoint::ControlRequest)
                .await;
            if !effect.valid() || !active.load(Ordering::Acquire) || !registry.is_current(session) {
                return;
            }
            if !msg.is_string {
                match session_ctl::decode_upload_chunk(&msg.data) {
                    Ok(chunk) => {
                        let upload_id = chunk.upload_id;
                        let outcome = uploads
                            .write_chunk(
                                session,
                                UploadChunkRequest {
                                    viewer_id: &viewer_id,
                                    capability: upload_capability,
                                    upload_id,
                                    sequence: chunk.sequence,
                                    last: chunk.last,
                                    bytes: &chunk.payload,
                                },
                            )
                            .await;
                        if !effect.valid()
                            || !active.load(Ordering::Acquire)
                            || !registry.is_current(session)
                        {
                            let _ = uploads
                                .cancel(session, &viewer_id, upload_capability, upload_id)
                                .await;
                            return;
                        }
                        match outcome {
                            Ok(UploadChunkOutcome::Pending) => {}
                            Ok(UploadChunkOutcome::Complete(result)) => {
                                if let Err(error) =
                                    session_ctl::send_upload_complete(&sender, upload_id, &result)
                                        .await
                                {
                                    session_ctl::send_error(&sender, &error).await;
                                }
                            }
                            Err(error) => {
                                session_ctl::send_error(
                                    &sender,
                                    &ProtocolError::new(Some(upload_id), error.code, &error.detail),
                                )
                                .await;
                            }
                        }
                    }
                    Err(error) => {
                        if let Some(upload_id) = error.request_id {
                            let _ = uploads
                                .cancel(session, &viewer_id, upload_capability, upload_id)
                                .await;
                        }
                        session_ctl::send_error(&sender, &error).await;
                    }
                }
                return;
            }
            let text = match std::str::from_utf8(&msg.data) {
                Ok(text) => text,
                Err(_) => {
                    session_ctl::send_error(
                        &sender,
                        &ProtocolError::new(None, "malformed_request", "request is not UTF-8"),
                    )
                    .await;
                    return;
                }
            };
            match ControlRequest::decode(text) {
                Ok(request) => {
                    let registered = controls.contains_viewer(session_id, &viewer_id).await;
                    if !effect.valid()
                        || !active.load(Ordering::Acquire)
                        || !registry.is_current(session)
                    {
                        return;
                    }
                    if !registered {
                        controls
                            .register(session_id, viewer_id.clone(), display_sender.clone())
                            .await;
                        if !effect.valid()
                            || !active.load(Ordering::Acquire)
                            || !registry.is_current(session)
                        {
                            return;
                        }
                    }
                    handle_control_request(
                        ControlRequestContext {
                            session,
                            viewer_id: &viewer_id,
                            registry: &registry,
                            controls: &controls,
                            sender: &sender,
                            effect: &effect,
                            uploads: &uploads,
                            upload_capability,
                            repaint_asked: &repaint_asked,
                        },
                        request,
                    )
                    .await;
                }
                Err(error) => session_ctl::send_error(&sender, &error).await,
            }
        })
    }));

    let open_controls = controls.clone();
    let open_viewer_id = viewer_id.clone();
    let open_sender = sender;
    let open_display_sender = display_sender;
    let open_active = Arc::clone(&active);
    let open_registry = registry;
    let open_fence = fence;
    let open_channels = Arc::clone(&channels);
    let open_pc = Arc::downgrade(&pc);
    let open_sessions = sessions.clone();
    let open_close = Arc::clone(&close);
    let open_signal_id = signal_id.clone();
    let open_generation = generation.clone();
    dc.on_open(Box::new(move || {
        let controls = open_controls.clone();
        let viewer_id = open_viewer_id.clone();
        let sender = open_sender.clone();
        let display_sender = open_display_sender.clone();
        let active = Arc::clone(&open_active);
        let registry = open_registry.clone();
        let fence = Arc::clone(&open_fence);
        let channels = Arc::clone(&open_channels);
        let pc = open_pc.clone();
        let sessions = open_sessions.clone();
        let close = Arc::clone(&open_close);
        let signal_id = open_signal_id.clone();
        let generation = open_generation.clone();
        Box::pin(async move {
            if pc.upgrade().is_none() {
                return;
            }
            if !active.load(Ordering::Acquire) || !registry.is_current(session) {
                return;
            }
            channels.mark_open(SessionChannel::Control).await;
            if !channels.wait_ready().await {
                sessions.schedule_close_if_same(&signal_id, &generation, &close);
                return;
            }
            let Some(effect) = channels.permit().await else {
                sessions.schedule_close_if_same(&signal_id, &generation, &close);
                return;
            };
            let _callback = fence.read().await;
            if !effect.valid() || !active.load(Ordering::Acquire) || !registry.is_current(session) {
                tracing::debug!(
                    %session_id,
                    viewer_id = %viewer_id,
                    effect_valid = effect.valid(),
                    active = active.load(Ordering::Acquire),
                    current = registry.is_current(session),
                    "control attach abandoned before registration"
                );
                return;
            }
            tracing::debug!(%session_id, viewer_id = %viewer_id, "control channel open; registering viewer");
            controls
                .register(session_id, viewer_id.clone(), display_sender)
                .await;
            #[cfg(test)]
            sessions
                .pause_effect(&signal_id, TestEffectPoint::Ready)
                .await;
            if !effect.valid() || !active.load(Ordering::Acquire) || !registry.is_current(session) {
                tracing::debug!(
                    %session_id,
                    viewer_id = %viewer_id,
                    effect_valid = effect.valid(),
                    active = active.load(Ordering::Acquire),
                    current = registry.is_current(session),
                    "control attach abandoned after registration"
                );
                return;
            }
            if session_ctl::send_ready(&sender, upload_capability, session.generation())
                .await
                .is_err()
            {
                tracing::warn!(%session_id, viewer_id = %viewer_id, "control ready could not be queued; closing peer");
                channels.stop();
                active.store(false, Ordering::Release);
                sessions.schedule_close_if_same(&signal_id, &generation, &close);
            } else {
                tracing::debug!(%session_id, viewer_id = %viewer_id, "control ready sent");
            }
        })
    }));

    let close_pc = Arc::downgrade(&pc);
    dc.on_close(Box::new(move || {
        let close_tx = close_tx.clone();
        let channels = Arc::clone(&channels);
        let active = Arc::clone(&active);
        let pc = close_pc.clone();
        let sessions = sessions.clone();
        let signal_id = signal_id.clone();
        let generation = generation.clone();
        let close = Arc::clone(&close);
        let uploads = uploads.clone();
        let viewer_id = viewer_id.clone();
        // webrtc-rs close delivery differs by platform. Establish the Unix
        // deadline synchronously at callback invocation, before returning the
        // future whose polling may be independently scheduled.
        #[cfg(not(windows))]
        let upload_deadline = close.initiate();
        Box::pin(async move {
            // Windows serializes this path differently; preserve its observed
            // first-poll ordering.
            #[cfg(windows)]
            let upload_deadline = close.initiate();
            uploads.cancel_viewer_now(session, &viewer_id);
            if let Some(close_tx) = close_tx.lock().await.take() {
                let _ = close_tx.send(());
            }
            channels.stop();
            active.store(false, Ordering::Release);
            debug_assert_eq!(close.initiate(), upload_deadline);
            if pc.upgrade().is_some() {
                sessions.schedule_close_if_same(&signal_id, &generation, &close);
            }
        })
    }));
}

#[derive(Clone, Copy)]
struct ControlRequestContext<'a> {
    session: SessionBinding,
    viewer_id: &'a str,
    registry: &'a SessionRegistry,
    controls: &'a SessionControlHub,
    sender: &'a ControlSender,
    effect: &'a SessionEffectPermit,
    uploads: &'a UploadHub,
    upload_capability: Uuid,
    /// Set once this attach has been handed an empty replay
    /// (`asks_for_repaint`).
    repaint_asked: &'a AtomicBool,
}

async fn handle_control_request(context: ControlRequestContext<'_>, request: ControlRequest) {
    let ControlRequestContext {
        session,
        viewer_id,
        controls,
        sender,
        effect,
        ..
    } = context;
    let session_id = session.session_id();
    let request_id = request.request_id;
    tracing::debug!(
        %session_id,
        viewer_id,
        operation = request.operation_name(),
        "control request"
    );
    let _guard = controls
        .lock_transaction(
            session_id,
            format!("request {} viewer={viewer_id}", request.operation_name()),
        )
        .await;
    if !effect.valid() {
        return;
    }
    if let Err(mut error) = execute_control_request(context, request).await {
        if error.request_id.is_none() {
            error.request_id = Some(request_id);
        }
        session_ctl::send_error(sender, &error).await;
    }
}

async fn execute_control_request(
    context: ControlRequestContext<'_>,
    request: ControlRequest,
) -> Result<(), ProtocolError> {
    let ControlRequestContext {
        session,
        viewer_id,
        registry,
        controls,
        sender,
        effect,
        uploads,
        upload_capability,
        repaint_asked,
    } = context;
    let session_id = session.session_id();
    if !effect.valid() || !registry.is_current(session) {
        return Err(ProtocolError::new(
            Some(request.request_id),
            "stale_agent_generation",
            "the RTC session belongs to a replaced session backend",
        ));
    }
    let request_id = request.request_id;
    let operation_name = request.operation_name();
    match request.operation {
        ControlOperation::History {
            lines,
            plain,
            cols,
            rows,
        } => {
            // The output offset just before this request's own size changed
            // the PTY's width, if it did.
            let mut resized_at = None;
            if let Some((cols, rows)) = cols.zip(rows) {
                if controls.is_owner(session_id, viewer_id).await {
                    if !effect.valid() {
                        return Ok(());
                    }
                    let output = registry
                        .control_for_binding(session)
                        .map(|control| control.source_offset());
                    if resize_session(session, cols, rows, registry).await? {
                        resized_at = output;
                    }
                    if !effect.valid() {
                        return Ok(());
                    }
                    let _ = controls
                        .update_size(session_id, viewer_id, cols, rows)
                        .await;
                }
            }
            if !effect.valid() {
                return Ok(());
            }
            send_session_replay(
                session,
                ReplaySpec {
                    viewer_id,
                    request_id,
                    operation: operation_name,
                    lines,
                    plain,
                    resized_at,
                    repaint: RepaintAsk::Always,
                    repaint_asked,
                },
                registry,
                sender,
            )
            .await
        }
        ControlOperation::Snapshot { lines, plain } => {
            if !effect.valid() {
                return Ok(());
            }
            send_session_replay(
                session,
                ReplaySpec {
                    viewer_id,
                    request_id,
                    operation: operation_name,
                    lines,
                    plain,
                    resized_at: None,
                    repaint: RepaintAsk::UnlessAsked,
                    repaint_asked,
                },
                registry,
                sender,
            )
            .await
        }
        ControlOperation::HistorySubscribe => {
            let Some(control) = registry.control_for_binding(session) else {
                return Err(ProtocolError::new(
                    Some(request_id),
                    "agent_unavailable",
                    "session is not attached to this daemon",
                ));
            };
            if !effect.valid() {
                return Ok(());
            }
            spawn_history_pump(control, sender.clone(), viewer_id.to_string());
            session_ctl::send_ack(sender, request_id, operation_name).await
        }
        ControlOperation::Resize { cols, rows } => {
            if !controls.is_owner(session_id, viewer_id).await {
                return Err(ProtocolError::new(
                    Some(request_id),
                    "not_display_owner",
                    "only the controlling viewer may resize the shared PTY",
                ));
            }
            if !effect.valid() {
                return Ok(());
            }
            resize_session(session, cols, rows, registry).await?;
            if !effect.valid() {
                return Ok(());
            }
            let _ = controls
                .update_size(session_id, viewer_id, cols, rows)
                .await;
            if !effect.valid() {
                return Ok(());
            }
            session_ctl::send_ack(sender, request_id, operation_name).await?;
            Ok(())
        }
        ControlOperation::TakeControl { cols, rows }
        | ControlOperation::FocusView { cols, rows } => {
            if operation_name == "focus_view" && !controls.may_focus(session_id, viewer_id).await {
                return Err(ProtocolError::new(
                    Some(request_id),
                    "not_display_owner",
                    "another device controls this session; choose Take control to continue",
                ));
            }
            if !controls.contains_viewer(session_id, viewer_id).await {
                return Err(ProtocolError::new(
                    Some(request_id),
                    "unknown_viewer",
                    "viewer is not registered on this control channel",
                ));
            }
            if !effect.valid() {
                return Ok(());
            }
            resize_session(session, cols, rows, registry).await?;
            if !effect.valid() {
                return Ok(());
            }
            let _ = controls
                .take_control(session_id, viewer_id, cols, rows)
                .await;
            if !effect.valid() {
                return Ok(());
            }
            redraw_session(session, registry).await;
            if !effect.valid() {
                return Ok(());
            }
            session_ctl::send_ack(sender, request_id, operation_name).await?;
            Ok(())
        }
        ControlOperation::Scroll { lines } => {
            if viewer_id.starts_with("pair/") && !controls.is_owner(session_id, viewer_id).await {
                return Err(ProtocolError::new(
                    Some(request_id),
                    "not_display_owner",
                    "another view controls this session",
                ));
            }
            if !effect.valid() {
                return Ok(());
            }
            scroll_session(session, lines, registry).await?;
            if !effect.valid() {
                return Ok(());
            }
            session_ctl::send_ack(sender, request_id, operation_name).await?;
            Ok(())
        }
        ControlOperation::Redraw => {
            if !effect.valid() {
                return Ok(());
            }
            redraw_session(session, registry).await;
            if !effect.valid() {
                return Ok(());
            }
            session_ctl::send_ack(sender, request_id, operation_name).await?;
            Ok(())
        }
        ControlOperation::UploadStart {
            capability,
            agent_generation,
            name,
            mime_type,
            destination,
            total_bytes,
            chunks,
            sha256,
        } => {
            if capability != upload_capability || agent_generation != session.generation() {
                return Err(ProtocolError::new(
                    Some(request_id),
                    "upload_capability_mismatch",
                    "upload capability or backend generation does not match this channel",
                ));
            }
            let cwd = registry.cwd_for_binding(session).ok_or_else(|| {
                ProtocolError::new(
                    Some(request_id),
                    "upload_root_unavailable",
                    "the bound worker did not provide a local cwd capability",
                )
            })?;
            if !effect.valid() || !registry.is_current(session) {
                return Err(ProtocolError::new(
                    Some(request_id),
                    "stale_agent_generation",
                    "the RTC session belongs to a replaced session backend",
                ));
            }
            let outcome = uploads
                .start(
                    session,
                    viewer_id,
                    upload_capability,
                    request_id,
                    &cwd,
                    UploadManifest {
                        name,
                        mime_type,
                        destination: destination.into(),
                        total_bytes,
                        chunks,
                        sha256,
                    },
                )
                .await
                .map_err(|error| ProtocolError::new(Some(request_id), error.code, &error.detail))?;
            if !effect.valid() || !registry.is_current(session) {
                let _ = uploads
                    .cancel(session, viewer_id, upload_capability, request_id)
                    .await;
                return Ok(());
            }
            match outcome {
                UploadStartOutcome::Ready {
                    next_sequence,
                    received_bytes,
                } => {
                    session_ctl::send_upload_ready(
                        sender,
                        request_id,
                        next_sequence,
                        received_bytes,
                    )
                    .await
                }
                UploadStartOutcome::Complete(result) => {
                    session_ctl::send_upload_complete(sender, request_id, &result).await
                }
            }
        }
        ControlOperation::UploadCancel {
            capability,
            agent_generation,
            upload_id,
        } => {
            if capability != upload_capability || agent_generation != session.generation() {
                return Err(ProtocolError::new(
                    Some(request_id),
                    "upload_capability_mismatch",
                    "upload capability or backend generation does not match this channel",
                ));
            }
            uploads
                .cancel(session, viewer_id, upload_capability, upload_id)
                .await
                .map_err(|error| ProtocolError::new(Some(request_id), error.code, &error.detail))?;
            if !effect.valid() || !registry.is_current(session) {
                return Ok(());
            }
            session_ctl::send_ack(sender, request_id, operation_name).await
        }
    }
}

struct ReplaySpec<'a> {
    viewer_id: &'a str,
    request_id: Uuid,
    operation: &'a str,
    lines: u16,
    plain: bool,
    /// The output offset just before the request's own size changed the
    /// PTY's width, if it did (`replay_needs_repaint`).
    resized_at: Option<u64>,
    /// When an empty replay for this request asks for a repaint.
    repaint: RepaintAsk,
    /// Set once this attach has been handed an empty replay.
    repaint_asked: &'a AtomicBool,
}

/// When an empty replay asks the session for a repaint (`asks_for_repaint`).
#[derive(Clone, Copy, Debug)]
enum RepaintAsk {
    /// `history`: every time. A client loads it to fill its pane, and loads
    /// it again on the same channel after a gap in its live stream, clearing
    /// the pane first.
    Always,
    /// `snapshot`: only on an attach no empty replay has asked for yet. Web
    /// sends one shortly after every `history` and ignores it when empty;
    /// mobile sends one to recover from overflowing its own write queue,
    /// with the program printing.
    UnlessAsked,
}

/// Whether a viewer handed `replay` looks at a blank pane until the session's
/// program next draws. A replay with a screen fills the pane. One without
/// (the empty replay at the live position) does not — unless the request's
/// own size changed the PTY's width and nothing reached spawnd between that
/// change and the replay's anchor (`resized_at`): the program's repaint for
/// the new width then lies past the anchor, and the viewer shows it.
fn replay_needs_repaint(replay: &crate::pty::WorkerReplay, resized_at: Option<u64>) -> bool {
    !replay.has_screen() && resized_at != Some(replay.watermark())
}

/// Whether sending `replay` asks the session for a repaint: when it leaves
/// the pane blank and `ask` allows it. Every empty replay marks the attach in
/// `asked`, including one whose own width change brings a repaint, so the
/// `snapshot` that follows a `history` does not ask again. The session's
/// budget bounds the rest (`SessionHandle::repaint_after_empty_replay`).
fn asks_for_repaint(
    replay: &crate::pty::WorkerReplay,
    resized_at: Option<u64>,
    ask: RepaintAsk,
    asked: &AtomicBool,
) -> bool {
    if replay.has_screen() {
        return false;
    }
    let already = asked.swap(true, Ordering::AcqRel);
    let allowed = match ask {
        RepaintAsk::Always => true,
        RepaintAsk::UnlessAsked => !already,
    };
    allowed && replay_needs_repaint(replay, resized_at)
}

/// Relay committed-history deltas from the session's forwarder to one control
/// channel as `history_delta`/`history_wipe` events. If the per-viewer queue
/// overflows (the fan-out drops the sink), the pump re-subscribes and emits a
/// `history_gap` so the client re-anchors from a fresh snapshot. Ends when the
/// control channel closes.
fn spawn_history_pump(
    control: crate::pty::ForwarderControl,
    sender: ControlSender,
    viewer_id: String,
) {
    use base64::engine::general_purpose::STANDARD as BASE64;
    use base64::Engine;
    let key = format!("{viewer_id}:{}", Uuid::new_v4());
    tokio::spawn(async move {
        let mut resubscribed = false;
        'outer: loop {
            let mut receiver = control.add_history_sink(key.clone()).await;
            if resubscribed
                && session_ctl::send_history_event(&sender, session_ctl::HistoryEvent::Gap)
                    .await
                    .is_err()
            {
                break;
            }
            resubscribed = true;
            loop {
                let update = tokio::select! {
                    update = receiver.recv() => update,
                    _ = sender.closed() => break 'outer,
                };
                let Some(update) = update else {
                    // Dropped by the fan-out for falling behind: resubscribe
                    // and tell the client to heal the hole.
                    continue 'outer;
                };
                let sent = match update {
                    crate::pty::HistoryUpdate::Delta {
                        epoch,
                        offset,
                        payload,
                    } => {
                        // Fragment so each JSON text message stays under the
                        // 16 KiB spawn.ctl request/response cap. Offsets are
                        // byte-positions, so fragments re-anchor naturally.
                        const FRAGMENT_BYTES: usize = 8 * 1024;
                        let mut result = Ok(());
                        for (index, part) in payload.chunks(FRAGMENT_BYTES).enumerate() {
                            let data = BASE64.encode(part);
                            result = session_ctl::send_history_event(
                                &sender,
                                session_ctl::HistoryEvent::Delta {
                                    epoch,
                                    offset: offset + (index * FRAGMENT_BYTES) as u64,
                                    data: &data,
                                },
                            )
                            .await;
                            if result.is_err() {
                                break;
                            }
                        }
                        result
                    }
                    crate::pty::HistoryUpdate::Wipe { epoch } => {
                        session_ctl::send_history_event(
                            &sender,
                            session_ctl::HistoryEvent::Wipe { epoch },
                        )
                        .await
                    }
                };
                if sent.is_err() {
                    break 'outer;
                }
            }
        }
        control.remove_history_sink(&key).await;
    });
}

async fn send_session_replay(
    session: SessionBinding,
    spec: ReplaySpec<'_>,
    registry: &SessionRegistry,
    sender: &ControlSender,
) -> Result<(), ProtocolError> {
    if spec.plain {
        return Err(ProtocolError::new(
            Some(spec.request_id),
            "plain_replay_unsupported",
            "plain replay is not supported; request styled terminal replay",
        ));
    }
    let Some(control) = registry.control_for_binding(session) else {
        return Err(ProtocolError::new(
            Some(spec.request_id),
            "agent_unavailable",
            "session is not attached to this daemon",
        ));
    };
    if !control
        .wait_for_direct_sink(spec.viewer_id, Duration::from_secs(3))
        .await
    {
        return Err(ProtocolError::new(
            Some(spec.request_id),
            "pty_channel_unavailable",
            "spawn.pty did not become ready for this control session",
        ));
    }
    // Bounded by `WORKER_REPLAY_DEADLINE` inside: this request holds its
    // session's control transaction for as long as the capture waits.
    let capture = capture_session_replay(session, spec.viewer_id, spec.lines, registry, &control);
    tokio::pin!(capture);
    let replay = tokio::select! {
        result = &mut capture => result?,
        _ = sender.closed() => {
            return Err(ProtocolError::new(
                Some(spec.request_id),
                "request_cancelled",
                "control channel closed while replay was in progress",
            ));
        }
    };
    let source_boundary = replay.watermark();
    let pty_offset = control
        .direct_sink_anchor(spec.viewer_id, source_boundary)
        .await
        .ok_or_else(|| {
            ProtocolError::new(
                Some(spec.request_id),
                "pty_channel_unavailable",
                "spawn.pty disconnected while replay was captured",
            )
        })?;
    tracing::debug!(
        session_id = %session.session_id(),
        viewer_id = spec.viewer_id,
        operation = spec.operation,
        replay_bytes = replay.bytes().len(),
        utf8_error = ?std::str::from_utf8(replay.bytes()).err(),
        pty_offset,
        watermark = source_boundary,
        history_anchor = ?replay.history_anchor(),
        "sending session replay"
    );
    #[cfg(feature = "diagnostics")]
    if let Some(dir) = std::env::var_os("SPAWND_DIAG_REPLAY_DUMP_DIR") {
        // Diagnostics only, opt-in by environment: keep the exact bytes a
        // viewer was sent so a client that fails on them can be reproduced
        // offline. This is terminal plaintext on the host's own disk, under
        // the host user, and nowhere else.
        let path = std::path::Path::new(&dir).join(format!(
            "{}-{}.replay",
            session.session_id(),
            spec.request_id
        ));
        match tokio::fs::write(&path, replay.bytes()).await {
            Ok(()) => tracing::debug!(path = %path.display(), "replay dumped for diagnostics"),
            Err(error) => tracing::warn!(%error, path = %path.display(), "replay dump failed"),
        }
    }
    session_ctl::send_replay(
        sender,
        spec.request_id,
        spec.operation,
        spec.plain,
        Some(pty_offset),
        &replay,
    )
    .await?;
    // A replay with no screen leaves this viewer's pane blank until the
    // program draws again; make it. Everything it draws from here on lies
    // past this replay's anchor, so the viewer shows it. Unix only: ConPTY
    // repaints by itself on any resize, and nothing there deletes a
    // session's scrollback under it.
    if cfg!(unix) && asks_for_repaint(&replay, spec.resized_at, spec.repaint, spec.repaint_asked) {
        registry.with_bound_handle(session, |handle| handle.repaint_after_empty_replay());
    }
    Ok(())
}

/// Capture a viewer's replay from the session's worker, waiting on it for at
/// most [`WORKER_REPLAY_DEADLINE`] in all.
async fn capture_session_replay(
    session: SessionBinding,
    viewer_id: &str,
    lines: u16,
    registry: &SessionRegistry,
    control: &crate::pty::ForwarderControl,
) -> Result<crate::pty::WorkerReplay, ProtocolError> {
    let max_bytes = if lines == session_ctl::MAX_HISTORY_LINES {
        8 * 1024 * 1024
    } else {
        (lines as u32)
            .saturating_mul(256)
            .clamp(64 * 1024, 8 * 1024 * 1024)
    };
    let mut replay_rx = None;
    registry.with_bound_handle(session, |handle| {
        replay_rx = handle.viewer_replay(max_bytes);
    });
    let Some(receiver) = replay_rx else {
        return Err(ProtocolError::new(
            None,
            "replay_unavailable",
            "worker replay is unavailable",
        ));
    };
    let deadline = tokio::time::Instant::now() + WORKER_REPLAY_DEADLINE;
    let replay = match tokio::time::timeout_at(deadline, receiver).await {
        Ok(Some(Ok(replay))) => replay,
        Ok(Some(Err(error))) => {
            return Err(ProtocolError::new(
                None,
                "replay_failed",
                &format!("worker replay failed: {error:#}"),
            ))
        }
        Ok(None) => {
            return Err(ProtocolError::new(
                None,
                "replay_unavailable",
                "worker replay channel closed",
            ))
        }
        Err(_elapsed) => {
            return Err(worker_replay_timed_out(
                session,
                viewer_id,
                control,
                "worker_reply",
            ))
        }
    };
    if tokio::time::timeout_at(deadline, control.wait_source_offset(replay.watermark()))
        .await
        .is_err()
    {
        return Err(worker_replay_timed_out(
            session,
            viewer_id,
            control,
            "live_stream",
        ));
    }
    Ok(replay)
}

/// A viewer's replay that ran out of [`WORKER_REPLAY_DEADLINE`] waiting on
/// `wait`: the worker's answer (`worker_reply`), or the live stream reaching
/// its watermark (`live_stream`). Logged at warning level, at most once per
/// worker connection per [`crate::pty::WORKER_STALL_REPORT_EVERY`]: a hung
/// worker meets every viewer that asks, and one line names it. The viewer is
/// told what it was told at this bound before: `request_timeout`.
fn worker_replay_timed_out(
    session: SessionBinding,
    viewer_id: &str,
    control: &crate::pty::ForwarderControl,
    wait: &'static str,
) -> ProtocolError {
    if let Some(held_back) = control.worker_stall_report() {
        tracing::warn!(
            session_id = %session.session_id(),
            viewer_id,
            wait,
            deadline_secs = WORKER_REPLAY_DEADLINE.as_secs(),
            held_back,
            "a viewer's replay waited its deadline on the session's worker and gave up; \
             the viewer is told request_timeout"
        );
    }
    ProtocolError::new(
        None,
        "request_timeout",
        &format!(
            "replay did not complete within {} seconds",
            WORKER_REPLAY_DEADLINE.as_secs()
        ),
    )
}

/// Apply a viewer's size to the session's PTY; true when it changed the
/// width (`SessionHandle::resize`).
async fn resize_session(
    session: SessionBinding,
    cols: u16,
    rows: u16,
    registry: &SessionRegistry,
) -> Result<bool, ProtocolError> {
    let mut result = None;
    let found = registry.with_bound_handle(session, |handle| {
        result = Some(handle.resize(cols, rows));
    });
    if !found {
        return Err(ProtocolError::new(
            None,
            "agent_unavailable",
            "session is not running on this daemon",
        ));
    }
    result
        .expect("found handle sets result")
        .map_err(|error| ProtocolError::new(None, "resize_failed", &format!("{error:#}")))
}

async fn scroll_session(
    session: SessionBinding,
    lines: i16,
    registry: &SessionRegistry,
) -> Result<(), ProtocolError> {
    if !registry.is_current(session) {
        return Err(ProtocolError::new(
            None,
            "agent_unavailable",
            "session is not running on this daemon",
        ));
    }
    tracing::debug!(session_id = %session.session_id(), lines, "ignoring deprecated scroll operation");
    Ok(())
}

async fn redraw_session(session: SessionBinding, registry: &SessionRegistry) {
    tracing::debug!(session_id = %session.session_id(), current = registry.is_current(session), "ignoring deprecated redraw operation");
}

/// Testable core of the `spawn.pty` input callback. Activity is recorded only
/// after a successful, non-empty binary write, and the helper API exposes no
/// input bytes to the content-free activity serializer.
fn forward_bound_data_channel_input(
    session: SessionBinding,
    is_string: bool,
    data: &[u8],
    registry: &SessionRegistry,
    out_tx: Option<&mpsc::Sender<WsOutbound>>,
) -> Option<Result<bool>> {
    let mut result = None;
    registry.with_bound_handle(session, |handle| {
        result = Some(forward_data_channel_input(
            session.session_id(),
            is_string,
            data,
            &handle.control,
            out_tx,
            |bytes| handle.write_stdin(bytes),
        ));
    });
    result
}

fn rtc_output_allowed(registry: &SessionRegistry, session: SessionBinding) -> bool {
    registry.is_current(session)
}

fn forward_data_channel_input<W>(
    session_id: Uuid,
    is_string: bool,
    data: &[u8],
    control: &crate::pty::ForwarderControl,
    out_tx: Option<&mpsc::Sender<WsOutbound>>,
    write_stdin: W,
) -> Result<bool>
where
    W: FnOnce(&[u8]) -> Result<()>,
{
    if is_string || data.is_empty() {
        return Ok(false);
    }
    write_stdin(data)?;
    // Focus-weighted scheduling: the session being typed into gets its CPU
    // scope boosted so its response wins the scheduler under host load.
    crate::cpu_scopes::note_input(session_id);
    // The classifier sees every byte whether or not there is a control
    // connection to report on; without one the ping has nowhere to go.
    if control.note_input(data) {
        if let Some(out_tx) = out_tx {
            crate::pty::try_emit_activity(out_tx, session_id, crate::pty::ActivityKind::Input);
        }
    }
    Ok(true)
}

fn to_webrtc_ice_server(config: RtcIceServerConfig) -> RTCIceServer {
    RTCIceServer {
        urls: config.urls,
        username: config.username.unwrap_or_default(),
        credential: config.credential.unwrap_or_default(),
    }
}

fn build_api() -> Result<webrtc::api::API> {
    let mut media_engine = MediaEngine::default();
    media_engine
        .register_default_codecs()
        .context("registering WebRTC codecs")?;
    Ok(APIBuilder::new()
        .with_media_engine(media_engine)
        .with_setting_engine(setting_engine()?)
        .build())
}

/// The connection-address of an RFC 8828 obfuscated host candidate, if this
/// is one.
///
/// Every browser hides the local IP of its host candidates behind an ephemeral
/// `<uuid>.local` name and expects the peer to resolve it over mDNS. Only host
/// candidates are ever obfuscated, and the name is always a single label, so
/// anything else is left exactly as it arrived.
fn mdns_candidate_host(candidate: &str) -> Option<&str> {
    let line = candidate
        .strip_prefix("a=")
        .unwrap_or(candidate)
        .strip_prefix("candidate:")?;
    let fields: Vec<&str> = line.split_ascii_whitespace().collect();
    // foundation component transport priority address port typ type
    if fields.len() < 8 || fields[6] != "typ" || fields[7] != "host" {
        return None;
    }
    let address = fields[4];
    let name = address.strip_suffix(".local")?;
    if name.is_empty() || name.contains('.') {
        return None;
    }
    Some(address)
}

/// The same candidate with its obfuscated name replaced by the address it
/// stands for. `None` when the line is not shaped the way it was measured.
fn rewrite_candidate_host(candidate: &str, address: IpAddr) -> Option<String> {
    let (prefix, line) = match candidate.strip_prefix("a=") {
        Some(rest) => ("a=", rest),
        None => ("", candidate),
    };
    let body = line.strip_prefix("candidate:")?;
    let mut fields: Vec<&str> = body.split_ascii_whitespace().collect();
    if fields.len() < 8 {
        return None;
    }
    let resolved = address.to_string();
    fields[4] = resolved.as_str();
    Some(format!("{prefix}candidate:{}", fields.join(" ")))
}

/// Resolve an obfuscated candidate to an ordinary host candidate.
///
/// webrtc-rs can do this itself, but only in a multicast-DNS mode whose
/// resolver task outlives the connection and spins forever on a name that
/// never answers — which is most of them, since a browser's name only resolves
/// on its own network. So mDNS stays off in the [`setting_engine`] and the
/// lookup happens here instead, where it is bounded and ends with the
/// connection: the OS resolver answers `.local` on macOS, and on Linux
/// wherever nss-mdns or systemd-resolved is installed.
///
/// A name that does not resolve is passed through untouched, which is exactly
/// what arrived before this existed — webrtc-rs logs it and ignores it.
async fn resolve_mdns_candidate(init: RTCIceCandidateInit) -> RTCIceCandidateInit {
    let Some(name) = mdns_candidate_host(&init.candidate) else {
        return init;
    };
    let name = name.to_owned();
    let lookup = tokio::time::timeout(
        MDNS_CANDIDATE_RESOLVE_TIMEOUT,
        tokio::net::lookup_host((name.as_str(), 0)),
    )
    .await;
    let addresses = match lookup {
        Ok(Ok(addresses)) => addresses,
        Ok(Err(error)) => {
            tracing::debug!(%name, %error, "resolving an mDNS ICE candidate failed");
            return init;
        }
        Err(_) => {
            tracing::debug!(%name, "resolving an mDNS ICE candidate timed out");
            return init;
        }
    };
    // IPv4 first: this daemon gathers no IPv6 candidate on a host without
    // routable IPv6, and a pair needs both halves in the same family.
    let mut fallback = None;
    let mut chosen = None;
    for address in addresses {
        match address.ip() {
            IpAddr::V4(ip) => {
                chosen = Some(IpAddr::V4(ip));
                break;
            }
            IpAddr::V6(ip) => fallback = fallback.or(Some(IpAddr::V6(ip))),
        }
    }
    let Some(address) = chosen.or(fallback) else {
        tracing::debug!(%name, "an mDNS ICE candidate resolved to no address");
        return init;
    };
    let Some(candidate) = rewrite_candidate_host(&init.candidate, address) else {
        return init;
    };
    tracing::debug!(%name, "resolved an mDNS ICE candidate");
    RTCIceCandidateInit { candidate, ..init }
}

fn setting_engine() -> Result<SettingEngine> {
    let mut settings = SettingEngine::default();
    // QueryOnly leaks a resolver task/socket per peer in webrtc-rs 0.17: the
    // query loops forever on a name that never answers, and closing the agent
    // does not end it. Remote `.local` candidates are resolved in
    // [`resolve_mdns_candidate`] instead, bounded and before they get here.
    settings.set_ice_multicast_dns_mode(MulticastDnsMode::Disabled);
    settings.set_interface_filter(Box::new(interface_is_allowed));
    settings.set_ip_filter(Box::new(ip_is_allowed));
    settings.set_udp_network(UDPNetwork::Ephemeral(
        EphemeralUDP::new(RTC_UDP_PORT_MIN, RTC_UDP_PORT_MAX)
            .context("configuring the RTC UDP port range")?,
    ));
    settings.set_sctp_max_message_size_can_send(SctpMaxMessageSize::Bounded(
        DATA_CHANNEL_MESSAGE_BYTES as u32,
    ));
    if !RTC_NETWORK_POLICY_LOGGED.swap(true, Ordering::AcqRel) {
        tracing::info!(
            udp_port_min = RTC_UDP_PORT_MIN,
            udp_port_max = RTC_UDP_PORT_MAX,
            "LAN-direct WebRTC requires this inbound UDP firewall range; remote mDNS candidates are resolved by the OS resolver"
        );
    }
    Ok(settings)
}

/// Which interfaces earn host candidates, and so a socket per address per
/// peer from the pinned range. Container and virtual-machine bridges and
/// Apple's private link interfaces never carry a peer. VPN interfaces
/// (`utun`, WireGuard, Tailscale) do: a peer on the same VPN reaches the
/// daemon through them directly, and
/// `network_policy_drops_link_local_and_virtual_noise_but_keeps_vpns` pins
/// that. They cost a port per peer each, which is what the range above is
/// sized for.
fn interface_is_allowed(name: &str) -> bool {
    ![
        "docker", "br-", "veth", "awdl", "llw", "anpi", "bridge", "vmnet", "virbr", "zt",
    ]
    .iter()
    .any(|prefix| name.starts_with(prefix))
        && name != "lo"
}

fn ip_is_allowed(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => {
            let octets = ip.octets();
            !(octets[0] == 169 && octets[1] == 254)
        }
        IpAddr::V6(ip) => ip.segments()[0] & 0xffc0 != 0xfe80,
    }
}

fn warn_if_no_udp_turn(servers: &[RtcIceServerConfig]) {
    if !has_udp_turn(servers) && !TURN_UDP_WARNING_LOGGED.swap(true, Ordering::AcqRel) {
        tracing::warn!(
            "offered ICE configuration has no UDP turn: URL; webrtc-ice 0.17 cannot use TURN over TCP/TLS"
        );
    }
}

fn has_udp_turn(servers: &[RtcIceServerConfig]) -> bool {
    servers.iter().flat_map(|server| &server.urls).any(|url| {
        let lower = url.to_ascii_lowercase();
        lower.starts_with("turn:") && !lower.contains("transport=tcp")
    })
}

fn parse_ice_transport_policy(value: Option<&str>) -> Result<RTCIceTransportPolicy> {
    match value {
        Some("relay") => Ok(RTCIceTransportPolicy::Relay),
        Some("all") | None => Ok(RTCIceTransportPolicy::All),
        Some(_) => anyhow::bail!("unsupported ICE transport policy"),
    }
}

fn install_host_ice_handler(
    pc: &Arc<RTCPeerConnection>,
    signal_id: String,
    binding: HostRtcBinding,
    signaling: RtcWsSender,
) {
    pc.on_ice_candidate(Box::new(move |candidate| {
        let signal_id = signal_id.clone();
        let binding = binding.clone();
        let signaling = signaling.clone();
        Box::pin(async move {
            let candidate = match candidate {
                Some(candidate) => {
                    let Ok(candidate) = candidate.to_json() else {
                        return;
                    };
                    candidate
                }
                None => RTCIceCandidateInit {
                    candidate: String::new(),
                    ..Default::default()
                },
            };
            let Ok(candidate) = serde_json::to_value(candidate) else {
                return;
            };
            send_json_dynamic(
                &signaling,
                Outbound::RtcCandidate {
                    session_id: signal_id,
                    binding_nonce: Some(binding.binding_nonce),
                    scope_type: Some("host".to_string()),
                    scope_id: Some(binding.host_id),
                    protocol: Some(binding.protocol),
                    protocol_version: Some(binding.protocol_version),
                    candidate,
                },
            )
            .await;
        })
    }));
}

fn install_host_data_channel_handler(
    pc: &Arc<RTCPeerConnection>,
    signal_id: String,
    binding: HostRtcBinding,
    signaling: RtcWsSender,
    files_override: Option<Arc<HostFileService>>,
) {
    let accepted = Arc::new(AtomicBool::new(false));
    // As in install_data_channel_handler: the peer must not own a handle to
    // itself, or it is never dropped and its ICE ports never come back.
    let handler_pc = Arc::downgrade(pc);
    pc.on_data_channel(Box::new(move |dc: Arc<RTCDataChannel>| {
        let Some(pc) = handler_pc.upgrade() else {
            return Box::pin(async {});
        };
        let accepted = Arc::clone(&accepted);
        let signal_id = signal_id.clone();
        let binding = binding.clone();
        let signaling = signaling.clone();
        let files = files_override.clone();
        Box::pin(async move {
            let reliable = dc.ordered()
                && dc.max_packet_lifetime().is_none()
                && dc.max_retransmits().is_none();
            if dc.label() != HOST_CONTROL_LABEL || !reliable {
                let _ = dc.close().await;
                // The association first, as every close the daemon owns: the
                // connection's close begins with each channel's shutdown,
                // which waits behind a writer a silent device never gives
                // room, and would report `closed` to nobody until it got it.
                pair::stop_then_close(&pc).await;
                return;
            }
            if accepted.swap(true, Ordering::AcqRel) {
                let _ = dc.close().await;
                return;
            }
            // Protocol 1: admitted on the server's binding, no device behind
            // it, so no device-intent operations (`host_control::requires_pair`).
            install_host_control_channel(dc, signal_id, binding, signaling, files, None);
        })
    }));
}

#[cfg(test)]
enum HostControlAction {
    Reply(String),
    Close,
}

#[cfg(test)]
fn host_control_response(data: &[u8], is_string: bool) -> HostControlAction {
    if !is_string || data.is_empty() || data.len() > HOST_CONTROL_MAX_FRAME_BYTES {
        return HostControlAction::Close;
    }
    let Ok(value) = serde_json::from_slice::<Value>(data) else {
        return HostControlAction::Close;
    };
    let Some(object) = value.as_object() else {
        return HostControlAction::Close;
    };
    if object.get("version").and_then(Value::as_u64) != Some(u64::from(RTC_PROTOCOL_VERSION)) {
        return HostControlAction::Close;
    }
    let Some(request_id) = object.get("request_id").and_then(Value::as_str) else {
        return HostControlAction::Close;
    };
    if request_id.is_empty() || request_id.len() > HOST_CONTROL_MAX_REQUEST_ID_BYTES {
        return HostControlAction::Close;
    }
    let response = match object.get("type").and_then(Value::as_str) {
        Some("request") if object.get("operation").and_then(Value::as_str) == Some("ping") => {
            json!({
                "version": RTC_PROTOCOL_VERSION,
                "type": "response",
                "request_id": request_id,
                "ok": true,
                "result": {"pong": true}
            })
        }
        Some("cancel") => json!({
            "version": RTC_PROTOCOL_VERSION,
            "type": "response",
            "request_id": request_id,
            "ok": false,
            "error": {"code": "cancelled"}
        }),
        Some("request") => json!({
            "version": RTC_PROTOCOL_VERSION,
            "type": "response",
            "request_id": request_id,
            "ok": false,
            "error": {"code": "unsupported_operation"}
        }),
        _ => return HostControlAction::Close,
    };
    HostControlAction::Reply(response.to_string())
}

fn install_host_control_channel(
    dc: Arc<RTCDataChannel>,
    signal_id: String,
    binding: HostRtcBinding,
    signaling: RtcWsSender,
    files_override: Option<Arc<HostFileService>>,
    pair: Option<crate::host_conv::WindowShells>,
) -> Arc<crate::host_control::Lifetime> {
    let connected_signal = HostConnectedSignal::new(signaling, signal_id, binding);
    crate::host_control::install(dc, connected_signal, files_override, pair)
}

pub(crate) async fn send_host_status(
    out_tx: &mpsc::Sender<WsOutbound>,
    signal_id: String,
    binding: &HostRtcBinding,
    status: &str,
    code: RtcCode,
) {
    send_json(
        out_tx,
        host_status_frame(signal_id, binding, status, None, Some(code)),
    )
    .await;
}

pub(crate) fn try_send_host_status(
    signaling: &RtcWsSender,
    signal_id: String,
    binding: &HostRtcBinding,
    status: &str,
) -> bool {
    signaling.try_send(host_status_frame(signal_id, binding, status, None, None))
}

fn host_status_frame(
    signal_id: String,
    binding: &HostRtcBinding,
    status: &str,
    message: Option<&str>,
    code: Option<RtcCode>,
) -> Outbound {
    Outbound::RtcStatus {
        session_id: signal_id,
        binding_nonce: Some(binding.binding_nonce.clone()),
        scope_type: Some("host".to_string()),
        scope_id: Some(binding.host_id),
        protocol: Some(binding.protocol.clone()),
        protocol_version: Some(binding.protocol_version),
        status: status.to_string(),
        message: message.map(str::to_string),
        code: code.map(|code| code.as_str().to_owned()),
    }
}

/// The binding nonce inside a peer's `"<generation>:<nonce>"` string.
fn generation_nonce(generation: &str) -> &str {
    generation.split_once(':').map_or("", |(_, nonce)| nonce)
}

/// Why the daemon sent a `failed` or an `unavailable`: one word from this
/// list and nothing else, on every such status it sends (`code`), and on no
/// other status. The status keeps its meaning — `failed` an offer refused,
/// `unavailable` a connection that is gone — and the code says which
/// refusal, which loss. In `RtcCode`'s order. The server keeps its own copy
/// (`DAEMON_RTC_STATUS_CODES` in `server/spawn_server/ws/host_signal.py`),
/// relays a code only from it, and a server test reads this list to keep the
/// two the same.
const RTC_STATUS_CODES: [&str; 13] = [
    "not_approved",
    "capacity",
    "never_connected",
    "disconnected",
    "ice_failed",
    "acceptor_ended",
    "streams_failed",
    "pending_full",
    "superseded",
    "session_ended",
    "daemon_stopping",
    "bad_offer",
    "other",
];

/// `RTC_STATUS_CODES`, one variant each, in the same order.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum RtcCode {
    /// A verdict on the offering device: unsigned where signatures are
    /// required, or signed and admitted by no pin and no chain — revoked,
    /// unknown, or an envelope this daemon could read the sender of but not
    /// verify (`run::unadmitted_offer_code`). Never a fault of the host's own.
    NotApproved,
    /// No room: peer slots or host-peer slots are full.
    Capacity,
    /// Admitted, never connected in time.
    NeverConnected,
    /// Was connected, lost its path and did not recover in time.
    Disconnected,
    /// The transport reported failure.
    IceFailed,
    /// The peer's channel acceptor or association ended while it was in
    /// service.
    AcceptorEnded,
    /// Too many streams failed in a row. Nothing sends it yet: the vendored
    /// acceptor reports that stop as it reports any end of its association,
    /// so such a peer is retired as `AcceptorEnded`.
    StreamsFailed,
    /// The bound of channels waiting for admission stayed full.
    PendingFull,
    /// The same device made a newer connection.
    Superseded,
    /// The session backend this peer served, or would have, is gone: ended,
    /// restarted or replaced. The session itself may well live on.
    SessionEnded,
    /// The daemon is shutting down or restarting. Nothing sends it yet: a
    /// stopping daemon says nothing about its peers.
    DaemonStopping,
    /// The offer could not be used.
    BadOffer,
    /// None of the above.
    Other,
}

impl RtcCode {
    const ALL: [Self; RTC_STATUS_CODES.len()] = [
        Self::NotApproved,
        Self::Capacity,
        Self::NeverConnected,
        Self::Disconnected,
        Self::IceFailed,
        Self::AcceptorEnded,
        Self::StreamsFailed,
        Self::PendingFull,
        Self::Superseded,
        Self::SessionEnded,
        Self::DaemonStopping,
        Self::BadOffer,
        Self::Other,
    ];

    pub(crate) fn as_str(self) -> &'static str {
        RTC_STATUS_CODES[self as usize]
    }
}

/// An offer's failure with the code its `failed` carries. It reads exactly
/// as the error it wraps, so every line that logs it says what it always
/// said.
#[derive(Debug)]
struct Coded {
    code: RtcCode,
    error: anyhow::Error,
}

impl std::fmt::Display for Coded {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        std::fmt::Display::fmt(&self.error, formatter)
    }
}

impl std::error::Error for Coded {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        self.error.source()
    }
}

/// Mark an offer's failure with `code`, for `map_err`.
fn coded(code: RtcCode) -> impl FnOnce(anyhow::Error) -> anyhow::Error {
    move |error| anyhow::Error::new(Coded { code, error })
}

/// An offer refused for `code`, reading as `message`.
fn refused(code: RtcCode, message: &'static str) -> anyhow::Error {
    coded(code)(anyhow::Error::msg(message))
}

/// The code an offer's failure was marked with, else `otherwise`.
fn code_of(error: &anyhow::Error, otherwise: RtcCode) -> RtcCode {
    error
        .downcast_ref::<Coded>()
        .map_or(otherwise, |coded| coded.code)
}

/// Why the daemon retired a peer on its own: the code and the message its
/// `unavailable` carries.
#[derive(Clone, Copy, Debug)]
struct RetireReason {
    code: RtcCode,
    message: &'static str,
}

/// The statuses that end a binding: the same three the server acts on
/// (`RTC_TERMINAL_STATUSES` in `ws/host_signal.py`), named rather than
/// inferred from what is not `connected`, so a `negotiating` or `resumed`
/// routed through the deferred map one day is never held or replayed as a
/// goodbye.
const TERMINAL_RTC_STATUSES: [&str; 3] = ["failed", "unavailable", "expired"];

/// Whether a status ends a binding as far as the server is concerned.
fn status_is_terminal(frame: &Outbound) -> bool {
    matches!(
        frame,
        Outbound::RtcStatus { status, .. } if TERMINAL_RTC_STATUSES.contains(&status.as_str())
    )
}

/// What a binding holds for the next chance to send: at most one live
/// status — the latest `connected` — and one goodbye. Two slots, so a
/// goodbye and a stale live status never compete for one, and what orders
/// them is the slots themselves: a live status sent clears the live slot, a
/// goodbye sent clears both, a peer leaving service forgets its live slot,
/// and a reconnect replays goodbyes alone.
#[derive(Default)]
struct DeferredStatuses {
    live: Option<Outbound>,
    goodbye: Option<Outbound>,
}

impl DeferredStatuses {
    fn hold(&mut self, frame: Outbound) {
        if status_is_terminal(&frame) {
            self.goodbye = Some(frame);
        } else {
            self.live = Some(frame);
        }
    }

    fn is_empty(&self) -> bool {
        self.live.is_none() && self.goodbye.is_none()
    }
}

fn session_status_frame(
    signal_id: &str,
    binding_nonce: &str,
    session_id: Uuid,
    status: &str,
    message: Option<&str>,
    code: Option<RtcCode>,
) -> Outbound {
    Outbound::RtcStatus {
        session_id: signal_id.to_string(),
        binding_nonce: Some(binding_nonce.to_string()),
        scope_type: Some("session".to_string()),
        scope_id: Some(session_id),
        protocol: Some(PTY_DATA_CHANNEL_LABEL.to_string()),
        protocol_version: Some(SESSION_RTC_PROTOCOL_VERSION),
        status: status.to_string(),
        message: message.map(str::to_string),
        code: code.map(|code| code.as_str().to_owned()),
    }
}

async fn send_status(
    out_tx: &mpsc::Sender<WsOutbound>,
    signal_id: String,
    binding_nonce: String,
    session_id: Uuid,
    status: &str,
    message: Option<&str>,
    code: RtcCode,
) {
    send_json(
        out_tx,
        session_status_frame(
            &signal_id,
            &binding_nonce,
            session_id,
            status,
            message,
            Some(code),
        ),
    )
    .await;
}

async fn send_json(out_tx: &mpsc::Sender<WsOutbound>, frame: Outbound) {
    if let Ok(s) = serde_json::to_string(&frame) {
        let _ = out_tx.send(WsOutbound::json(s)).await;
    }
}

async fn send_json_dynamic(signaling: &RtcWsSender, frame: Outbound) {
    let Some(sender) = signaling.load() else {
        return;
    };
    if let Ok(serialized) = serde_json::to_string(&frame) {
        let _ = sender.send(WsOutbound::json(serialized)).await;
    }
}

#[cfg(test)]
pub(crate) use pair::tests::{connect_terminal_pair, refusal_frames};

#[cfg(test)]
mod tests {
    use super::*;

    /// The ports a peer's host candidates are bound to, straight from its SDP.
    fn local_candidate_addrs(sdp: &str) -> Vec<std::net::SocketAddr> {
        sdp.lines()
            .filter_map(|line| {
                let fields: Vec<&str> = line.trim_start_matches("a=").split(' ').collect();
                if !fields.first()?.starts_with("candidate:") || fields.get(7) != Some(&"host") {
                    return None;
                }
                let ip: IpAddr = fields.get(4)?.parse().ok()?;
                let port: u16 = fields.get(5)?.parse().ok()?;
                Some(std::net::SocketAddr::new(ip, port))
            })
            .collect()
    }

    /// Every host and server-reflexive ICE socket this daemon binds lives in
    /// [`RTC_UDP_PORT_MIN`]..=[`RTC_UDP_PORT_MAX`], shared by every peer it
    /// ever answers. A closed peer that keeps its sockets bound exhausts the
    /// range within a few browser reconnects, after which no new peer can
    /// gather a host or server-reflexive candidate and every session falls
    /// back to the TURN relay. Closing a peer must give its ports back.
    #[tokio::test]
    async fn a_closed_peer_releases_its_ice_ports() {
        let api = build_api().unwrap();
        let pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let _channel = pc.create_data_channel("probe", None).await.unwrap();
        let mut gathered = pc.gathering_complete_promise().await;
        let offer = pc.create_offer(None).await.unwrap();
        pc.set_local_description(offer).await.unwrap();
        let _ = gathered.recv().await;
        let addrs = local_candidate_addrs(&pc.local_description().await.unwrap().sdp);
        assert!(!addrs.is_empty(), "the peer gathered no host candidate");
        for addr in &addrs {
            assert!(
                (RTC_UDP_PORT_MIN..=RTC_UDP_PORT_MAX).contains(&addr.port()),
                "{addr} is outside the pinned range"
            );
            assert!(
                std::net::UdpSocket::bind(addr).is_err(),
                "{addr} is not bound while the peer is open"
            );
        }

        pc.close().await.unwrap();
        drop(pc);
        assert_ports_released(&addrs, "closed and dropped peer").await;
    }

    async fn assert_ports_released(addrs: &[std::net::SocketAddr], what: &str) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        let mut held = addrs.to_vec();
        loop {
            held.retain(|addr| std::net::UdpSocket::bind(addr).is_err());
            if held.is_empty() {
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "{what} still holds its ICE ports: {held:?}"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    async fn wait_for_state(pc: &RTCPeerConnection, wanted: RTCPeerConnectionState) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        while pc.connection_state() != wanted {
            assert!(
                tokio::time::Instant::now() < deadline,
                "peer never reached {wanted:?}, is {:?}",
                pc.connection_state()
            );
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    /// The same promise for a peer that actually connected: a browser-shaped
    /// offerer negotiates a data channel with a daemon-configured answerer,
    /// the pair goes Connected, and closing the answerer frees its ports —
    /// with handles to it still alive, as they are in the daemon.
    #[tokio::test]
    async fn a_closed_connected_peer_releases_its_ice_ports() {
        let browser = Arc::new(
            APIBuilder::new()
                .build()
                .new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let daemon = Arc::new(
            build_api()
                .unwrap()
                .new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let _channel = browser.create_data_channel("probe", None).await.unwrap();

        let mut browser_gathered = browser.gathering_complete_promise().await;
        let offer = browser.create_offer(None).await.unwrap();
        browser.set_local_description(offer).await.unwrap();
        let _ = browser_gathered.recv().await;
        let offer = browser.local_description().await.unwrap();

        daemon.set_remote_description(offer).await.unwrap();
        let mut daemon_gathered = daemon.gathering_complete_promise().await;
        let answer = daemon.create_answer(None).await.unwrap();
        daemon.set_local_description(answer).await.unwrap();
        let _ = daemon_gathered.recv().await;
        let answer = daemon.local_description().await.unwrap();
        let addrs = local_candidate_addrs(&answer.sdp);
        assert!(
            !addrs.is_empty(),
            "the daemon peer gathered no host candidate"
        );

        browser.set_remote_description(answer).await.unwrap();
        wait_for_state(&daemon, RTCPeerConnectionState::Connected).await;
        for addr in &addrs {
            assert!(
                std::net::UdpSocket::bind(addr).is_err(),
                "{addr} is not bound while the peer is connected"
            );
        }

        // webrtc-rs frees a peer's sockets when the last handle to the peer
        // drops, not when it is closed. The daemon relies on that: it must
        // hold no handle of its own once a peer is retired, or the ports stay
        // bound for as long as the daemon runs.
        daemon.close().await.unwrap();
        drop(daemon);
        assert_ports_released(&addrs, "closed and dropped connected peer").await;
        browser.close().await.unwrap();
    }

    /// The real path: a browser negotiates a session through the daemon,
    /// then goes away. Every handler and task the daemon installed on that
    /// peer must let go of it, so the peer is dropped and its pinned ICE
    /// ports are free for the next connection.
    #[tokio::test]
    async fn a_departed_browser_leaves_no_peer_and_no_bound_ports_behind() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, mut commands) = insert_test_worker(&registry, session_id);
        let control = registry.control_for_binding(session).unwrap();
        let worker = tokio::spawn(async move {
            while let Some(command) = commands.recv().await {
                if let crate::pty::WorkerCmd::Replay { resp, .. } = command {
                    let _ = resp.send(Ok(crate::pty::WorkerReplay::new(
                        control.source_offset(),
                        Vec::new(),
                    )));
                }
            }
        });
        let sessions = RtcSessions::new();
        let signal_id = format!("departed-browser-{}", Uuid::new_v4());
        let client =
            connect_rtc_session(&sessions, &registry, session_id, &signal_id, "generation").await;
        let (peer, addrs) = {
            let peers = sessions.peers.lock().await;
            let pc = &peers.get(&signal_id).expect("active real peer").pc;
            let answer = pc.local_description().await.expect("the daemon answered");
            (Arc::downgrade(pc), local_candidate_addrs(&answer.sdp))
        };
        assert!(
            !addrs.is_empty(),
            "the daemon peer gathered no host candidate"
        );

        // The tab closes, the laptop lid shuts: the browser is simply gone.
        close_test_peer(&client.pc).await;
        drop(client);

        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while peer.upgrade().is_some() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "the daemon still holds a handle to the departed browser's peer"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_ports_released(&addrs, "the departed browser's peer").await;
        worker.abort();
    }

    /// The host-control peer has the same shape and the same promise: once
    /// the browser is gone and the peer is closed, nothing the daemon
    /// installed on it may keep it alive. The paired-endpoint harness builds
    /// the daemon peer on a plain API and has no reaper, so this test closes
    /// the peer itself, as close_host_if_same would, and its ports are
    /// ordinary ephemeral ones rather than the pinned range; the handlers
    /// under test are the real ones either way.
    #[tokio::test]
    async fn a_departed_host_control_browser_leaves_no_peer_and_no_bound_ports_behind() {
        let root = tempfile::tempdir().unwrap();
        let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
        let binding = HostRtcBinding {
            host_id: Uuid::new_v4(),
            binding_nonce: "0".repeat(32),
            binding_generation: 1,
            protocol: HOST_CONTROL_LABEL.to_owned(),
            protocol_version: RTC_PROTOCOL_VERSION,
        };
        let (browser_pc, daemon_pc, channel, messages_rx) =
            paired_host_endpoint(files, binding, "departed-host-browser").await;
        let answer = daemon_pc.local_description().await.unwrap();
        let addrs = local_candidate_addrs(&answer.sdp);
        assert!(
            !addrs.is_empty(),
            "the daemon peer gathered no host candidate"
        );
        let peer = Arc::downgrade(&daemon_pc);

        browser_pc.close().await.unwrap();
        drop(channel);
        drop(messages_rx);
        drop(browser_pc);
        // What close_host_if_same does once the peer fails: close it, and let
        // go of the daemon's own handle.
        close_test_peer(&daemon_pc).await;
        drop(daemon_pc);

        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while peer.upgrade().is_some() {
            assert!(
                tokio::time::Instant::now() < deadline,
                "the daemon still holds a handle to the departed browser's host peer"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        assert_ports_released(&addrs, "the departed browser's host peer").await;
    }

    const BROWSER_MDNS_CANDIDATE: &str =
        "candidate:842163049 1 udp 1677729535 33cde59c-1be0-47b5-9ae5-786881bd0089.local 50123 typ host generation 0 ufrag Xk4b network-cost 999";

    #[test]
    fn an_obfuscated_browser_candidate_is_recognised_and_rewritten() {
        // What every browser actually sends: the local IP replaced by an
        // ephemeral name only its own network can answer for.
        assert_eq!(
            mdns_candidate_host(BROWSER_MDNS_CANDIDATE),
            Some("33cde59c-1be0-47b5-9ae5-786881bd0089.local")
        );
        let rewritten =
            rewrite_candidate_host(BROWSER_MDNS_CANDIDATE, "192.168.1.24".parse().unwrap())
                .unwrap();
        assert_eq!(
            rewritten,
            "candidate:842163049 1 udp 1677729535 192.168.1.24 50123 typ host generation 0 ufrag Xk4b network-cost 999"
        );
        // Only the address moved; everything ICE authenticates with is intact.
        assert!(rewritten.contains("ufrag Xk4b"));
        assert!(rewritten.contains("typ host"));
        assert!(!rewritten.contains(".local"));
        // The `a=` form some clients send keeps its prefix.
        let prefixed = format!("a={BROWSER_MDNS_CANDIDATE}");
        assert_eq!(
            mdns_candidate_host(&prefixed),
            Some("33cde59c-1be0-47b5-9ae5-786881bd0089.local")
        );
        assert!(
            rewrite_candidate_host(&prefixed, "10.0.0.2".parse().unwrap())
                .unwrap()
                .starts_with("a=candidate:")
        );
    }

    #[test]
    fn nothing_else_is_touched() {
        for candidate in [
            // An ordinary host candidate.
            "candidate:1 1 udp 2130706431 192.168.1.24 50123 typ host",
            // Reflexive and relay candidates are never obfuscated, and their
            // `raddr` must never be mistaken for the connection-address.
            "candidate:2 1 udp 1694498815 203.0.113.7 50124 typ srflx raddr 192.168.1.24 rport 50123",
            "candidate:3 1 udp 16777215 198.51.100.9 3478 typ relay raddr 0.0.0.0 rport 0",
            // A multi-label name is not the RFC 8828 form: resolving it would
            // send the daemon looking up whatever a peer asked it to.
            "candidate:4 1 udp 1677729535 sneaky.internal.local 50123 typ host",
            "candidate:5 1 udp 1677729535 .local 50123 typ host",
            // Not a candidate line at all, and a truncated one.
            "candidate:6 1 udp 1677729535 33cde59c.local 50123",
            "v=0",
            "",
        ] {
            assert_eq!(mdns_candidate_host(candidate), None, "{candidate}");
        }
        assert_eq!(
            rewrite_candidate_host("v=0", "10.0.0.2".parse().unwrap()),
            None
        );
    }

    #[tokio::test]
    async fn a_name_that_never_resolves_arrives_exactly_as_it_was_sent() {
        // The failure path is the old behaviour: webrtc-rs receives the
        // obfuscated candidate, says so, and ignores it. Nothing is dropped
        // here and nothing waits longer than the bound.
        let init = RTCIceCandidateInit {
            candidate: BROWSER_MDNS_CANDIDATE.to_owned(),
            sdp_mid: Some("0".to_owned()),
            sdp_mline_index: Some(0),
            username_fragment: None,
        };
        let started = tokio::time::Instant::now();
        let resolved = resolve_mdns_candidate(init.clone()).await;
        assert_eq!(resolved.candidate, init.candidate);
        assert_eq!(resolved.sdp_mid, init.sdp_mid);
        assert!(started.elapsed() < MDNS_CANDIDATE_RESOLVE_TIMEOUT + Duration::from_millis(750));

        // A candidate that was never obfuscated is not delayed at all.
        let plain = RTCIceCandidateInit {
            candidate: "candidate:1 1 udp 2130706431 192.168.1.24 50123 typ host".to_owned(),
            ..init
        };
        let started = tokio::time::Instant::now();
        let untouched = resolve_mdns_candidate(plain.clone()).await;
        assert_eq!(untouched.candidate, plain.candidate);
        assert!(started.elapsed() < Duration::from_millis(250));
    }
    use crate::host_files::{HostOperationKind, STREAM_CHUNK_BYTES};
    use base64::{engine::general_purpose::STANDARD, Engine as _};
    use sha2::{Digest, Sha256};
    use std::path::Path;

    const DIRECT_ENDPOINT_BYTES_FIELD: &str = concat!("bytes", "_b64");

    fn stayed_only_in_an_outer_job(cause: &str) -> bool {
        cause.starts_with("worker launch remained inside the supervisor job (Task mode; ")
            && cause.ends_with(", does not list the worker)")
    }

    /// The test runner's own job can keep a worker, in two forms. Cargo before
    /// 1.101 ran tests in a job that denies breakaway, so the launch itself is
    /// refused. Since 1.101 that job allows it, and the worker lands in the CI
    /// runner's outer job, which Task mode refuses too. A worker still listed
    /// in our own job is a real failure and is not recognised here.
    #[cfg(windows)]
    fn test_runner_job_keeps_the_worker(error: &anyhow::Error) -> bool {
        let breakaway_denied = error
            .chain()
            .any(|cause| cause.to_string() == "worker breakaway launch was denied");
        let access_denied = error.chain().any(|cause| {
            cause.downcast_ref::<std::io::Error>().is_some_and(|error| {
                error.raw_os_error()
                    == Some(windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED as i32)
            })
        });
        let outer_job = error
            .chain()
            .any(|cause| stayed_only_in_an_outer_job(&cause.to_string()));
        (breakaway_denied && access_denied) || outer_job
    }

    #[test]
    fn only_an_outer_job_excuses_a_worker_that_stayed_in_one() {
        use spawnd::sessiond::endpoint::{worker_job_refusal, SupervisorJobFacts, SupervisorMode};
        let excused = |mode, lists_worker| {
            stayed_only_in_an_outer_job(&worker_job_refusal(
                mode,
                SupervisorJobFacts::Job {
                    limit_flags: Some(0x2800),
                    processes: Some(2),
                    lists_worker,
                },
            ))
        };
        assert!(excused(SupervisorMode::Task, Some(false)));
        assert!(!excused(SupervisorMode::Task, Some(true)));
        assert!(!excused(SupervisorMode::Task, None));
        assert!(!excused(SupervisorMode::Run, Some(false)));
    }

    #[tokio::test]
    async fn trust_reload_invalidates_every_pre_reload_admission_capture() {
        let sessions = RtcSessions::new();
        let stale = sessions.capture_trust_epoch();
        assert!(sessions.trust_epoch_is_current(stale));

        tokio::time::timeout(
            Duration::from_secs(1),
            sessions.invalidate_trust_and_close_all(),
        )
        .await
        .expect("trust invalidation must be bounded");

        assert!(!sessions.trust_epoch_is_current(stale));
        assert!(sessions.trust_epoch_is_current(sessions.capture_trust_epoch()));
        assert_eq!(sessions.resident_session_count().await, 0);
    }

    #[tokio::test]
    async fn trust_reload_deactivates_all_stale_peers_before_slow_cleanup() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, _commands) = insert_test_worker(&registry, session_id);
        let control = registry
            .control_for_binding(session)
            .expect("worker control");
        let pc = Arc::new(
            APIBuilder::new()
                .build()
                .new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let active = Arc::new(AtomicBool::new(true));
        let sessions = RtcSessions::new();
        let signal_id = "trust-reload-stalled-cleanup";
        sessions.peers.lock().await.insert(
            signal_id.to_owned(),
            RtcPeer {
                pair_channels: None,
                pc,
                session,
                generation: "old-generation".to_owned(),
                active: Arc::clone(&active),
                control,
                channels: Arc::new(RequiredSessionChannels::default()),
                close: Arc::new(PeerCloseCoordinator::default()),
                offer_key: None,
                remote_ufrags: Arc::new(Mutex::new(HashSet::new())),
                restart_lock: Arc::new(Mutex::new(())),
                admission: sessions.peer_admission.try_acquire().unwrap(),
                fence: Arc::new(tokio::sync::RwLock::new(())),
                life: Default::default(),
            },
        );
        let host_pc = Arc::new(
            APIBuilder::new()
                .build()
                .new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        sessions.host_peers.lock().await.insert(
            "trust-reload-stale-host".to_owned(),
            HostRtcPeer {
                pair: None,
                pc: host_pc,
                binding: HostRtcBinding {
                    host_id: Uuid::new_v4(),
                    binding_nonce: "0".repeat(32),
                    binding_generation: 1,
                    protocol: HOST_CONTROL_LABEL.to_owned(),
                    protocol_version: RTC_PROTOCOL_VERSION,
                },
                admission: sessions.peer_admission.try_acquire().unwrap(),
                life: Default::default(),
            },
        );
        let cleanup_gate = sessions
            .stall_effect(signal_id, TestEffectPoint::CloseAllSnapshot)
            .await;
        let invalidating = sessions.clone();
        let task = tokio::spawn(async move {
            invalidating.invalidate_trust_and_close_all().await;
        });
        wait_effect_gate(&cleanup_gate).await;

        assert!(
            !active.load(Ordering::Acquire),
            "stale callback authorization survived until slow cleanup"
        );
        assert!(
            sessions.host_peers.lock().await.is_empty(),
            "stale host peer remained admitted until slow session cleanup"
        );
        cleanup_gate.release.notify_one();
        tokio::time::timeout(Duration::from_secs(2), task)
            .await
            .expect("trust cleanup timeout")
            .unwrap();
        assert_eq!(sessions.resident_session_count().await, 0);
    }

    async fn receive_host_control(
        messages: &mut mpsc::Receiver<(usize, String)>,
    ) -> (usize, Value) {
        let (index, encoded) = tokio::time::timeout(Duration::from_secs(10), messages.recv())
            .await
            .expect("host control response timed out")
            .expect("host control channel closed before response");
        (index, serde_json::from_str(&encoded).unwrap())
    }

    async fn request_host_control(
        channel: &RTCDataChannel,
        messages: &mut mpsc::Receiver<(usize, String)>,
        request_id: &str,
        operation: &str,
        payload: Value,
    ) -> Value {
        channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "request",
                    "request_id": request_id,
                    "operation": operation,
                    "payload": payload,
                })
                .to_string(),
            )
            .await
            .unwrap();
        receive_host_control(messages).await.1
    }

    async fn start_paired_host_endpoint_with_init(
        files: Arc<HostFileService>,
        binding: HostRtcBinding,
        signal_id: &str,
        init: Option<webrtc::data_channel::data_channel_init::RTCDataChannelInit>,
    ) -> (
        Arc<RTCPeerConnection>,
        Arc<RTCPeerConnection>,
        Arc<RTCDataChannel>,
        mpsc::Receiver<(usize, String)>,
        mpsc::Receiver<WsOutbound>,
    ) {
        let mut media_engine = MediaEngine::default();
        media_engine.register_default_codecs().unwrap();
        let api = APIBuilder::new().with_media_engine(media_engine).build();
        let browser_pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let daemon_pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let channel = browser_pc
            .create_data_channel(HOST_CONTROL_LABEL, init)
            .await
            .unwrap();
        let (messages_tx, messages_rx) = mpsc::channel::<(usize, String)>(64);
        channel.on_message(Box::new(move |message: DataChannelMessage| {
            let messages_tx = messages_tx.clone();
            Box::pin(async move {
                let _ = messages_tx
                    .send((0, String::from_utf8_lossy(&message.data).into_owned()))
                    .await;
            })
        }));
        let (out_tx, out_rx) = mpsc::channel(4);
        let signaling = RtcWsSender::default();
        signaling.install(out_tx);
        install_host_data_channel_handler(
            &daemon_pc,
            signal_id.to_string(),
            binding,
            signaling,
            Some(files),
        );

        let offer = browser_pc.create_offer(None).await.unwrap();
        let mut offer_gathered = browser_pc.gathering_complete_promise().await;
        browser_pc.set_local_description(offer).await.unwrap();
        let _ = offer_gathered.recv().await;
        daemon_pc
            .set_remote_description(browser_pc.local_description().await.unwrap())
            .await
            .unwrap();
        let answer = daemon_pc.create_answer(None).await.unwrap();
        let mut answer_gathered = daemon_pc.gathering_complete_promise().await;
        daemon_pc.set_local_description(answer).await.unwrap();
        let _ = answer_gathered.recv().await;
        browser_pc
            .set_remote_description(daemon_pc.local_description().await.unwrap())
            .await
            .unwrap();
        (browser_pc, daemon_pc, channel, messages_rx, out_rx)
    }

    async fn start_paired_host_endpoint(
        files: Arc<HostFileService>,
        binding: HostRtcBinding,
        signal_id: &str,
    ) -> (
        Arc<RTCPeerConnection>,
        Arc<RTCPeerConnection>,
        Arc<RTCDataChannel>,
        mpsc::Receiver<(usize, String)>,
        mpsc::Receiver<WsOutbound>,
    ) {
        start_paired_host_endpoint_with_init(files, binding, signal_id, None).await
    }

    async fn paired_host_endpoint(
        files: Arc<HostFileService>,
        binding: HostRtcBinding,
        signal_id: &str,
    ) -> (
        Arc<RTCPeerConnection>,
        Arc<RTCPeerConnection>,
        Arc<RTCDataChannel>,
        mpsc::Receiver<(usize, String)>,
    ) {
        let (browser_pc, daemon_pc, channel, mut messages_rx, _out_rx) =
            start_paired_host_endpoint(files, binding, signal_id).await;
        let (_, hello) = receive_host_control(&mut messages_rx).await;
        assert_eq!(hello["type"], "hello");
        (browser_pc, daemon_pc, channel, messages_rx)
    }

    async fn wait_for_host_channel_close(channel: &RTCDataChannel) {
        tokio::time::timeout(Duration::from_secs(2), async {
            while channel.ready_state()
                != webrtc::data_channel::data_channel_state::RTCDataChannelState::Closed
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("host control channel did not fail closed");
    }

    pub(super) fn insert_test_worker(
        registry: &SessionRegistry,
        session_id: Uuid,
    ) -> (SessionBinding, mpsc::Receiver<crate::pty::WorkerCmd>) {
        insert_test_worker_at(registry, session_id, Path::new("/"))
    }

    fn insert_test_worker_at(
        registry: &SessionRegistry,
        session_id: Uuid,
        cwd: &Path,
    ) -> (SessionBinding, mpsc::Receiver<crate::pty::WorkerCmd>) {
        let (cmd_tx, cmd_rx) = mpsc::channel(crate::pty::WORKER_COMMAND_QUEUE_DEPTH);
        let (outbox_tx, _outbox_rx) = mpsc::channel(crate::pty::WORKER_OUTPUT_QUEUE_DEPTH);
        let handle = crate::pty::SessionHandle::new_worker(crate::pty::WorkerHandleParts {
            session_id,
            cwd: cwd.to_string_lossy().into_owned(),
            cmd_tx,
            lifecycle: crate::pty::SessionLifecycle::new(
                std::path::PathBuf::from("/nonexistent/spawn-test-lifecycle.sock"),
                Uuid::new_v4(),
            ),
            alive: Arc::new(AtomicBool::new(true)),
            cols: 80,
            rows: 24,
            outbox_tx,
            control: crate::pty::ForwarderControl::new(),
        });
        registry.insert(handle);
        (
            registry.binding_for(session_id).expect("worker binding"),
            cmd_rx,
        )
    }

    struct RtcTestClient {
        pc: Arc<RTCPeerConnection>,
        pty: Arc<RTCDataChannel>,
        ctl: Arc<RTCDataChannel>,
        pty_messages: mpsc::Receiver<Vec<u8>>,
        ctl_messages: mpsc::Receiver<(bool, Vec<u8>)>,
        upload_capability: Option<Uuid>,
        agent_generation: Option<u64>,
    }

    struct UploadCleanupPauseGuard {
        uploads: crate::upload::UploadHub,
        armed: bool,
    }

    impl UploadCleanupPauseGuard {
        fn arm(uploads: crate::upload::UploadHub) -> Self {
            uploads.arm_cleanup_pause_for_test();
            Self {
                uploads,
                armed: true,
            }
        }

        fn release(&mut self) {
            if self.armed {
                self.uploads.release_cleanup_pause_for_test();
                self.armed = false;
            }
        }
    }

    impl Drop for UploadCleanupPauseGuard {
        fn drop(&mut self) {
            self.release();
        }
    }

    #[derive(Clone, Copy)]
    struct TestSessionChannel {
        label: &'static str,
        ordered: bool,
        max_packet_life_time: Option<u16>,
        max_retransmits: Option<u16>,
        close_on_open: bool,
    }

    impl TestSessionChannel {
        const fn ordered(label: &'static str) -> Self {
            Self {
                label,
                ordered: true,
                max_packet_life_time: None,
                max_retransmits: None,
                close_on_open: false,
            }
        }
    }

    #[derive(Clone, Copy)]
    enum PartialPeerProbe {
        PtyInput,
        ControlRequests,
    }

    async fn close_test_peer(pc: &Arc<RTCPeerConnection>) {
        // The daemon's side is closed first in these cleanup paths, so this
        // close of the test's browser-side peer races the remote shutdown
        // and reports whichever part it reached already gone ("sending reset
        // packet in non-Established state", "data_channels: Stream closed",
        // ...). `close` tears every part down regardless, and no test checks
        // how this peer's own teardown went, so its errors are ignored.
        if let Err(error) = pc.close().await {
            eprintln!("ignoring the test peer's close error: {error}");
        }
    }

    async fn connect_rtc_session_inner(
        sessions: &RtcSessions,
        registry: &SessionRegistry,
        session_id: Uuid,
        signal_id: &str,
        generation: &str,
        await_ready: bool,
    ) -> RtcTestClient {
        let mut media_engine = MediaEngine::default();
        media_engine.register_default_codecs().unwrap();
        let api = APIBuilder::new().with_media_engine(media_engine).build();
        let pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let pty = pc
            .create_data_channel(PTY_DATA_CHANNEL_LABEL, None)
            .await
            .unwrap();
        let ctl = pc
            .create_data_channel(CONTROL_DATA_CHANNEL_LABEL, None)
            .await
            .unwrap();
        let (open_tx, mut open_rx) = mpsc::channel::<&'static str>(2);
        let pty_open_tx = open_tx.clone();
        pty.on_open(Box::new(move || {
            let open_tx = pty_open_tx.clone();
            Box::pin(async move {
                let _ = open_tx.send(PTY_DATA_CHANNEL_LABEL).await;
            })
        }));
        ctl.on_open(Box::new(move || {
            let open_tx = open_tx.clone();
            Box::pin(async move {
                let _ = open_tx.send(CONTROL_DATA_CHANNEL_LABEL).await;
            })
        }));
        let (pty_message_tx, pty_messages) = mpsc::channel::<Vec<u8>>(256);
        pty.on_message(Box::new(move |message| {
            let message_tx = pty_message_tx.clone();
            Box::pin(async move {
                let _ = message_tx.send(message.data.to_vec()).await;
            })
        }));
        let (ctl_wire_tx, mut ctl_wire_rx) = mpsc::channel::<(bool, Vec<u8>)>(256);
        ctl.on_message(Box::new(move |message| {
            let message_tx = ctl_wire_tx.clone();
            Box::pin(async move {
                let _ = message_tx
                    .send((message.is_string, message.data.to_vec()))
                    .await;
            })
        }));

        let offer = pc.create_offer(None).await.unwrap();
        let mut gathered = pc.gathering_complete_promise().await;
        pc.set_local_description(offer).await.unwrap();
        let _ = gathered.recv().await;
        let offer_sdp = pc.local_description().await.unwrap().sdp;
        let (out_tx, mut out_rx) = mpsc::channel(64);
        sessions
            .handle_offer(
                RtcSignalBinding::new(signal_id.to_string(), generation.to_string(), session_id),
                offer_sdp,
                Vec::new(),
                None,
                false,
                None,
                registry.clone(),
                out_tx,
                None,
            )
            .await;

        let mut answer_set = false;
        let mut pending_candidates = Vec::new();
        let mut pty_open = false;
        let mut ctl_open = false;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while !pty_open || !ctl_open {
            tokio::select! {
                label = open_rx.recv() => match label.expect("RTC open channel closed") {
                    PTY_DATA_CHANNEL_LABEL => pty_open = true,
                    CONTROL_DATA_CHANNEL_LABEL => ctl_open = true,
                    _ => unreachable!(),
                },
                outbound = out_rx.recv() => {
                    let outbound = outbound.expect("RTC signaling closed");
                    let json = outbound.as_str();
                    let value: serde_json::Value = serde_json::from_str(json).unwrap();
                    match value["type"].as_str() {
                        Some("rtc.answer") => {
                            let sdp = value["sdp"].as_str().expect("answer SDP").to_string();
                            pc.set_remote_description(
                                RTCSessionDescription::answer(sdp).expect("valid answer SDP")
                            ).await.unwrap();
                            answer_set = true;
                            for candidate in pending_candidates.drain(..) {
                                pc.add_ice_candidate(candidate).await.unwrap();
                            }
                        }
                        Some("rtc.candidate") => {
                            let candidate = serde_json::from_value::<RTCIceCandidateInit>(
                                value["candidate"].clone()
                            ).unwrap();
                            if answer_set {
                                pc.add_ice_candidate(candidate).await.unwrap();
                            } else {
                                pending_candidates.push(candidate);
                            }
                        }
                        Some("rtc.status") if value["status"] == "failed" => {
                            panic!("RTC negotiation failed: {value}");
                        }
                        _ => {}
                    }
                },
                _ = tokio::time::sleep_until(deadline) => panic!("RTC channels did not open"),
            }
        }
        assert!(answer_set);
        let mut pending_ctl_messages = Vec::new();
        let mut upload_capability = None;
        let mut ready_agent_generation = None;
        if await_ready {
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    let message = ctl_wire_rx.recv().await.expect("spawn.ctl closed");
                    if !message.0 {
                        pending_ctl_messages.push(message);
                        continue;
                    }
                    let value: serde_json::Value =
                        serde_json::from_slice(&message.1).expect("spawn.ctl readiness JSON");
                    if value["version"] == session_ctl::PROTOCOL_VERSION
                        && value["kind"] == "event"
                        && value["event"] == "ready"
                    {
                        upload_capability = Some(
                            Uuid::parse_str(
                                value["upload_capability"]
                                    .as_str()
                                    .expect("readiness upload capability"),
                            )
                            .expect("valid readiness upload capability"),
                        );
                        ready_agent_generation = Some(
                            value["agent_generation"]
                                .as_u64()
                                .expect("readiness session generation"),
                        );
                        break;
                    }
                    pending_ctl_messages.push(message);
                }
            })
            .await
            .expect("server RTC readiness event timed out");
        }
        let (ctl_message_tx, ctl_messages) = mpsc::channel(256);
        for message in pending_ctl_messages {
            ctl_message_tx
                .send(message)
                .await
                .expect("spawn.ctl readiness backlog receiver");
        }
        tokio::spawn(async move {
            while let Some(message) = ctl_wire_rx.recv().await {
                if ctl_message_tx.send(message).await.is_err() {
                    break;
                }
            }
        });
        // The production WebSocket sender remains alive for the RTC session.
        // Keep draining late candidates/statuses too: dropping this receiver
        // immediately after `ready` would deliberately trigger the new
        // fail-closed signaling-backpressure path in otherwise positive tests.
        tokio::spawn(async move { while out_rx.recv().await.is_some() {} });

        RtcTestClient {
            pc,
            pty,
            ctl,
            pty_messages,
            ctl_messages,
            upload_capability,
            agent_generation: ready_agent_generation,
        }
    }

    async fn connect_rtc_session(
        sessions: &RtcSessions,
        registry: &SessionRegistry,
        session_id: Uuid,
        signal_id: &str,
        generation: &str,
    ) -> RtcTestClient {
        connect_rtc_session_inner(sessions, registry, session_id, signal_id, generation, true).await
    }

    async fn assert_real_session_channels_fail_closed(
        case: &'static str,
        specs: &[TestSessionChannel],
        probe: Option<PartialPeerProbe>,
    ) {
        let session_id = Uuid::new_v4();
        let signal_id = format!("invalid-{case}-{}", Uuid::new_v4());
        let generation = "generation";
        let viewer = viewer_id(&signal_id, generation);
        let registry = SessionRegistry::new();
        let (session, mut worker_commands) = insert_test_worker(&registry, session_id);
        let control = registry
            .control_for_binding(session)
            .expect("worker control");
        let sessions = RtcSessions::new();

        let mut media_engine = MediaEngine::default();
        media_engine.register_default_codecs().unwrap();
        let api = APIBuilder::new().with_media_engine(media_engine).build();
        let pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let mut channels = Vec::new();
        let (probe_tx, mut probe_rx) = mpsc::channel(1);
        let (partial_response_tx, mut partial_response_rx) = mpsc::channel(256);
        for spec in specs {
            let dc = pc
                .create_data_channel(
                    spec.label,
                    Some(
                        webrtc::data_channel::data_channel_init::RTCDataChannelInit {
                            ordered: Some(spec.ordered),
                            max_packet_life_time: spec.max_packet_life_time,
                            max_retransmits: spec.max_retransmits,
                            ..Default::default()
                        },
                    ),
                )
                .await
                .unwrap();
            let open_dc = Arc::clone(&dc);
            let open_probe_tx = probe_tx.clone();
            let channel_probe = match (probe, spec.label) {
                (Some(PartialPeerProbe::PtyInput), PTY_DATA_CHANNEL_LABEL) => {
                    Some(PartialPeerProbe::PtyInput)
                }
                (Some(PartialPeerProbe::ControlRequests), CONTROL_DATA_CHANNEL_LABEL) => {
                    Some(PartialPeerProbe::ControlRequests)
                }
                _ => None,
            };
            let close_on_open = spec.close_on_open;
            dc.on_open(Box::new(move || {
                let dc = Arc::clone(&open_dc);
                let probe_tx = open_probe_tx.clone();
                Box::pin(async move {
                    match channel_probe {
                        Some(PartialPeerProbe::PtyInput) => {
                            // A partial peer may flood its one open channel.
                            // Every frame must be dropped, never queued until
                            // the missing counterpart appears.
                            for _ in 0..128 {
                                dc.send(&Bytes::from_static(b"pre-ready-pty-input"))
                                    .await
                                    .expect("send partial-peer PTY input");
                            }
                            let _ = probe_tx.send(()).await;
                        }
                        Some(PartialPeerProbe::ControlRequests) => {
                            for _ in 0..32 {
                                for (operation, parameters) in [
                                    ("take_control", r#","cols":101,"rows":31"#),
                                    ("resize", r#","cols":102,"rows":32"#),
                                    ("scroll", r#","lines":-2"#),
                                    ("redraw", ""),
                                ] {
                                    dc.send_text(format!(
                                        r#"{{"version":1,"kind":"request","request_id":"{}","operation":"{operation}"{parameters}}}"#,
                                        Uuid::new_v4(),
                                    ))
                                    .await
                                    .expect("send partial-peer control request");
                                }
                            }
                            let _ = probe_tx.send(()).await;
                        }
                        None => {}
                    }
                    if close_on_open {
                        let _ = dc.close().await;
                    }
                })
            }));
            let message_tx = partial_response_tx.clone();
            dc.on_message(Box::new(move |message| {
                let message_tx = message_tx.clone();
                Box::pin(async move {
                    let _ = message_tx
                        .send((message.is_string, message.data.to_vec()))
                        .await;
                })
            }));
            channels.push(dc);
        }
        drop(probe_tx);
        drop(partial_response_tx);

        let offer = pc.create_offer(None).await.unwrap();
        let mut gathered = pc.gathering_complete_promise().await;
        pc.set_local_description(offer).await.unwrap();
        let _ = gathered.recv().await;
        let offer_sdp = pc.local_description().await.unwrap().sdp;
        let (out_tx, mut out_rx) = mpsc::channel(64);
        sessions
            .handle_offer(
                RtcSignalBinding::new(signal_id.clone(), generation.to_string(), session_id),
                offer_sdp,
                Vec::new(),
                None,
                false,
                None,
                // The registry outlives every peer in the daemon. Hold it
                // here too: once a retired peer is really dropped, a moved
                // registry would go with it, closing the worker's command
                // channel and leaving the checks below unable to tell "no
                // frame" from "no worker".
                registry.clone(),
                out_tx,
                None,
            )
            .await;
        assert_eq!(sessions.resident_session_count().await, 1, "{case}");

        let mut answer_set = false;
        let mut pending_candidates = Vec::new();
        let mut probe_checked = probe.is_none();
        tokio::time::timeout(REQUIRED_SESSION_CHANNEL_TIMEOUT + Duration::from_secs(10), async {
            loop {
                if sessions.resident_session_count().await == 0 {
                    break;
                }
                tokio::select! {
                    sent = probe_rx.recv(), if !probe_checked => {
                        sent.unwrap_or_else(|| panic!("{case}: partial-peer probe channel closed"));
                        // Give the remote callbacks a sustained scheduling
                        // window. No worker command or display state may be
                        // created anywhere within the missing-channel grace.
                        for _ in 0..20 {
                            assert!(
                                matches!(
                                    worker_commands.try_recv(),
                                    Err(tokio::sync::mpsc::error::TryRecvError::Empty)
                                ),
                                "{case}: pre-ready frame reached the worker"
                            );
                            assert!(
                                matches!(
                                    partial_response_rx.try_recv(),
                                    Err(tokio::sync::mpsc::error::TryRecvError::Empty)
                                ),
                                "{case}: pre-ready frame produced a channel response"
                            );
                            assert!(
                                !sessions.controls.contains_viewer(session_id, &viewer).await,
                                "{case}: pre-ready control frame registered a viewer"
                            );
                            assert!(
                                !sessions.controls.is_owner(session_id, &viewer).await,
                                "{case}: pre-ready control frame changed display ownership"
                            );
                            assert_eq!(
                                sessions.controls.retained_counts().await,
                                (0, 0),
                                "{case}: pre-ready control state was retained"
                            );
                            assert_eq!(
                                control.direct_sink_offset(&viewer).await,
                                None,
                                "{case}: partial peer installed a direct sink"
                            );
                            tokio::time::sleep(Duration::from_millis(10)).await;
                        }
                        assert_eq!(
                            sessions.resident_session_count().await,
                            1,
                            "{case}: partial peer closed before the required-channel timeout"
                        );
                        probe_checked = true;
                    }
                    outbound = out_rx.recv() => {
                        let Some(outbound) = outbound else {
                            tokio::task::yield_now().await;
                            continue;
                        };
                        let value: serde_json::Value =
                            serde_json::from_str(outbound.as_str()).unwrap();
                        match value["type"].as_str() {
                            Some("rtc.answer") => {
                                let sdp = value["sdp"].as_str().expect("answer SDP").to_string();
                                pc.set_remote_description(
                                    RTCSessionDescription::answer(sdp).expect("valid answer SDP")
                                ).await.unwrap();
                                answer_set = true;
                                for candidate in pending_candidates.drain(..) {
                                    pc.add_ice_candidate(candidate).await.unwrap();
                                }
                            }
                            Some("rtc.candidate") => {
                                let candidate = serde_json::from_value::<RTCIceCandidateInit>(
                                    value["candidate"].clone()
                                ).unwrap();
                                if answer_set {
                                    pc.add_ice_candidate(candidate).await.unwrap();
                                } else {
                                    pending_candidates.push(candidate);
                                }
                            }
                            _ => {}
                        }
                    }
                    _ = tokio::time::sleep(Duration::from_millis(10)) => {}
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("{case}: invalid RTC peer remained resident"));

        assert!(probe_checked, "{case}: partial-peer probe never ran");
        if probe.is_some() {
            assert!(
                matches!(
                    worker_commands.try_recv(),
                    Err(tokio::sync::mpsc::error::TryRecvError::Empty)
                ),
                "{case}: partial-peer frame reached the worker during cleanup"
            );
            assert!(
                matches!(
                    partial_response_rx.try_recv(),
                    Err(tokio::sync::mpsc::error::TryRecvError::Empty)
                ),
                "{case}: partial-peer frame produced a response during cleanup"
            );
        }

        assert!(
            !sessions.controls.contains_viewer(session_id, &viewer).await,
            "{case}: invalid RTC viewer remained registered"
        );
        assert_eq!(
            control.direct_sink_offset(&viewer).await,
            None,
            "{case}: invalid RTC direct sink remained registered"
        );
        assert_eq!(
            sessions.controls.retained_counts().await,
            (0, 0),
            "{case}: invalid RTC control state remained retained"
        );
        close_test_peer(&pc).await;
        drop(channels);
    }

    async fn next_ctl_json(messages: &mut mpsc::Receiver<(bool, Vec<u8>)>) -> serde_json::Value {
        loop {
            let (is_string, bytes) = tokio::time::timeout(Duration::from_secs(10), messages.recv())
                .await
                .expect("spawn.ctl message timed out")
                .expect("spawn.ctl closed");
            if is_string {
                return serde_json::from_slice(&bytes).expect("valid spawn.ctl JSON");
            }
        }
    }

    async fn next_ctl_json_for(
        messages: &mut mpsc::Receiver<(bool, Vec<u8>)>,
        request_id: Uuid,
    ) -> serde_json::Value {
        let request_id = request_id.to_string();
        loop {
            let value = next_ctl_json(messages).await;
            if value.get("request_id").and_then(Value::as_str) == Some(request_id.as_str()) {
                return value;
            }
        }
    }

    fn real_upload_hash(bytes: &[u8]) -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    async fn start_real_upload(
        client: &mut RtcTestClient,
        upload_id: Uuid,
        name: &str,
        bytes: &[u8],
    ) -> serde_json::Value {
        let capability = client.upload_capability.expect("RTC upload capability");
        let agent_generation = client.agent_generation.expect("RTC session generation");
        client
            .ctl
            .send_text(
                json!({
                    "version": session_ctl::PROTOCOL_VERSION,
                    "kind": "request",
                    "request_id": upload_id,
                    "operation": "upload_start",
                    "capability": capability,
                    "agent_generation": agent_generation,
                    "name": name,
                    "mime_type": "application/octet-stream",
                    "destination": "cwd",
                    "total_bytes": bytes.len(),
                    "chunks": bytes.len().div_ceil(crate::upload::UPLOAD_CHUNK_BYTES),
                    "sha256": real_upload_hash(bytes),
                })
                .to_string(),
            )
            .await
            .expect("send real RTC upload start");
        next_ctl_json_for(&mut client.ctl_messages, upload_id).await
    }

    fn real_upload_chunk(upload_id: Uuid, sequence: u32, last: bool, bytes: &[u8]) -> Bytes {
        let mut frame = Vec::with_capacity(28 + bytes.len());
        frame.extend_from_slice(b"SPCT");
        frame.push(session_ctl::PROTOCOL_VERSION);
        frame.push(2);
        frame.extend_from_slice(&u16::from(last).to_le_bytes());
        frame.extend_from_slice(upload_id.as_bytes());
        frame.extend_from_slice(&sequence.to_le_bytes());
        frame.extend_from_slice(bytes);
        Bytes::from(frame)
    }

    async fn send_real_upload_chunks(client: &RtcTestClient, upload_id: Uuid, bytes: &[u8]) {
        let chunks = bytes.chunks(crate::upload::UPLOAD_CHUNK_BYTES);
        let chunk_count = chunks.len();
        for (sequence, chunk) in chunks.enumerate() {
            client
                .ctl
                .send(&real_upload_chunk(
                    upload_id,
                    sequence as u32,
                    sequence + 1 == chunk_count,
                    chunk,
                ))
                .await
                .expect("send real RTC upload chunk");
        }
    }

    async fn wait_for_resident_sessions(sessions: &RtcSessions, expected: usize) {
        tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                if sessions.resident_session_count().await == expected {
                    return;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("RTC resident session count did not converge");
    }

    struct WorkerTestEnv {
        old_dir: Option<std::ffi::OsString>,
        old_bin: Option<std::ffi::OsString>,
        _dir: tempfile::TempDir,
    }

    impl WorkerTestEnv {
        fn install() -> Self {
            let old_dir = std::env::var_os("SPAWND_WORKER_DIR");
            let old_bin = std::env::var_os("SPAWND_WORKER_BIN");
            #[cfg(unix)]
            let dir = tempfile::Builder::new()
                .prefix("spawn-rtc-")
                .tempdir_in("/tmp")
                .expect("short worker tempdir");
            #[cfg(windows)]
            let dir = tempfile::tempdir().expect("worker tempdir");
            #[cfg(windows)]
            let worker_dir = {
                // The runner owns its TEMP root policy. Exercise the worker
                // contract with a child carrying the exact owner-only DACL
                // SPAWN D creates rather than weakening validation for the
                // inherited runner directory.
                let worker_dir = dir.path().join("workers");
                crate::platform::create_private_dir_all(&worker_dir)
                    .expect("protected worker tempdir");
                worker_dir
            };
            #[cfg(not(windows))]
            let worker_dir = dir.path();
            std::env::set_var("SPAWND_WORKER_DIR", worker_dir);
            std::env::set_var(
                "SPAWND_WORKER_BIN",
                crate::worker_backend::built_worker_bin(),
            );
            Self {
                old_dir,
                old_bin,
                _dir: dir,
            }
        }

        #[cfg(unix)]
        fn path(&self) -> &std::path::Path {
            self._dir.path()
        }
    }

    impl Drop for WorkerTestEnv {
        fn drop(&mut self) {
            match self.old_dir.take() {
                Some(value) => std::env::set_var("SPAWND_WORKER_DIR", value),
                None => std::env::remove_var("SPAWND_WORKER_DIR"),
            }
            match self.old_bin.take() {
                Some(value) => std::env::set_var("SPAWND_WORKER_BIN", value),
                None => std::env::remove_var("SPAWND_WORKER_BIN"),
            }
        }
    }

    /// Keeps the test worker's supervisor connection alive until an
    /// identity-bound lifecycle KILL has been acknowledged. This makes every
    /// panic path clean up the worker before `WorkerTestEnv` removes its
    /// private endpoint directory.
    const WORKER_TEST_CLEANUP_TIMEOUT: Duration = Duration::from_secs(5);

    struct WorkerCleanupGuard {
        session_id: Uuid,
        lifecycle: Option<crate::pty::SessionLifecycle>,
        supervisor_keepalive: Option<mpsc::Sender<crate::pty::WorkerCmd>>,
    }

    impl WorkerCleanupGuard {
        fn new(session_id: Uuid, handle: &crate::pty::SessionHandle) -> Self {
            Self {
                session_id,
                lifecycle: Some(handle.lifecycle()),
                supervisor_keepalive: Some(handle.worker_connection_keepalive()),
            }
        }

        fn refresh(&mut self, handle: &crate::pty::SessionHandle) {
            self.lifecycle = Some(handle.lifecycle());
            self.supervisor_keepalive = Some(handle.worker_connection_keepalive());
        }

        fn disarm(&mut self) {
            self.lifecycle = None;
            self.supervisor_keepalive = None;
        }
    }

    impl Drop for WorkerCleanupGuard {
        fn drop(&mut self) {
            let Some(lifecycle) = self.lifecycle.take() else {
                return;
            };
            let session_id = self.session_id;
            let cleanup = std::thread::Builder::new()
                .name("rtc-worker-test-cleanup".to_string())
                .spawn(move || {
                    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                        .enable_all()
                        .build()
                    else {
                        return;
                    };
                    runtime.block_on(async move {
                        let deadline = tokio::time::Instant::now() + WORKER_TEST_CLEANUP_TIMEOUT;
                        let _ = lifecycle
                            .shutdown(spawnd::sessiond::wire::LifecycleSignal::Kill)
                            .await;
                        while crate::worker_backend::socket_exists(session_id)
                            && tokio::time::Instant::now() < deadline
                        {
                            tokio::time::sleep_until(std::cmp::min(
                                deadline,
                                tokio::time::Instant::now() + Duration::from_millis(25),
                            ))
                            .await;
                        }
                    });
                });
            if let Ok(cleanup) = cleanup {
                let _ = cleanup.join();
            }
            self.supervisor_keepalive = None;
        }
    }

    struct TestChildCleanup(std::process::Child);

    impl Drop for TestChildCleanup {
        fn drop(&mut self) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }

    #[cfg(unix)]
    fn saturate_test_lifecycle_endpoint(
        dir: &std::path::Path,
        lifecycle_path: &std::path::Path,
    ) -> (
        std::os::unix::net::UnixDatagram,
        std::os::unix::net::UnixDatagram,
        spawnd::sessiond::endpoint::EndpointIdentity,
    ) {
        spawnd::sessiond::endpoint::ensure_private_dir(dir)
            .expect("secure saturated guard lifecycle directory");
        let server = std::os::unix::net::UnixDatagram::bind(lifecycle_path)
            .expect("bind saturated guard lifecycle endpoint");
        let identity = spawnd::sessiond::endpoint::secure_bound_socket(lifecycle_path)
            .expect("secure saturated guard lifecycle endpoint");
        let flood_path = dir.join("guard-flood.sock");
        let flood = std::os::unix::net::UnixDatagram::bind(&flood_path)
            .expect("bind guard lifecycle flood sender");
        flood
            .connect(lifecycle_path)
            .expect("connect guard lifecycle flood sender");
        flood
            .set_nonblocking(true)
            .expect("set guard lifecycle flood sender nonblocking");
        let payload = [0u8; spawnd::sessiond::wire::LIFECYCLE_REQUEST_LEN];
        let mut saturated = false;
        for _ in 0..1024 {
            match flood.send(&payload) {
                Ok(size) => assert_eq!(size, payload.len()),
                Err(error)
                    if error.kind() == std::io::ErrorKind::WouldBlock
                        || error.raw_os_error() == Some(nix::libc::ENOBUFS) =>
                {
                    saturated = true;
                    break;
                }
                Err(error) => panic!("saturating guard lifecycle endpoint failed: {error}"),
            }
        }
        assert!(
            saturated,
            "guard lifecycle endpoint did not become nonwritable"
        );
        (server, flood, identity)
    }

    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn worker_cleanup_guard_drop_is_bounded_on_a_nonwritable_endpoint() {
        let _env_lock = crate::worker_backend::WORKER_TEST_ENV_LOCK.lock().await;
        let env = WorkerTestEnv::install();
        let session_id = Uuid::new_v4();
        spawnd::sessiond::endpoint::ensure_private_dir(env.path())
            .expect("secure guard test worker directory");
        let ordinary_path = env.path().join(format!("{session_id}.sock"));
        let ordinary = std::os::unix::net::UnixDatagram::bind(&ordinary_path)
            .expect("bind persistent fake worker endpoint");
        let ordinary_identity = spawnd::sessiond::endpoint::secure_bound_socket(&ordinary_path)
            .expect("secure persistent fake worker endpoint");
        let lifecycle_path = ordinary_path.with_extension("lifecycle.sock");
        let (_lifecycle, _flood, _lifecycle_identity) =
            saturate_test_lifecycle_endpoint(env.path(), &lifecycle_path);
        let mut unrelated = TestChildCleanup(
            std::process::Command::new("sleep")
                .arg("30")
                .spawn()
                .expect("spawn guard sentinel process"),
        );
        let (cmd_tx, _cmd_rx) = mpsc::channel(crate::pty::WORKER_COMMAND_QUEUE_DEPTH);
        let (outbox_tx, _outbox_rx) = mpsc::channel(crate::pty::WORKER_OUTPUT_QUEUE_DEPTH);
        let handle = crate::pty::SessionHandle::new_worker(crate::pty::WorkerHandleParts {
            session_id,
            cwd: "/".into(),
            cmd_tx,
            lifecycle: crate::pty::SessionLifecycle::new(lifecycle_path, Uuid::new_v4()),
            alive: Arc::new(AtomicBool::new(true)),
            cols: 80,
            rows: 24,
            outbox_tx,
            control: crate::pty::ForwarderControl::new(),
        });
        let guard = WorkerCleanupGuard::new(session_id, &handle);
        drop(handle);

        let started = std::time::Instant::now();
        drop(guard);
        assert!(
            started.elapsed() <= WORKER_TEST_CLEANUP_TIMEOUT + Duration::from_millis(500),
            "worker cleanup guard exceeded its advertised bound"
        );
        assert!(
            crate::worker_backend::socket_exists(session_id),
            "test did not retain the deliberately stuck worker endpoint"
        );
        assert!(
            unrelated.0.try_wait().unwrap().is_none(),
            "worker cleanup guard touched an unrelated process"
        );
        drop(ordinary_identity);
        drop(ordinary);
    }

    #[cfg(windows)]
    async fn open_silent_lifecycle_client(
        name: &std::ffi::OsStr,
    ) -> tokio::net::windows::named_pipe::NamedPipeClient {
        use tokio::net::windows::named_pipe::{ClientOptions, PipeMode};
        use windows_sys::Win32::Foundation::ERROR_PIPE_BUSY;

        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            match ClientOptions::new().pipe_mode(PipeMode::Message).open(name) {
                Ok(client) => return client,
                Err(error)
                    if (error.kind() == std::io::ErrorKind::NotFound
                        || error.raw_os_error() == Some(ERROR_PIPE_BUSY as i32))
                        && tokio::time::Instant::now() < deadline =>
                {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                Err(error) => panic!("opening silent lifecycle client failed: {error}"),
            }
        }
    }

    #[cfg(windows)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn worker_cleanup_guard_drop_is_bounded_when_all_pipe_handlers_are_silent() {
        struct EnvRestore(Option<std::ffi::OsString>);
        impl Drop for EnvRestore {
            fn drop(&mut self) {
                match self.0.take() {
                    Some(value) => std::env::set_var("SPAWND_WORKER_DIR", value),
                    None => std::env::remove_var("SPAWND_WORKER_DIR"),
                }
            }
        }

        let _env_lock = crate::worker_backend::WORKER_TEST_ENV_LOCK.lock().await;
        let temp = tempfile::tempdir().expect("guard pipe tempdir");
        let dir = temp.path().join("workers");
        spawnd::sessiond::endpoint::ensure_private_dir(&dir).expect("secure guard pipe directory");
        let _env = EnvRestore(std::env::var_os("SPAWND_WORKER_DIR"));
        std::env::set_var("SPAWND_WORKER_DIR", &dir);

        let session_id = Uuid::new_v4();
        let endpoint = spawnd::sessiond::endpoint::endpoint_for(
            &dir,
            &spawnd::sessiond::endpoint::config_root_tag(),
            session_id,
        )
        .expect("guard endpoint");
        let reservation = match spawnd::sessiond::endpoint::try_reserve(&endpoint).unwrap() {
            spawnd::sessiond::endpoint::LockAttempt::Acquired(reservation) => reservation,
            spawnd::sessiond::endpoint::LockAttempt::Busy => {
                panic!("new guard endpoint reservation was busy")
            }
        };
        let spawnd::sessiond::endpoint::BoundWorkerEndpoints {
            main: _main,
            lifecycle: _lifecycle,
            identity: _identity,
        } = spawnd::sessiond::endpoint::bind_worker(&endpoint, &reservation, Uuid::new_v4())
            .expect("bind guard pipe endpoints");
        let mut silent = Vec::new();
        for _ in 0..7 {
            silent.push(open_silent_lifecycle_client(endpoint.lifecycle_arg()).await);
            tokio::task::yield_now().await;
        }

        let comspec = std::env::var_os("ComSpec").unwrap_or_else(|| "cmd.exe".into());
        let mut unrelated = TestChildCleanup(
            std::process::Command::new(comspec)
                .args(["/d", "/c", "ping -n 30 127.0.0.1 >NUL"])
                .spawn()
                .expect("spawn guard sentinel process"),
        );
        let (cmd_tx, _cmd_rx) = mpsc::channel(crate::pty::WORKER_COMMAND_QUEUE_DEPTH);
        let (outbox_tx, _outbox_rx) = mpsc::channel(crate::pty::WORKER_OUTPUT_QUEUE_DEPTH);
        let handle = crate::pty::SessionHandle::new_worker(crate::pty::WorkerHandleParts {
            session_id,
            cwd: "C:\\".into(),
            cmd_tx,
            lifecycle: crate::pty::SessionLifecycle::new(endpoint.clone(), Uuid::new_v4()),
            alive: Arc::new(AtomicBool::new(true)),
            cols: 80,
            rows: 24,
            outbox_tx,
            control: crate::pty::ForwarderControl::new(),
        });
        let guard = WorkerCleanupGuard::new(session_id, &handle);
        drop(handle);

        let started = std::time::Instant::now();
        drop(guard);
        assert!(
            started.elapsed() <= WORKER_TEST_CLEANUP_TIMEOUT + Duration::from_millis(500),
            "worker cleanup guard exceeded its advertised bound"
        );
        assert!(
            spawnd::sessiond::endpoint::endpoint_exists(&endpoint),
            "test did not retain the deliberately stuck worker endpoint"
        );
        assert!(
            unrelated.0.try_wait().unwrap().is_none(),
            "worker cleanup guard touched an unrelated process"
        );
        drop(silent);
    }

    async fn request_history(client: &mut RtcTestClient) -> Vec<u8> {
        let request_id = Uuid::new_v4();
        let request_id_text = request_id.to_string();
        client
            .ctl
            .send_text(format!(
                r#"{{"version":1,"kind":"request","request_id":"{request_id}","operation":"history","lines":10000,"plain":false}}"#
            ))
            .await
            .expect("history request");

        tokio::time::timeout(Duration::from_secs(20), async {
            let mut expected_chunks = None;
            let mut expected_bytes = None;
            let mut chunks = std::collections::BTreeMap::<u32, Vec<u8>>::new();
            loop {
                let (is_string, bytes) = client
                    .ctl_messages
                    .recv()
                    .await
                    .expect("spawn.ctl closed during history");
                if is_string {
                    let value: serde_json::Value =
                        serde_json::from_slice(&bytes).expect("history metadata JSON");
                    if value.get("request_id").and_then(|id| id.as_str())
                        == Some(request_id_text.as_str())
                    {
                        assert_eq!(value["ok"], true, "history failed: {value}");
                        expected_chunks =
                            Some(value["chunks"].as_u64().expect("history chunk count") as usize);
                        expected_bytes = Some(
                            value["total_bytes"].as_u64().expect("history byte count") as usize,
                        );
                    }
                } else if bytes.len() >= 28
                    && &bytes[..4] == b"SPCT"
                    && bytes.get(8..24) == Some(request_id.as_bytes())
                {
                    let sequence = u32::from_le_bytes(bytes[24..28].try_into().unwrap());
                    chunks.insert(sequence, bytes[28..].to_vec());
                }

                if expected_chunks.is_some_and(|count| chunks.len() == count) {
                    let mut replay = Vec::new();
                    for (sequence, chunk) in chunks {
                        assert_eq!(
                            sequence as usize,
                            replay.len() / session_ctl::CHUNK_PAYLOAD_BYTES
                        );
                        replay.extend_from_slice(&chunk);
                    }
                    assert_eq!(Some(replay.len()), expected_bytes);
                    return replay;
                }
            }
        })
        .await
        .expect("history response timed out")
    }

    async fn collect_pty_until(messages: &mut mpsc::Receiver<Vec<u8>>, needle: &[u8]) -> Vec<u8> {
        tokio::time::timeout(Duration::from_secs(30), async {
            let mut output = Vec::new();
            loop {
                let chunk = messages.recv().await.expect("spawn.pty closed");
                output.extend_from_slice(&chunk);
                if output.windows(needle.len()).any(|window| window == needle) {
                    return output;
                }
            }
        })
        .await
        .unwrap_or_else(|_| {
            panic!(
                "timed out waiting for PTY output {:?}",
                String::from_utf8_lossy(needle)
            )
        })
    }

    #[tokio::test]
    async fn real_session_channel_gate_rejects_every_invalid_shape_without_residents() {
        let missing_pty = [TestSessionChannel::ordered(CONTROL_DATA_CHANNEL_LABEL)];
        let missing_ctl = [TestSessionChannel::ordered(PTY_DATA_CHANNEL_LABEL)];
        let duplicate_pty = [
            TestSessionChannel::ordered(PTY_DATA_CHANNEL_LABEL),
            TestSessionChannel::ordered(PTY_DATA_CHANNEL_LABEL),
            TestSessionChannel::ordered(CONTROL_DATA_CHANNEL_LABEL),
        ];
        let duplicate_ctl = [
            TestSessionChannel::ordered(PTY_DATA_CHANNEL_LABEL),
            TestSessionChannel::ordered(CONTROL_DATA_CHANNEL_LABEL),
            TestSessionChannel::ordered(CONTROL_DATA_CHANNEL_LABEL),
        ];
        let unknown = [
            TestSessionChannel::ordered(PTY_DATA_CHANNEL_LABEL),
            TestSessionChannel::ordered("spawn.unknown"),
            TestSessionChannel::ordered(CONTROL_DATA_CHANNEL_LABEL),
        ];
        let early_close = [
            TestSessionChannel {
                close_on_open: true,
                ..TestSessionChannel::ordered(PTY_DATA_CHANNEL_LABEL)
            },
            TestSessionChannel::ordered(CONTROL_DATA_CHANNEL_LABEL),
        ];
        let unordered_pty = [
            TestSessionChannel {
                ordered: false,
                ..TestSessionChannel::ordered(PTY_DATA_CHANNEL_LABEL)
            },
            TestSessionChannel::ordered(CONTROL_DATA_CHANNEL_LABEL),
        ];
        let unordered_ctl = [
            TestSessionChannel::ordered(PTY_DATA_CHANNEL_LABEL),
            TestSessionChannel {
                ordered: false,
                ..TestSessionChannel::ordered(CONTROL_DATA_CHANNEL_LABEL)
            },
        ];
        let lifetime_pty = [
            TestSessionChannel {
                max_packet_life_time: Some(1),
                ..TestSessionChannel::ordered(PTY_DATA_CHANNEL_LABEL)
            },
            TestSessionChannel::ordered(CONTROL_DATA_CHANNEL_LABEL),
        ];
        let lifetime_ctl = [
            TestSessionChannel::ordered(PTY_DATA_CHANNEL_LABEL),
            TestSessionChannel {
                max_packet_life_time: Some(1),
                ..TestSessionChannel::ordered(CONTROL_DATA_CHANNEL_LABEL)
            },
        ];
        let retransmits_pty = [
            TestSessionChannel {
                max_retransmits: Some(1),
                ..TestSessionChannel::ordered(PTY_DATA_CHANNEL_LABEL)
            },
            TestSessionChannel::ordered(CONTROL_DATA_CHANNEL_LABEL),
        ];
        let retransmits_ctl = [
            TestSessionChannel::ordered(PTY_DATA_CHANNEL_LABEL),
            TestSessionChannel {
                max_retransmits: Some(1),
                ..TestSessionChannel::ordered(CONTROL_DATA_CHANNEL_LABEL)
            },
        ];

        tokio::join!(
            assert_real_session_channels_fail_closed(
                "missing-pty",
                &missing_pty,
                Some(PartialPeerProbe::ControlRequests),
            ),
            assert_real_session_channels_fail_closed(
                "missing-ctl",
                &missing_ctl,
                Some(PartialPeerProbe::PtyInput),
            ),
            assert_real_session_channels_fail_closed("duplicate-pty", &duplicate_pty, None),
            assert_real_session_channels_fail_closed("duplicate-ctl", &duplicate_ctl, None),
            assert_real_session_channels_fail_closed("unknown", &unknown, None),
            assert_real_session_channels_fail_closed("early-close", &early_close, None),
            assert_real_session_channels_fail_closed("unordered-pty", &unordered_pty, None),
            assert_real_session_channels_fail_closed("unordered-ctl", &unordered_ctl, None),
            assert_real_session_channels_fail_closed("lifetime-pty", &lifetime_pty, None),
            assert_real_session_channels_fail_closed("lifetime-ctl", &lifetime_ctl, None),
            assert_real_session_channels_fail_closed("retransmits-pty", &retransmits_pty, None),
            assert_real_session_channels_fail_closed("retransmits-ctl", &retransmits_ctl, None),
        );
    }

    async fn wait_effect_gate(gate: &TestEffectGate) {
        tokio::time::timeout(Duration::from_secs(10), gate.entered.notified())
            .await
            .expect("effect gate was not reached");
    }

    async fn wait_peer_stopped(sessions: &RtcSessions, signal_id: &str) {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let stopped = sessions
                    .peers
                    .lock()
                    .await
                    .get(signal_id)
                    .is_none_or(|peer| peer.channels.failed.load(Ordering::SeqCst));
                if stopped {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("peer lifecycle did not stop");
    }

    async fn wait_peer_cleanup(
        sessions: &RtcSessions,
        control: &crate::pty::ForwarderControl,
        session_id: Uuid,
        viewer: &str,
    ) {
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if sessions.resident_session_count().await == 0
                    && !sessions.controls.contains_viewer(session_id, viewer).await
                    && control.direct_sink_offset(viewer).await.is_none()
                {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("peer effect cleanup timed out");
    }

    async fn insert_synthetic_peer(
        sessions: &RtcSessions,
        signal_id: &str,
        generation: &str,
        session: SessionBinding,
        control: ForwarderControl,
    ) -> (
        Arc<RTCPeerConnection>,
        Arc<PeerCloseCoordinator>,
        Arc<tokio::sync::RwLock<()>>,
    ) {
        let api = APIBuilder::new().build();
        let pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let close = Arc::new(PeerCloseCoordinator::default());
        let fence = Arc::new(tokio::sync::RwLock::new(()));
        let admission_permit = sessions
            .peer_admission
            .try_acquire()
            .expect("synthetic peer admission");
        sessions.peers.lock().await.insert(
            signal_id.to_string(),
            RtcPeer {
                pair_channels: None,
                pc: Arc::clone(&pc),
                session,
                generation: generation.to_string(),
                active: Arc::new(AtomicBool::new(true)),
                control,
                channels: Arc::new(RequiredSessionChannels::default()),
                close: Arc::clone(&close),
                offer_key: None,
                remote_ufrags: Arc::new(Mutex::new(HashSet::new())),
                restart_lock: Arc::new(Mutex::new(())),
                admission: admission_permit,
                fence: Arc::clone(&fence),
                life: Default::default(),
            },
        );
        (pc, close, fence)
    }

    #[tokio::test(start_paused = true)]
    async fn first_close_deadline_bounds_delayed_sender_state_and_duplicate_callers() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, _commands) = insert_test_worker(&registry, session_id);
        let control = registry.control_for_binding(session).unwrap();
        let sessions = RtcSessions::new();
        let signal_id = "first-close-deadline";
        let generation = "generation";
        let (_pc, close, fence) =
            insert_synthetic_peer(&sessions, signal_id, generation, session, control).await;
        let blocked_effect = fence.read().await;

        let initiated_at = tokio::time::Instant::now();
        // This is the same synchronous entry point used by invalid channels,
        // sender shutdown, and peer-state callbacks.
        sessions.schedule_close_if_same(signal_id, generation, &close);
        assert_eq!(
            close.initiated_deadline(),
            Some(initiated_at + Duration::from_millis(100))
        );
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }

        tokio::time::advance(Duration::from_millis(70)).await;
        let duplicate_sessions = sessions.clone();
        let duplicate = tokio::spawn(async move {
            duplicate_sessions
                .close(signal_id, generation, session_id)
                .await;
        });
        // Model delayed sender-close and peer-state notifications. Neither is
        // allowed to replace the first event's deadline while waiting for the
        // per-session closer.
        sessions.schedule_close_if_same(signal_id, generation, &close);
        sessions.schedule_close_if_same(signal_id, generation, &close);
        assert_eq!(
            close.initiated_deadline(),
            Some(initiated_at + Duration::from_millis(100))
        );

        tokio::time::advance(Duration::from_millis(31)).await;
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
        assert!(
            duplicate.is_finished(),
            "duplicate close received a fresh teardown budget"
        );
        duplicate.await.unwrap();
        assert!(!sessions.peers.lock().await.contains_key(signal_id));
        assert_eq!(
            close.initiated_deadline(),
            Some(initiated_at + Duration::from_millis(100))
        );

        drop(blocked_effect);
        for _ in 0..32 {
            if sessions.peer_cleanup_task_count().await == 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(sessions.peer_cleanup_task_count().await, 0);
        assert!(sessions.closing_peers.lock().await.is_empty());
        assert_eq!(sessions.peer_admission.charged(), 0);
    }

    #[tokio::test]
    async fn real_sender_exit_starts_one_deadline_before_stalled_data_channel_close() {
        for channel in [SessionChannel::Pty, SessionChannel::Control] {
            let registry = SessionRegistry::new();
            let session_id = Uuid::new_v4();
            let (session, mut commands) = insert_test_worker(&registry, session_id);
            let control = registry.control_for_binding(session).unwrap();
            let worker_control = control.clone();
            let worker = tokio::spawn(async move {
                while let Some(command) = commands.recv().await {
                    if let crate::pty::WorkerCmd::Replay { resp, .. } = command {
                        let _ = resp.send(Ok(crate::pty::WorkerReplay::new(
                            worker_control.source_offset(),
                            Vec::new(),
                        )));
                    }
                }
            });
            let sessions = RtcSessions::new();
            let signal_id = format!("real-sender-close-{channel:?}-{}", Uuid::new_v4());
            let generation = "generation";
            let viewer = viewer_id(&signal_id, generation);
            let gate = sessions.stall_sender_close(&signal_id, channel).await;
            let client =
                connect_rtc_session(&sessions, &registry, session_id, &signal_id, generation).await;
            let close = {
                let peers = sessions.peers.lock().await;
                Arc::clone(&peers.get(&signal_id).expect("active real peer").close)
            };
            assert_eq!(
                close.initiated_deadline(),
                None,
                "installing real DataChannel handlers started the close deadline"
            );
            tokio::time::timeout(Duration::from_secs(10), async {
                while control.direct_sink_offset(&viewer).await.is_none() {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("PTY output sender was not installed");
            let fence = {
                let peers = sessions.peers.lock().await;
                Arc::clone(&peers.get(&signal_id).expect("active real peer").fence)
            };
            let blocked_effect = fence.read_owned().await;

            gate.exit.notify_one();
            tokio::time::timeout(Duration::from_secs(10), gate.entered.notified())
                .await
                .expect("actual sender did not reach stalled DataChannel close");
            let sender_failed_at = *gate
                .failure_at
                .get()
                .expect("actual sender failure instant");
            let first_deadline = *gate.deadline.get().expect("actual sender deadline");
            assert!(
                first_deadline <= sender_failed_at + Duration::from_millis(105),
                "actual sender received more than the one teardown budget"
            );

            tokio::time::sleep_until(first_deadline - Duration::from_millis(40)).await;
            let duplicate_sessions = sessions.clone();
            let duplicate_session_id = signal_id.clone();
            let duplicate = tokio::spawn(async move {
                duplicate_sessions
                    .close(&duplicate_session_id, generation, session_id)
                    .await;
            });
            let remote_pc = Arc::clone(&client.pc);
            let remote_close = tokio::spawn(async move {
                let _ = tokio::time::timeout(Duration::from_millis(200), remote_pc.close()).await;
            });

            tokio::time::timeout_at(first_deadline + Duration::from_millis(100), duplicate)
                .await
                .expect("duplicate close received a fresh sender teardown budget")
                .expect("duplicate close task");
            assert_eq!(
                gate.deadline.get().copied(),
                Some(first_deadline),
                "peer state/on-close or duplicate close replaced the sender deadline"
            );
            assert!(
                !sessions.peers.lock().await.contains_key(&signal_id),
                "peer map outlived the sender deadline"
            );

            gate.release.notify_one();
            drop(blocked_effect);
            remote_close.await.expect("remote close task");
            wait_peer_cleanup(&sessions, &control, session_id, &viewer).await;
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    if sessions.closing_peers.lock().await.is_empty()
                        && sessions.peer_cleanup_task_count().await == 0
                    {
                        break;
                    }
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("tracked sender cleanup did not settle");
            assert!(sessions.closing_peers.lock().await.is_empty());
            assert_eq!(sessions.peer_cleanup_task_count().await, 0);
            assert_eq!(sessions.peer_admission.charged(), 0);
            worker.abort();
        }
    }

    /// The regression behind a day of `capacity exhausted` on dream: a peer
    /// whose teardown never settles — here, a callback that never lets go of
    /// the fence; there, a transport close waiting on a browser that had
    /// already gone — must not keep its slot. The slot is charged for the
    /// close deadline, which bounds a burst of churn, and not a moment
    /// longer.
    #[tokio::test(start_paused = true)]
    async fn stalled_peer_cleanup_returns_the_admission_slot_at_its_close_deadline() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, _commands) = insert_test_worker(&registry, session_id);
        let control = registry.control_for_binding(session).unwrap();
        let sessions = RtcSessions::new();
        let signal_id = "stalled-admission";
        let generation = "generation";
        let (_pc, close, fence) =
            insert_synthetic_peer(&sessions, signal_id, generation, session, control).await;
        let blocked_effect = fence.read().await;

        sessions.schedule_close_if_same(signal_id, generation, &close);
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        // Inside the close deadline the closing peer still holds its slot.
        assert_eq!(sessions.closing_peers.lock().await.len(), 1);
        assert_eq!(sessions.peer_admission.charged(), 1);

        tokio::time::advance(Duration::from_millis(101)).await;
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
        // Past it, the teardown is still stuck on the fence and the peer is
        // still closing — and the slot is back in the cap.
        assert!(!sessions.peers.lock().await.contains_key(signal_id));
        assert_eq!(sessions.closing_peers.lock().await.len(), 1);
        assert_eq!(sessions.peer_cleanup_task_count().await, 1);
        assert_eq!(sessions.peer_admission.charged(), 0);

        let mut replacement_permits = Vec::new();
        while let Some(permit) = sessions.peer_admission.try_acquire() {
            replacement_permits.push(permit);
        }
        assert_eq!(
            replacement_permits.len(),
            MAX_RTC_PEERS,
            "a stuck teardown must not cost the cap a slot"
        );
        assert!(sessions.peer_admission.try_acquire().is_none());

        drop(blocked_effect);
        for _ in 0..32 {
            if sessions.peer_cleanup_task_count().await == 0 {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert_eq!(sessions.peer_cleanup_task_count().await, 0);
        assert!(sessions.closing_peers.lock().await.is_empty());
        // Settlement returns nothing a second time: the cap holds exactly the
        // replacements, and not one more.
        assert_eq!(sessions.peer_admission.charged(), MAX_RTC_PEERS);
        assert!(
            sessions.peer_admission.try_acquire().is_none(),
            "a settled teardown must not return its slot twice"
        );
        drop(replacement_permits);
        assert_eq!(sessions.peer_admission.charged(), 0);
    }

    /// A peer the browser already closed is the server's to forget: the
    /// reaper firing afterwards says nothing about it. The session closer
    /// orders the reaper behind the browser's close, so its second look at
    /// the peer map finds the peer gone; the claim gate on the announcement
    /// covers the paths that take no closer.
    #[tokio::test(start_paused = true)]
    async fn the_reaper_says_nothing_about_a_peer_another_close_already_claimed() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, _commands) = insert_test_worker(&registry, session_id);
        let control = registry.control_for_binding(session).unwrap();
        let sessions = RtcSessions::new();
        let (tx, mut rx) = mpsc::channel(8);
        sessions.signaling.install(tx);
        sessions.deferred_pruned.store(true, Ordering::Release);
        let signal_id = "claimed-elsewhere";
        let generation = "generation";
        let (_pc, close, fence) =
            insert_synthetic_peer(&sessions, signal_id, generation, session, control).await;
        let blocked_cleanup = fence.read().await;
        // The browser's close claims the peer; its settle wait keeps it in the
        // peer map until the deadline.
        sessions.schedule_close_if_same(signal_id, generation, &close);
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        assert!(sessions.peers.lock().await.contains_key(signal_id));

        let binding = RtcSignalBinding {
            signal_id: signal_id.to_owned(),
            binding_nonce: "e".repeat(32),
            generation: generation.to_owned(),
            session_id,
        };
        sessions
            .reap_session_peer(
                &binding,
                &close,
                close.initiate(),
                RetireReason {
                    code: RtcCode::Disconnected,
                    message: "stayed disconnected",
                },
            )
            .await;
        assert!(
            rx.try_recv().is_err(),
            "no status for a peer another close already owns"
        );
        drop(blocked_cleanup);
        tokio::time::advance(Duration::from_millis(101)).await;
        for _ in 0..32 {
            tokio::task::yield_now().await;
        }
        assert!(!sessions.peers.lock().await.contains_key(signal_id));
    }

    /// A session peer the reaper closes died without the browser saying so;
    /// the server's binding for it counts against that browser's cap until
    /// it hears otherwise. The reaper says `unavailable` for it — a
    /// connection that is gone, not an offer refused.
    #[tokio::test(start_paused = true)]
    async fn the_reaper_tells_the_server_a_session_peer_it_reaped_is_unavailable() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, _commands) = insert_test_worker(&registry, session_id);
        let control = registry.control_for_binding(session).unwrap();
        let sessions = RtcSessions::new();
        let (tx, mut rx) = mpsc::channel(8);
        sessions.signaling.install(tx);
        sessions.deferred_pruned.store(true, Ordering::Release);
        let signal_id = "reaped-session";
        let generation = "generation";
        let (pc, close, _fence) =
            insert_synthetic_peer(&sessions, signal_id, generation, session, control).await;
        sessions.install_reaper(
            &pc,
            RtcSignalBinding {
                signal_id: signal_id.to_owned(),
                binding_nonce: "b".repeat(32),
                generation: generation.to_owned(),
                session_id,
            },
            close,
            Default::default(),
        );
        // Let the reaper's task register its timer before the clock jumps.
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }

        tokio::time::advance(RTC_CONNECT_TIMEOUT + Duration::from_secs(1)).await;
        for _ in 0..32 {
            tokio::task::yield_now().await;
        }
        let frame = rx
            .try_recv()
            .expect("the server hears about the reaped peer");
        let value: serde_json::Value = serde_json::from_str(frame.as_str()).unwrap();
        assert_eq!(value["type"], "rtc.status");
        assert_eq!(value["status"], "unavailable");
        assert_eq!(value["session_id"], signal_id);
        assert_eq!(value["scope_type"], "session");
        assert_eq!(value["message"], "never connected");
        assert_eq!(value["code"], "never_connected");
        assert!(rx.try_recv().is_err(), "one status per reaped peer");

        tokio::time::advance(Duration::from_millis(101)).await;
        for _ in 0..32 {
            tokio::task::yield_now().await;
        }
        assert!(!sessions.peers.lock().await.contains_key(signal_id));
        assert_eq!(sessions.peer_admission.charged(), 0);
    }

    /// The same for a host peer — the one the browser's shared connection
    /// never sends `rtc.close` for at all.
    #[tokio::test(start_paused = true)]
    async fn the_reaper_tells_the_server_a_host_peer_it_reaped_is_unavailable() {
        let sessions = RtcSessions::new();
        let (tx, mut rx) = mpsc::channel(8);
        sessions.signaling.install(tx);
        sessions.deferred_pruned.store(true, Ordering::Release);
        let signal_id = "reaped-host";
        let pc = Arc::new(
            APIBuilder::new()
                .build()
                .new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let binding = HostRtcBinding {
            host_id: Uuid::new_v4(),
            binding_nonce: "d".repeat(32),
            binding_generation: 1,
            protocol: HOST_CONTROL_LABEL.to_owned(),
            protocol_version: RTC_PROTOCOL_VERSION,
        };
        sessions.host_peers.lock().await.insert(
            signal_id.to_owned(),
            HostRtcPeer {
                pair: None,
                pc: Arc::clone(&pc),
                binding: binding.clone(),
                admission: sessions.peer_admission.try_acquire().unwrap(),
                life: Default::default(),
            },
        );
        sessions.install_host_reaper(&pc, signal_id.to_owned(), Default::default());
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }

        tokio::time::advance(RTC_CONNECT_TIMEOUT + Duration::from_secs(1)).await;
        for _ in 0..32 {
            tokio::task::yield_now().await;
        }
        let frame = rx
            .try_recv()
            .expect("the server hears about the reaped host peer");
        let value: serde_json::Value = serde_json::from_str(frame.as_str()).unwrap();
        assert_eq!(value["type"], "rtc.status");
        assert_eq!(value["status"], "unavailable");
        assert_eq!(value["session_id"], signal_id);
        assert_eq!(value["scope_type"], "host");
        assert_eq!(value["binding_nonce"], binding.binding_nonce);
        assert_eq!(value["message"], "never connected");
        assert_eq!(value["code"], "never_connected");
        assert!(sessions.host_peers.lock().await.is_empty());
        assert_eq!(sessions.peer_admission.charged(), 0);
    }

    /// A panic inside a cleanup task must not strand the peer's slot or its
    /// closing-map entry: both are paid on the task's unwind.
    #[tokio::test(start_paused = true)]
    async fn a_panicking_cleanup_task_still_returns_the_slot() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, _commands) = insert_test_worker(&registry, session_id);
        let control = registry.control_for_binding(session).unwrap();
        let sessions = RtcSessions::new();
        let signal_id = "cleanup-panics";
        let generation = "generation";
        let (_pc, close, _fence) =
            insert_synthetic_peer(&sessions, signal_id, generation, session, control).await;
        sessions
            .injected_cleanup_panics
            .lock()
            .await
            .insert(signal_id.to_owned());
        assert_eq!(sessions.peer_admission.charged(), 1);

        let deadline = close.initiate();
        sessions
            .close_if_same_until_announcing(signal_id, generation, &close, deadline, None)
            .await;
        for _ in 0..32 {
            tokio::task::yield_now().await;
        }
        assert!(!sessions.peers.lock().await.contains_key(signal_id));
        assert!(
            sessions.closing_peers.lock().await.is_empty(),
            "the panicked task's peer left the closing map"
        );
        assert_eq!(
            sessions.peer_admission.charged(),
            0,
            "the panicked task's slot returned"
        );
        assert_eq!(sessions.peer_cleanup_task_count().await, 0);
    }

    /// A session that ends or is replaced closes its peers on the daemon's
    /// initiative; the server hears `unavailable` for each, before the
    /// session's exit reaches it.
    #[tokio::test(start_paused = true)]
    async fn closing_a_session_tells_the_server_its_peers_are_unavailable() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, _commands) = insert_test_worker(&registry, session_id);
        let control = registry.control_for_binding(session).unwrap();
        let sessions = RtcSessions::new();
        let (tx, mut rx) = mpsc::channel(8);
        sessions.signaling.install(tx);
        sessions.deferred_pruned.store(true, Ordering::Release);
        let signal_id = "session-ends";
        let nonce = "f".repeat(32);
        let generation = format!("1:{nonce}");
        let (_pc, _close, _fence) =
            insert_synthetic_peer(&sessions, signal_id, &generation, session, control).await;

        let announcements = sessions
            .close_for_session(session_id, session.generation(), "session ended")
            .await;
        assert!(!sessions.peers.lock().await.contains_key(signal_id));
        // Nothing is on the wire yet: the caller sends these after the
        // session's exit, so the device does not re-offer into the gap.
        assert!(rx.try_recv().is_err());
        assert_eq!(announcements.len(), 1);
        announcements.send();
        let frame = rx
            .try_recv()
            .expect("the server hears about the session's peer");
        let value: serde_json::Value = serde_json::from_str(frame.as_str()).unwrap();
        assert_eq!(value["type"], "rtc.status");
        assert_eq!(value["status"], "unavailable");
        assert_eq!(value["session_id"], signal_id);
        assert_eq!(value["binding_nonce"], nonce);
        assert_eq!(value["message"], "session ended");
        assert_eq!(value["code"], "session_ended");
        assert_eq!(
            sessions.outcomes().await.retired.get("session_ended"),
            Some(&1)
        );
    }

    /// Under sustained backpressure a replayed `connected` must not clobber
    /// the `unavailable` deferred after it: the terminal status is what frees
    /// the server's binding.
    #[tokio::test]
    async fn a_replayed_status_never_clobbers_a_newer_terminal_one() {
        let sessions = RtcSessions::new();
        let (tx, _rx) = mpsc::channel(1);
        tx.try_send(WsOutbound::json("{}".to_owned())).unwrap();
        sessions.signaling.install(tx);
        sessions.deferred_pruned.store(true, Ordering::Release);
        let nonce = "a".repeat(32);
        let session_id = Uuid::new_v4();
        let status = |status: &str| {
            session_status_frame("contended", &nonce, session_id, status, None, None)
        };
        let held = |sessions: &RtcSessions| {
            let pending = sessions.deferred();
            let slot = pending.get("contended");
            match slot.and_then(|slot| slot.goodbye.as_ref().or(slot.live.as_ref())) {
                Some(Outbound::RtcStatus { status, .. }) => status.clone(),
                _ => String::new(),
            }
        };

        sessions.send_or_defer_status(status("connected"));
        assert_eq!(held(&sessions), "connected");
        sessions.send_or_defer_status(status("unavailable"));
        assert_eq!(held(&sessions), "unavailable");
        // The replay of the older `connected` arrives after it.
        sessions.send_or_defer_status(status("connected"));
        assert_eq!(held(&sessions), "unavailable");
        sessions.send_or_defer_status(status("failed"));
        assert_eq!(
            held(&sessions),
            "failed",
            "a terminal status replaces a terminal one"
        );
    }

    /// A status that goes straight through clears what was deferred for its
    /// binding: a later flush must never send an older `connected` after
    /// the `unavailable` that freed the binding.
    #[tokio::test]
    async fn a_status_sent_through_clears_what_was_deferred_for_its_binding() {
        let sessions = RtcSessions::new();
        sessions.deferred_pruned.store(true, Ordering::Release);
        let (tx, mut rx) = mpsc::channel(1);
        tx.try_send(WsOutbound::json("{}".to_owned())).unwrap();
        sessions.signaling.install(tx);
        let nonce = "a".repeat(32);
        let session_id = Uuid::new_v4();
        let status =
            |status: &str| session_status_frame("drained", &nonce, session_id, status, None, None);
        sessions.send_or_defer_status(status("connected"));
        assert_eq!(sessions.deferred().len(), 1);

        let _filler = rx.recv().await;
        sessions.send_or_defer_status(status("unavailable"));
        let sent = rx
            .try_recv()
            .expect("the terminal status went straight through");
        let value: serde_json::Value = serde_json::from_str(sent.as_str()).unwrap();
        assert_eq!(value["status"], "unavailable");
        assert!(
            sessions.deferred().is_empty(),
            "the older deferred status is gone"
        );
        sessions.flush_deferred_statuses();
        assert!(rx.try_recv().is_err(), "nothing stale follows");
    }

    /// The terminal statuses are the server's three, named: a status that
    /// is neither `connected` nor one of them is not a goodbye, and the
    /// deferred map must not hold or replay it as one.
    #[test]
    fn only_the_servers_three_statuses_are_terminal() {
        let nonce = "a".repeat(32);
        let session_id = Uuid::new_v4();
        let status =
            |status: &str| session_status_frame("kinds", &nonce, session_id, status, None, None);
        for terminal in ["failed", "unavailable", "expired"] {
            assert!(status_is_terminal(&status(terminal)), "{terminal}");
        }
        for live in [
            "connected",
            "negotiating",
            "resumed",
            "rebound",
            "signalling_lost",
        ] {
            assert!(!status_is_terminal(&status(live)), "{live}");
        }
    }

    /// Nothing goes out before this connection's registration is
    /// acknowledged: a goodbye said in that window is held and replayed once
    /// the ack names the binding among those the server kept — not queued
    /// ahead of `register`, refused as a pre-registration frame, and lost.
    #[tokio::test]
    async fn no_status_goes_out_before_registration_is_acknowledged() {
        let sessions = RtcSessions::new();
        let (tx, mut rx) = mpsc::channel(4);
        sessions.signaling.install(tx);
        let nonce = "a".repeat(32);
        let session_id = Uuid::new_v4();
        sessions.send_or_defer_status(session_status_frame(
            "early",
            &nonce,
            session_id,
            "unavailable",
            Some("reaped before the ack"),
            None,
        ));
        assert!(rx.try_recv().is_err(), "held until registration");
        assert_eq!(sessions.deferred().len(), 1);

        sessions
            .reannounce_live_statuses(&HashSet::from(["early".to_owned()]))
            .await;
        let sent: serde_json::Value =
            serde_json::from_str(rx.try_recv().expect("replayed after the ack").as_str()).unwrap();
        assert_eq!(sent["status"], "unavailable");
        assert!(sessions.deferred().is_empty());
    }

    /// A peer leaving service has no `connected` left to say: what was held
    /// for it goes, so a later flush never says it for a binding the server
    /// freed on the browser's word. A goodbye held for it stays.
    #[tokio::test]
    async fn a_peer_leaving_service_forgets_its_deferred_connected() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, _commands) = insert_test_worker(&registry, session_id);
        let control = registry
            .control_for_binding(session)
            .expect("worker control");
        let sessions = RtcSessions::new();
        let signal_id = "leaving";
        let nonce = "b".repeat(32);
        let generation = format!("3:{nonce}");
        let (_pc, close, _fence) =
            insert_synthetic_peer(&sessions, signal_id, &generation, session, control).await;
        let status =
            |status: &str| session_status_frame(signal_id, &nonce, session_id, status, None, None);
        sessions.defer_status(signal_id.to_owned(), status("connected"));
        let peer = sessions
            .peers
            .lock()
            .await
            .get(signal_id)
            .cloned()
            .expect("resident");
        assert!(sessions.detach_peer(signal_id, &peer).await);
        assert!(
            sessions.deferred().is_empty(),
            "the held `connected` is gone with the peer"
        );
        sessions.defer_status(signal_id.to_owned(), status("unavailable"));
        // A second detach claims nothing and forgets nothing.
        assert!(!sessions.detach_peer(signal_id, &peer).await);
        assert!(
            sessions
                .deferred()
                .get(signal_id)
                .is_some_and(|slot| slot.goodbye.is_some()),
            "a goodbye held for it stays"
        );
        let _ = close.initiate();
        sessions.closing_peers.lock().await.clear();
        sessions.peers.lock().await.clear();
    }

    /// Two peers under one id and generation — a view and the re-attached
    /// view that replaced it while it was closing — are two closing peers,
    /// each found by its own coordinator and each counted.
    #[tokio::test]
    async fn two_closing_peers_under_one_id_and_generation_are_both_kept() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, _commands) = insert_test_worker(&registry, session_id);
        let control = registry
            .control_for_binding(session)
            .expect("worker control");
        let sessions = RtcSessions::new();
        let api = APIBuilder::new().build();
        let pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let signal_id = "pair/device/view/session/attachment";
        let generation = "5:".to_owned() + &"c".repeat(32);
        let peer = |close: &Arc<PeerCloseCoordinator>| RtcPeer {
            pair_channels: Some(Arc::new(pair::SessionChannels::default())),
            pc: Arc::clone(&pc),
            session,
            generation: generation.clone(),
            active: Arc::new(AtomicBool::new(true)),
            control: control.clone(),
            channels: Arc::new(RequiredSessionChannels::default()),
            close: Arc::clone(close),
            offer_key: None,
            remote_ufrags: Arc::new(Mutex::new(HashSet::new())),
            restart_lock: Arc::new(Mutex::new(())),
            admission: sessions.peer_admission.try_acquire().unwrap(),
            fence: Arc::new(tokio::sync::RwLock::new(())),
            life: Default::default(),
        };
        let old_close = Arc::new(PeerCloseCoordinator::default());
        let new_close = Arc::new(PeerCloseCoordinator::default());
        let old = peer(&old_close);
        let new = peer(&new_close);
        assert!(sessions.detach_peer(signal_id, &old).await);
        assert!(sessions.detach_peer(signal_id, &new).await);
        assert_eq!(
            sessions.admission_gauge().await.closing,
            2,
            "both closing peers are counted"
        );
        let closing = sessions.closing_peers.lock().await;
        assert!(
            closing
                .get(&closing_key(&old_close))
                .is_some_and(|closing| Arc::ptr_eq(&closing.peer.close, &old_close)),
            "the older peer is still found by its coordinator"
        );
        assert!(closing.contains_key(&closing_key(&new_close)));
        drop(closing);
        sessions.closing_peers.lock().await.clear();
        let _ = pc.close().await;
    }

    /// A goodbye held for a peer is that peer's. Once its signal id is
    /// admitted again — the binding resumed and re-offered — the held goodbye
    /// is gone with the predecessor, not sent behind the successor's
    /// `connected` to end the binding it now stands on.
    #[tokio::test]
    async fn a_held_goodbye_for_a_predecessor_is_forgotten_when_its_id_is_readmitted() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, mut commands) = insert_test_worker(&registry, session_id);
        let control = registry
            .control_for_binding(session)
            .expect("worker control");
        let worker = tokio::spawn(async move {
            while let Some(command) = commands.recv().await {
                if let crate::pty::WorkerCmd::Replay { resp, .. } = command {
                    let _ = resp.send(Ok(crate::pty::WorkerReplay::new(
                        control.source_offset(),
                        vec![],
                    )));
                }
            }
        });
        let sessions = RtcSessions::new();
        let signal_id = "readmitted";
        let nonce = "d".repeat(32);
        let generation = format!("2:{nonce}");
        // The predecessor's goodbye, held; and nothing is registered yet, so
        // every status the successor earns is held too — what admission
        // forgets is visible in the map.
        sessions.defer_status(
            signal_id.to_owned(),
            session_status_frame(
                signal_id,
                &nonce,
                session_id,
                "unavailable",
                Some("stayed disconnected"),
                None,
            ),
        );
        let client =
            connect_rtc_session(&sessions, &registry, session_id, signal_id, &generation).await;
        assert!(
            !sessions
                .deferred()
                .get(signal_id)
                .is_some_and(|slot| slot.goodbye.is_some()),
            "the predecessor's goodbye is gone with it"
        );

        // Registration's replay says `connected` for the successor, and
        // nothing of the predecessor's.
        let (tx, mut rx) = mpsc::channel(16);
        sessions.signaling.install(tx);
        sessions
            .reannounce_live_statuses(&HashSet::from([signal_id.to_owned()]))
            .await;
        let mut statuses = Vec::new();
        while let Ok(frame) = rx.try_recv() {
            let value: serde_json::Value = serde_json::from_str(frame.as_str()).unwrap();
            if value["type"] == "rtc.status" && value["session_id"] == signal_id {
                statuses.push(value["status"].as_str().unwrap().to_owned());
            }
        }
        assert_eq!(statuses, ["connected"]);
        drop(client);
        sessions.close_all().await;
        worker.abort();
    }

    /// The heartbeat's flush takes what is held before it sends. A peer
    /// reaped in between deferred its goodbye behind the flush's back; the
    /// older status the flush then sends must not take that goodbye with it
    /// — it is what frees the server's binding.
    #[tokio::test]
    async fn a_status_sent_through_keeps_a_newer_terminal_status_deferred_meanwhile() {
        let sessions = RtcSessions::new();
        sessions.deferred_pruned.store(true, Ordering::Release);
        let (tx, mut rx) = mpsc::channel(1);
        sessions.signaling.install(tx);
        let nonce = "a".repeat(32);
        let session_id = Uuid::new_v4();
        let status =
            |status: &str| session_status_frame("raced", &nonce, session_id, status, None, None);
        // What a flush holds in hand: a `connected` taken from the map ...
        let in_flight = status("connected");
        // ... and what a reaper deferred while the flush held it.
        sessions.defer_status("raced".to_owned(), status("unavailable"));

        sessions.send_or_defer_status(in_flight);
        let sent: serde_json::Value = serde_json::from_str(
            rx.try_recv()
                .expect("the older status went through")
                .as_str(),
        )
        .unwrap();
        assert_eq!(sent["status"], "connected");
        assert!(
            sessions
                .deferred()
                .get("raced")
                .is_some_and(|slot| slot.goodbye.is_some()),
            "the goodbye deferred meanwhile is still held"
        );
        sessions.flush_deferred_statuses();
        let sent: serde_json::Value =
            serde_json::from_str(rx.try_recv().expect("the goodbye follows").as_str()).unwrap();
        assert_eq!(sent["status"], "unavailable");
    }

    /// A caller that never sends its announcements — an early return, a
    /// task dropped — hands them to the drop path, which sends them; and a
    /// caller that does send leaves nothing for it.
    #[tokio::test]
    async fn announcements_never_sent_go_from_the_drop_path() {
        let sessions = RtcSessions::new();
        sessions.deferred_pruned.store(true, Ordering::Release);
        let (tx, mut rx) = mpsc::channel(4);
        sessions.signaling.install(tx);
        let nonce = "a".repeat(32);
        let session_id = Uuid::new_v4();
        let status =
            |id: &str| session_status_frame(id, &nonce, session_id, "unavailable", None, None);
        drop(Announcements {
            frames: vec![status("first"), status("second")].into(),
            sessions: sessions.clone(),
        });
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
        let mut sent = Vec::new();
        while let Ok(frame) = rx.try_recv() {
            let value: serde_json::Value = serde_json::from_str(frame.as_str()).unwrap();
            sent.push(value["session_id"].as_str().unwrap().to_owned());
        }
        assert_eq!(sent, ["first", "second"]);

        Announcements {
            frames: vec![status("third")].into(),
            sessions: sessions.clone(),
        }
        .send();
        for _ in 0..16 {
            tokio::task::yield_now().await;
        }
        let value: serde_json::Value =
            serde_json::from_str(rx.try_recv().expect("sent").as_str()).unwrap();
        assert_eq!(value["session_id"], "third");
        assert!(rx.try_recv().is_err(), "sent once, not again on drop");
    }

    /// A status that goes straight through means the channel has room: what
    /// else is held goes with it, not at the next heartbeat.
    #[tokio::test]
    async fn a_status_sent_through_flushes_what_else_is_held() {
        let sessions = RtcSessions::new();
        sessions.deferred_pruned.store(true, Ordering::Release);
        let (tx, mut rx) = mpsc::channel(1);
        tx.try_send(WsOutbound::json("{}".to_owned())).unwrap();
        sessions.signaling.install(tx);
        let nonce = "a".repeat(32);
        let session_id = Uuid::new_v4();
        let status =
            |id: &str| session_status_frame(id, &nonce, session_id, "unavailable", None, None);
        sessions.send_or_defer_status(status("held"));
        assert_eq!(sessions.deferred().len(), 1, "no room: held");

        let _filler = rx.recv().await;
        let (wide_tx, mut wide_rx) = mpsc::channel(4);
        sessions.signaling.install(wide_tx);
        sessions.send_or_defer_status(status("through"));
        let mut sent = Vec::new();
        while let Ok(frame) = wide_rx.try_recv() {
            let value: serde_json::Value = serde_json::from_str(frame.as_str()).unwrap();
            sent.push(value["session_id"].as_str().unwrap().to_owned());
        }
        assert_eq!(
            sent,
            ["through", "held"],
            "the held goodbye followed at once"
        );
        assert!(sessions.deferred().is_empty());
    }

    /// A status deferred for want of channel room is sent again from the
    /// control connection's heartbeat, not only at the next reconnect.
    #[tokio::test]
    async fn a_status_deferred_under_backpressure_is_flushed_while_connected() {
        let sessions = RtcSessions::new();
        sessions.deferred_pruned.store(true, Ordering::Release);
        let (tx, mut rx) = mpsc::channel(1);
        tx.try_send(WsOutbound::json("{}".to_owned())).unwrap();
        sessions.signaling.install(tx);
        let frame = session_status_frame(
            "backpressured",
            &"a".repeat(32),
            Uuid::new_v4(),
            "unavailable",
            Some("stayed disconnected"),
            None,
        );
        sessions.send_or_defer_status(frame);
        assert_eq!(sessions.deferred().len(), 1);

        let _filler = rx.recv().await;
        sessions.flush_deferred_statuses();
        let sent = rx.try_recv().expect("the deferred status went out");
        let value: serde_json::Value = serde_json::from_str(sent.as_str()).unwrap();
        assert_eq!(value["session_id"], "backpressured");
        assert_eq!(value["status"], "unavailable");
        assert!(sessions.deferred().is_empty());
    }

    /// At reconnect, a deferred terminal status is replayed for a binding
    /// the register frame carried — the server kept exactly those — and
    /// dropped for one it no longer has; a deferred `connected` is never
    /// replayed, since the pass over live peers says it for every peer that
    /// is.
    #[tokio::test]
    async fn reconnect_replays_deferred_statuses_only_for_bindings_the_server_kept() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, _commands) = insert_test_worker(&registry, session_id);
        let control = registry.control_for_binding(session).unwrap();
        let sessions = RtcSessions::new();
        let resident = "still-resident";
        let (_pc, _close, _fence) =
            insert_synthetic_peer(&sessions, resident, "generation", session, control).await;
        let deferred = |id: &str| {
            session_status_frame(
                id,
                &"a".repeat(32),
                session_id,
                "failed",
                Some("attach failed"),
                None,
            )
        };
        for id in [resident, "long-gone", "reaped-before-the-ack"] {
            sessions.defer_status(id.to_owned(), deferred(id));
        }
        sessions.defer_status(
            "stale-connected".to_owned(),
            session_status_frame(
                "stale-connected",
                &"a".repeat(32),
                session_id,
                "connected",
                None,
                None,
            ),
        );
        let (tx, mut rx) = mpsc::channel(8);
        sessions.signaling.install(tx);
        sessions.deferred_pruned.store(true, Ordering::Release);

        // What the register frame carried: the resident peer, and one reaped
        // between the frame and its ack — the server kept both.
        let registered = [resident, "reaped-before-the-ack", "stale-connected"]
            .into_iter()
            .map(str::to_owned)
            .collect::<HashSet<_>>();
        sessions.reannounce_live_statuses(&registered).await;
        let mut sent = Vec::new();
        while let Ok(frame) = rx.try_recv() {
            let value: serde_json::Value = serde_json::from_str(frame.as_str()).unwrap();
            sent.push((
                value["session_id"].as_str().unwrap().to_owned(),
                value["status"].as_str().unwrap().to_owned(),
            ));
        }
        sent.sort();
        assert_eq!(
            sent,
            vec![
                ("reaped-before-the-ack".to_owned(), "failed".to_owned()),
                (resident.to_owned(), "failed".to_owned()),
            ]
        );
        assert!(sessions.deferred_pruned.load(Ordering::Acquire));
    }

    /// A host peer's slot goes back to the cap when it leaves the host map,
    /// before its transport close — which may wait on a device that will
    /// never answer — has done anything at all.
    #[tokio::test]
    async fn host_peer_returns_its_admission_slot_when_it_leaves_the_host_map() {
        let sessions = RtcSessions::new();
        let signal_id = "host-transport-stalls";
        let pc = Arc::new(
            APIBuilder::new()
                .build()
                .new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        sessions.host_peers.lock().await.insert(
            signal_id.to_owned(),
            HostRtcPeer {
                pair: None,
                pc: Arc::clone(&pc),
                binding: HostRtcBinding {
                    host_id: Uuid::new_v4(),
                    binding_nonce: "0".repeat(32),
                    binding_generation: 1,
                    protocol: HOST_CONTROL_LABEL.to_owned(),
                    protocol_version: RTC_PROTOCOL_VERSION,
                },
                admission: sessions.peer_admission.try_acquire().unwrap(),
                life: Default::default(),
            },
        );
        assert_eq!(sessions.peer_admission.charged(), 1);
        let gate = sessions
            .stall_effect(signal_id, TestEffectPoint::HostTransportClose)
            .await;

        let closing = tokio::spawn({
            let sessions = sessions.clone();
            let pc = Arc::clone(&pc);
            async move { sessions.retire_host_if_same(signal_id, &pc, None).await }
        });
        tokio::time::timeout(Duration::from_secs(3), gate.entered.notified())
            .await
            .expect("the transport close is reached");

        // Held before `pc.close()`: the peer has left the map and its slot is
        // already free, with the transport close begun in a tracked task and
        // counted, not finished.
        assert!(sessions.host_peers.lock().await.is_empty());
        assert_eq!(sessions.peer_admission.charged(), 0);
        assert_eq!(sessions.admission_gauge().await.host_closing, 1);
        tokio::time::timeout(Duration::from_secs(5), closing)
            .await
            .expect("the reaper returns once the close is tracked")
            .unwrap();

        gate.release.notify_one();
        tokio::time::timeout(Duration::from_secs(5), async {
            while sessions.admission_gauge().await.host_closing != 0 {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the transport close settles");
        assert_eq!(sessions.peer_admission.charged(), 0);
        assert!(
            sessions.peer_admission.try_acquire().is_some(),
            "the cap admits again after the host peer is gone"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn admitted_input_and_control_abort_when_counterpart_closes() {
        let session_id = Uuid::new_v4();
        let registry = SessionRegistry::new();
        let (session, mut worker_commands) = insert_test_worker(&registry, session_id);
        let control = registry
            .control_for_binding(session)
            .expect("worker control");
        let worker_control = control.clone();
        let (observed_tx, mut observed_rx) = mpsc::unbounded_channel();
        let worker = tokio::spawn(async move {
            while let Some(command) = worker_commands.recv().await {
                match command {
                    crate::pty::WorkerCmd::Replay { resp, .. } => {
                        let _ = resp.send(Ok(crate::pty::WorkerReplay::new(
                            worker_control.source_offset(),
                            Vec::new(),
                        )));
                    }
                    command => {
                        let _ = observed_tx.send(command);
                    }
                }
            }
        });
        let sessions = RtcSessions::new();

        for (signal_id, point) in [
            ("close-race-control", TestEffectPoint::ControlRequest),
            ("close-race-input", TestEffectPoint::PtyInput),
        ] {
            let viewer = viewer_id(signal_id, "generation");
            let client =
                connect_rtc_session(&sessions, &registry, session_id, signal_id, "generation")
                    .await;
            let gate = sessions.stall_effect(signal_id, point).await;
            match point {
                TestEffectPoint::ControlRequest => {
                    sessions.controls.unregister(session_id, &viewer).await;
                    let request_id = Uuid::new_v4();
                    client
                        .ctl
                        .send_text(format!(
                            r#"{{"version":1,"kind":"request","request_id":"{request_id}","operation":"take_control","cols":101,"rows":31}}"#
                        ))
                        .await
                        .expect("send admitted control request");
                    wait_effect_gate(&gate).await;
                    let _ = client.pty.close().await;
                }
                TestEffectPoint::PtyInput => {
                    client
                        .pty
                        .send(&Bytes::from_static(b"admitted-before-close"))
                        .await
                        .expect("send admitted PTY input");
                    wait_effect_gate(&gate).await;
                    let _ = client.ctl.close().await;
                }
                _ => unreachable!(),
            }
            wait_peer_stopped(&sessions, signal_id).await;
            gate.release.notify_one();
            wait_peer_cleanup(&sessions, &control, session_id, &viewer).await;
            assert!(
                matches!(
                    observed_rx.try_recv(),
                    Err(tokio::sync::mpsc::error::TryRecvError::Empty)
                ),
                "{signal_id}: admitted effect reached worker after counterpart close"
            );
            assert_eq!(sessions.controls.retained_counts().await, (0, 0));
            close_test_peer(&client.pc).await;
        }
        worker.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn admitted_sink_and_ready_abort_when_counterpart_closes() {
        let session_id = Uuid::new_v4();
        let registry = SessionRegistry::new();
        let (session, mut worker_commands) = insert_test_worker(&registry, session_id);
        let control = registry
            .control_for_binding(session)
            .expect("worker control");
        let worker_control = control.clone();
        let worker = tokio::spawn(async move {
            while let Some(command) = worker_commands.recv().await {
                if let crate::pty::WorkerCmd::Replay { resp, .. } = command {
                    let _ = resp.send(Ok(crate::pty::WorkerReplay::new(
                        worker_control.source_offset(),
                        Vec::new(),
                    )));
                }
            }
        });
        let sessions = RtcSessions::new();

        for (signal_id, point) in [
            ("close-race-sink", TestEffectPoint::PtySink),
            ("close-race-ready", TestEffectPoint::Ready),
        ] {
            let viewer = viewer_id(signal_id, "generation");
            let gate = sessions.stall_effect(signal_id, point).await;
            let mut client = connect_rtc_session_inner(
                &sessions,
                &registry,
                session_id,
                signal_id,
                "generation",
                false,
            )
            .await;
            wait_effect_gate(&gate).await;
            match point {
                TestEffectPoint::PtySink => {
                    let _ = client.ctl.close().await;
                }
                TestEffectPoint::Ready => {
                    let _ = client.pty.close().await;
                }
                _ => unreachable!(),
            }
            wait_peer_stopped(&sessions, signal_id).await;
            gate.release.notify_one();
            wait_peer_cleanup(&sessions, &control, session_id, &viewer).await;
            assert_eq!(control.direct_sink_offset(&viewer).await, None);
            assert!(!sessions.controls.contains_viewer(session_id, &viewer).await);
            if point == TestEffectPoint::Ready {
                while let Ok((is_string, bytes)) = client.ctl_messages.try_recv() {
                    if is_string {
                        let value: serde_json::Value =
                            serde_json::from_slice(&bytes).expect("control event JSON");
                        assert_ne!(value["event"], "ready", "ready emitted after close");
                    }
                }
            }
            assert_eq!(sessions.controls.retained_counts().await, (0, 0));
            close_test_peer(&client.pc).await;
        }
        worker.abort();
    }

    #[tokio::test]
    async fn full_signaling_outbox_defers_status_without_closing_the_peer() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, _commands) = insert_test_worker(&registry, session_id);
        let control = registry
            .control_for_binding(session)
            .expect("worker control");
        let api = APIBuilder::new().build();
        let pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let active = Arc::new(AtomicBool::new(true));
        let channels = Arc::new(RequiredSessionChannels::default());
        assert!(channels.register(SessionChannel::Pty).await);
        assert!(channels.register(SessionChannel::Control).await);
        channels.mark_open(SessionChannel::Pty).await;
        channels.mark_open(SessionChannel::Control).await;
        let fence = Arc::new(tokio::sync::RwLock::new(()));
        let sessions = RtcSessions::new();
        let signal_id = "full-status-outbox";
        let close = Arc::new(PeerCloseCoordinator::default());
        let old_nonce = "b".repeat(32);
        let generation = format!("7:{old_nonce}");
        sessions.peers.lock().await.insert(
            signal_id.to_string(),
            RtcPeer {
                pair_channels: None,
                pc: Arc::clone(&pc),
                session,
                generation: generation.clone(),
                active: Arc::clone(&active),
                control: control.clone(),
                channels: Arc::clone(&channels),
                close: Arc::clone(&close),
                offer_key: None,
                remote_ufrags: Arc::new(Mutex::new(HashSet::new())),
                restart_lock: Arc::new(Mutex::new(())),
                admission: sessions.peer_admission.try_acquire().unwrap(),
                fence: Arc::clone(&fence),
                life: Default::default(),
            },
        );

        let (out_tx, mut out_rx) = mpsc::channel(1);
        sessions.install_ws_sender(out_tx.clone());
        sessions.deferred_pruned.store(true, Ordering::Release);
        out_tx
            .try_send(WsOutbound::json(r#"{"type":"sentinel"}"#.to_string()))
            .expect("fill signaling outbox");
        let live = sessions.live_bindings().await;
        assert_eq!(live.len(), 1);
        assert_eq!(live[0].binding_generation, 7);
        assert_eq!(live[0].binding_nonce, old_nonce);
        let sent = tokio::time::timeout(
            Duration::from_millis(100),
            sessions.send_session_peer_status(
                &out_tx,
                signal_id,
                &generation,
                &close,
                &active,
                &channels,
                &old_nonce,
                session_id,
                "connected",
                None,
                None,
            ),
        )
        .await
        .expect("full signaling outbox blocked the lifecycle callback");
        assert!(sent);
        assert!(!channels.failed.load(Ordering::SeqCst));
        assert!(active.load(Ordering::Acquire));

        let sentinel = out_rx.recv().await.expect("sentinel frame");
        assert_eq!(sentinel.as_str(), r#"{"type":"sentinel"}"#);
        sessions.reannounce_live_statuses(&HashSet::new()).await;
        let deferred = out_rx.recv().await.expect("deferred status");
        let deferred: serde_json::Value = serde_json::from_str(deferred.as_str()).unwrap();
        assert_eq!(deferred["binding_nonce"], old_nonce);
        assert!(active.load(Ordering::Acquire));
        sessions.close_all().await;
    }

    #[tokio::test]
    async fn close_all_cannot_remove_a_same_session_replacement() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (old, _old_commands) = insert_test_worker(&registry, session_id);
        let old_control = registry
            .control_for_binding(old)
            .expect("old worker control");
        let api = APIBuilder::new().build();
        let old_pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let old_active = Arc::new(AtomicBool::new(true));
        let sessions = RtcSessions::new();
        let signal_id = "close-all-reinsert";
        let generation = "old-signal-generation";
        let old_close = Arc::new(PeerCloseCoordinator::default());
        sessions.peers.lock().await.insert(
            signal_id.to_string(),
            RtcPeer {
                pair_channels: None,
                pc: Arc::clone(&old_pc),
                session: old,
                generation: generation.to_string(),
                active: Arc::clone(&old_active),
                control: old_control,
                channels: Arc::new(RequiredSessionChannels::default()),
                close: Arc::clone(&old_close),
                offer_key: None,
                remote_ufrags: Arc::new(Mutex::new(HashSet::new())),
                restart_lock: Arc::new(Mutex::new(())),
                admission: sessions.peer_admission.try_acquire().unwrap(),
                fence: Arc::new(tokio::sync::RwLock::new(())),
                life: Default::default(),
            },
        );

        let snapshot_gate = sessions
            .stall_effect(signal_id, TestEffectPoint::CloseAllSnapshot)
            .await;
        let close_all_sessions = sessions.clone();
        let close_all = tokio::spawn(async move {
            close_all_sessions.close_all().await;
        });
        wait_effect_gate(&snapshot_gate).await;

        let close_same_sessions = sessions.clone();
        let close_same_close = Arc::clone(&old_close);
        let close_same = tokio::spawn(async move {
            close_same_sessions
                .close_if_same(signal_id, generation, &close_same_close)
                .await;
        });
        tokio::time::timeout(Duration::from_secs(3), close_same)
            .await
            .expect("exact close did not remove the old peer")
            .unwrap();
        assert!(!sessions.peers.lock().await.contains_key(signal_id));

        let (replacement, _replacement_commands) = insert_test_worker(&registry, session_id);
        let replacement_control = registry
            .control_for_binding(replacement)
            .expect("replacement worker control");
        let replacement_pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let replacement_active = Arc::new(AtomicBool::new(true));
        sessions.peers.lock().await.insert(
            signal_id.to_string(),
            RtcPeer {
                pair_channels: None,
                pc: Arc::clone(&replacement_pc),
                session: replacement,
                generation: "replacement-signal-generation".to_string(),
                active: Arc::clone(&replacement_active),
                control: replacement_control,
                channels: Arc::new(RequiredSessionChannels::default()),
                close: Arc::new(PeerCloseCoordinator::default()),
                offer_key: None,
                remote_ufrags: Arc::new(Mutex::new(HashSet::new())),
                restart_lock: Arc::new(Mutex::new(())),
                admission: sessions.peer_admission.try_acquire().unwrap(),
                fence: Arc::new(tokio::sync::RwLock::new(())),
                life: Default::default(),
            },
        );
        snapshot_gate.release.notify_one();
        tokio::time::timeout(Duration::from_secs(3), close_all)
            .await
            .expect("close_all did not finish")
            .unwrap();

        let peers = sessions.peers.lock().await;
        let tracked = peers
            .get(signal_id)
            .expect("replacement was silently removed");
        assert_eq!(tracked.session, replacement);
        assert!(Arc::ptr_eq(&tracked.pc, &replacement_pc));
        drop(peers);
        assert!(replacement_active.load(Ordering::Acquire));
        assert!(!old_active.load(Ordering::Acquire));
        sessions.close_all().await;
        assert!(!replacement_active.load(Ordering::Acquire));
    }

    #[tokio::test]
    async fn real_spawn_ctl_uploads_multiple_verified_chunks() {
        let tmp = tempfile::tempdir().unwrap();
        let session_id = Uuid::new_v4();
        let registry = SessionRegistry::new();
        let (_session, _worker_commands) = insert_test_worker_at(&registry, session_id, tmp.path());
        let sessions = RtcSessions::new();
        let mut client =
            connect_rtc_session(&sessions, &registry, session_id, "rtc-upload", "generation").await;
        let upload_id = Uuid::new_v4();
        let bytes = vec![0x5a; crate::upload::UPLOAD_CHUNK_BYTES * 2 + 17];

        let ready = start_real_upload(&mut client, upload_id, "verified.bin", &bytes).await;
        assert_eq!(ready["operation"], "upload_start");
        assert_eq!(ready["ok"], true);
        assert_eq!(ready["state"], "ready");
        assert_eq!(ready["next_sequence"], 0);
        assert_eq!(ready["received_bytes"], 0);
        send_real_upload_chunks(&client, upload_id, &bytes).await;
        let complete = next_ctl_json_for(&mut client.ctl_messages, upload_id).await;
        assert_eq!(complete["operation"], "upload_complete");
        assert_eq!(complete["ok"], true);
        assert_eq!(complete["state"], "complete");
        assert_eq!(complete["total_bytes"], bytes.len());
        assert_eq!(complete["sha256"], real_upload_hash(&bytes));
        assert_eq!(
            std::fs::read(tmp.path().join("verified.bin")).unwrap(),
            bytes
        );
        assert!(!tmp.path().join("verified-2.bin").exists());

        sessions.close("rtc-upload", "generation", session_id).await;
        close_test_peer(&client.pc).await;
        assert_eq!(sessions.resident_session_count().await, 0);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn real_control_close_uses_one_upload_deadline_and_isolates_replacement() {
        tokio::time::timeout(Duration::from_secs(45), async {
            let tmp = tempfile::tempdir().unwrap();
            let session_id = Uuid::new_v4();
            let registry = SessionRegistry::new();
            let (old_session, _old_worker_commands) =
                insert_test_worker_at(&registry, session_id, tmp.path());
            let sessions = RtcSessions::new();
            let mut client = tokio::time::timeout(
                Duration::from_secs(10),
                connect_rtc_session(&sessions, &registry, session_id, "rtc-close-stall", "old"),
            )
            .await
            .expect("initial RTC session did not connect within 10 seconds");
            let abandoned_id = Uuid::new_v4();
            let abandoned = b"must-not-publish";
            let ready = tokio::time::timeout(
                Duration::from_secs(10),
                start_real_upload(&mut client, abandoned_id, "abandoned.bin", abandoned),
            )
            .await
            .expect("abandoned upload did not become ready within 10 seconds");
            assert_eq!(ready["state"], "ready");
            let mut cleanup_pause = UploadCleanupPauseGuard::arm(sessions.uploads.clone());

            tokio::time::timeout(Duration::from_secs(10), client.ctl.close())
                .await
                .expect("closing the original spawn.ctl exceeded 10 seconds")
                .expect("close real spawn.ctl");
            tokio::time::timeout(
                Duration::from_secs(10),
                sessions.uploads.wait_cleanup_pause_for_test(),
            )
            .await
            .expect("control close did not reach the upload cleanup pause within 10 seconds");
            assert_eq!(sessions.uploads.retained_counts().await, (1, 0));
            assert!(sessions.uploads.operation_count() >= 1);
            let closed = tokio::time::timeout(Duration::from_millis(150), async {
                while sessions.resident_session_count().await != 0 {
                    tokio::task::yield_now().await;
                }
            })
            .await;
            if closed.is_err() {
                cleanup_pause.release();
                panic!("control close consumed more than one upload teardown deadline");
            }
            assert!(!tmp.path().join("abandoned.bin").exists());

            let (replacement, _replacement_worker_commands) =
                insert_test_worker_at(&registry, session_id, tmp.path());
            assert_ne!(old_session, replacement);
            let mut replacement_client = tokio::time::timeout(
                Duration::from_secs(10),
                connect_rtc_session(
                    &sessions,
                    &registry,
                    session_id,
                    "rtc-close-stall",
                    "replacement",
                ),
            )
            .await
            .expect("replacement RTC session did not connect within 10 seconds");
            let replacement_id = Uuid::new_v4();
            let replacement_bytes = b"replacement-only";
            let replacement_ready = tokio::time::timeout(
                Duration::from_secs(10),
                start_real_upload(
                    &mut replacement_client,
                    replacement_id,
                    "replacement.bin",
                    replacement_bytes,
                ),
            )
            .await
            .expect("replacement upload did not become ready within 10 seconds");
            assert_eq!(replacement_ready["state"], "ready");
            tokio::time::timeout(
                Duration::from_secs(10),
                send_real_upload_chunks(&replacement_client, replacement_id, replacement_bytes),
            )
            .await
            .expect("replacement upload chunks did not send within 10 seconds");
            let replacement_complete = tokio::time::timeout(
                Duration::from_secs(10),
                next_ctl_json_for(&mut replacement_client.ctl_messages, replacement_id),
            )
            .await
            .expect("replacement upload did not complete within 10 seconds");
            assert_eq!(replacement_complete["state"], "complete");
            assert_eq!(
                std::fs::read(tmp.path().join("replacement.bin")).unwrap(),
                replacement_bytes
            );
            assert_eq!(sessions.uploads.retained_counts().await, (1, 1));

            cleanup_pause.release();
            assert!(
                sessions
                    .uploads
                    .wait_for_operations(tokio::time::Instant::now() + Duration::from_secs(5))
                    .await,
                "original upload operations did not drain within 5 seconds"
            );
            // webrtc-rs may retain the server's graceful SCTP close until the
            // remote peer settles. The stale browser fixture has finished all
            // assertions, so let transport cleanup complete before counting tasks.
            tokio::time::timeout(Duration::from_secs(10), close_test_peer(&client.pc))
                .await
                .expect("original RTC peer did not close within 10 seconds");
            let cleanup_timeout = Duration::from_secs(15);
            tokio::time::timeout(cleanup_timeout, async {
                while sessions.peer_cleanup_task_count().await != 0 {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .expect("tracked peer cleanup task did not drain");
            assert_eq!(sessions.uploads.retained_counts().await, (0, 1));
            assert!(!tmp.path().join("abandoned.bin").exists());
            assert!(std::fs::read_dir(tmp.path()).unwrap().all(|entry| !entry
                .unwrap()
                .file_name()
                .to_string_lossy()
                .contains("spawn-upload")));

            tokio::time::timeout(
                Duration::from_secs(10),
                sessions.close("rtc-close-stall", "replacement", session_id),
            )
            .await
            .expect("replacement server peer did not close within 10 seconds");
            tokio::time::timeout(
                Duration::from_secs(10),
                close_test_peer(&replacement_client.pc),
            )
            .await
            .expect("replacement client peer did not close within 10 seconds");
            tokio::time::timeout(Duration::from_secs(10), close_test_peer(&client.pc))
                .await
                .expect("original client peer did not close within 10 seconds");
        })
        .await
        .expect("real control-close fixture exceeded its 45-second overall deadline");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn real_spawn_ctl_lost_final_ack_reconciles_once_after_replacement() {
        let tmp = tempfile::tempdir().unwrap();
        let session_id = Uuid::new_v4();
        let registry = SessionRegistry::new();
        let (_session, _worker_commands) = insert_test_worker_at(&registry, session_id, tmp.path());
        let sessions = RtcSessions::new();
        let mut stale =
            connect_rtc_session(&sessions, &registry, session_id, "rtc-lost-ack", "stale").await;
        let upload_id = Uuid::new_v4();
        let bytes = b"published-exactly-once";
        let ready = start_real_upload(&mut stale, upload_id, "once.bin", bytes).await;
        assert_eq!(ready["state"], "ready");
        sessions.uploads.arm_commit_pause_for_test();
        send_real_upload_chunks(&stale, upload_id, bytes).await;
        sessions.uploads.wait_commit_pause_for_test().await;
        assert!(!tmp.path().join("once.bin").exists());

        stale.ctl.close().await.expect("close stale real spawn.ctl");
        let stale_peer_close = {
            // webrtc-rs can serialize the remote DataChannel close callback
            // behind the deliberately paused message callback.
            // Closing the peer supplies the independent endpoint-loss signal
            // while retaining the test's paused final-commit race.
            let pc = Arc::clone(&stale.pc);
            tokio::spawn(async move {
                let _ = tokio::time::timeout(Duration::from_secs(10), pc.close()).await;
            })
        };
        let stale_disabled = tokio::time::timeout(Duration::from_secs(3), async {
            loop {
                let active = sessions
                    .peers
                    .lock()
                    .await
                    .get("rtc-lost-ack")
                    .is_some_and(|peer| peer.active.load(Ordering::Acquire));
                if !active {
                    return;
                }
                tokio::task::yield_now().await;
            }
        })
        .await;
        sessions.uploads.release_commit_pause_for_test();
        stale_disabled.expect("stale control close did not disable endpoint effects");
        stale_peer_close.await.expect("close stale RTC peer");
        wait_for_resident_sessions(&sessions, 0).await;
        assert!(
            sessions
                .uploads
                .wait_for_operations(tokio::time::Instant::now() + Duration::from_secs(5))
                .await
        );
        assert_eq!(sessions.uploads.retained_counts().await, (0, 1));
        assert_eq!(std::fs::read(tmp.path().join("once.bin")).unwrap(), bytes);

        let stale_ack = tokio::time::timeout(Duration::from_millis(150), async {
            while let Some((is_string, message)) = stale.ctl_messages.recv().await {
                if is_string {
                    let value: Value = serde_json::from_slice(&message).unwrap();
                    if value.get("request_id").and_then(Value::as_str)
                        == Some(upload_id.to_string().as_str())
                    {
                        return true;
                    }
                }
            }
            false
        })
        .await
        .unwrap_or(false);
        assert!(
            !stale_ack,
            "stale RTC session received a late upload acknowledgement"
        );

        let mut replacement = connect_rtc_session(
            &sessions,
            &registry,
            session_id,
            "rtc-lost-ack",
            "replacement",
        )
        .await;
        let reconciled = start_real_upload(&mut replacement, upload_id, "once.bin", bytes).await;
        assert_eq!(reconciled["operation"], "upload_complete");
        assert_eq!(reconciled["state"], "complete");
        assert_eq!(
            reconciled["path"],
            tmp.path().join("once.bin").to_str().unwrap()
        );
        assert!(!tmp.path().join("once-2.bin").exists());
        assert_eq!(
            std::fs::read_dir(tmp.path())
                .unwrap()
                .filter(|entry| entry
                    .as_ref()
                    .is_ok_and(|entry| entry.file_name() == "once.bin"))
                .count(),
            1
        );

        sessions
            .close("rtc-lost-ack", "replacement", session_id)
            .await;
        close_test_peer(&replacement.pc).await;
        close_test_peer(&stale.pc).await;
    }

    #[tokio::test]
    async fn real_spawn_pty_and_ctl_channels_replay_live_input_and_cleanup() {
        let session_id = Uuid::new_v4();
        let viewer = "rtc-real:generation".to_string();
        let registry = SessionRegistry::new();
        let (session, mut worker_commands) = insert_test_worker(&registry, session_id);
        let control = registry.control_for_binding(session).unwrap();
        let worker_control = control.clone();
        let replay_bytes = b"worker-history\r\n".to_vec();
        let worker_replay_bytes = replay_bytes.clone();
        let (input_tx, mut input_rx) = mpsc::unbounded_channel();
        let worker = tokio::spawn(async move {
            while let Some(command) = worker_commands.recv().await {
                match command {
                    crate::pty::WorkerCmd::Replay { resp, .. } => {
                        let _ = resp.send(Ok(crate::pty::WorkerReplay::new(
                            worker_control.source_offset(),
                            worker_replay_bytes.clone(),
                        )));
                    }
                    crate::pty::WorkerCmd::Input(bytes) => {
                        let _ = input_tx.send(bytes);
                    }
                    crate::pty::WorkerCmd::Resize { .. } => {}
                }
            }
        });
        let sessions = RtcSessions::new();
        let mut client =
            connect_rtc_session(&sessions, &registry, session_id, "rtc-real", "generation").await;
        assert_eq!(sessions.resident_session_count().await, 1);
        client
            .pty
            .send(&Bytes::from_static(b"endpoint-input"))
            .await
            .unwrap();
        let request_id = Uuid::new_v4();
        client
            .ctl
            .send_text(format!(
                r#"{{"version":1,"kind":"request","request_id":"{request_id}","operation":"history","lines":400,"plain":false}}"#
            ))
            .await
            .unwrap();

        let metadata = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let (is_string, bytes) =
                    client.ctl_messages.recv().await.expect("spawn.ctl closed");
                if is_string {
                    let value: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
                    if value.get("request_id").and_then(|id| id.as_str())
                        == Some(&request_id.to_string())
                    {
                        break value;
                    }
                }
            }
        })
        .await
        .expect("spawn.ctl response timed out");
        assert_eq!(metadata["operation"], "history");
        assert_eq!(metadata["ok"], true);
        assert_eq!(metadata["pty_offset"], 0);
        assert_eq!(metadata["total_bytes"], replay_bytes.len());
        assert_eq!(metadata["chunks"], 1);

        let replay_chunk = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let (is_string, bytes) =
                    client.ctl_messages.recv().await.expect("spawn.ctl closed");
                if !is_string && bytes.get(8..24) == Some(request_id.as_bytes()) {
                    break bytes;
                }
            }
        })
        .await
        .expect("spawn.ctl replay chunk timed out");
        assert_eq!(&replay_chunk[..4], b"SPCT");
        assert_eq!(replay_chunk[4], session_ctl::PROTOCOL_VERSION);
        assert_eq!(&replay_chunk[28..], replay_bytes);
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(10), input_rx.recv())
                .await
                .expect("first spawn.pty input timed out")
                .expect("worker command channel closed"),
            b"endpoint-input"
        );

        let plain_request_id = Uuid::new_v4();
        let plain_request_id_text = plain_request_id.to_string();
        client
            .ctl
            .send_text(format!(
                r#"{{"version":1,"kind":"request","request_id":"{plain_request_id}","operation":"history","lines":400,"plain":true}}"#
            ))
            .await
            .unwrap();
        let plain_error = loop {
            let value = next_ctl_json(&mut client.ctl_messages).await;
            if value.get("request_id").and_then(|id| id.as_str())
                == Some(plain_request_id_text.as_str())
            {
                break value;
            }
        };
        assert_eq!(plain_error["request_id"], plain_request_id.to_string());
        assert_eq!(plain_error["ok"], false);
        assert_eq!(plain_error["error"]["code"], "plain_replay_unsupported");

        let live = b"live-after-replay\r\n";
        control.route_direct_for_test(live).await;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(10), client.pty_messages.recv())
                .await
                .expect("spawn.pty live output timed out")
                .expect("spawn.pty closed"),
            live
        );
        let mut second =
            connect_rtc_session(&sessions, &registry, session_id, "rtc-second", "generation").await;
        assert_eq!(sessions.resident_session_count().await, 2);
        loop {
            let event = next_ctl_json(&mut client.ctl_messages).await;
            if event["event"] == "display_state" && event["viewers"] == 2 {
                assert_eq!(event["owner"], true);
                break;
            }
        }
        loop {
            let event = next_ctl_json(&mut second.ctl_messages).await;
            if event["event"] == "display_state" && event["viewers"] == 2 {
                assert_eq!(event["owner"], false);
                break;
            }
        }
        let take_request = Uuid::new_v4();
        second
            .ctl
            .send_text(format!(
                r#"{{"version":1,"kind":"request","request_id":"{take_request}","operation":"take_control","cols":100,"rows":30}}"#
            ))
            .await
            .unwrap();
        let mut second_ack = false;
        let mut second_owner = false;
        while !second_ack || !second_owner {
            let message = next_ctl_json(&mut second.ctl_messages).await;
            if message["request_id"] == take_request.to_string() && message["ok"] == true {
                second_ack = true;
            }
            if message["event"] == "display_state"
                && message["viewers"] == 2
                && message["owner"] == true
            {
                second_owner = true;
            }
        }
        loop {
            let event = next_ctl_json(&mut client.ctl_messages).await;
            if event["event"] == "display_state" && event["viewers"] == 2 && event["owner"] == false
            {
                break;
            }
        }
        sessions.close("rtc-second", "generation", session_id).await;
        close_test_peer(&second.pc).await;
        assert_eq!(sessions.resident_session_count().await, 1);

        sessions.close("rtc-real", "generation", session_id).await;
        assert_eq!(sessions.resident_session_count().await, 0);
        close_test_peer(&client.pc).await;
        tokio::time::timeout(Duration::from_secs(3), async {
            while sessions.controls.contains_viewer(session_id, &viewer).await
                || control.direct_sink_offset(&viewer).await.is_some()
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("RTC viewer cleanup timed out");

        let stall_gate = sessions.stall_first_pty_send("rtc-stalled").await;
        let stalled = connect_rtc_session(
            &sessions,
            &registry,
            session_id,
            "rtc-stalled",
            "generation",
        )
        .await;
        let stalled_viewer = viewer_id("rtc-stalled", "generation");
        assert!(
            control
                .wait_for_direct_sink(&stalled_viewer, Duration::from_secs(3))
                .await
        );
        for _ in 0..=(crate::pty::DIRECT_SINK_QUEUE_DEPTH + 2) {
            control.route_direct_for_test(b"x").await;
        }
        tokio::time::timeout(Duration::from_secs(3), async {
            while control.direct_sink_offset(&stalled_viewer).await.is_some() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("stalled RTC PTY viewer was not disconnected");
        stall_gate.notify_one();
        sessions
            .close("rtc-stalled", "generation", session_id)
            .await;
        close_test_peer(&stalled.pc).await;
        assert_eq!(sessions.resident_session_count().await, 0);
        worker.abort();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn real_worker_cleanup_guard_kills_on_unwind() {
        let _env_lock = crate::worker_backend::WORKER_TEST_ENV_LOCK.lock().await;
        let _env = WorkerTestEnv::install();
        let session_id = Uuid::new_v4();
        #[cfg(unix)]
        let argv = vec![
            "/bin/sh".to_string(),
            "-c".to_string(),
            "exec cat".to_string(),
        ];
        #[cfg(windows)]
        let argv = vec![
            std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string()),
            "/d".to_string(),
        ];
        #[cfg(unix)]
        let cwd = "/".to_string();
        #[cfg(windows)]
        let cwd = std::env::current_dir()
            .expect("current worker test directory")
            .to_string_lossy()
            .into_owned();
        #[cfg(unix)]
        let mut env = std::collections::BTreeMap::new();
        #[cfg(windows)]
        let mut env = std::env::vars().collect::<std::collections::BTreeMap<_, _>>();
        #[cfg(unix)]
        env.insert(
            "PATH".to_string(),
            std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".to_string()),
        );
        env.insert("TERM".to_string(), "xterm-256color".to_string());

        let launched = crate::worker_backend::launch(crate::pty::LaunchSpec {
            session_id,
            cwd: &cwd,
            cols: 80,
            rows: 24,
            argv: &argv,
            env: &env,
        })
        .await;
        #[cfg(windows)]
        let launched = match launched {
            Ok(launched) => launched,
            Err(error) if test_runner_job_keeps_the_worker(&error) => {
                eprintln!(
                    "skipping real worker cleanup-guard case: the test runner's job does not let a worker out"
                );
                return;
            }
            Err(error) => panic!("launch cleanup-guard worker: {error:#}"),
        };
        #[cfg(not(windows))]
        let launched = launched.expect("launch cleanup-guard worker");
        let crate::pty::Launched {
            handle, exit_rx, ..
        } = launched;
        let cleanup = WorkerCleanupGuard::new(session_id, &handle);

        let unwind = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let _cleanup = cleanup;
            drop(handle);
            panic!("exercise worker cleanup guard");
        }));
        assert!(unwind.is_err(), "cleanup guard test did not unwind");
        let reason = tokio::time::timeout(Duration::from_secs(5), exit_rx)
            .await
            .expect("cleanup guard worker exit timed out")
            .expect("cleanup guard worker exit sender dropped");
        assert!(reason.exit_code.is_some() || reason.signal.is_some());
        assert!(
            !crate::worker_backend::socket_exists(session_id),
            "cleanup guard left its worker endpoint behind"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn real_worker_rtc_launch_adopt_backpressure_catchup_and_exit() {
        let _env_lock = crate::worker_backend::WORKER_TEST_ENV_LOCK.lock().await;
        let _env = WorkerTestEnv::install();
        let session_id = Uuid::new_v4();
        #[cfg(unix)]
        let argv = vec![
            "/bin/sh".to_string(),
            "-c".to_string(),
            "printf 'rtc-worker-ready\\n'; exec cat".to_string(),
        ];
        #[cfg(windows)]
        let argv = vec![
            std::env::var("ComSpec").unwrap_or_else(|_| "cmd.exe".to_string()),
            "/d".to_string(),
            "/k".to_string(),
            "echo rtc-worker-ready".to_string(),
        ];
        #[cfg(unix)]
        let cwd = "/".to_string();
        #[cfg(windows)]
        let cwd = std::env::current_dir()
            .expect("current worker test directory")
            .to_string_lossy()
            .into_owned();
        #[cfg(unix)]
        let mut env = std::collections::BTreeMap::new();
        #[cfg(windows)]
        let mut env = std::env::vars().collect::<std::collections::BTreeMap<_, _>>();
        #[cfg(unix)]
        env.insert(
            "PATH".to_string(),
            std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".to_string()),
        );
        env.insert("TERM".to_string(), "xterm-256color".to_string());

        let launched = crate::worker_backend::launch(crate::pty::LaunchSpec {
            session_id,
            cwd: &cwd,
            cols: 80,
            rows: 24,
            argv: &argv,
            env: &env,
        })
        .await;
        #[cfg(windows)]
        let launched = match launched {
            Ok(launched) => launched,
            Err(error) if test_runner_job_keeps_the_worker(&error) => {
                eprintln!(
                    "skipping real worker RTC case: the test runner's job does not let a worker out"
                );
                return;
            }
            Err(error) => panic!("launch real worker: {error:#}"),
        };
        #[cfg(not(windows))]
        let launched = launched.expect("launch real worker");
        let crate::pty::Launched {
            handle,
            exit_rx: initial_exit_rx,
            ..
        } = launched;
        let mut worker_cleanup = WorkerCleanupGuard::new(session_id, &handle);
        let initial_control = handle.control.clone();
        let (ws_tx, mut ws_rx) = mpsc::channel(1024);
        initial_control.set_sink(ws_tx).await;
        let ws_drain = tokio::spawn(async move { while ws_rx.recv().await.is_some() {} });
        let registry = SessionRegistry::new();
        let sessions = RtcSessions::new();
        let transition = registry.lock_generation_transition(session_id).await;
        registry.insert(handle);
        drop(transition);

        let mut first =
            connect_rtc_session(&sessions, &registry, session_id, "worker-first", "launch").await;
        let history = request_history(&mut first).await;
        assert!(
            history
                .windows(b"rtc-worker-ready".len())
                .any(|window| window == b"rtc-worker-ready"),
            "launch history missing worker output"
        );
        first
            .pty
            .send(&Bytes::from_static(b"rtc-worker-input\n"))
            .await
            .expect("real worker input");
        collect_pty_until(&mut first.pty_messages, b"rtc-worker-input").await;

        let mut second =
            connect_rtc_session(&sessions, &registry, session_id, "worker-second", "launch").await;
        loop {
            let event = next_ctl_json(&mut first.ctl_messages).await;
            if event["event"] == "display_state" && event["viewers"] == 2 {
                assert_eq!(event["owner"], true);
                break;
            }
        }
        loop {
            let event = next_ctl_json(&mut second.ctl_messages).await;
            if event["event"] == "display_state" && event["viewers"] == 2 {
                assert_eq!(event["owner"], false);
                break;
            }
        }
        let take_request = Uuid::new_v4();
        second
            .ctl
            .send_text(format!(
                r#"{{"version":1,"kind":"request","request_id":"{take_request}","operation":"take_control","cols":100,"rows":30}}"#
            ))
            .await
            .expect("take control request");
        loop {
            let message = next_ctl_json(&mut second.ctl_messages).await;
            if message["request_id"] == take_request.to_string() && message["ok"] == true {
                break;
            }
        }

        sessions.close("worker-second", "launch", session_id).await;
        close_test_peer(&second.pc).await;
        sessions.close("worker-first", "launch", session_id).await;
        close_test_peer(&first.pc).await;
        assert_eq!(sessions.resident_session_count().await, 0);

        // Simulate a supervisor restart: invalidate and drain the old RTC
        // generation, drop its worker connection, then adopt the live worker.
        let old = registry.binding_for(session_id).expect("launch binding");
        let transition = registry.lock_generation_transition(session_id).await;
        let old_handle = registry
            .remove_if_generation(session_id, old.generation())
            .expect("remove launch binding");
        let _ = sessions
            .close_for_session(session_id, old.generation(), "session ended")
            .await;
        drop(transition);
        drop(old_handle);
        drop(initial_exit_rx);
        tokio::time::sleep(Duration::from_millis(200)).await;

        let Some(crate::worker_backend::Adopted::Running(adopted)) =
            crate::worker_backend::adopt(session_id)
                .await
                .expect("adopt worker")
        else {
            panic!("live worker socket");
        };
        let crate::pty::Launched {
            handle,
            exit_rx: adopted_exit_rx,
            ..
        } = adopted;
        worker_cleanup.refresh(&handle);
        let adopted_control = handle.control.clone();
        let (adopted_ws_tx, mut adopted_ws_rx) = mpsc::channel(1024);
        adopted_control.set_sink(adopted_ws_tx).await;
        let adopted_ws_drain =
            tokio::spawn(async move { while adopted_ws_rx.recv().await.is_some() {} });
        let transition = registry.lock_generation_transition(session_id).await;
        registry.insert(handle);
        drop(transition);

        let mut reconnected =
            connect_rtc_session(&sessions, &registry, session_id, "worker-adopted", "adopt").await;
        let adopted_history = request_history(&mut reconnected).await;
        assert!(
            adopted_history
                .windows(b"rtc-worker-input".len())
                .any(|window| window == b"rtc-worker-input"),
            "adopted replay lost pre-adoption output"
        );
        sessions.close("worker-adopted", "adopt", session_id).await;
        close_test_peer(&reconnected.pc).await;

        // Stall the first outbound PTY send, then drive real worker output
        // until the bounded direct queue evicts this RTC viewer. The earlier
        // RTC input assertion already covers the endpoint input path; direct
        // worker injection here makes output volume deterministic.
        let stall_gate = sessions.stall_first_pty_send("worker-stalled").await;
        let stalled =
            connect_rtc_session(&sessions, &registry, session_id, "worker-stalled", "adopt").await;
        let stalled_viewer = viewer_id("worker-stalled", "adopt");
        assert!(
            adopted_control
                .wait_for_direct_sink(&stalled_viewer, Duration::from_secs(3))
                .await
        );
        let tail_marker = format!("rtc-catchup-tail-{session_id}");
        // Wait for each one-byte TTY echo to traverse the real worker before
        // sending the next. This deterministically creates more queue entries
        // than the stalled sink can hold without a multi-megabyte flood.
        for _ in 0..(crate::pty::DIRECT_SINK_QUEUE_DEPTH + 12) {
            let expected = adopted_control.source_offset() + 1;
            assert!(registry.with_handle(session_id, |handle| {
                handle.write_stdin(b"x").expect("flood input");
            }));
            tokio::time::timeout(
                Duration::from_secs(3),
                adopted_control.wait_source_offset(expected),
            )
            .await
            .expect("worker echo did not reach the forwarder");
        }
        let expected_tail = adopted_control.source_offset() + tail_marker.len() as u64;
        assert!(registry.with_handle(session_id, |handle| {
            handle
                .write_stdin(tail_marker.as_bytes())
                .expect("tail input");
        }));
        tokio::time::timeout(
            Duration::from_secs(3),
            adopted_control.wait_source_offset(expected_tail),
        )
        .await
        .expect("worker never logged the catch-up marker");
        tokio::time::timeout(Duration::from_secs(20), async {
            while adopted_control
                .direct_sink_offset(&stalled_viewer)
                .await
                .is_some()
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("real worker stalled viewer was not evicted");
        stall_gate.notify_one();
        sessions.close("worker-stalled", "adopt", session_id).await;
        close_test_peer(&stalled.pc).await;

        let mut catchup =
            connect_rtc_session(&sessions, &registry, session_id, "worker-catchup", "adopt").await;
        let mut caught_up = false;
        for _ in 0..10 {
            let replay = request_history(&mut catchup).await;
            if replay
                .windows(tail_marker.len())
                .any(|window| window == tail_marker.as_bytes())
            {
                caught_up = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        assert!(caught_up, "replay did not catch up the evicted viewer");

        let lifecycle = registry
            .lifecycle_snapshot(session_id)
            .expect("session lifecycle");
        registry
            .shutdown_if_current(&lifecycle, spawnd::sessiond::wire::LifecycleSignal::Kill)
            .await
            .expect("KILL delivery");
        let reason = tokio::time::timeout(Duration::from_secs(15), adopted_exit_rx)
            .await
            .expect("worker exit timed out")
            .expect("worker exit sender dropped");
        assert!(reason.exit_code.is_some() || reason.signal.is_some());
        let current = registry.binding_for(session_id).expect("adopted binding");
        let transition = registry.lock_generation_transition(session_id).await;
        let exited_handle = registry
            .remove_if_generation(session_id, current.generation())
            .expect("remove exited worker");
        let _ = sessions
            .close_for_session(session_id, current.generation(), "session ended")
            .await;
        drop(transition);
        if let Some(replay_after_exit) = exited_handle.replay(1 << 20) {
            assert!(
                !matches!(replay_after_exit.await, Ok(Ok(_))),
                "replay remained available after worker exit"
            );
        }
        assert_eq!(sessions.resident_session_count().await, 0);
        close_test_peer(&catchup.pc).await;

        // A fresh signaling attempt after exit fails before any peer can be
        // inserted for the now-tombstoned generation.
        let (status_tx, mut status_rx) = mpsc::channel(4);
        sessions
            .handle_offer(
                RtcSignalBinding::new(
                    "worker-after-exit".to_string(),
                    "after-exit".to_string(),
                    session_id,
                ),
                String::new(),
                Vec::new(),
                None,
                false,
                None,
                registry.clone(),
                status_tx,
                None,
            )
            .await;
        let status_message = status_rx.recv().await.expect("post-exit status");
        let status = status_message.as_str();
        let status: serde_json::Value = serde_json::from_str(status).unwrap();
        assert_eq!(status["type"], "rtc.status");
        assert_eq!(status["status"], "failed");
        assert_eq!(status["message"], "session is not running on this daemon");
        assert_eq!(status["code"], "session_ended");
        assert_eq!(sessions.resident_session_count().await, 0);

        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        while crate::worker_backend::socket_exists(session_id) {
            assert!(tokio::time::Instant::now() < deadline);
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        worker_cleanup.disarm();
        drop(exited_handle);
        ws_drain.abort();
        adopted_ws_drain.abort();
    }

    /// Send a `history` request and return its JSON reply, whatever it says.
    #[cfg(unix)]
    async fn history_reply(client: &mut RtcTestClient) -> serde_json::Value {
        let request_id = Uuid::new_v4().to_string();
        client
            .ctl
            .send_text(format!(
                r#"{{"version":1,"kind":"request","request_id":"{request_id}","operation":"history","lines":400,"plain":false}}"#
            ))
            .await
            .expect("history request");
        loop {
            let value = next_ctl_json(&mut client.ctl_messages).await;
            if value["request_id"] == request_id.as_str() {
                return value;
            }
        }
    }

    /// A session days old on a Mac: the OS temp cleaner has deleted the
    /// oldest scrollback segment its worker still lists. Every attach used to
    /// fail at the replay barrier ("worker replay barrier failed") and the
    /// terminal never opened. It now opens with the newest history that can
    /// still be read; a tampered segment still fails closed; and with no
    /// readable history left at all it opens on the live stream. The worker
    /// is the real, unchanged `spawn-worker`.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_session_whose_old_scrollback_was_deleted_still_opens() {
        let _env_lock = crate::worker_backend::WORKER_TEST_ENV_LOCK.lock().await;
        let env = WorkerTestEnv::install();
        let session_id = Uuid::new_v4();
        let argv = ["/bin/sh", "-c", "printf 'worker-ready\\n'; exec cat"]
            .map(String::from)
            .to_vec();
        let mut vars = std::collections::BTreeMap::new();
        vars.insert(
            "PATH".to_string(),
            std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".to_string()),
        );
        vars.insert("TERM".to_string(), "xterm-256color".to_string());
        let launched = crate::worker_backend::launch(crate::pty::LaunchSpec {
            session_id,
            cwd: "/",
            cols: 80,
            rows: 24,
            argv: &argv,
            env: &vars,
        })
        .await
        .expect("launch real worker");
        let handle = launched.handle;
        let _worker_cleanup = WorkerCleanupGuard::new(session_id, &handle);
        let control = handle.control.clone();
        let (ws_tx, mut ws_rx) = mpsc::channel(1024);
        control.set_sink(ws_tx).await;
        let ws_drain = tokio::spawn(async move { while ws_rx.recv().await.is_some() {} });

        // Fill the first segment until the worker rotates to a second one.
        let scrollback = env.path().join(format!("{session_id}.scrollback"));
        let oldest = scrollback.join("seg-00000001.log");
        let newest = scrollback.join("seg-00000002.log");
        let type_and_wait = |text: String| {
            let expected = control.source_offset() + text.len() as u64;
            handle.write_stdin(text.as_bytes()).expect("worker input");
            let control = control.clone();
            async move {
                tokio::time::timeout(
                    Duration::from_secs(10),
                    control.wait_source_offset(expected),
                )
                .await
                .expect("worker echo never arrived");
            }
        };
        let mut line = 0;
        while !newest.exists() {
            assert!(line < 50_000, "the worker never rotated its scrollback");
            let mut batch = String::new();
            for _ in 0..40 {
                batch.push_str(&format!("early-{line:05} {}\n", "x".repeat(60)));
                line += 1;
            }
            type_and_wait(batch).await;
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        // Then a little more, into the second segment only.
        let mut late = String::new();
        for index in 0..40 {
            late.push_str(&format!("late-{index:02}\n"));
        }
        late.push_str("newest-marker\n");
        type_and_wait(late).await;
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        while std::fs::metadata(&newest).map(|m| m.len()).unwrap_or(0) == 0 {
            assert!(
                tokio::time::Instant::now() < deadline,
                "nothing committed after rotation"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }

        // The temp cleaner takes the full segment nobody writes any more.
        std::fs::remove_file(&oldest).expect("delete the oldest segment");
        // The worker's own words for it, which the daemon reads.
        let refusal = handle
            .replay(64 * 1024)
            .expect("replay request")
            .await
            .expect("replay response")
            .expect_err("the barrier's walk reaches the deleted segment");
        let refusal = format!("{refusal:#}");
        assert!(
            refusal.contains("seg-00000001.log: No such file or directory (os error 2)"),
            "{refusal}"
        );

        let registry = SessionRegistry::new();
        let sessions = RtcSessions::new();
        let transition = registry.lock_generation_transition(session_id).await;
        registry.insert(handle);
        drop(transition);

        // The attach that never completed.
        let mut viewer =
            connect_rtc_session(&sessions, &registry, session_id, "reaped-first", "g").await;
        let history = request_history(&mut viewer).await;
        let has = |bytes: &[u8], needle: &[u8]| bytes.windows(needle.len()).any(|w| w == needle);
        assert!(
            has(&history, b"newest-marker"),
            "the live screen is missing"
        );
        assert!(
            has(&history, b"\x1b_sp:h1\x1b\\"),
            "not the worker's own replay"
        );
        assert!(
            !has(&history, b"early-00000 "),
            "history from the deleted segment"
        );
        viewer
            .pty
            .send(&Bytes::from_static(b"typed-after-open\n"))
            .await
            .expect("input");
        collect_pty_until(&mut viewer.pty_messages, b"typed-after-open").await;

        // Tampering is still refused: flip a byte of the remaining segment's
        // first record, in place.
        {
            use std::os::unix::fs::FileExt;
            let file = std::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&newest)
                .expect("open the newest segment");
            let mut byte = [0u8; 1];
            file.read_exact_at(&mut byte, 20)
                .expect("read a ciphertext byte");
            byte[0] ^= 0xff;
            file.write_all_at(&byte, 20).expect("tamper");
        }
        let reply = history_reply(&mut viewer).await;
        assert_eq!(reply["ok"], false, "tampered history was replayed: {reply}");
        assert_eq!(reply["error"]["code"], "replay_failed", "{reply}");
        assert!(
            reply["error"]["detail"]
                .as_str()
                .is_some_and(|detail| detail.contains("failed authentication")),
            "{reply}"
        );

        // Nothing left to read: the segment the worker appends to is gone
        // too. The next output scrolls a line into history; appending it
        // finds no newest segment and disables the worker's log, before the
        // output is forwarded.
        std::fs::remove_file(&newest).expect("delete the newest segment");
        viewer
            .pty
            .send(&Bytes::from_static(b"after-the-last-segment\n"))
            .await
            .expect("input");
        collect_pty_until(&mut viewer.pty_messages, b"after-the-last-segment").await;
        let mut raw = None;
        registry.with_handle(session_id, |handle| raw = handle.replay(1));
        let refusal = raw
            .expect("replay request")
            .await
            .expect("replay response")
            .expect_err("a log with no segment replayed");
        let refused = refusal
            .downcast_ref::<crate::pty::WorkerReplayRefused>()
            .expect("the worker's own refusal");
        // The real worker's words, exactly, and read as a disabled log.
        assert_eq!(
            refused.message(),
            spawnd::sessiond::worker::REPLAY_UNAVAILABLE
        );
        assert_eq!(
            crate::pty::unreadable_history(refused.message()),
            Some(crate::pty::UnreadableHistory::LogDisabled)
        );

        let mut late_viewer =
            connect_rtc_session(&sessions, &registry, session_id, "reaped-second", "g").await;
        let reply = history_reply(&mut late_viewer).await;
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(reply["total_bytes"], 0, "{reply}");
        // The first viewer holds input; the session's output reaches both.
        assert!(registry.with_handle(session_id, |handle| {
            handle.write_stdin(b"still-a-terminal\n").expect("input");
        }));
        collect_pty_until(&mut late_viewer.pty_messages, b"still-a-terminal").await;

        sessions.close("reaped-second", "g", session_id).await;
        close_test_peer(&late_viewer.pc).await;
        sessions.close("reaped-first", "g", session_id).await;
        close_test_peer(&viewer.pc).await;
        ws_drain.abort();
    }

    /// What a terminal shows and what is typed into it never reach the
    /// support log, or what its reader returns. A real worker runs `cat`; the
    /// canary is typed, echoed, and replayed — with the diagnostics replay
    /// dump on, in the diagnostics build, writing it beside the support
    /// folder — and decoys holding it sit inside the support folder under
    /// other names. Plain, hex and base64 forms are all looked for. The
    /// support log here is the process-wide capture (support_log.rs), so
    /// every thread's events count, at the levels the support log keeps.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn the_support_log_never_holds_terminal_content() {
        let capture = crate::support_log::capture::global();
        let _env_lock = crate::worker_backend::WORKER_TEST_ENV_LOCK.lock().await;
        let _env = WorkerTestEnv::install();
        let canary = crate::support_log::capture::canary();
        for decoy in ["support.jsonl.2", "support.log", "seg-00000001.log"] {
            std::fs::write(
                capture.log.dir().join(decoy),
                format!("{{\"t\":\"2999-01-01T00:00:00.000Z\",\"msg\":\"{canary}\"}}\n"),
            )
            .expect("decoy");
        }
        #[cfg(feature = "diagnostics")]
        let dump_dir = {
            let dir = capture.instance_logs.join("replays");
            std::fs::create_dir_all(&dir).expect("replay dump dir");
            std::env::set_var("SPAWND_DIAG_REPLAY_DUMP_DIR", &dir);
            dir
        };

        let session_id = Uuid::new_v4();
        let argv = ["/bin/sh", "-c", "printf 'worker-ready\\n'; exec cat"]
            .map(String::from)
            .to_vec();
        let mut vars = std::collections::BTreeMap::new();
        vars.insert(
            "PATH".to_string(),
            std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".to_string()),
        );
        vars.insert("TERM".to_string(), "xterm-256color".to_string());
        let launched = crate::worker_backend::launch(crate::pty::LaunchSpec {
            session_id,
            cwd: "/",
            cols: 80,
            rows: 24,
            argv: &argv,
            env: &vars,
        })
        .await
        .expect("launch real worker");
        let handle = launched.handle;
        let _worker_cleanup = WorkerCleanupGuard::new(session_id, &handle);
        let control = handle.control.clone();
        let (ws_tx, mut ws_rx) = mpsc::channel(1024);
        control.set_sink(ws_tx).await;
        let ws_drain = tokio::spawn(async move { while ws_rx.recv().await.is_some() {} });
        let registry = SessionRegistry::new();
        let sessions = RtcSessions::new();
        let transition = registry.lock_generation_transition(session_id).await;
        registry.insert(handle);
        drop(transition);

        let mut viewer =
            connect_rtc_session(&sessions, &registry, session_id, "canary-viewer", "g").await;
        viewer
            .pty
            .send(&Bytes::from(format!("{canary}\n")))
            .await
            .expect("type the canary");
        collect_pty_until(&mut viewer.pty_messages, canary.as_bytes()).await;
        let history = request_history(&mut viewer).await;
        assert!(
            history
                .windows(canary.len())
                .any(|window| window == canary.as_bytes()),
            "the replay should hold what was typed"
        );
        sessions.close("canary-viewer", "g", session_id).await;
        close_test_peer(&viewer.pc).await;
        ws_drain.abort();

        #[cfg(feature = "diagnostics")]
        {
            std::env::remove_var("SPAWND_DIAG_REPLAY_DUMP_DIR");
            let dumped = std::fs::read_dir(&dump_dir)
                .expect("replay dump dir")
                .filter_map(Result::ok)
                .any(|entry| {
                    std::fs::read(entry.path()).is_ok_and(|bytes| {
                        bytes.windows(canary.len()).any(|w| w == canary.as_bytes())
                    })
                });
            assert!(dumped, "the diagnostics replay dump should hold the canary");
        }

        let contents = capture.contents();
        assert!(
            contents.contains(&session_id.to_string()),
            "the support log should have recorded this session"
        );
        crate::support_log::capture::assert_absent(&contents, &canary, "the support log");
        let bundle = tokio::task::spawn_blocking(move || capture.bundle())
            .await
            .unwrap();
        crate::support_log::capture::assert_absent(&bundle, &canary, "the bundle");
    }

    /// Only a replay with no screen leaves the pane blank, and not when the
    /// request's own size changed the PTY with nothing from the program
    /// before the replay's anchor: that repaint reaches the viewer.
    #[test]
    fn only_an_empty_replay_without_a_repaint_coming_needs_one() {
        use crate::pty::WorkerReplay;
        assert!(!replay_needs_repaint(
            &WorkerReplay::new(7, b"screen".to_vec()),
            None
        ));
        assert!(!replay_needs_repaint(
            &WorkerReplay::new(7, b"screen".to_vec()),
            Some(3)
        ));
        assert!(replay_needs_repaint(&WorkerReplay::live_only(7), None));
        // Output arrived between the resize and the anchor: it may have been
        // the repaint, which the viewer drops as lying before its anchor.
        assert!(replay_needs_repaint(&WorkerReplay::live_only(7), Some(3)));
        assert!(!replay_needs_repaint(&WorkerReplay::live_only(7), Some(7)));
    }

    /// On one attach: an empty `history` asks, the `snapshot` web sends
    /// after it does not, and a second empty `history` (the reload after a
    /// gap in the live stream) asks again. A `snapshot` on an attach with no
    /// empty replay yet asks once. A replay with a screen never asks, and an
    /// empty `history` whose own width change brings a repaint still marks
    /// the attach.
    #[test]
    fn history_always_asks_and_snapshot_only_on_an_attach_not_yet_asked() {
        use crate::pty::WorkerReplay;
        let empty = WorkerReplay::live_only(7);
        let screen = WorkerReplay::new(7, b"screen".to_vec());

        let attach = AtomicBool::new(false);
        assert!(!asks_for_repaint(
            &screen,
            None,
            RepaintAsk::Always,
            &attach
        ));
        assert!(asks_for_repaint(&empty, None, RepaintAsk::Always, &attach));
        assert!(!asks_for_repaint(
            &empty,
            None,
            RepaintAsk::UnlessAsked,
            &attach
        ));
        assert!(asks_for_repaint(&empty, None, RepaintAsk::Always, &attach));

        let attach = AtomicBool::new(false);
        assert!(!asks_for_repaint(
            &screen,
            None,
            RepaintAsk::UnlessAsked,
            &attach
        ));
        assert!(asks_for_repaint(
            &empty,
            None,
            RepaintAsk::UnlessAsked,
            &attach
        ));
        assert!(!asks_for_repaint(
            &empty,
            None,
            RepaintAsk::UnlessAsked,
            &attach
        ));

        let attach = AtomicBool::new(false);
        assert!(!asks_for_repaint(
            &empty,
            Some(7),
            RepaintAsk::Always,
            &attach
        ));
        assert!(!asks_for_repaint(
            &empty,
            None,
            RepaintAsk::UnlessAsked,
            &attach
        ));
    }

    /// What a viewer's `spawn.pty` receives within `window`, as text.
    #[cfg(unix)]
    async fn pty_text_for(messages: &mut mpsc::Receiver<Vec<u8>>, window: Duration) -> String {
        let mut text = Vec::new();
        let _ = tokio::time::timeout(window, async {
            while let Some(chunk) = messages.recv().await {
                text.extend_from_slice(&chunk);
            }
        })
        .await;
        String::from_utf8_lossy(&text).into_owned()
    }

    /// What a viewer's `spawn.pty` receives until `needle` arrives, as text;
    /// fails after thirty seconds, a bound on a stalled runner, not a step
    /// the test's order depends on.
    #[cfg(unix)]
    async fn pty_text_until(messages: &mut mpsc::Receiver<Vec<u8>>, needle: &str) -> String {
        let mut text = String::new();
        tokio::time::timeout(Duration::from_secs(30), async {
            while !text.contains(needle) {
                let chunk = messages.recv().await.expect("spawn.pty closed");
                text.push_str(&String::from_utf8_lossy(&chunk));
            }
        })
        .await
        .unwrap_or_else(|_| panic!("no {needle:?} on spawn.pty; got {text:?}"));
        text
    }

    /// A viewer handed a replay with no screen used to look at a blank pane
    /// until someone resized the window. Now the session's program is made
    /// to repaint: the PTY goes one column narrower and back, which the
    /// program sees as two `SIGWINCH` — and never for a replay that has a
    /// screen. The worker is the real, unchanged `spawn-worker`, and the
    /// program reports each size it is given. The order is fixed by the
    /// program, not by timers: the narrower size stands until the program's
    /// own report of it arrives (`hold_repaint_until_output_for_test`), and that
    /// report is printed after `stty` has read the size, so the restore's
    /// `SIGWINCH` comes after it and runs the trap again. Sharing, the budget
    /// and a viewer leaving are covered with paused time in `pty::tests`.
    #[cfg(unix)]
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn a_viewer_given_no_screen_gets_a_repaint_and_the_size_comes_back() {
        let _env_lock = crate::worker_backend::WORKER_TEST_ENV_LOCK.lock().await;
        let env = WorkerTestEnv::install();
        let session_id = Uuid::new_v4();
        let script = r#"trap 'printf "winch %s\n" "$(stty size)"' WINCH; printf 'trap-ready\n'; while :; do sleep 0.05; done"#;
        let argv = ["/bin/sh", "-c", script].map(String::from).to_vec();
        let mut vars = std::collections::BTreeMap::new();
        vars.insert(
            "PATH".to_string(),
            std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".to_string()),
        );
        vars.insert("TERM".to_string(), "xterm-256color".to_string());
        let launched = crate::worker_backend::launch(crate::pty::LaunchSpec {
            session_id,
            cwd: "/",
            cols: 80,
            rows: 24,
            argv: &argv,
            env: &vars,
        })
        .await
        .expect("launch real worker");
        let mut handle = launched.handle;
        handle.hold_repaint_until_output_for_test();
        let _worker_cleanup = WorkerCleanupGuard::new(session_id, &handle);
        let (ws_tx, mut ws_rx) = mpsc::channel(1024);
        handle.control.set_sink(ws_tx).await;
        let ws_drain = tokio::spawn(async move { while ws_rx.recv().await.is_some() {} });
        let registry = SessionRegistry::new();
        let sessions = RtcSessions::new();
        let transition = registry.lock_generation_transition(session_id).await;
        registry.insert(handle);
        drop(transition);

        // A replay with a screen: nothing to repaint.
        let mut viewer =
            connect_rtc_session(&sessions, &registry, session_id, "repaint-viewer", "g").await;
        let history = request_history(&mut viewer).await;
        assert!(String::from_utf8_lossy(&history).contains("trap-ready"));
        let quiet = pty_text_for(&mut viewer.pty_messages, Duration::from_millis(1500)).await;
        assert!(
            !quiet.contains("winch"),
            "a healthy replay was nudged: {quiet:?}"
        );

        // Nothing readable any more: the next replay has no screen.
        let scrollback = env.path().join(format!("{session_id}.scrollback"));
        for entry in std::fs::read_dir(&scrollback).expect("scrollback directory") {
            std::fs::remove_file(entry.expect("segment").path()).expect("delete segment");
        }
        let reply = history_reply(&mut viewer).await;
        assert_eq!(reply["ok"], true, "{reply}");
        assert_eq!(reply["total_bytes"], 0, "{reply}");
        let seen = pty_text_until(&mut viewer.pty_messages, "winch 24 80").await;
        let narrow = seen.find("winch 24 79").expect("never one column narrower");
        assert!(narrow < seen.find("winch 24 80").unwrap(), "{seen:?}");
        assert_eq!(seen.matches("winch").count(), 2, "{seen:?}");
        let after = pty_text_for(&mut viewer.pty_messages, Duration::from_millis(2500)).await;
        assert!(!after.contains("winch"), "nudged more than once: {after:?}");

        sessions.close("repaint-viewer", "g", session_id).await;
        close_test_peer(&viewer.pc).await;
        ws_drain.abort();
    }

    #[tokio::test]
    async fn replacement_fences_stale_peer_input_control_and_output() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (old, _old_commands) = insert_test_worker(&registry, session_id);
        let (current, mut current_commands) = insert_test_worker(&registry, session_id);
        assert_ne!(old, current);

        let (out_tx, _out_rx) = mpsc::channel(4);
        assert!(forward_bound_data_channel_input(
            old,
            false,
            b"stale input",
            &registry,
            Some(&out_tx)
        )
        .is_none());
        assert!(current_commands.try_recv().is_err());

        assert!(forward_bound_data_channel_input(
            current,
            false,
            b"current input",
            &registry,
            Some(&out_tx),
        )
        .expect("current binding")
        .expect("current input write"));
        assert!(matches!(
            current_commands.try_recv(),
            Ok(crate::pty::WorkerCmd::Input(bytes)) if bytes == b"current input"
        ));

        let request_id = Uuid::new_v4();
        let request = ControlRequest::decode(&format!(
            r#"{{"version":1,"kind":"request","request_id":"{request_id}","operation":"resize","cols":100,"rows":30}}"#
        ))
        .expect("valid resize request");
        let controls = SessionControlHub::default();
        let (sender, _receiver) = mpsc::channel(4);
        let channels = Arc::new(RequiredSessionChannels::default());
        assert!(channels.register(SessionChannel::Pty).await);
        assert!(channels.register(SessionChannel::Control).await);
        channels.mark_open(SessionChannel::Pty).await;
        channels.mark_open(SessionChannel::Control).await;
        let effect = channels.permit().await.expect("ready effect permit");
        let uploads = UploadHub::default();
        let error = execute_control_request(
            ControlRequestContext {
                session: old,
                viewer_id: "stale-viewer",
                registry: &registry,
                controls: &controls,
                sender: &sender,
                effect: &effect,
                uploads: &uploads,
                upload_capability: Uuid::new_v4(),
                repaint_asked: &AtomicBool::new(false),
            },
            request,
        )
        .await
        .expect_err("stale control must fail");
        assert_eq!(error.code, "stale_agent_generation");
        assert!(current_commands.try_recv().is_err());

        let bound_capability = Uuid::new_v4();
        let wrong_capability = Uuid::new_v4();
        let upload_request_id = Uuid::new_v4();
        let upload_request = ControlRequest::decode(&format!(
            r#"{{"version":1,"kind":"request","request_id":"{upload_request_id}","operation":"upload_start","capability":"{wrong_capability}","agent_generation":{},"name":"note.txt","mime_type":"text/plain","destination":"cwd","total_bytes":1,"chunks":1,"sha256":"{}"}}"#,
            current.generation(),
            "00".repeat(32),
        ))
        .expect("valid upload request");
        let error = execute_control_request(
            ControlRequestContext {
                session: current,
                viewer_id: "current-viewer",
                registry: &registry,
                controls: &controls,
                sender: &sender,
                effect: &effect,
                uploads: &uploads,
                upload_capability: bound_capability,
                repaint_asked: &AtomicBool::new(false),
            },
            upload_request,
        )
        .await
        .expect_err("wrong upload capability must fail before filesystem access");
        assert_eq!(error.code, "upload_capability_mismatch");
        assert_eq!(uploads.retained_counts().await, (0, 0));

        assert!(!rtc_output_allowed(&registry, old));
        assert!(rtc_output_allowed(&registry, current));
    }

    #[tokio::test]
    async fn backend_transition_rejects_offer_waiting_to_insert_old_generation() {
        let mut media_engine = MediaEngine::default();
        media_engine.register_default_codecs().unwrap();
        let api = APIBuilder::new().with_media_engine(media_engine).build();
        let offer_pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        offer_pc
            .create_data_channel(PTY_DATA_CHANNEL_LABEL, None)
            .await
            .unwrap();
        let offer = offer_pc.create_offer(None).await.unwrap();
        let mut gathered = offer_pc.gathering_complete_promise().await;
        offer_pc.set_local_description(offer).await.unwrap();
        let _ = gathered.recv().await;
        let offer_sdp = offer_pc.local_description().await.unwrap().sdp;

        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (old, _old_commands) = insert_test_worker(&registry, session_id);
        let sessions = RtcSessions::new();
        let transition = registry.lock_generation_transition(session_id).await;
        let insert_attempted = sessions.peer_insert_attempted.notified();
        let (out_tx, mut out_rx) = mpsc::channel(16);
        let offer_sessions = sessions.clone();
        let offer_registry = registry.clone();
        let offer_task = tokio::spawn(async move {
            offer_sessions
                .handle_offer(
                    RtcSignalBinding::new(
                        "racing-offer".to_string(),
                        "offer-generation".to_string(),
                        session_id,
                    ),
                    offer_sdp,
                    Vec::new(),
                    None,
                    false,
                    None,
                    offer_registry,
                    out_tx,
                    None,
                )
                .await;
        });
        tokio::time::timeout(Duration::from_secs(10), insert_attempted)
            .await
            .expect("offer did not reach guarded peer insertion");

        assert!(registry
            .remove_if_generation(session_id, old.generation())
            .is_some());
        let _ = sessions
            .close_for_session(session_id, old.generation(), "session ended")
            .await;
        let (current, _current_commands) = insert_test_worker(&registry, session_id);
        drop(transition);
        offer_task.await.unwrap();

        assert!(registry.is_current(current));
        assert!(!registry.is_current(old));
        assert_eq!(sessions.resident_session_count().await, 0);
        let status = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let message = out_rx.recv().await.expect("status channel closed");
                let json = message.as_str();
                let value: serde_json::Value = serde_json::from_str(json).unwrap();
                if value["type"] == "rtc.status" {
                    break value;
                }
            }
        })
        .await
        .expect("failed status timed out");
        assert_eq!(status["session_id"], "racing-offer");
        assert_eq!(status["binding_nonce"], "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
        assert_eq!(status["scope_type"], "session");
        assert_eq!(status["protocol"], "spawn.pty");
        assert_eq!(status["protocol_version"], 2);
        assert_eq!(status["status"], "failed");
        assert_eq!(status["message"], "RTC negotiation failed");
        assert_eq!(status["code"], "session_ended");
        assert_eq!(sessions.resident_session_count().await, 0);
        offer_pc.close().await.unwrap();
    }

    /// The offer half of the one lock order: a session-scope offer waiting
    /// on its session's transition — held for a whole restart — does not
    /// hold the admission lock while it waits. Taken the other way round,
    /// it holds admission for the length of the restart, and with an attach
    /// for the same session (transition, then admission) the two deadlock
    /// and every offer and attach on the daemon with them.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn an_offer_waiting_on_a_session_transition_does_not_hold_admission() {
        let mut media_engine = MediaEngine::default();
        media_engine.register_default_codecs().unwrap();
        let api = APIBuilder::new().with_media_engine(media_engine).build();
        let offer_pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        offer_pc
            .create_data_channel(PTY_DATA_CHANNEL_LABEL, None)
            .await
            .unwrap();
        let offer = offer_pc.create_offer(None).await.unwrap();
        let mut gathered = offer_pc.gathering_complete_promise().await;
        offer_pc.set_local_description(offer).await.unwrap();
        let _ = gathered.recv().await;
        let offer_sdp = offer_pc.local_description().await.unwrap().sdp;

        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (_binding, _commands) = insert_test_worker(&registry, session_id);
        let sessions = RtcSessions::new();
        let transition = registry.lock_generation_transition(session_id).await;
        let (out_tx, _out_rx) = mpsc::channel(16);
        let offer_sessions = sessions.clone();
        let offer_registry = registry.clone();
        let offer_task = tokio::spawn(async move {
            offer_sessions
                .handle_offer(
                    RtcSignalBinding::new(
                        "waiting-offer".to_string(),
                        "offer-generation".to_string(),
                        session_id,
                    ),
                    offer_sdp,
                    Vec::new(),
                    None,
                    false,
                    None,
                    offer_registry,
                    out_tx,
                    None,
                )
                .await;
        });
        // Whatever the offer holds while it waits on the transition, it
        // holds once the lock has a second holder: its own wait.
        let parked = tokio::time::timeout(Duration::from_secs(10), async {
            while registry.generation_transition_holders(session_id) < 2 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await;
        let admission_free = sessions.admission.try_lock().is_ok();
        drop(transition);
        tokio::time::timeout(Duration::from_secs(10), offer_task)
            .await
            .expect("the offer finished once the transition was free")
            .unwrap();
        sessions.close_all().await;
        offer_pc.close().await.unwrap();
        assert!(
            parked.is_ok(),
            "the offer never reached its session's transition"
        );
        assert!(
            admission_free,
            "an offer waiting on a session's transition holds the admission lock"
        );
    }

    #[tokio::test]
    async fn backend_transition_closes_real_offer_inserted_before_replacement() {
        let mut media_engine = MediaEngine::default();
        media_engine.register_default_codecs().unwrap();
        let api = APIBuilder::new().with_media_engine(media_engine).build();
        let offer_pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        offer_pc
            .create_data_channel(PTY_DATA_CHANNEL_LABEL, None)
            .await
            .unwrap();
        let offer = offer_pc.create_offer(None).await.unwrap();
        let mut gathered = offer_pc.gathering_complete_promise().await;
        offer_pc.set_local_description(offer).await.unwrap();
        let _ = gathered.recv().await;
        let offer_sdp = offer_pc.local_description().await.unwrap().sdp;

        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (old, _old_commands) = insert_test_worker(&registry, session_id);
        let sessions = RtcSessions::new();
        let (out_tx, _out_rx) = mpsc::channel(16);
        sessions
            .handle_offer(
                RtcSignalBinding::new(
                    "inserted-offer".to_string(),
                    "offer-generation".to_string(),
                    session_id,
                ),
                offer_sdp,
                Vec::new(),
                None,
                false,
                None,
                registry.clone(),
                out_tx,
                None,
            )
            .await;
        assert_eq!(sessions.resident_session_count().await, 1);

        let transition = registry.lock_generation_transition(session_id).await;
        assert!(registry
            .remove_if_generation(session_id, old.generation())
            .is_some());
        let _ = sessions
            .close_for_session(session_id, old.generation(), "session ended")
            .await;
        let (current, _current_commands) = insert_test_worker(&registry, session_id);
        drop(transition);

        assert!(registry.is_current(current));
        assert_eq!(sessions.resident_session_count().await, 0);
        offer_pc.close().await.unwrap();
    }

    #[tokio::test]
    async fn close_for_session_drains_only_the_matching_backend_generation() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (old, _old_commands) = insert_test_worker(&registry, session_id);
        let old_control = registry.control_for_binding(old).unwrap();
        let (current, _current_commands) = insert_test_worker(&registry, session_id);
        let current_control = registry.control_for_binding(current).unwrap();
        let api = APIBuilder::new().build();
        let old_pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let current_pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let old_active = Arc::new(AtomicBool::new(true));
        let current_active = Arc::new(AtomicBool::new(true));
        let old_fence = Arc::new(tokio::sync::RwLock::new(()));
        let current_fence = Arc::new(tokio::sync::RwLock::new(()));
        let old_channels = Arc::new(RequiredSessionChannels::default());
        let current_channels = Arc::new(RequiredSessionChannels::default());
        let sessions = RtcSessions::new();
        let old_viewer = viewer_id("old-session", "old-signal");
        let current_viewer = viewer_id("current-session", "current-signal");
        let old_direct = old_control.add_direct_sink(old_viewer.clone()).await;
        let current_direct = current_control
            .add_direct_sink(current_viewer.clone())
            .await;
        sessions.peers.lock().await.extend([
            (
                "old-session".to_string(),
                RtcPeer {
                    pair_channels: None,
                    pc: old_pc,
                    session: old,
                    generation: "old-signal".to_string(),
                    active: Arc::clone(&old_active),
                    control: old_control,
                    channels: old_channels,
                    close: Arc::new(PeerCloseCoordinator::default()),
                    offer_key: None,
                    remote_ufrags: Arc::new(Mutex::new(HashSet::new())),
                    restart_lock: Arc::new(Mutex::new(())),
                    admission: sessions.peer_admission.try_acquire().unwrap(),
                    fence: Arc::clone(&old_fence),
                    life: Default::default(),
                },
            ),
            (
                "current-session".to_string(),
                RtcPeer {
                    pair_channels: None,
                    pc: current_pc,
                    session: current,
                    generation: "current-signal".to_string(),
                    active: Arc::clone(&current_active),
                    control: current_control,
                    channels: current_channels,
                    close: Arc::new(PeerCloseCoordinator::default()),
                    offer_key: None,
                    remote_ufrags: Arc::new(Mutex::new(HashSet::new())),
                    restart_lock: Arc::new(Mutex::new(())),
                    admission: sessions.peer_admission.try_acquire().unwrap(),
                    fence: current_fence,
                    life: Default::default(),
                },
            ),
        ]);
        let (old_display, _old_display_rx) = tokio::sync::watch::channel(None);
        let (current_display, _current_display_rx) = tokio::sync::watch::channel(None);
        sessions
            .controls
            .register(session_id, old_viewer.clone(), old_display)
            .await;
        sessions
            .controls
            .register(session_id, current_viewer.clone(), current_display)
            .await;

        let in_flight = old_fence.read().await;
        let closing_sessions = sessions.clone();
        let close = tokio::spawn(async move {
            let _ = closing_sessions
                .close_for_session(session_id, old.generation(), "session ended")
                .await;
        });
        tokio::task::yield_now().await;
        assert!(!close.is_finished(), "close returned before callback drain");
        drop(in_flight);
        close.await.unwrap();

        let peers = sessions.peers.lock().await;
        assert!(!peers.contains_key("old-session"));
        assert!(peers.contains_key("current-session"));
        drop(peers);
        assert!(!old_active.load(Ordering::Acquire));
        assert!(current_active.load(Ordering::Acquire));
        assert!(*old_direct.disconnected.borrow());
        assert!(!*current_direct.disconnected.borrow());
        assert!(
            !sessions
                .controls
                .contains_viewer(session_id, &old_viewer)
                .await
        );
        assert!(
            sessions
                .controls
                .contains_viewer(session_id, &current_viewer)
                .await
        );
        sessions.close_all().await;
    }

    /// A session peer standing in for one that arrived while a close was
    /// waiting: never connected, never closed by anything but the test.
    async fn resident_test_peer(
        sessions: &RtcSessions,
        session: SessionBinding,
        control: crate::pty::ForwarderControl,
    ) -> RtcPeer {
        RtcPeer {
            pair_channels: None,
            pc: Arc::new(
                APIBuilder::new()
                    .build()
                    .new_peer_connection(RTCConfiguration::default())
                    .await
                    .unwrap(),
            ),
            session,
            generation: "arrived".to_string(),
            active: Arc::new(AtomicBool::new(true)),
            control,
            channels: Arc::new(RequiredSessionChannels::default()),
            close: Arc::new(PeerCloseCoordinator::default()),
            offer_key: None,
            remote_ufrags: Arc::new(Mutex::new(HashSet::new())),
            restart_lock: Arc::new(Mutex::new(())),
            admission: sessions.peer_admission.try_acquire().unwrap(),
            fence: Arc::new(tokio::sync::RwLock::new(())),
            life: Default::default(),
        }
    }

    /// `close_for_session` decides whether the session's control state goes
    /// once before it waits for the session's control transaction and again
    /// once it holds it, and holds the peer map at neither wait. A peer of
    /// the session that arrives in between keeps the state its viewers
    /// register into — a new generation either prevents the cleanup or
    /// registers after it, as when the map was held across the wait.
    #[tokio::test]
    async fn a_peer_that_arrives_while_a_close_waits_keeps_the_session_state() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, _commands) = insert_test_worker(&registry, session_id);
        let control = registry.control_for_binding(session).unwrap();
        let sessions = RtcSessions::new();
        let viewer = format!("pair/{}/view", "ab".repeat(32));
        let (display, _display_rx) = tokio::sync::watch::channel(None);
        sessions
            .controls
            .register(session_id, viewer.clone(), display)
            .await;
        // A viewer request in flight on a worker that stopped answering.
        let stuck = sessions
            .controls
            .lock_transaction(session_id, "request history viewer=stuck")
            .await;

        let closing = tokio::spawn({
            let sessions = sessions.clone();
            async move {
                sessions
                    .close_for_session(session_id, session.generation(), "session ended")
                    .await
            }
        });
        tokio::time::timeout(
            Duration::from_secs(10),
            sessions
                .controls
                .until_waiting(session_id, "remove_session"),
        )
        .await
        .expect("the close found no peer and is waiting for the transaction");
        // Not held while the close waits: a peer can be admitted.
        let arrived = resident_test_peer(&sessions, session, control).await;
        tokio::time::timeout(Duration::from_secs(1), sessions.peers.lock())
            .await
            .expect("a close waiting for a session's transaction holds the peer map")
            .insert("arrived".to_string(), arrived);

        drop(stuck);
        let announcements = tokio::time::timeout(Duration::from_secs(10), closing)
            .await
            .expect("the close finishes once the transaction is free")
            .unwrap();
        assert_eq!(announcements.len(), 0);
        assert!(
            sessions.controls.contains_viewer(session_id, &viewer).await,
            "the session's control state went from under a peer that arrived while the close waited"
        );
        let arrived = sessions.peers.lock().await.remove("arrived").unwrap();
        let _ = arrived.pc.close().await;
    }

    /// The viewer side of a stalled worker: a `history` request on a worker
    /// that never finishes its replay — `worker_reply`: it took the request
    /// and never answered; `live_stream`: it answered, and its output never
    /// reached the answer's watermark. The request holds the session's
    /// control transaction while it waits, which is what a restart's
    /// removal of the session queues behind; it gives up at
    /// `WORKER_REPLAY_DEADLINE`, the transaction free at that moment, and
    /// the viewer is told `request_timeout`: what it was always told at this
    /// bound (web opens the pane on the live stream from there).
    async fn stalled_replay_request(worker_answers: bool) {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, mut commands) = insert_test_worker(&registry, session_id);
        let control = registry.control_for_binding(session).unwrap();
        let worker_control = control.clone();
        let worker = tokio::spawn(async move {
            let mut unanswered = Vec::new();
            while let Some(command) = commands.recv().await {
                if let crate::pty::WorkerCmd::Replay { resp, .. } = command {
                    if worker_answers {
                        let ahead = worker_control.source_offset() + 1;
                        let _ = resp.send(Ok(crate::pty::WorkerReplay::new(ahead, Vec::new())));
                    } else {
                        unanswered.push(resp);
                    }
                }
            }
        });
        let viewer_id = "stalled-viewer";
        let _direct = control.add_direct_sink(viewer_id.to_string()).await;
        let controls = SessionControlHub::default();
        let (sender, mut outbound) = mpsc::channel(session_ctl::OUTBOUND_QUEUE_DEPTH);
        let channels = Arc::new(RequiredSessionChannels::default());
        assert!(channels.register(SessionChannel::Pty).await);
        assert!(channels.register(SessionChannel::Control).await);
        channels.mark_open(SessionChannel::Pty).await;
        channels.mark_open(SessionChannel::Control).await;
        let effect = channels.permit().await.expect("ready effect permit");
        let uploads = UploadHub::default();
        let repaint_asked = AtomicBool::new(false);
        let request_id = Uuid::new_v4();
        let request = ControlRequest::decode(&format!(
            r#"{{"version":1,"kind":"request","request_id":"{request_id}","operation":"history","lines":400,"plain":false}}"#
        ))
        .unwrap();

        let started = tokio::time::Instant::now();
        let request = handle_control_request(
            ControlRequestContext {
                session,
                viewer_id,
                registry: &registry,
                controls: &controls,
                sender: &sender,
                effect: &effect,
                uploads: &uploads,
                upload_capability: Uuid::new_v4(),
                repaint_asked: &repaint_asked,
            },
            request,
        );
        tokio::pin!(request);
        tokio::select! {
            () = &mut request => panic!("the replay finished without the worker"),
            () = tokio::time::sleep(WORKER_REPLAY_DEADLINE - Duration::from_millis(1)) => {}
        }
        assert_eq!(
            controls.current_holder(session_id).as_deref(),
            Some("request history viewer=stalled-viewer"),
            "the waiting request holds the session's transaction"
        );
        request.await;
        let waited = started.elapsed();
        assert!(
            waited >= WORKER_REPLAY_DEADLINE
                && waited < WORKER_REPLAY_DEADLINE + Duration::from_secs(1),
            "the request gave up after {waited:?}"
        );
        assert_eq!(controls.current_holder(session_id), None);
        tokio::time::timeout(
            Duration::from_millis(1),
            controls.remove_session(session_id),
        )
        .await
        .expect("the session's removal waits for nothing once the request gave up");

        let reply = outbound.try_recv().expect("the viewer was answered");
        let ControlOutbound::Text(text) = &reply else {
            panic!("the answer is a text response");
        };
        let reply: Value = serde_json::from_str(text).unwrap();
        assert_eq!(reply["ok"], false);
        assert_eq!(reply["request_id"], request_id.to_string());
        assert_eq!(reply["error"]["code"], "request_timeout");
        assert!(outbound.try_recv().is_err(), "one answer, nothing after it");
        worker.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn a_replay_the_worker_never_answers_gives_up_at_its_deadline() {
        stalled_replay_request(false).await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_replay_the_live_stream_never_reaches_gives_up_at_its_deadline() {
        stalled_replay_request(true).await;
    }

    /// One warning per worker connection per interval, however many
    /// viewers' waits on it run out, and the next one counts the rest.
    #[tokio::test(start_paused = true)]
    async fn a_stalled_worker_is_reported_once_per_interval() {
        let control = crate::pty::ForwarderControl::new();
        assert_eq!(control.worker_stall_report(), Some(0));
        assert_eq!(control.worker_stall_report(), None);
        tokio::time::advance(crate::pty::WORKER_STALL_REPORT_EVERY - Duration::from_millis(1))
            .await;
        assert_eq!(control.worker_stall_report(), None);
        tokio::time::advance(Duration::from_millis(1)).await;
        assert_eq!(control.worker_stall_report(), Some(2));
        assert_eq!(
            crate::pty::ForwarderControl::new().worker_stall_report(),
            Some(0),
            "another worker connection reports its own"
        );
    }

    #[test]
    fn rtc_binary_input_writes_and_emits_one_throttled_content_free_signal() {
        let session_id = Uuid::new_v4();
        let control = crate::pty::ForwarderControl::new();
        let (out_tx, mut out_rx) = mpsc::channel(4);
        let writes = std::sync::Mutex::new(Vec::<Vec<u8>>::new());

        for data in [b"first secret".as_slice(), b"second secret".as_slice()] {
            assert!(forward_data_channel_input(
                session_id,
                false,
                data,
                &control,
                Some(&out_tx),
                |bytes| {
                    writes.lock().unwrap().push(bytes.to_vec());
                    Ok(())
                },
            )
            .unwrap());
        }

        assert_eq!(
            *writes.lock().unwrap(),
            vec![b"first secret".to_vec(), b"second secret".to_vec()]
        );
        let activity_message = out_rx.try_recv().unwrap();
        let json = activity_message.as_str();
        assert_eq!(
            json,
            &format!(r#"{{"type":"session.input_activity","session_id":"{session_id}"}}"#)
        );
        assert!(!json.contains("secret"));
        assert!(out_rx.try_recv().is_err());
    }

    #[test]
    fn rtc_text_empty_and_failed_input_do_not_emit_activity() {
        let session_id = Uuid::new_v4();
        let control = crate::pty::ForwarderControl::new();
        let (out_tx, mut out_rx) = mpsc::channel(4);
        let write_calls = std::sync::atomic::AtomicUsize::new(0);

        assert!(!forward_data_channel_input(
            session_id,
            true,
            b"text",
            &control,
            Some(&out_tx),
            |_| {
                write_calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Ok(())
            },
        )
        .unwrap());
        assert!(!forward_data_channel_input(
            session_id,
            false,
            b"",
            &control,
            Some(&out_tx),
            |_| {
                write_calls.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                Ok(())
            },
        )
        .unwrap());
        assert!(forward_data_channel_input(
            session_id,
            false,
            b"failed secret",
            &control,
            Some(&out_tx),
            |_| anyhow::bail!("write failed"),
        )
        .is_err());

        assert_eq!(write_calls.load(std::sync::atomic::Ordering::Relaxed), 0);
        assert!(out_rx.try_recv().is_err());
    }

    #[test]
    fn oversized_rtc_input_is_rejected_before_copy_and_does_not_suppress_output() {
        let session_id = Uuid::new_v4();
        let control = crate::pty::ForwarderControl::new();
        let (cmd_tx, _cmd_rx) = mpsc::channel(crate::pty::WORKER_COMMAND_QUEUE_DEPTH);
        let (outbox_tx, _outbox_rx) = mpsc::channel(crate::pty::WORKER_OUTPUT_QUEUE_DEPTH);
        let handle = crate::pty::SessionHandle::new_worker(crate::pty::WorkerHandleParts {
            session_id,
            cwd: "/".into(),
            cmd_tx,
            lifecycle: crate::pty::SessionLifecycle::new(
                std::path::PathBuf::from("/nonexistent/spawn-test-lifecycle.sock"),
                Uuid::new_v4(),
            ),
            alive: Arc::new(AtomicBool::new(true)),
            cols: 80,
            rows: 24,
            outbox_tx,
            control: control.clone(),
        });
        let (activity_tx, mut activity_rx) = mpsc::channel(2);
        let oversized = vec![b'x'; crate::pty::MAX_WORKER_INPUT_BYTES + 1];

        assert!(forward_data_channel_input(
            session_id,
            false,
            &oversized,
            &control,
            Some(&activity_tx),
            |bytes| handle.write_stdin(bytes),
        )
        .is_err());
        assert_eq!(handle.input_copy_count(), 0);
        assert!(activity_rx.try_recv().is_err());
        assert!(
            crate::pty::OutputChunk::classify(b"genuine output".to_vec(), &control).is_activity()
        );
    }

    #[test]
    fn server_session_binding_requires_nonce_and_safe_owner_generation() {
        let session_id = Uuid::new_v4();
        let nonce = "a".repeat(32);
        let first =
            RtcSignalBinding::from_server("session".to_string(), nonce.clone(), 1, session_id)
                .unwrap();
        let second =
            RtcSignalBinding::from_server("session".to_string(), nonce.clone(), 2, session_id)
                .unwrap();
        assert_eq!(first.binding_nonce, nonce);
        assert_ne!(first.generation, second.generation);
        assert!(RtcSignalBinding::from_server(
            "session".to_string(),
            "not-a-nonce".to_string(),
            1,
            session_id,
        )
        .is_none());
        assert!(RtcSignalBinding::from_server(
            "session".to_string(),
            "b".repeat(32),
            0,
            session_id,
        )
        .is_none());
        assert!(RtcSignalBinding::from_server(
            "session".to_string(),
            "b".repeat(32),
            MAX_SAFE_SIGNAL_GENERATION + 1,
            session_id,
        )
        .is_none());
    }

    #[test]
    fn host_binding_requires_exact_identity_protocol_and_nonce() {
        let host_id = Uuid::new_v4();
        let valid = HostRtcSignal {
            signal_id: "host-session".to_string(),
            binding_nonce: Some("c".repeat(32)),
            binding_generation: Some(9),
            scope_type: Some("host".to_string()),
            scope_id: Some(host_id),
            protocol: Some(HOST_CONTROL_LABEL.to_string()),
            protocol_version: Some(RTC_PROTOCOL_VERSION),
        };
        assert_eq!(valid.binding().unwrap().host_id, host_id);
        assert_eq!(valid.binding().unwrap().binding_generation, 9);

        let mut legacy = valid.clone();
        legacy.binding_generation = None;
        assert_eq!(legacy.binding().unwrap().binding_generation, 0);

        let mut invalid_generation = valid.clone();
        invalid_generation.binding_generation = Some(MAX_SAFE_SIGNAL_GENERATION + 1);
        assert!(invalid_generation.binding().is_none());

        let mut invalid = valid.clone();
        invalid.scope_type = Some("session".to_string());
        assert!(invalid.binding().is_none());
        let mut invalid = valid.clone();
        invalid.protocol = Some(CONTROL_DATA_CHANNEL_LABEL.to_string());
        assert!(invalid.binding().is_none());
        let mut invalid = valid;
        invalid.binding_nonce = Some("C".repeat(32));
        assert!(invalid.binding().is_none());
    }

    #[test]
    fn host_control_is_versioned_bounded_and_request_bound() {
        let request =
            br#"{"version":1,"type":"request","request_id":"request-1","operation":"ping"}"#;
        let HostControlAction::Reply(response) = host_control_response(request, true) else {
            panic!("expected ping response")
        };
        let response: Value = serde_json::from_str(&response).unwrap();
        assert_eq!(response["request_id"], "request-1");
        assert_eq!(response["result"]["pong"], true);

        assert!(matches!(
            host_control_response(request, false),
            HostControlAction::Close
        ));
        assert!(matches!(
            host_control_response(
                br#"{"version":2,"type":"request","request_id":"r","operation":"ping"}"#,
                true,
            ),
            HostControlAction::Close
        ));
        assert!(matches!(
            host_control_response(&vec![b'x'; HOST_CONTROL_MAX_FRAME_BYTES + 1], true),
            HostControlAction::Close
        ));
        let long_id = "x".repeat(HOST_CONTROL_MAX_REQUEST_ID_BYTES + 1);
        let frame = json!({
            "version": RTC_PROTOCOL_VERSION,
            "type": "request",
            "request_id": long_id,
            "operation": "ping"
        })
        .to_string();
        assert!(matches!(
            host_control_response(frame.as_bytes(), true),
            HostControlAction::Close
        ));
    }

    #[test]
    fn host_ice_transport_policy_fails_closed() {
        assert_eq!(
            parse_ice_transport_policy(Some("relay")).unwrap(),
            RTCIceTransportPolicy::Relay
        );
        assert_eq!(
            parse_ice_transport_policy(Some("all")).unwrap(),
            RTCIceTransportPolicy::All
        );
        assert!(parse_ice_transport_policy(Some("unknown")).is_err());
    }

    #[test]
    fn network_policy_drops_link_local_and_virtual_noise_but_keeps_vpns() {
        for interface in [
            "docker0", "br-123", "veth4", "awdl0", "llw0", "anpi1", "bridge0", "vmnet8", "virbr0",
            "ztabc", "lo",
        ] {
            assert!(!interface_is_allowed(interface), "{interface}");
        }
        for interface in ["en0", "eth0", "utun4", "wg0", "tailscale0"] {
            assert!(interface_is_allowed(interface), "{interface}");
        }

        assert!(!ip_is_allowed("169.254.10.20".parse().unwrap()));
        assert!(ip_is_allowed("169.255.10.20".parse().unwrap()));
        assert!(!ip_is_allowed("fe80::1".parse().unwrap()));
        assert!(!ip_is_allowed("febf::1".parse().unwrap()));
        assert!(ip_is_allowed("fec0::1".parse().unwrap()));

        let config = |urls: &[&str]| RtcIceServerConfig {
            urls: urls.iter().map(|url| (*url).to_string()).collect(),
            username: None,
            credential: None,
        };
        assert!(has_udp_turn(&[config(&[
            "turn:relay.test:3478?transport=udp"
        ])]));
        assert!(has_udp_turn(&[config(&["turn:relay.test:3478"])]));
        assert!(!has_udp_turn(&[config(&[
            "turn:relay.test:3478?transport=tcp"
        ])]));
        assert!(!has_udp_turn(&[config(&["turns:relay.test:5349"])]));
    }

    #[test]
    fn ice_restart_ufrag_parser_rejects_replays_and_accepts_new_generations() {
        let initial = ice_ufrag("v=0\r\na=ice-ufrag:first\r\n").unwrap();
        assert_eq!(initial, "first");
        assert!(ice_ufrag("v=0\r\n").is_none());

        let seen = HashSet::from([initial]);
        assert!(!restart_ufrag_is_fresh(&seen, "first"));
        assert!(restart_ufrag_is_fresh(&seen, "second"));

        let key = Some([7; 32]);
        assert!(restart_offer_is_acceptable(
            true, true, true, key, key, true
        ));
        for rejected in [
            restart_offer_is_acceptable(false, true, true, key, key, true),
            restart_offer_is_acceptable(true, false, true, key, key, true),
            restart_offer_is_acceptable(true, true, false, key, key, true),
            restart_offer_is_acceptable(true, true, true, key, None, true),
            restart_offer_is_acceptable(true, true, true, key, Some([8; 32]), true),
            restart_offer_is_acceptable(true, true, true, key, key, false),
        ] {
            assert!(!rejected);
        }
    }

    #[tokio::test]
    async fn pacing_loop_waits_for_a_fake_channel_to_drain_and_stops_if_closed() {
        use std::collections::VecDeque;
        use std::sync::atomic::AtomicUsize;
        use std::sync::Mutex as StdMutex;

        let amounts = Arc::new(StdMutex::new(VecDeque::from([
            DATA_CHANNEL_BUFFER_HIGH + 1,
            DATA_CHANNEL_BUFFER_HIGH,
            DATA_CHANNEL_BUFFER_HIGH - 1,
        ])));
        let waits = Arc::new(AtomicUsize::new(0));
        let drained = wait_for_pacing_capacity(
            || true,
            {
                let amounts = Arc::clone(&amounts);
                move || std::future::ready(amounts.lock().unwrap().pop_front().unwrap_or_default())
            },
            {
                let waits = Arc::clone(&waits);
                move || {
                    waits.fetch_add(1, Ordering::Relaxed);
                    std::future::ready(())
                }
            },
        )
        .await;
        assert!(drained);
        assert_eq!(waits.load(Ordering::Relaxed), 2);

        assert!(
            !wait_for_pacing_capacity(
                || false,
                || std::future::ready(0),
                || std::future::ready(())
            )
            .await
        );
    }

    #[tokio::test]
    async fn daemon_host_identity_binds_without_a_session_and_cannot_be_rebound() {
        let sessions = RtcSessions::new();
        let host_id = Uuid::new_v4();
        assert!(sessions.bind_registered_host_id(host_id).await);
        assert!(sessions.bind_registered_host_id(host_id).await);
        assert!(!sessions.bind_registered_host_id(Uuid::new_v4()).await);
        assert!(sessions.peers.lock().await.is_empty());
        assert!(sessions.host_peers.lock().await.is_empty());
    }

    /// A protocol 1 host channel is admitted on the server's binding alone,
    /// with no authenticated device behind it: device-intent families are
    /// neither advertised nor answered there, whatever a client sends.
    #[tokio::test]
    async fn a_legacy_host_channel_refuses_device_intent_operations() {
        let root = tempfile::tempdir().unwrap();
        let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
        let binding = HostRtcBinding {
            host_id: Uuid::new_v4(),
            binding_nonce: "c".repeat(32),
            binding_generation: 1,
            protocol: HOST_CONTROL_LABEL.to_owned(),
            protocol_version: RTC_PROTOCOL_VERSION,
        };
        let (browser_pc, daemon_pc, channel, mut messages, _out_rx) =
            start_paired_host_endpoint(files, binding, "legacy-device-intent").await;
        let (_, hello) = receive_host_control(&mut messages).await;
        assert_eq!(hello["type"], "hello");
        let capabilities = hello["capabilities"].as_array().unwrap();
        assert!(capabilities.iter().any(|name| name == "fs.home"));
        assert!(!capabilities
            .iter()
            .any(|name| name.as_str().is_some_and(|name| name.starts_with("conv."))));
        for (index, operation) in [
            "conv.inspect",
            "conv.export",
            "session.launch.set",
            "agent.accounts.list",
            "screen.view",
            "box.list",
        ]
        .into_iter()
        .enumerate()
        {
            let response = request_host_control(
                &channel,
                &mut messages,
                &format!("legacy-intent-{index}"),
                operation,
                json!({"session_id": Uuid::new_v4().to_string()}),
            )
            .await;
            assert_eq!(response["ok"], false, "{operation}");
            assert_eq!(response["error"]["code"], "pair_required", "{operation}");
        }
        // Everything it served before, it still serves.
        let home =
            request_host_control(&channel, &mut messages, "legacy-home", "fs.home", json!({}))
                .await;
        assert_eq!(home["ok"], true);
        browser_pc.close().await.unwrap();
        close_test_peer(&daemon_pc).await;
    }

    #[tokio::test]
    async fn two_real_host_channels_keep_source_and_destination_capabilities_isolated() {
        let source_root = tempfile::tempdir().unwrap();
        let destination_root = tempfile::tempdir().unwrap();
        let source_bytes = (0..(STREAM_CHUNK_BYTES * 3 + 17))
            .map(|index| (index % 239) as u8)
            .collect::<Vec<_>>();
        tokio::fs::write(source_root.path().join("source.bin"), &source_bytes)
            .await
            .unwrap();
        let source_files = Arc::new(
            HostFileService::rooted_at(source_root.path())
                .await
                .unwrap(),
        );
        let destination_files = Arc::new(
            HostFileService::rooted_at(destination_root.path())
                .await
                .unwrap(),
        );
        let source_host_id = Uuid::new_v4();
        let destination_host_id = Uuid::new_v4();
        let source_binding = HostRtcBinding {
            host_id: source_host_id,
            binding_nonce: "a".repeat(32),
            binding_generation: 1,
            protocol: HOST_CONTROL_LABEL.to_string(),
            protocol_version: RTC_PROTOCOL_VERSION,
        };
        let destination_binding = HostRtcBinding {
            host_id: destination_host_id,
            binding_nonce: "b".repeat(32),
            binding_generation: 1,
            protocol: HOST_CONTROL_LABEL.to_string(),
            protocol_version: RTC_PROTOCOL_VERSION,
        };
        assert_ne!(source_binding.host_id, destination_binding.host_id);
        assert_ne!(
            source_binding.binding_nonce,
            destination_binding.binding_nonce
        );

        let (source_browser, source_daemon, source_channel, mut source_messages) =
            paired_host_endpoint(
                Arc::clone(&source_files),
                source_binding,
                "source-generation-1",
            )
            .await;
        let (
            destination_browser,
            destination_daemon,
            destination_channel,
            mut destination_messages,
        ) = paired_host_endpoint(
            Arc::clone(&destination_files),
            destination_binding,
            "destination-generation-7",
        )
        .await;
        assert!(!Arc::ptr_eq(&source_channel, &destination_channel));

        let source = request_host_control(
            &source_channel,
            &mut source_messages,
            "two-host-read",
            "fs.read",
            json!({"path": "source.bin"}),
        )
        .await;
        let source_stream_id = source["result"]["stream_id"].as_str().unwrap();
        let source_hash = source["result"]["sha256"].as_str().unwrap().to_string();
        let mut transferred = Vec::new();
        loop {
            let (_, message) = receive_host_control(&mut source_messages).await;
            if message["type"] == "stream.end" {
                break;
            }
            assert_eq!(message["stream_id"], source_stream_id);
            transferred.extend(
                STANDARD
                    .decode(message[DIRECT_ENDPOINT_BYTES_FIELD].as_str().unwrap())
                    .unwrap(),
            );
            source_channel
                .send_text(
                    json!({
                        "version": RTC_PROTOCOL_VERSION,
                        "type": "stream.ack",
                        "stream_id": source_stream_id,
                        "sequence": message["sequence"].as_u64().unwrap() + 1,
                    })
                    .to_string(),
                )
                .await
                .unwrap();
        }
        assert_eq!(transferred, source_bytes);
        assert!(!source_root.path().join("destination.bin").exists());

        let destination = request_host_control(
            &destination_channel,
            &mut destination_messages,
            "two-host-write",
            "fs.write.begin",
            json!({
                "dir": "~",
                "name": "destination.bin",
                "length": transferred.len(),
                "sha256": source_hash,
                "overwrite": false,
            }),
        )
        .await;
        let destination_stream_id = destination["result"]["stream_id"].as_str().unwrap();
        for (sequence, chunk) in transferred.chunks(STREAM_CHUNK_BYTES).enumerate() {
            destination_channel
                .send_text(
                    json!({
                        "version": RTC_PROTOCOL_VERSION,
                        "type": "stream.chunk",
                        "stream_id": destination_stream_id,
                        "sequence": sequence,
                        (DIRECT_ENDPOINT_BYTES_FIELD): STANDARD.encode(chunk),
                    })
                    .to_string(),
                )
                .await
                .unwrap();
        }
        destination_channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "stream.end",
                    "stream_id": destination_stream_id,
                    "length": transferred.len(),
                    "sha256": source_hash,
                })
                .to_string(),
            )
            .await
            .unwrap();
        let (_, committed) = receive_host_control(&mut destination_messages).await;
        assert_eq!(committed["type"], "stream.committed");
        assert_eq!(
            tokio::fs::read(destination_root.path().join("destination.bin"))
                .await
                .unwrap(),
            source_bytes
        );
        assert!(source_root.path().join("source.bin").exists());

        destination_channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "stream.ack",
                    "stream_id": source_stream_id,
                    "sequence": 1,
                })
                .to_string(),
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), async {
            while destination_channel.ready_state()
                != webrtc::data_channel::data_channel_state::RTCDataChannelState::Closed
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("a source-host stream id must be rejected on the destination channel");
        assert_eq!(
            source_channel.ready_state(),
            webrtc::data_channel::data_channel_state::RTCDataChannelState::Open
        );

        source_browser.close().await.unwrap();
        source_daemon.close().await.unwrap();
        destination_browser.close().await.unwrap();
        destination_daemon.close().await.unwrap();
    }

    fn assert_no_upload_temporaries(root: &Path) {
        assert_eq!(
            std::fs::read_dir(root)
                .unwrap()
                .filter_map(Result::ok)
                .filter(|entry| entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".spawn-upload-"))
                .count(),
            0,
            "session shutdown leaked a write temporary",
        );
    }

    #[tokio::test]
    async fn host_callbacks_release_a_channel_that_never_opens() {
        let pc = webrtc::api::APIBuilder::new()
            .build()
            .new_peer_connection(RTCConfiguration::default())
            .await
            .unwrap();
        let channel = pc
            .create_data_channel(HOST_CONTROL_LABEL, None)
            .await
            .unwrap();
        let weak_channel = Arc::downgrade(&channel);
        let lifetime = install_host_control_channel(
            Arc::clone(&channel),
            "never-opened-host".into(),
            HostRtcBinding {
                host_id: Uuid::new_v4(),
                binding_nonce: "a".repeat(32),
                binding_generation: 1,
                protocol: HOST_CONTROL_LABEL.into(),
                protocol_version: RTC_PROTOCOL_VERSION,
            },
            RtcWsSender::default(),
            None,
            None,
        );
        let weak_lifetime = Arc::downgrade(&lifetime);
        drop(lifetime);
        drop(channel);
        pc.close().await.unwrap();
        assert!(
            weak_channel.upgrade().is_none(),
            "unfired handlers retain their channel"
        );
        assert!(
            weak_lifetime.upgrade().is_none(),
            "unfired handlers retain host state"
        );
    }

    #[tokio::test]
    async fn closing_after_host_context_publication_suppresses_hello_and_connected_status() {
        let root = tempfile::tempdir().unwrap();
        let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
        let hooks = files.write_lifecycle_test_hooks();
        hooks.arm_open_after_context();
        let binding = HostRtcBinding {
            host_id: Uuid::new_v4(),
            binding_nonce: "d".repeat(32),
            binding_generation: 1,
            protocol: HOST_CONTROL_LABEL.to_string(),
            protocol_version: RTC_PROTOCOL_VERSION,
        };
        let (browser_pc, daemon_pc, channel, mut messages, mut statuses) =
            start_paired_host_endpoint(files, binding, "close-after-host-context").await;
        tokio::time::timeout(Duration::from_secs(2), hooks.wait_open_after_context())
            .await
            .expect("host open did not pause after context publication");

        let closing_channel = Arc::clone(&channel);
        let close = tokio::spawn(async move { closing_channel.close().await });
        tokio::time::timeout(Duration::from_millis(500), hooks.wait_shutdown_returned())
            .await
            .expect("host close exceeded its absolute deadline");
        close.await.unwrap().unwrap();
        tokio::task::yield_now().await;

        assert!(messages.try_recv().is_err(), "hello published after close");
        assert!(
            statuses.try_recv().is_err(),
            "connected status published after close"
        );
        close_test_peer(&browser_pc).await;
        close_test_peer(&daemon_pc).await;
    }

    #[tokio::test]
    async fn closing_between_hello_and_connected_suppresses_connected_status() {
        let root = tempfile::tempdir().unwrap();
        let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
        let hooks = files.write_lifecycle_test_hooks();
        hooks.arm_open_before_connected();
        let binding = HostRtcBinding {
            host_id: Uuid::new_v4(),
            binding_nonce: "e".repeat(32),
            binding_generation: 1,
            protocol: HOST_CONTROL_LABEL.to_string(),
            protocol_version: RTC_PROTOCOL_VERSION,
        };
        let (browser_pc, daemon_pc, channel, mut messages, mut statuses) =
            start_paired_host_endpoint(files, binding, "close-before-connected").await;
        tokio::time::timeout(Duration::from_secs(2), hooks.wait_open_before_connected())
            .await
            .expect("host open did not pause before connected publication");
        let (_, hello) = receive_host_control(&mut messages).await;
        assert_eq!(hello.get("type").and_then(Value::as_str), Some("hello"));

        let closing_channel = Arc::clone(&channel);
        let close = tokio::spawn(async move { closing_channel.close().await });
        tokio::time::timeout(Duration::from_millis(500), hooks.wait_shutdown_returned())
            .await
            .expect("host close exceeded its absolute deadline");
        close.await.unwrap().unwrap();
        tokio::task::yield_now().await;

        assert!(
            statuses.try_recv().is_err(),
            "connected status published after close"
        );
        close_test_peer(&browser_pc).await;
        close_test_peer(&daemon_pc).await;
    }

    #[tokio::test]
    async fn close_cancels_a_presend_hello_claim_before_shutdown_returns() {
        let root = tempfile::tempdir().unwrap();
        let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
        let hooks = files.write_lifecycle_test_hooks();
        hooks.arm_open_after_publication_claim();
        let binding = HostRtcBinding {
            host_id: Uuid::new_v4(),
            binding_nonce: "9".repeat(32),
            binding_generation: 1,
            protocol: HOST_CONTROL_LABEL.to_string(),
            protocol_version: RTC_PROTOCOL_VERSION,
        };
        let (browser_pc, daemon_pc, channel, mut messages, mut statuses) =
            start_paired_host_endpoint(files, binding, "close-after-hello-claim").await;
        tokio::time::timeout(
            Duration::from_secs(2),
            hooks.wait_open_after_publication_claim(),
        )
        .await
        .expect("hello did not claim publication");

        let closing_channel = Arc::clone(&channel);
        let close = tokio::spawn(async move { closing_channel.close().await });
        tokio::time::timeout(Duration::from_secs(2), hooks.wait_shutdown_started())
            .await
            .expect("close did not cancel the hello claim");
        tokio::time::timeout(Duration::from_millis(500), hooks.wait_shutdown_returned())
            .await
            .expect("claimed hello send survived the close deadline");
        tokio::time::timeout(
            Duration::from_secs(2),
            hooks.wait_publication_send_finished(),
        )
        .await
        .expect("cancelled hello claim did not drain");
        close.await.unwrap().unwrap();
        hooks.release_open_after_publication_claim();
        tokio::task::yield_now().await;
        assert!(
            messages.try_recv().is_err(),
            "hello published after shutdown returned"
        );
        assert!(
            statuses.try_recv().is_err(),
            "connected status claimed publication after close"
        );
        close_test_peer(&browser_pc).await;
        close_test_peer(&daemon_pc).await;
    }

    #[tokio::test]
    async fn host_control_rejects_unordered_and_partially_reliable_channels() {
        let cases = [
            (
                "unordered",
                webrtc::data_channel::data_channel_init::RTCDataChannelInit {
                    ordered: Some(false),
                    ..Default::default()
                },
            ),
            (
                "packet-lifetime",
                webrtc::data_channel::data_channel_init::RTCDataChannelInit {
                    max_packet_life_time: Some(1),
                    ..Default::default()
                },
            ),
            (
                "retransmits",
                webrtc::data_channel::data_channel_init::RTCDataChannelInit {
                    max_retransmits: Some(1),
                    ..Default::default()
                },
            ),
        ];
        for (label, init) in cases {
            let root = tempfile::tempdir().unwrap();
            let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
            let binding = HostRtcBinding {
                host_id: Uuid::new_v4(),
                binding_nonce: "4".repeat(32),
                binding_generation: 1,
                protocol: HOST_CONTROL_LABEL.to_string(),
                protocol_version: RTC_PROTOCOL_VERSION,
            };
            let (browser_pc, daemon_pc, channel, mut messages, mut statuses) =
                start_paired_host_endpoint_with_init(
                    files,
                    binding,
                    &format!("invalid-host-channel-{label}"),
                    Some(init),
                )
                .await;
            wait_for_host_channel_close(&channel).await;
            assert!(messages.try_recv().is_err(), "{label} received a hello");
            assert!(
                statuses.try_recv().is_err(),
                "{label} published connected status"
            );
            close_test_peer(&browser_pc).await;
            close_test_peer(&daemon_pc).await;
        }
    }

    #[tokio::test]
    async fn closing_host_channel_during_write_begin_cleans_unpublished_temporary() {
        let root = tempfile::tempdir().unwrap();
        let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
        let hooks = files.write_lifecycle_test_hooks();
        let binding = HostRtcBinding {
            host_id: Uuid::new_v4(),
            binding_nonce: "e".repeat(32),
            binding_generation: 1,
            protocol: HOST_CONTROL_LABEL.to_string(),
            protocol_version: RTC_PROTOCOL_VERSION,
        };
        let (browser_pc, daemon_pc, channel, mut messages) =
            paired_host_endpoint(files, binding, "close-during-write-begin").await;

        hooks.arm_begin_after_create();
        channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "request",
                    "request_id": "close-begin",
                    "operation": "fs.write.begin",
                    "payload": {
                        "dir": "~",
                        "name": "must-not-exist.bin",
                        "length": 0,
                        "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                        "overwrite": false,
                    },
                })
                .to_string(),
            )
            .await
            .unwrap();
        tokio::time::timeout(Duration::from_secs(2), hooks.wait_begin_after_create())
            .await
            .expect("write begin did not pause after temporary creation");

        let closing_channel = Arc::clone(&channel);
        let close = tokio::spawn(async move { closing_channel.close().await });
        tokio::time::timeout(Duration::from_secs(2), hooks.wait_shutdown_started())
            .await
            .expect("host write shutdown did not start");
        tokio::time::timeout(Duration::from_millis(500), hooks.wait_shutdown_returned())
            .await
            .expect("host write shutdown did not terminate");
        assert!(!root.path().join("must-not-exist.bin").exists());
        assert_no_upload_temporaries(root.path());

        hooks.release_begin_after_create();
        close.await.unwrap().unwrap();
        tokio::task::yield_now().await;

        assert!(!root.path().join("must-not-exist.bin").exists());
        assert_no_upload_temporaries(root.path());
        assert!(
            messages.try_recv().is_err(),
            "write begin published after close"
        );
        close_test_peer(&browser_pc).await;
        close_test_peer(&daemon_pc).await;
    }

    #[tokio::test]
    async fn closing_host_channel_before_write_commit_aborts_finish_and_cleans_temporary() {
        let root = tempfile::tempdir().unwrap();
        let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
        let hooks = files.write_lifecycle_test_hooks();
        let binding = HostRtcBinding {
            host_id: Uuid::new_v4(),
            binding_nonce: "f".repeat(32),
            binding_generation: 1,
            protocol: HOST_CONTROL_LABEL.to_string(),
            protocol_version: RTC_PROTOCOL_VERSION,
        };
        let (browser_pc, daemon_pc, channel, mut messages) =
            paired_host_endpoint(files, binding, "close-before-write-commit").await;
        let sha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        let write = request_host_control(
            &channel,
            &mut messages,
            "close-finish",
            "fs.write.begin",
            json!({
                "dir": "~",
                "name": "must-not-commit.bin",
                "length": 0,
                "sha256": sha256,
                "overwrite": false,
            }),
        )
        .await;
        let stream_id = write["result"]["stream_id"].as_str().unwrap();

        hooks.arm_blocking(HostOperationKind::WriteCommit);
        channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "stream.end",
                    "stream_id": stream_id,
                    "length": 0,
                    "sha256": sha256,
                })
                .to_string(),
            )
            .await
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(2),
            hooks.wait_blocking_entered(HostOperationKind::WriteCommit),
        )
        .await
        .expect("write finish did not pause before commit");

        let closing_channel = Arc::clone(&channel);
        let close = tokio::spawn(async move { closing_channel.close().await });
        tokio::time::timeout(Duration::from_secs(2), hooks.wait_shutdown_started())
            .await
            .expect("host write shutdown did not start");
        tokio::time::timeout(Duration::from_millis(500), hooks.wait_shutdown_returned())
            .await
            .expect("host write shutdown did not terminate");
        assert!(!root.path().join("must-not-commit.bin").exists());
        assert_no_upload_temporaries(root.path());

        hooks.release_blocking(HostOperationKind::WriteCommit);
        tokio::time::timeout(
            Duration::from_secs(2),
            hooks.wait_blocking_finished(HostOperationKind::WriteCommit),
        )
        .await
        .expect("write commit operation did not finish");
        close.await.unwrap().unwrap();

        assert!(!root.path().join("must-not-commit.bin").exists());
        assert_no_upload_temporaries(root.path());
        assert!(
            messages.try_recv().is_err(),
            "write commit published after close"
        );
        close_test_peer(&browser_pc).await;
        close_test_peer(&daemon_pc).await;
    }

    #[tokio::test]
    async fn stalled_temporary_unlink_cannot_extend_close_or_resurrect_a_write() {
        let root = tempfile::tempdir().unwrap();
        let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
        let hooks = files.write_lifecycle_test_hooks();
        let binding = HostRtcBinding {
            host_id: Uuid::new_v4(),
            binding_nonce: "0".repeat(32),
            binding_generation: 1,
            protocol: HOST_CONTROL_LABEL.to_string(),
            protocol_version: RTC_PROTOCOL_VERSION,
        };
        let (browser_pc, daemon_pc, channel, mut messages) =
            paired_host_endpoint(files, binding, "stalled-temp-cleanup").await;
        let write = request_host_control(
            &channel,
            &mut messages,
            "stalled-cleanup",
            "fs.write.begin",
            json!({
                "dir": "~",
                "name": "must-stay-uncommitted.bin",
                "length": 0,
                "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                "overwrite": false,
            }),
        )
        .await;
        assert!(write["result"]["stream_id"].is_string());

        hooks.arm_temporary_cleanup();
        let closing_channel = Arc::clone(&channel);
        let close = tokio::spawn(async move { closing_channel.close().await });
        tokio::time::timeout(
            Duration::from_secs(2),
            hooks.wait_temporary_cleanup_entered(),
        )
        .await
        .expect("temporary cleanup did not enter its blocking unlink");
        tokio::time::timeout(Duration::from_millis(500), hooks.wait_shutdown_returned())
            .await
            .expect("stalled temporary unlink extended the close deadline");
        close.await.unwrap().unwrap();

        assert!(!root.path().join("must-stay-uncommitted.bin").exists());
        assert!(root.path().read_dir().unwrap().any(|entry| entry
            .unwrap()
            .file_name()
            .to_string_lossy()
            .starts_with(".spawn-upload-")));

        hooks.release_temporary_cleanup();
        tokio::time::timeout(
            Duration::from_secs(2),
            hooks.wait_temporary_cleanup_finished(),
        )
        .await
        .expect("late temporary cleanup did not finish");
        assert!(!root.path().join("must-stay-uncommitted.bin").exists());
        assert_no_upload_temporaries(root.path());
        assert!(
            messages.try_recv().is_err(),
            "stalled cleanup published after close"
        );
        close_test_peer(&browser_pc).await;
        close_test_peer(&daemon_pc).await;
    }

    #[tokio::test]
    async fn stalled_blocking_host_operations_cannot_outlive_close_with_effects() {
        let cases = [
            (
                HostOperationKind::List,
                "list",
                "stalled-list",
                "fs.list",
                json!({"path": "~", "cursor": 0}),
            ),
            (
                HostOperationKind::Read,
                "read",
                "stalled-read",
                "fs.read",
                json!({"path": "read.txt"}),
            ),
            (
                HostOperationKind::Mkdir,
                "mkdir",
                "stalled-mkdir",
                "fs.mkdir",
                json!({"path": "new-dir"}),
            ),
            (
                HostOperationKind::Rename,
                "rename",
                "stalled-rename",
                "fs.rename",
                json!({"path": "source.txt", "name": "renamed.txt", "overwrite": false}),
            ),
            (
                HostOperationKind::Remove,
                "remove",
                "stalled-remove",
                "fs.remove",
                json!({"path": "victim.txt", "recursive": false}),
            ),
            (
                HostOperationKind::WriteBegin,
                "write",
                "stalled-write",
                "fs.write.begin",
                json!({
                    "dir": "~",
                    "name": "blocked-write.bin",
                    "length": 0,
                    "sha256": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                    "overwrite": false,
                }),
            ),
        ];

        for (kind, label, request_id, operation, payload) in cases {
            let root = tempfile::tempdir().unwrap();
            tokio::fs::write(root.path().join("read.txt"), b"read")
                .await
                .unwrap();
            tokio::fs::write(root.path().join("source.txt"), b"source")
                .await
                .unwrap();
            tokio::fs::write(root.path().join("victim.txt"), b"victim")
                .await
                .unwrap();
            let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
            let hooks = files.write_lifecycle_test_hooks();
            let binding = HostRtcBinding {
                host_id: Uuid::new_v4(),
                binding_nonce: "1".repeat(32),
                binding_generation: 1,
                protocol: HOST_CONTROL_LABEL.to_string(),
                protocol_version: RTC_PROTOCOL_VERSION,
            };
            let (browser_pc, daemon_pc, channel, mut messages) =
                paired_host_endpoint(files, binding, &format!("blocking-close-{label}")).await;

            hooks.arm_blocking(kind);
            channel
                .send_text(
                    json!({
                        "version": RTC_PROTOCOL_VERSION,
                        "type": "request",
                        "request_id": request_id,
                        "operation": operation,
                        "payload": payload,
                    })
                    .to_string(),
                )
                .await
                .unwrap();
            tokio::time::timeout(Duration::from_secs(2), hooks.wait_blocking_entered(kind))
                .await
                .unwrap_or_else(|_| panic!("{label} did not enter its blocking operation"));

            let closing_channel = Arc::clone(&channel);
            let close = tokio::spawn(async move { closing_channel.close().await });
            tokio::time::timeout(Duration::from_secs(2), hooks.wait_shutdown_started())
                .await
                .unwrap_or_else(|_| panic!("{label} shutdown did not start"));
            tokio::time::timeout(Duration::from_millis(500), hooks.wait_shutdown_returned())
                .await
                .unwrap_or_else(|_| panic!("{label} shutdown exceeded its absolute deadline"));

            assert!(!root.path().join("new-dir").exists(), "{label}");
            assert!(root.path().join("source.txt").exists(), "{label}");
            assert!(!root.path().join("renamed.txt").exists(), "{label}");
            assert!(root.path().join("victim.txt").exists(), "{label}");
            assert!(!root.path().join("blocked-write.bin").exists(), "{label}");
            assert_no_upload_temporaries(root.path());

            hooks.release_blocking(kind);
            tokio::time::timeout(Duration::from_secs(2), hooks.wait_blocking_finished(kind))
                .await
                .unwrap_or_else(|_| panic!("{label} blocking operation did not finish"));
            close.await.unwrap().unwrap();
            assert!(
                messages.try_recv().is_err(),
                "{label} published after close"
            );
            assert!(!root.path().join("new-dir").exists(), "{label}");
            assert!(root.path().join("source.txt").exists(), "{label}");
            assert!(!root.path().join("renamed.txt").exists(), "{label}");
            assert!(root.path().join("victim.txt").exists(), "{label}");
            assert!(!root.path().join("blocked-write.bin").exists(), "{label}");
            assert_no_upload_temporaries(root.path());
            close_test_peer(&browser_pc).await;
            close_test_peer(&daemon_pc).await;
        }
    }

    #[tokio::test]
    async fn linearized_mutations_may_finish_after_bounded_close_without_publication() {
        // A guard against a hang only: each wait it bounds is for a step this
        // test has just set going, which a starved runner can take seconds to
        // schedule. The close's 500 ms is the property under test, not this.
        const HANG_GUARD: Duration = Duration::from_secs(30);
        let cases = [
            (
                HostOperationKind::Mkdir,
                "mkdir",
                "linearized-mkdir",
                "fs.mkdir",
                json!({"path": "new-dir"}),
            ),
            (
                HostOperationKind::Rename,
                "rename",
                "linearized-rename",
                "fs.rename",
                json!({"path": "source.txt", "name": "renamed.txt", "overwrite": false}),
            ),
            (
                HostOperationKind::Remove,
                "remove",
                "linearized-remove",
                "fs.remove",
                json!({"path": "victim.txt", "recursive": false}),
            ),
        ];

        for (kind, label, request_id, operation, payload) in cases {
            let root = tempfile::tempdir().unwrap();
            tokio::fs::write(root.path().join("source.txt"), b"source")
                .await
                .unwrap();
            tokio::fs::write(root.path().join("victim.txt"), b"victim")
                .await
                .unwrap();
            let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
            let hooks = files.write_lifecycle_test_hooks();
            let binding = HostRtcBinding {
                host_id: Uuid::new_v4(),
                binding_nonce: "2".repeat(32),
                binding_generation: 1,
                protocol: HOST_CONTROL_LABEL.to_string(),
                protocol_version: RTC_PROTOCOL_VERSION,
            };
            let (browser_pc, daemon_pc, channel, mut messages) =
                paired_host_endpoint(files, binding, &format!("effect-close-{label}")).await;

            hooks.arm_effect_boundary(kind);
            channel
                .send_text(
                    json!({
                        "version": RTC_PROTOCOL_VERSION,
                        "type": "request",
                        "request_id": request_id,
                        "operation": operation,
                        "payload": payload,
                    })
                    .to_string(),
                )
                .await
                .unwrap();
            tokio::time::timeout(HANG_GUARD, hooks.wait_effect_boundary_entered(kind))
                .await
                .unwrap_or_else(|_| {
                    panic!("{label} did not reach the effect linearization boundary")
                });

            let closing_channel = Arc::clone(&channel);
            let close = tokio::spawn(async move { closing_channel.close().await });
            tokio::time::timeout(Duration::from_millis(500), hooks.wait_shutdown_returned())
                .await
                .unwrap_or_else(|_| panic!("{label} close exceeded its absolute deadline"));

            assert!(!root.path().join("new-dir").exists(), "{label}");
            assert!(root.path().join("source.txt").exists(), "{label}");
            assert!(!root.path().join("renamed.txt").exists(), "{label}");
            assert!(root.path().join("victim.txt").exists(), "{label}");
            hooks.release_effect_boundary(kind);
            tokio::time::timeout(HANG_GUARD, hooks.wait_blocking_finished(kind))
                .await
                .unwrap_or_else(|_| panic!("{label} authorized effect did not finish"));
            close.await.unwrap().unwrap();

            assert!(
                messages.try_recv().is_err(),
                "{label} published after close"
            );
            match label {
                "mkdir" => assert!(root.path().join("new-dir").is_dir()),
                "rename" => {
                    assert!(!root.path().join("source.txt").exists());
                    assert_eq!(
                        tokio::fs::read(root.path().join("renamed.txt"))
                            .await
                            .unwrap(),
                        b"source"
                    );
                }
                "remove" => assert!(!root.path().join("victim.txt").exists()),
                _ => unreachable!(),
            }
            assert_no_upload_temporaries(root.path());
            close_test_peer(&browser_pc).await;
            close_test_peer(&daemon_pc).await;
        }
    }

    #[tokio::test]
    async fn linearized_write_commit_finishes_after_bounded_close_without_publication_or_temp() {
        let root = tempfile::tempdir().unwrap();
        let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
        let hooks = files.write_lifecycle_test_hooks();
        let binding = HostRtcBinding {
            host_id: Uuid::new_v4(),
            binding_nonce: "3".repeat(32),
            binding_generation: 1,
            protocol: HOST_CONTROL_LABEL.to_string(),
            protocol_version: RTC_PROTOCOL_VERSION,
        };
        let (browser_pc, daemon_pc, channel, mut messages) =
            paired_host_endpoint(files, binding, "linearized-write-close").await;
        let sha256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        let write = request_host_control(
            &channel,
            &mut messages,
            "linearized-write",
            "fs.write.begin",
            json!({
                "dir": "~",
                "name": "committed.bin",
                "length": 0,
                "sha256": sha256,
                "overwrite": false,
            }),
        )
        .await;
        let stream_id = write["result"]["stream_id"].as_str().unwrap();

        hooks.arm_effect_boundary(HostOperationKind::WriteCommit);
        channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "stream.end",
                    "stream_id": stream_id,
                    "length": 0,
                    "sha256": sha256,
                })
                .to_string(),
            )
            .await
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(2),
            hooks.wait_effect_boundary_entered(HostOperationKind::WriteCommit),
        )
        .await
        .expect("write did not reach the commit linearization boundary");

        let closing_channel = Arc::clone(&channel);
        let close = tokio::spawn(async move { closing_channel.close().await });
        tokio::time::timeout(Duration::from_millis(500), hooks.wait_shutdown_returned())
            .await
            .expect("linearized write close exceeded its absolute deadline");
        assert!(!root.path().join("committed.bin").exists());
        hooks.release_effect_boundary(HostOperationKind::WriteCommit);
        tokio::time::timeout(
            Duration::from_secs(2),
            hooks.wait_blocking_finished(HostOperationKind::WriteCommit),
        )
        .await
        .expect("authorized write commit did not finish");
        close.await.unwrap().unwrap();

        assert_eq!(
            tokio::fs::read(root.path().join("committed.bin"))
                .await
                .unwrap(),
            b""
        );
        assert!(messages.try_recv().is_err(), "write published after close");
        assert_no_upload_temporaries(root.path());
        close_test_peer(&browser_pc).await;
        close_test_peer(&daemon_pc).await;
    }

    #[tokio::test]
    async fn published_write_cancel_wins_while_the_fast_consumer_is_delayed() {
        for terminal in ["chunk", "end"] {
            let root = tempfile::tempdir().unwrap();
            tokio::fs::write(root.path().join("empty.bin"), [])
                .await
                .unwrap();
            let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
            let hooks = files.write_lifecycle_test_hooks();
            let binding = HostRtcBinding {
                host_id: Uuid::new_v4(),
                binding_nonce: "c".repeat(32),
                binding_generation: 1,
                protocol: HOST_CONTROL_LABEL.to_string(),
                protocol_version: RTC_PROTOCOL_VERSION,
            };
            let (browser_pc, daemon_pc, channel, mut messages) =
                paired_host_endpoint(files, binding, &format!("cancel-race-{terminal}")).await;

            let read = request_host_control(
                &channel,
                &mut messages,
                &format!("finished-read-{terminal}"),
                "fs.read",
                json!({"path": "empty.bin"}),
            )
            .await;
            let finished_read_id = read["result"]["stream_id"].as_str().unwrap();
            let (_, read_end) = receive_host_control(&mut messages).await;
            assert_eq!(read_end["type"], "stream.end");

            let (name, length, sha256) = if terminal == "chunk" {
                (
                    "late-chunk.bin",
                    1,
                    "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
                )
            } else {
                (
                    "late-end.bin",
                    0,
                    "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
                )
            };
            let write = request_host_control(
                &channel,
                &mut messages,
                &format!("cancelled-write-{terminal}"),
                "fs.write.begin",
                json!({
                    "dir": "~",
                    "name": name,
                    "length": length,
                    "sha256": sha256,
                    "overwrite": false,
                }),
            )
            .await;
            let stream_id = write["result"]["stream_id"].as_str().unwrap();

            channel
                .send_text(
                    json!({
                        "version": RTC_PROTOCOL_VERSION,
                        "type": "stream.ack",
                        "stream_id": finished_read_id,
                        "sequence": 0,
                        "test_delay_ms": 250,
                    })
                    .to_string(),
                )
                .await
                .unwrap();
            channel
                .send_text(
                    json!({
                        "version": RTC_PROTOCOL_VERSION,
                        "type": "stream.cancel",
                        "stream_id": stream_id,
                    })
                    .to_string(),
                )
                .await
                .unwrap();
            let terminal_frame = if terminal == "chunk" {
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "stream.chunk",
                    "stream_id": stream_id,
                    "sequence": 0,
                    (DIRECT_ENDPOINT_BYTES_FIELD): STANDARD.encode(b"x"),
                })
            } else {
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "stream.end",
                    "stream_id": stream_id,
                    "length": 0,
                    "sha256": sha256,
                })
            };
            channel.send_text(terminal_frame.to_string()).await.unwrap();

            wait_for_host_channel_close(&channel).await;
            // The remote channel can report Closed before the daemon's
            // asynchronous shutdown has drained its temporary-file cleanup.
            tokio::time::timeout(Duration::from_secs(2), hooks.wait_shutdown_returned())
                .await
                .expect("cancelled write shutdown did not finish cleanup");
            assert!(!root.path().join(name).exists());
            assert_eq!(
                std::fs::read_dir(root.path())
                    .unwrap()
                    .filter_map(Result::ok)
                    .filter(|entry| entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with(".spawn-upload-"))
                    .count(),
                0,
                "cancelled write temporary was not removed",
            );
            browser_pc.close().await.unwrap();
            daemon_pc.close().await.unwrap();
        }
    }

    #[tokio::test]
    async fn stalled_write_cancel_does_not_block_read_ack_or_cancel() {
        let root = tempfile::tempdir().unwrap();
        let source_bytes = vec![b'r'; STREAM_CHUNK_BYTES * 9];
        tokio::fs::write(root.path().join("ack.bin"), &source_bytes)
            .await
            .unwrap();
        tokio::fs::write(root.path().join("cancel.bin"), &source_bytes)
            .await
            .unwrap();
        let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
        let write_hooks = files.write_lifecycle_test_hooks();
        let binding = HostRtcBinding {
            host_id: Uuid::new_v4(),
            binding_nonce: "d".repeat(32),
            binding_generation: 1,
            protocol: HOST_CONTROL_LABEL.to_string(),
            protocol_version: RTC_PROTOCOL_VERSION,
        };
        let (browser_pc, daemon_pc, channel, mut messages) =
            paired_host_endpoint(files, binding, "stalled-write-control-paths").await;

        // Establish the write stream before either read can publish chunks.
        // This request is setup, not part of the fast-path ordering under test.
        let write = request_host_control(
            &channel,
            &mut messages,
            "stalled-write",
            "fs.write.begin",
            json!({
                "dir": "~",
                "name": "stalled-write.bin",
                "length": 1,
                "sha256": "2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881",
                "overwrite": false,
            }),
        )
        .await;
        let write_stream_id = write["result"]["stream_id"]
            .as_str()
            .unwrap_or_else(|| panic!("write setup did not return a stream id: {write}"));

        let ack_read = request_host_control(
            &channel,
            &mut messages,
            "concurrent-ack-read",
            "fs.read",
            json!({"path": "ack.bin"}),
        )
        .await;
        let ack_stream_id = ack_read["result"]["stream_id"].as_str().unwrap();
        for sequence in 0..8 {
            let (_, chunk) = receive_host_control(&mut messages).await;
            assert_eq!(chunk["stream_id"], ack_stream_id);
            assert_eq!(chunk["sequence"], sequence);
        }

        let cancel_read = request_host_control(
            &channel,
            &mut messages,
            "concurrent-cancel-read",
            "fs.read",
            json!({"path": "cancel.bin"}),
        )
        .await;
        let cancel_stream_id = cancel_read["result"]["stream_id"].as_str().unwrap();
        for sequence in 0..8 {
            let (_, chunk) = receive_host_control(&mut messages).await;
            assert_eq!(chunk["stream_id"], cancel_stream_id);
            assert_eq!(chunk["sequence"], sequence);
        }

        channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "stream.chunk",
                    "stream_id": write_stream_id,
                    "sequence": 0,
                    (DIRECT_ENDPOINT_BYTES_FIELD): STANDARD.encode(b"x"),
                    "test_delay_ms": 1_000,
                })
                .to_string(),
            )
            .await
            .unwrap();
        tokio::time::timeout(
            Duration::from_secs(2),
            write_hooks.wait_write_delay_entered(),
        )
        .await
        .expect("stalled write chunk did not enter its delayed normal path");

        for frame in [
            json!({
                "version": RTC_PROTOCOL_VERSION,
                "type": "stream.cancel",
                "stream_id": write_stream_id,
            }),
            json!({
                "version": RTC_PROTOCOL_VERSION,
                "type": "stream.ack",
                "stream_id": ack_stream_id,
                "sequence": 8,
            }),
            json!({
                "version": RTC_PROTOCOL_VERSION,
                "type": "stream.cancel",
                "stream_id": cancel_stream_id,
            }),
            json!({
                "version": RTC_PROTOCOL_VERSION,
                "type": "request",
                "request_id": "after-stalled-write-cancel",
                "operation": "ping",
                "payload": {},
            }),
        ] {
            channel.send_text(frame.to_string()).await.unwrap();
        }

        let mut saw_final_ack_chunk = false;
        let mut saw_ack_end = false;
        let mut saw_ping = false;
        tokio::time::timeout(Duration::from_millis(750), async {
            while !(saw_final_ack_chunk && saw_ack_end && saw_ping) {
                let (_, message) = receive_host_control(&mut messages).await;
                if message["request_id"] == "after-stalled-write-cancel" {
                    assert_eq!(message["result"]["pong"], true);
                    saw_ping = true;
                } else if message["stream_id"] == ack_stream_id && message["type"] == "stream.chunk"
                {
                    assert_eq!(message["sequence"], 8);
                    saw_final_ack_chunk = true;
                } else if message["stream_id"] == ack_stream_id && message["type"] == "stream.end" {
                    saw_ack_end = true;
                } else {
                    panic!("unexpected host-control message: {message}");
                }
            }
        })
        .await
        .expect("write cancellation blocked an unrelated fast control path");
        assert_eq!(
            channel.ready_state(),
            webrtc::data_channel::data_channel_state::RTCDataChannelState::Open
        );
        tokio::time::timeout(Duration::from_millis(750), async {
            while std::fs::read_dir(root.path())
                .unwrap()
                .filter_map(Result::ok)
                .any(|entry| {
                    entry
                        .file_name()
                        .to_string_lossy()
                        .starts_with(".spawn-upload-")
                })
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("cancelled write cleanup did not drain promptly");
        assert!(!root.path().join("stalled-write.bin").exists());

        browser_pc.close().await.unwrap();
        daemon_pc.close().await.unwrap();
    }

    fn host_control_test_binding() -> HostRtcBinding {
        HostRtcBinding {
            host_id: Uuid::new_v4(),
            binding_nonce: "d".repeat(32),
            binding_generation: 1,
            protocol: HOST_CONTROL_LABEL.to_string(),
            protocol_version: RTC_PROTOCOL_VERSION,
        }
    }

    #[tokio::test]
    async fn host_control_outlives_its_request_window_and_still_refuses_a_duplicate() {
        let root = tempfile::tempdir().unwrap();
        let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
        let (browser_pc, daemon_pc, channel, mut messages) =
            paired_host_endpoint(files, host_control_test_binding(), "request-window").await;
        // Daemons before the recency window closed the channel on the
        // 4,097th id. Batches stay well inside the 64-frame normal queue.
        const REQUESTS: usize = 4_200;
        const BATCH: usize = 32;
        for batch in (0..REQUESTS).step_by(BATCH) {
            let ids: Vec<String> = (batch..(batch + BATCH).min(REQUESTS))
                .map(|index| format!("window-{index}"))
                .collect();
            for id in &ids {
                channel
                    .send_text(
                        json!({
                            "version": RTC_PROTOCOL_VERSION,
                            "type": "request",
                            "request_id": id,
                            "operation": "ping",
                        })
                        .to_string(),
                    )
                    .await
                    .unwrap();
            }
            for id in &ids {
                let (_, response) = receive_host_control(&mut messages).await;
                assert_eq!(response["request_id"], id.as_str());
                assert_eq!(response["result"]["pong"], true);
            }
        }
        // A recent id reused is still a protocol violation.
        channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "request",
                    "request_id": format!("window-{}", REQUESTS - 1),
                    "operation": "ping",
                })
                .to_string(),
            )
            .await
            .unwrap();
        wait_for_host_channel_close(&channel).await;
        browser_pc.close().await.unwrap();
        daemon_pc.close().await.unwrap();
    }

    #[tokio::test]
    async fn a_file_that_grows_mid_read_streams_only_what_was_declared() {
        let root = tempfile::tempdir().unwrap();
        let original = (0..(STREAM_CHUNK_BYTES * 8 + 100))
            .map(|index| (index % 251) as u8)
            .collect::<Vec<_>>();
        let path = root.path().join("growing.log");
        tokio::fs::write(&path, &original).await.unwrap();
        let files = Arc::new(HostFileService::rooted_at(root.path()).await.unwrap());
        let (browser_pc, daemon_pc, channel, mut messages) =
            paired_host_endpoint(files, host_control_test_binding(), "growing-read").await;
        let started = request_host_control(
            &channel,
            &mut messages,
            "growing-read",
            "fs.read",
            json!({"path": "growing.log"}),
        )
        .await;
        assert_eq!(started["result"]["length"], original.len());
        let stream_id = started["result"]["stream_id"].as_str().unwrap().to_string();
        // A full window unacknowledged holds the pump between reads; the file
        // grows while it waits, as a transcript an agent is writing does.
        let mut received = Vec::new();
        for sequence in 0..8 {
            let (_, chunk) = receive_host_control(&mut messages).await;
            assert_eq!(chunk["sequence"], sequence);
            received.extend(
                STANDARD
                    .decode(chunk[DIRECT_ENDPOINT_BYTES_FIELD].as_str().unwrap())
                    .unwrap(),
            );
        }
        {
            use std::io::Write;
            let mut file = std::fs::OpenOptions::new()
                .append(true)
                .open(&path)
                .unwrap();
            file.write_all(&vec![b'+'; STREAM_CHUNK_BYTES * 4]).unwrap();
        }
        let ack = |sequence: u64| {
            json!({
                "version": RTC_PROTOCOL_VERSION,
                "type": "stream.ack",
                "stream_id": stream_id,
                "sequence": sequence,
            })
            .to_string()
        };
        channel.send_text(ack(8)).await.unwrap();
        let ended = loop {
            let (_, message) = receive_host_control(&mut messages).await;
            if message["type"] != "stream.chunk" {
                break message;
            }
            received.extend(
                STANDARD
                    .decode(message[DIRECT_ENDPOINT_BYTES_FIELD].as_str().unwrap())
                    .unwrap(),
            );
            channel
                .send_text(ack(message["sequence"].as_u64().unwrap() + 1))
                .await
                .unwrap();
        };
        assert_eq!(ended["type"], "stream.end", "{ended}");
        assert_eq!(ended["length"], original.len());
        assert_eq!(received, original);
        browser_pc.close().await.unwrap();
        daemon_pc.close().await.unwrap();
    }

    #[tokio::test]
    async fn zero_session_host_files_round_trip_over_paired_data_channel() {
        let mut media_engine = MediaEngine::default();
        media_engine.register_default_codecs().unwrap();
        let api = APIBuilder::new().with_media_engine(media_engine).build();
        let browser_pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let daemon_pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let channel = browser_pc
            .create_data_channel(HOST_CONTROL_LABEL, None)
            .await
            .unwrap();
        let extra_channel = browser_pc
            .create_data_channel(HOST_CONTROL_LABEL, None)
            .await
            .unwrap();
        let (messages_tx, mut messages_rx) = mpsc::channel::<(usize, String)>(32);
        for (index, data_channel) in [(0, &channel), (1, &extra_channel)] {
            let messages_tx = messages_tx.clone();
            data_channel.on_message(Box::new(move |message: DataChannelMessage| {
                let messages_tx = messages_tx.clone();
                Box::pin(async move {
                    let _ = messages_tx
                        .send((index, String::from_utf8_lossy(&message.data).into_owned()))
                        .await;
                })
            }));
        }

        let host_id = Uuid::new_v4();
        let binding = HostRtcBinding {
            host_id,
            binding_nonce: "d".repeat(32),
            binding_generation: 1,
            protocol: HOST_CONTROL_LABEL.to_string(),
            protocol_version: RTC_PROTOCOL_VERSION,
        };
        let (out_tx, mut out_rx) = mpsc::channel(4);
        let file_root = tempfile::tempdir().unwrap();
        tokio::fs::write(file_root.path().join("source.txt"), b"source body")
            .await
            .unwrap();
        tokio::fs::write(
            file_root.path().join("hash-cancel.bin"),
            vec![b'h'; 16 * 1024 * 1024],
        )
        .await
        .unwrap();
        let files = Arc::new(HostFileService::rooted_at(file_root.path()).await.unwrap());
        let signaling = RtcWsSender::default();
        signaling.install(out_tx);
        install_host_data_channel_handler(
            &daemon_pc,
            "host-e2e".to_string(),
            binding,
            signaling,
            Some(Arc::clone(&files)),
        );

        let offer = browser_pc.create_offer(None).await.unwrap();
        let mut offer_gathered = browser_pc.gathering_complete_promise().await;
        browser_pc.set_local_description(offer).await.unwrap();
        let _ = offer_gathered.recv().await;
        daemon_pc
            .set_remote_description(browser_pc.local_description().await.unwrap())
            .await
            .unwrap();
        let answer = daemon_pc.create_answer(None).await.unwrap();
        let mut answer_gathered = daemon_pc.gathering_complete_promise().await;
        daemon_pc.set_local_description(answer).await.unwrap();
        let _ = answer_gathered.recv().await;
        browser_pc
            .set_remote_description(daemon_pc.local_description().await.unwrap())
            .await
            .unwrap();

        let (accepted_index, hello) =
            tokio::time::timeout(Duration::from_secs(10), messages_rx.recv())
                .await
                .expect("host control channel did not open")
                .expect("host control channel closed before hello");
        let hello: Value = serde_json::from_str(&hello).unwrap();
        assert_eq!(hello["type"], "hello");
        assert_eq!(hello["protocol"], HOST_CONTROL_LABEL);
        assert_eq!(hello["limits"]["normal_queue"], 64);
        assert_eq!(hello["limits"]["fast_queue"], 64);
        assert_eq!(hello["limits"]["long_tasks"], 8);
        assert_eq!(hello["limits"]["write_reapers"], 1);
        assert_eq!(hello["limits"]["directory_entries"], 1024);
        assert!(
            tokio::time::timeout(Duration::from_millis(250), messages_rx.recv())
                .await
                .is_err()
        );
        let server_frame = tokio::time::timeout(Duration::from_secs(2), out_rx.recv())
            .await
            .expect("host connected signal was not published")
            .expect("host server uplink closed before connected signal");
        let server_frame: Value = serde_json::from_str(server_frame.as_str()).unwrap();
        assert_eq!(server_frame["type"], "rtc.status");
        assert_eq!(server_frame["session_id"], "host-e2e");
        assert_eq!(server_frame["scope_type"], "host");
        assert_eq!(server_frame["scope_id"], host_id.to_string());
        assert_eq!(server_frame["protocol"], HOST_CONTROL_LABEL);
        assert_eq!(server_frame["protocol_version"], RTC_PROTOCOL_VERSION);
        assert_eq!(server_frame["status"], "connected");

        let accepted_channel = if accepted_index == 0 {
            &channel
        } else {
            &extra_channel
        };
        accepted_channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "request",
                    "request_id": "e2e-ping",
                    "operation": "ping"
                })
                .to_string(),
            )
            .await
            .unwrap();
        let (_, response) = tokio::time::timeout(Duration::from_secs(10), messages_rx.recv())
            .await
            .expect("host control ping timed out")
            .expect("host control channel closed before ping response");
        let response: Value = serde_json::from_str(&response).unwrap();
        assert_eq!(response["request_id"], "e2e-ping");
        assert_eq!(response["result"]["pong"], true);

        let listing = request_host_control(
            accepted_channel,
            &mut messages_rx,
            "e2e-list",
            "fs.list",
            json!({"path": "~", "cursor": 0}),
        )
        .await;
        assert_eq!(listing["result"]["home_dir"], files.home_dir());
        assert!(listing["result"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["name"] == "source.txt"));

        let upload = (0..(STREAM_CHUNK_BYTES * 20 + 73))
            .map(|index| (index % 251) as u8)
            .collect::<Vec<_>>();
        let upload_hash = format!("{:x}", Sha256::digest(&upload));
        let write_started = request_host_control(
            accepted_channel,
            &mut messages_rx,
            "e2e-write",
            "fs.write.begin",
            json!({
                "dir": "~",
                "name": "uploaded.txt",
                "length": upload.len(),
                "sha256": upload_hash,
                "overwrite": false,
            }),
        )
        .await;
        let write_stream_id = write_started["result"]["stream_id"].as_str().unwrap();
        for (sequence, chunk) in upload.chunks(STREAM_CHUNK_BYTES).enumerate() {
            accepted_channel
                .send_text(
                    json!({
                        "version": RTC_PROTOCOL_VERSION,
                        "type": "stream.chunk",
                        "stream_id": write_stream_id,
                        "sequence": sequence,
                        (DIRECT_ENDPOINT_BYTES_FIELD): STANDARD.encode(chunk),
                    })
                    .to_string(),
                )
                .await
                .unwrap();
        }
        accepted_channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "stream.end",
                    "stream_id": write_stream_id,
                    "length": upload.len(),
                    "sha256": upload_hash,
                })
                .to_string(),
            )
            .await
            .unwrap();
        let (_, committed) = receive_host_control(&mut messages_rx).await;
        assert_eq!(committed["type"], "stream.committed");
        assert_eq!(
            tokio::fs::read(file_root.path().join("uploaded.txt"))
                .await
                .unwrap(),
            upload,
        );

        let cancelled_write = request_host_control(
            accepted_channel,
            &mut messages_rx,
            "e2e-active-write-cancel",
            "fs.write.begin",
            json!({
                "dir": "~",
                "name": "cancelled-write.bin",
                "length": 2,
                "sha256": "fb8e20fc2e4c3f248c60c39bd652f3c1347298bb977b8b4d5903b85055620603",
                "overwrite": false,
            }),
        )
        .await;
        let cancelled_write_id = cancelled_write["result"]["stream_id"].as_str().unwrap();
        accepted_channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "stream.chunk",
                    "stream_id": cancelled_write_id,
                    "sequence": 0,
                    (DIRECT_ENDPOINT_BYTES_FIELD): STANDARD.encode(b"a"),
                })
                .to_string(),
            )
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(20)).await;
        accepted_channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "stream.cancel",
                    "stream_id": cancelled_write_id,
                })
                .to_string(),
            )
            .await
            .unwrap();
        let after_active_cancel = request_host_control(
            accepted_channel,
            &mut messages_rx,
            "e2e-after-active-write-cancel",
            "ping",
            json!({}),
        )
        .await;
        assert_eq!(after_active_cancel["result"]["pong"], true);
        assert!(!file_root.path().join("cancelled-write.bin").exists());

        let backlog_bytes = vec![b'z'; 24];
        let backlog_hash = format!("{:x}", Sha256::digest(&backlog_bytes));
        let backlog_write = request_host_control(
            accepted_channel,
            &mut messages_rx,
            "e2e-backlog-write-cancel",
            "fs.write.begin",
            json!({
                "dir": "~",
                "name": "backlog-write.bin",
                "length": backlog_bytes.len(),
                "sha256": backlog_hash,
                "overwrite": false,
            }),
        )
        .await;
        let backlog_stream_id = backlog_write["result"]["stream_id"].as_str().unwrap();
        for (sequence, byte) in backlog_bytes.iter().enumerate() {
            accepted_channel
                .send_text(
                    json!({
                        "version": RTC_PROTOCOL_VERSION,
                        "type": "stream.chunk",
                        "stream_id": backlog_stream_id,
                        "sequence": sequence,
                        (DIRECT_ENDPOINT_BYTES_FIELD): STANDARD.encode([*byte]),
                    })
                    .to_string(),
                )
                .await
                .unwrap();
        }
        accepted_channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "stream.end",
                    "stream_id": backlog_stream_id,
                    "length": backlog_bytes.len(),
                    "sha256": backlog_hash,
                })
                .to_string(),
            )
            .await
            .unwrap();
        accepted_channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "stream.cancel",
                    "stream_id": backlog_stream_id,
                })
                .to_string(),
            )
            .await
            .unwrap();
        let mut after_backlog_cancel = request_host_control(
            accepted_channel,
            &mut messages_rx,
            "e2e-after-backlog-cancel",
            "ping",
            json!({}),
        )
        .await;
        while after_backlog_cancel["request_id"] != "e2e-after-backlog-cancel" {
            after_backlog_cancel = receive_host_control(&mut messages_rx).await.1;
        }
        assert_eq!(after_backlog_cancel["result"]["pong"], true);

        let read_started = request_host_control(
            accepted_channel,
            &mut messages_rx,
            "e2e-read",
            "fs.read",
            json!({"path": "uploaded.txt"}),
        )
        .await;
        assert_eq!(read_started["result"]["length"], upload.len());
        assert_eq!(read_started["result"]["sha256"], upload_hash);
        let read_stream_id = read_started["result"]["stream_id"].as_str().unwrap();
        let mut downloaded = Vec::new();
        let ended = loop {
            let (_, message) = receive_host_control(&mut messages_rx).await;
            if message["type"] == "stream.end" {
                break message;
            }
            assert_eq!(message["type"], "stream.chunk");
            assert_eq!(message["stream_id"], read_stream_id);
            downloaded.extend(
                STANDARD
                    .decode(message[DIRECT_ENDPOINT_BYTES_FIELD].as_str().unwrap())
                    .unwrap(),
            );
            accepted_channel
                .send_text(
                    json!({
                        "version": RTC_PROTOCOL_VERSION,
                        "type": "stream.ack",
                        "stream_id": read_stream_id,
                        "sequence": message["sequence"].as_u64().unwrap() + 1,
                    })
                    .to_string(),
                )
                .await
                .unwrap();
        };
        assert_eq!(downloaded, upload);
        assert_eq!(ended["type"], "stream.end");
        assert_eq!(ended["length"], upload.len());
        assert_eq!(ended["sha256"], upload_hash);

        let stalled = request_host_control(
            accepted_channel,
            &mut messages_rx,
            "e2e-stalled-read",
            "fs.read",
            json!({"path": "uploaded.txt"}),
        )
        .await;
        let stalled_stream_id = stalled["result"]["stream_id"].as_str().unwrap();
        for sequence in 0..8 {
            let (_, chunk) = receive_host_control(&mut messages_rx).await;
            assert_eq!(chunk["type"], "stream.chunk");
            assert_eq!(chunk["stream_id"], stalled_stream_id);
            assert_eq!(chunk["sequence"], sequence);
        }
        let (_, timeout_error) = receive_host_control(&mut messages_rx).await;
        assert_eq!(timeout_error["type"], "stream.error");
        assert_eq!(timeout_error["stream_id"], stalled_stream_id);
        assert_eq!(timeout_error["error"]["code"], "stream_timeout");

        accepted_channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "request",
                    "request_id": "e2e-hash-cancel",
                    "operation": "fs.read",
                    "payload": {"path": "hash-cancel.bin"},
                })
                .to_string(),
            )
            .await
            .unwrap();
        accepted_channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "cancel",
                    "request_id": "e2e-hash-cancel",
                })
                .to_string(),
            )
            .await
            .unwrap();
        let (_, cancelled_hash) = receive_host_control(&mut messages_rx).await;
        assert_eq!(cancelled_hash["type"], "response");
        assert_eq!(cancelled_hash["request_id"], "e2e-hash-cancel");
        assert_eq!(cancelled_hash["ok"], false);
        assert_eq!(cancelled_hash["error"]["code"], "cancelled");

        let cancelled = request_host_control(
            accepted_channel,
            &mut messages_rx,
            "e2e-send-cancel",
            "fs.read",
            json!({"path": "uploaded.txt"}),
        )
        .await;
        let cancelled_stream_id = cancelled["result"]["stream_id"].as_str().unwrap();
        accepted_channel
            .send_text(
                json!({
                    "version": RTC_PROTOCOL_VERSION,
                    "type": "stream.cancel",
                    "stream_id": cancelled_stream_id,
                })
                .to_string(),
            )
            .await
            .unwrap();
        let mut queued_after_cancel = 0;
        while let Ok(Some((_, encoded))) =
            tokio::time::timeout(Duration::from_millis(100), messages_rx.recv()).await
        {
            let message: Value = serde_json::from_str(&encoded).unwrap();
            assert_eq!(message["type"], "stream.chunk");
            assert_eq!(message["stream_id"], cancelled_stream_id);
            queued_after_cancel += 1;
        }
        assert!(queued_after_cancel <= 8);
        assert!(
            tokio::time::timeout(Duration::from_millis(200), messages_rx.recv())
                .await
                .is_err()
        );

        let made = request_host_control(
            accepted_channel,
            &mut messages_rx,
            "e2e-mkdir",
            "fs.mkdir",
            json!({"path": "folder"}),
        )
        .await;
        assert_eq!(made["ok"], true);
        let renamed = request_host_control(
            accepted_channel,
            &mut messages_rx,
            "e2e-rename",
            "fs.rename",
            json!({"path": "uploaded.txt", "name": "renamed.txt"}),
        )
        .await;
        assert!(renamed["result"]["path"]
            .as_str()
            .unwrap()
            .ends_with("renamed.txt"));
        let stat = request_host_control(
            accepted_channel,
            &mut messages_rx,
            "e2e-stat",
            "fs.stat",
            json!({"path": "renamed.txt"}),
        )
        .await;
        assert_eq!(stat["result"]["kind"], "file");
        assert_eq!(stat["result"]["size"], upload.len());
        // The agent's own record of a conversation is located by its id and
        // then read like any other host file; a harness the daemon cannot
        // place is said so, not guessed at.
        let transcript_dir = file_root.path().join(".claude/projects/-home-me-proj");
        tokio::fs::create_dir_all(&transcript_dir).await.unwrap();
        tokio::fs::write(transcript_dir.join("abc-123.jsonl"), b"{}\n")
            .await
            .unwrap();
        let located = request_host_control(
            accepted_channel,
            &mut messages_rx,
            "e2e-transcripts",
            "agent.transcripts",
            json!({
                "agent_kind": "claude-code",
                "conversation_id": "abc-123",
                "cwd": "/home/me/proj",
            }),
        )
        .await;
        assert_eq!(located["ok"], true);
        assert_eq!(located["result"]["supported"], true);
        assert_eq!(located["result"]["transcripts"][0]["name"], "abc-123.jsonl");
        assert_eq!(located["result"]["transcripts"][0]["role"], "conversation");
        // The daemon names it from its canonical root, which on Windows is
        // neither the temp dir's short form nor its `\\?\` form; the tail is
        // what identifies the file.
        let located_path = std::path::PathBuf::from(
            located["result"]["transcripts"][0]["path"]
                .as_str()
                .unwrap(),
        );
        assert!(located_path.ends_with(
            std::path::Path::new(".claude")
                .join("projects")
                .join("-home-me-proj")
                .join("abc-123.jsonl")
        ));
        let unplaced = request_host_control(
            accepted_channel,
            &mut messages_rx,
            "e2e-transcripts-unplaced",
            "agent.transcripts",
            json!({"agent_kind": "opencode", "cwd": "/home/me/proj"}),
        )
        .await;
        assert_eq!(unplaced["ok"], true);
        assert_eq!(unplaced["result"]["supported"], false);
        for (request_id, path) in [
            ("e2e-remove-file", "renamed.txt"),
            ("e2e-remove-directory", "folder"),
        ] {
            let removed = request_host_control(
                accepted_channel,
                &mut messages_rx,
                request_id,
                "fs.remove",
                json!({"path": path, "recursive": false}),
            )
            .await;
            assert_eq!(removed["ok"], true);
        }
        assert!(!file_root.path().join("renamed.txt").exists());
        assert!(!file_root.path().join("folder").exists());

        let empty_hash = format!("{:x}", Sha256::digest([]));
        for index in 0..64 {
            let request_id = format!("e2e-write-churn-{index}");
            let name = format!("write-churn-{index}.bin");
            let started = request_host_control(
                accepted_channel,
                &mut messages_rx,
                &request_id,
                "fs.write.begin",
                json!({
                    "dir": "~",
                    "name": name,
                    "length": 0,
                    "sha256": empty_hash,
                    "overwrite": false,
                }),
            )
            .await;
            let stream_id = started["result"]["stream_id"].as_str().unwrap();
            accepted_channel
                .send_text(
                    json!({
                        "version": RTC_PROTOCOL_VERSION,
                        "type": "stream.end",
                        "stream_id": stream_id,
                        "length": 0,
                        "sha256": empty_hash,
                    })
                    .to_string(),
                )
                .await
                .unwrap();
            let (_, committed) = receive_host_control(&mut messages_rx).await;
            assert_eq!(committed["type"], "stream.committed");
            assert_eq!(committed["stream_id"], stream_id);
        }
        assert_eq!(
            std::fs::read_dir(file_root.path())
                .unwrap()
                .filter_map(Result::ok)
                .filter(|entry| entry
                    .file_name()
                    .to_string_lossy()
                    .starts_with(".spawn-upload-"))
                .count(),
            0,
            "rapid write churn must not retain upload temporaries",
        );

        let closing = request_host_control(
            accepted_channel,
            &mut messages_rx,
            "e2e-peer-close",
            "fs.read",
            json!({"path": "hash-cancel.bin"}),
        )
        .await;
        assert_eq!(closing["ok"], true);
        assert!(
            out_rx.try_recv().is_err(),
            "host filesystem traffic escaped through the server uplink"
        );

        tokio::time::timeout(Duration::from_secs(2), browser_pc.close())
            .await
            .expect("peer close must not wait behind a read sender")
            .unwrap();
        daemon_pc.close().await.unwrap();
    }

    /// The next status on `rx`, as JSON.
    fn next_status(rx: &mut mpsc::Receiver<WsOutbound>) -> serde_json::Value {
        let frame = rx.try_recv().expect("a status was sent");
        let value: serde_json::Value = serde_json::from_str(frame.as_str()).unwrap();
        assert_eq!(value["type"], "rtc.status");
        value
    }

    /// A host binding the reaper and admission tests can name.
    fn test_host_signal(signal_id: &str, host_id: Uuid, protocol_version: u16) -> HostRtcSignal {
        HostRtcSignal {
            signal_id: signal_id.to_owned(),
            binding_nonce: Some("a".repeat(32)),
            binding_generation: Some(1),
            scope_type: Some("host".to_owned()),
            scope_id: Some(host_id),
            protocol: Some(HOST_CONTROL_LABEL.to_owned()),
            protocol_version: Some(protocol_version),
        }
    }

    /// The code list is one fixed list in one order, each word once. The
    /// server keeps a copy, and a server test reads this list from this file
    /// to keep the two the same.
    #[test]
    fn rtc_status_codes_are_one_fixed_list() {
        let words: Vec<&str> = RtcCode::ALL.iter().map(|code| code.as_str()).collect();
        assert_eq!(words, RTC_STATUS_CODES);
        for (index, code) in RtcCode::ALL.iter().enumerate() {
            assert_eq!(*code as usize, index, "{code:?} is out of place");
        }
        assert_eq!(
            RTC_STATUS_CODES.iter().collect::<HashSet<_>>().len(),
            RTC_STATUS_CODES.len()
        );
        let named = [
            (RtcCode::NotApproved, "not_approved"),
            (RtcCode::Capacity, "capacity"),
            (RtcCode::NeverConnected, "never_connected"),
            (RtcCode::Disconnected, "disconnected"),
            (RtcCode::IceFailed, "ice_failed"),
            (RtcCode::AcceptorEnded, "acceptor_ended"),
            (RtcCode::StreamsFailed, "streams_failed"),
            (RtcCode::PendingFull, "pending_full"),
            (RtcCode::Superseded, "superseded"),
            (RtcCode::SessionEnded, "session_ended"),
            (RtcCode::DaemonStopping, "daemon_stopping"),
            (RtcCode::BadOffer, "bad_offer"),
            (RtcCode::Other, "other"),
        ];
        for (code, word) in named {
            assert_eq!(code.as_str(), word);
        }
        // The support log admits the code field by this same list.
        let policy: serde_json::Value =
            serde_json::from_str(include_str!("support_log_policy.json")).unwrap();
        let admitted: Vec<&str> = policy["fields"]["rtc_code"]["values"]
            .as_array()
            .expect("the support log policy admits rtc_code by a list")
            .iter()
            .map(|value| value.as_str().unwrap())
            .collect();
        assert_eq!(admitted, RTC_STATUS_CODES);
    }

    /// A status without a code reads exactly as it did before there were
    /// codes: no `code` key at all.
    #[test]
    fn a_status_without_a_code_has_no_code_key() {
        let frame = session_status_frame(
            "plain",
            &"a".repeat(32),
            Uuid::new_v4(),
            "connected",
            None,
            None,
        );
        let value: serde_json::Value =
            serde_json::from_str(&serde_json::to_string(&frame).unwrap()).unwrap();
        assert!(value.get("code").is_none(), "{value}");
        assert_eq!(value["message"], serde_json::Value::Null);
    }

    /// An offer's failure marked with a code reads exactly as the error it
    /// marks, so every line that logs it says what it always said; the code
    /// survives context added later.
    #[test]
    fn a_coded_failure_reads_as_its_error() {
        let plain = anyhow::anyhow!("inner").context("outer");
        let marked = coded(RtcCode::BadOffer)(anyhow::anyhow!("inner").context("outer"));
        assert_eq!(format!("{marked}"), format!("{plain}"));
        assert_eq!(format!("{marked:#}"), format!("{plain:#}"));
        assert_eq!(code_of(&marked, RtcCode::Other), RtcCode::BadOffer);
        assert_eq!(code_of(&plain, RtcCode::Other), RtcCode::Other);
        let wrapped = marked.context("later");
        assert_eq!(code_of(&wrapped, RtcCode::Other), RtcCode::BadOffer);
        let refusal = refused(
            RtcCode::Capacity,
            "rtc session admission capacity exhausted",
        );
        assert_eq!(
            format!("{refusal}"),
            "rtc session admission capacity exhausted"
        );
        assert_eq!(code_of(&refusal, RtcCode::Other), RtcCode::Capacity);
    }

    /// A session-scope offer for a session this daemon does not run: `failed`
    /// with the message it always had, and `session_ended`.
    #[tokio::test(start_paused = true)]
    async fn an_offer_for_a_session_not_running_is_refused_as_session_ended() {
        let sessions = RtcSessions::new();
        let (tx, mut rx) = mpsc::channel(4);
        sessions
            .handle_offer(
                RtcSignalBinding::new("not-running".to_owned(), "g".to_owned(), Uuid::new_v4()),
                String::new(),
                Vec::new(),
                None,
                false,
                None,
                SessionRegistry::new(),
                tx,
                None,
            )
            .await;
        let status = next_status(&mut rx);
        assert_eq!(status["status"], "failed");
        assert_eq!(status["message"], "session is not running on this daemon");
        assert_eq!(status["code"], "session_ended");
        let outcomes = sessions.outcomes().await;
        assert_eq!(
            outcomes.refused,
            BTreeMap::from([("session_ended".to_owned(), 1)])
        );
        assert!(outcomes.retired.is_empty());
    }

    /// An offer whose SDP has no ICE ufrag cannot be used: `failed` with the
    /// message it always had, and `bad_offer`.
    #[tokio::test(start_paused = true)]
    async fn an_offer_with_no_ice_ufrag_is_refused_as_a_bad_offer() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (_session, _commands) = insert_test_worker(&registry, session_id);
        let sessions = RtcSessions::new();
        let (tx, mut rx) = mpsc::channel(4);
        sessions
            .handle_offer(
                RtcSignalBinding::new("no-ufrag".to_owned(), "g".to_owned(), session_id),
                "v=0\r\n".to_owned(),
                Vec::new(),
                None,
                false,
                None,
                registry,
                tx,
                None,
            )
            .await;
        let status = next_status(&mut rx);
        assert_eq!(status["status"], "failed");
        assert_eq!(status["message"], "RTC negotiation failed");
        assert_eq!(status["code"], "bad_offer");
        assert_eq!(sessions.peer_admission.charged(), 0);
    }

    /// With every peer slot taken a session offer is refused for want of
    /// room: `failed`, the message it always had, and `capacity`. The refusal
    /// keeps its own line, and is also warned of once, with how many were
    /// refused since, at most once a minute: the failure that once went
    /// unseen for a day.
    #[tokio::test(start_paused = true)]
    async fn an_offer_with_no_slot_free_is_refused_for_capacity_and_warned_once_a_minute() {
        let (logged, guard) = pair::tests::capture_warnings("spawnd::rtc", None);
        // A second dispatcher, so a callsite another test reached first
        // still logs here.
        let _second = tracing::Dispatch::new(tracing_subscriber::registry());
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (_session, _commands) = insert_test_worker(&registry, session_id);
        let sessions = RtcSessions::new();
        let filler: Vec<_> = std::iter::from_fn(|| sessions.peer_admission.try_acquire()).collect();
        assert_eq!(filler.len(), MAX_RTC_PEERS);
        let offer = |signal_id: &str| {
            let (tx, mut rx) = mpsc::channel(4);
            let sessions = sessions.clone();
            let registry = registry.clone();
            let binding = RtcSignalBinding::new(signal_id.to_owned(), "g".to_owned(), session_id);
            async move {
                sessions
                    .handle_offer(
                        binding,
                        "v=0\r\na=ice-ufrag:abcd\r\n".to_owned(),
                        Vec::new(),
                        None,
                        false,
                        None,
                        registry,
                        tx,
                        None,
                    )
                    .await;
                next_status(&mut rx)
            }
        };
        let room = |logged: &pair::tests::Logged| {
            logged
                .lines()
                .into_iter()
                .filter(|line| line.contains("for want of room"))
                .collect::<Vec<_>>()
        };

        for signal_id in ["full-1", "full-2", "full-3"] {
            let status = offer(signal_id).await;
            assert_eq!(status["status"], "failed");
            assert_eq!(status["message"], "RTC negotiation failed");
            assert_eq!(status["code"], "capacity");
        }
        let burst = room(&logged);
        tokio::time::advance(CAPACITY_WARNING_WINDOW - Duration::from_millis(1)).await;
        offer("full-4").await;
        let within = room(&logged).len();
        tokio::time::advance(Duration::from_millis(1)).await;
        offer("full-5").await;
        let after = room(&logged);
        drop(guard);

        let line = |refused: u64| {
            format!(
                "rtc offers refused for want of room: the peer cap or the host peer cap is full refused={refused}"
            )
        };
        assert_eq!(burst.len(), 1, "{burst:#?}");
        assert!(burst[0].ends_with(&line(1)), "{}", burst[0]);
        assert_eq!(within, 1, "nothing more within the minute");
        assert_eq!(after.len(), 2, "{after:#?}");
        assert!(after[1].ends_with(&line(4)), "{}", after[1]);
        assert_eq!(
            sessions.outcomes().await.refused,
            BTreeMap::from([("capacity".to_owned(), 5)])
        );
    }

    /// A protocol-1 host offer with every peer slot taken: `failed`, still
    /// with no message, and `capacity`.
    #[tokio::test(start_paused = true)]
    async fn a_host_offer_with_no_slot_free_is_refused_for_capacity() {
        let sessions = RtcSessions::new();
        let host_id = Uuid::new_v4();
        assert!(sessions.bind_registered_host_id(host_id).await);
        let filler: Vec<_> = std::iter::from_fn(|| sessions.peer_admission.try_acquire()).collect();
        assert_eq!(filler.len(), MAX_RTC_PEERS);
        let (tx, mut rx) = mpsc::channel(4);
        sessions
            .handle_host_offer(
                test_host_signal("host-full", host_id, 1),
                "v=0\r\n".to_owned(),
                Vec::new(),
                None,
                tx,
                None,
            )
            .await;
        let status = next_status(&mut rx);
        assert_eq!(status["scope_type"], "host");
        assert_eq!(status["status"], "failed");
        assert_eq!(status["message"], serde_json::Value::Null);
        assert_eq!(status["code"], "capacity");
        assert!(sessions.host_peers.lock().await.is_empty());
    }

    /// A device's ICE restart for a connection this daemon does not have
    /// cannot be used: `failed`, still with no message, and `bad_offer`.
    #[tokio::test(start_paused = true)]
    async fn a_device_restart_of_an_unknown_connection_is_refused_as_a_bad_offer() {
        let sessions = RtcSessions::new();
        let host_id = Uuid::new_v4();
        assert!(sessions.bind_registered_host_id(host_id).await);
        let (tx, mut rx) = mpsc::channel(4);
        sessions
            .handle_device_offer(
                test_host_signal("unknown-restart", host_id, 2),
                "v=0\r\na=ice-ufrag:abcd\r\n".to_owned(),
                Vec::new(),
                None,
                true,
                [7; 32],
                SessionRegistry::new(),
                tx,
                Arc::new(|sdp| Ok(sdp.to_owned())),
            )
            .await;
        let status = next_status(&mut rx);
        assert_eq!(status["status"], "failed");
        assert_eq!(status["message"], serde_json::Value::Null);
        assert_eq!(status["code"], "bad_offer");
        assert_eq!(
            sessions.outcomes().await.refused,
            BTreeMap::from([("bad_offer".to_owned(), 1)])
        );
    }

    /// A session peer whose two channels never both open in time: `failed`,
    /// the message it always had, and `never_connected`.
    #[tokio::test(start_paused = true)]
    async fn a_session_peer_whose_channels_never_open_is_refused_as_never_connected() {
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, _commands) = insert_test_worker(&registry, session_id);
        let control = registry.control_for_binding(session).unwrap();
        let sessions = RtcSessions::new();
        let (tx, mut rx) = mpsc::channel(8);
        sessions.signaling.install(tx);
        sessions.deferred_pruned.store(true, Ordering::Release);
        let signal_id = "channels-never-open";
        let nonce = "b".repeat(32);
        let generation = format!("1:{nonce}");
        let pc = Arc::new(
            APIBuilder::new()
                .build()
                .new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let channels = Arc::new(RequiredSessionChannels::default());
        let active = Arc::new(AtomicBool::new(true));
        let close = Arc::new(PeerCloseCoordinator::default());
        let fence = Arc::new(tokio::sync::RwLock::new(()));
        sessions.peers.lock().await.insert(
            signal_id.to_owned(),
            RtcPeer {
                pc: Arc::clone(&pc),
                pair_channels: None,
                session,
                generation: generation.clone(),
                active: Arc::clone(&active),
                control: control.clone(),
                channels: Arc::clone(&channels),
                close: Arc::clone(&close),
                offer_key: None,
                remote_ufrags: Arc::new(Mutex::new(HashSet::new())),
                restart_lock: Arc::new(Mutex::new(())),
                admission: sessions.peer_admission.try_acquire().unwrap(),
                life: Default::default(),
                fence: Arc::clone(&fence),
            },
        );
        let (out_tx, _out_rx) = mpsc::channel(8);
        let _handler = session_data_channel_handler(
            &pc,
            sessions.clone(),
            BoundRtcSession {
                signaling: RtcSignalBinding {
                    signal_id: signal_id.to_owned(),
                    binding_nonce: nonce.clone(),
                    generation,
                    session_id,
                },
                session,
                control,
                trust_epoch: sessions.capture_trust_epoch(),
            },
            registry.clone(),
            sessions.controls.clone(),
            RtcCallbackGuard { active, fence },
            channels,
            close,
            None,
            None,
            None,
            out_tx,
        );
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        tokio::time::advance(REQUIRED_SESSION_CHANNEL_TIMEOUT + Duration::from_secs(1)).await;
        for _ in 0..32 {
            tokio::task::yield_now().await;
        }
        let status = next_status(&mut rx);
        assert_eq!(status["session_id"], signal_id);
        assert_eq!(status["binding_nonce"], nonce);
        assert_eq!(status["status"], "failed");
        assert_eq!(
            status["message"],
            "spawn.pty and spawn.ctl are both required"
        );
        assert_eq!(status["code"], "never_connected");
        assert_eq!(
            sessions.outcomes().await.refused,
            BTreeMap::from([("never_connected".to_owned(), 1)])
        );
        tokio::time::advance(Duration::from_millis(101)).await;
        for _ in 0..32 {
            tokio::task::yield_now().await;
        }
        let _ = pc.close().await;
    }

    /// A host peer in the host map with its reaper, as `create_host_answer`
    /// leaves one. Returns its life, which the state handler marks.
    async fn insert_reaped_host_peer(
        sessions: &RtcSessions,
        signal_id: &str,
        pc: &Arc<RTCPeerConnection>,
    ) -> Arc<PeerLife> {
        let life = Arc::new(PeerLife::default());
        sessions.host_peers.lock().await.insert(
            signal_id.to_owned(),
            HostRtcPeer {
                pair: None,
                pc: Arc::clone(pc),
                binding: HostRtcBinding {
                    host_id: Uuid::new_v4(),
                    binding_nonce: "d".repeat(32),
                    binding_generation: 1,
                    protocol: HOST_CONTROL_LABEL.to_owned(),
                    protocol_version: RTC_PROTOCOL_VERSION,
                },
                admission: sessions.peer_admission.try_acquire().unwrap(),
                life: Arc::clone(&life),
            },
        );
        sessions.install_host_reaper(pc, signal_id.to_owned(), Arc::clone(&life));
        life
    }

    /// The state a transport is in, for the reaper to read; a test transport
    /// never leaves `new` on its own.
    fn set_reported_state(
        sessions: &RtcSessions,
        pc: &Arc<RTCPeerConnection>,
        state: RTCPeerConnectionState,
    ) {
        sessions
            .reported_states
            .lock()
            .unwrap()
            .insert(Arc::as_ptr(pc) as usize, state);
    }

    /// Report `state` as the transport would: the reaper reads it from now
    /// on, and `handler`, the reaper's own, hears of the change.
    async fn report_state(
        sessions: &RtcSessions,
        pc: &Arc<RTCPeerConnection>,
        handler: &mut OnPeerConnectionStateChangeHdlrFn,
        state: RTCPeerConnectionState,
    ) {
        set_reported_state(sessions, pc, state);
        handler(state).await;
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
    }

    /// The connect timer retires only a peer that never connected — with
    /// `never_connected` and its message, "never connected", and no warning
    /// — and counts it. A peer that has connected is the state handler's
    /// whatever its state when the timer fires, and so is one whose
    /// connection is up but whose handler has not marked it yet.
    #[tokio::test(start_paused = true)]
    async fn the_connect_timer_retires_only_a_peer_that_never_connected() {
        let (logged, guard) = pair::tests::capture_warnings("spawnd::rtc", None);
        let _second = tracing::Dispatch::new(tracing_subscriber::registry());
        let sessions = RtcSessions::new();
        let (tx, mut rx) = mpsc::channel(16);
        sessions.signaling.install(tx);
        sessions.deferred_pruned.store(true, Ordering::Release);
        let connected_once = [
            ("lost-its-path", RTCPeerConnectionState::Disconnected),
            ("restarting-ice", RTCPeerConnectionState::Connecting),
            ("new-again", RTCPeerConnectionState::New),
            ("failed", RTCPeerConnectionState::Failed),
            ("closed", RTCPeerConnectionState::Closed),
        ];
        // Every transport first, so nothing awaited after the first reaper's
        // timer is set can let the paused clock run on to it.
        let mut transports = Vec::new();
        for _ in 0..connected_once.len() + 2 {
            transports.push(Arc::new(
                APIBuilder::new()
                    .build()
                    .new_peer_connection(RTCConfiguration::default())
                    .await
                    .unwrap(),
            ));
        }
        let mut transports = transports.into_iter();
        let never_came = transports.next().unwrap();
        insert_reaped_host_peer(&sessions, "never-came", &never_came).await;
        let unmarked = transports.next().unwrap();
        insert_reaped_host_peer(&sessions, "up-unmarked", &unmarked).await;
        set_reported_state(&sessions, &unmarked, RTCPeerConnectionState::Connected);
        let mut kept = vec![("up-unmarked", unmarked)];
        for ((signal_id, state), pc) in connected_once.into_iter().zip(transports) {
            let life = insert_reaped_host_peer(&sessions, signal_id, &pc).await;
            // What the state handler records when a peer connects; then the
            // state the transport is in when the timer fires.
            life.connected(Some(false));
            set_reported_state(&sessions, &pc, state);
            kept.push((signal_id, pc));
        }
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        tokio::time::advance(RTC_CONNECT_TIMEOUT + Duration::from_secs(1)).await;
        for _ in 0..32 {
            tokio::task::yield_now().await;
        }
        // The peers the timer left are live, and aged from their admission.
        assert_eq!(sessions.outcomes().await.oldest_secs, Some(31));
        let said = next_status(&mut rx);
        assert!(
            rx.try_recv().is_err(),
            "one status, for the peer that never connected"
        );
        let lines = logged.lines();
        drop(guard);

        assert_eq!(said["session_id"], "never-came");
        assert_eq!(said["status"], "unavailable");
        assert_eq!(said["message"], "never connected");
        assert_eq!(said["code"], "never_connected");
        let retired: Vec<_> = lines
            .iter()
            .filter(|line| line.contains("rtc peer retired"))
            .collect();
        assert!(retired.is_empty(), "{lines:#?}");
        {
            let hosts = sessions.host_peers.lock().await;
            assert!(!hosts.contains_key("never-came"));
            for (signal_id, _) in &kept {
                assert!(hosts.contains_key(*signal_id), "{signal_id} was retired");
            }
        }
        let outcomes = sessions.outcomes().await;
        assert_eq!(
            outcomes.retired,
            BTreeMap::from([("never_connected".to_owned(), 1)])
        );
        assert!(outcomes.refused.is_empty());
        sessions.reported_states.lock().unwrap().clear();
        let _ = never_came.close().await;
        for (_, pc) in kept {
            let _ = pc.close().await;
        }
    }

    /// Which reaper a path-loss test drives.
    #[derive(Clone, Copy, Debug)]
    enum Reaped {
        Host,
        Session,
    }

    async fn reaped_in_service(sessions: &RtcSessions, scope: Reaped, signal_id: &str) -> bool {
        match scope {
            Reaped::Host => sessions.host_peers.lock().await.contains_key(signal_id),
            Reaped::Session => sessions.peers.lock().await.contains_key(signal_id),
        }
    }

    /// Run the paused clock on to `secs` after `started`, and let what that
    /// woke run.
    async fn advance_to(started: tokio::time::Instant, secs: u64) {
        let until = started + Duration::from_secs(secs);
        tokio::time::advance(until.duration_since(tokio::time::Instant::now())).await;
        for _ in 0..32 {
            tokio::task::yield_now().await;
        }
    }

    /// A peer that connected at second 1, on a relayed pair, and lost its
    /// path at second 27, three seconds before the connect timer fires. The
    /// timer leaves it to the disconnected grace, which a loss at any other
    /// time gets: back on a path at second 35, it is in service at second
    /// 40 and after the grace has run out; never back, it is retired when
    /// the grace runs out at second 42, as `disconnected` and "stayed
    /// disconnected", and warned of once.
    async fn lose_the_path_before_the_connect_timer(scope: Reaped, reconnects: bool) {
        let (logged, guard) = pair::tests::capture_warnings("spawnd::rtc", None);
        let _second = tracing::Dispatch::new(tracing_subscriber::registry());
        let started = tokio::time::Instant::now();
        let sessions = RtcSessions::new();
        let (tx, mut rx) = mpsc::channel(8);
        sessions.signaling.install(tx);
        sessions.deferred_pruned.store(true, Ordering::Release);
        let registry = SessionRegistry::new();
        let session_id = Uuid::new_v4();
        let (session, _commands) = insert_test_worker(&registry, session_id);
        let signal_id = "lost-its-path";
        let (pc, life, mut handler) = match scope {
            Reaped::Host => {
                let pc = Arc::new(
                    APIBuilder::new()
                        .build()
                        .new_peer_connection(RTCConfiguration::default())
                        .await
                        .unwrap(),
                );
                let life = insert_reaped_host_peer(&sessions, signal_id, &pc).await;
                let handler = sessions.host_reaper_handler(
                    signal_id.to_owned(),
                    Arc::downgrade(&pc),
                    Arc::clone(&life),
                );
                (pc, life, handler)
            }
            Reaped::Session => {
                let control = registry.control_for_binding(session).unwrap();
                let generation = "generation";
                let (pc, close, _fence) =
                    insert_synthetic_peer(&sessions, signal_id, generation, session, control).await;
                let life = Arc::clone(&sessions.peers.lock().await[signal_id].life);
                let binding = RtcSignalBinding {
                    signal_id: signal_id.to_owned(),
                    binding_nonce: "b".repeat(32),
                    generation: generation.to_owned(),
                    session_id,
                };
                sessions.install_reaper(
                    &pc,
                    binding.clone(),
                    Arc::clone(&close),
                    Arc::clone(&life),
                );
                let handler = sessions.session_reaper_handler(
                    binding,
                    Arc::downgrade(&pc),
                    close,
                    Arc::clone(&life),
                );
                (pc, life, handler)
            }
        };
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        let at = |secs| advance_to(started, secs);
        let in_service = || reaped_in_service(&sessions, scope, signal_id);

        at(1).await;
        report_state(
            &sessions,
            &pc,
            &mut handler,
            RTCPeerConnectionState::Connected,
        )
        .await;
        // The relayed pair its connect line would have named.
        life.connected(Some(true));
        at(27).await;
        report_state(
            &sessions,
            &pc,
            &mut handler,
            RTCPeerConnectionState::Disconnected,
        )
        .await;
        at(31).await;
        assert!(
            rx.try_recv().is_err(),
            "{scope:?}: retired at the connect timer"
        );
        assert!(
            in_service().await,
            "{scope:?}: retired at the connect timer"
        );
        if reconnects {
            at(35).await;
            report_state(
                &sessions,
                &pc,
                &mut handler,
                RTCPeerConnectionState::Connected,
            )
            .await;
            at(40).await;
            assert!(
                rx.try_recv().is_err(),
                "{scope:?}: retired after reconnecting"
            );
            assert!(in_service().await, "{scope:?}: retired after reconnecting");
            at(45).await;
            assert!(
                rx.try_recv().is_err(),
                "{scope:?}: retired by a grace it outlived"
            );
            assert!(
                in_service().await,
                "{scope:?}: retired by a grace it outlived"
            );
            let lines = logged.lines();
            drop(guard);
            assert!(
                !lines.iter().any(|line| line.contains("rtc peer retired")),
                "{scope:?}: {lines:#?}"
            );
            assert!(sessions.outcomes().await.retired.is_empty());
        } else {
            at(41).await;
            assert!(
                rx.try_recv().is_err(),
                "{scope:?}: retired before the grace ran out"
            );
            assert!(
                in_service().await,
                "{scope:?}: retired before the grace ran out"
            );
            at(42).await;
            let said = next_status(&mut rx);
            assert!(rx.try_recv().is_err(), "{scope:?}: one status");
            let lines: Vec<_> = logged
                .lines()
                .into_iter()
                .filter(|line| line.contains("rtc peer retired"))
                .collect();
            drop(guard);
            assert_eq!(said["session_id"], signal_id);
            assert_eq!(said["status"], "unavailable");
            assert_eq!(said["message"], "stayed disconnected");
            assert_eq!(said["code"], "disconnected");
            let scope_name = match scope {
                Reaped::Host => "host",
                Reaped::Session => "session",
            };
            assert_eq!(said["scope_type"], scope_name);
            assert_eq!(lines.len(), 1, "{scope:?}: {lines:#?}");
            assert!(
                lines[0].ends_with(&format!(
                    "rtc peer retired scope=\"{scope_name}\" signal_id=\"{signal_id}\" rtc_code=\"disconnected\" lived_secs=42 relayed=true"
                )),
                "{}",
                lines[0]
            );
            assert_eq!(
                sessions.outcomes().await.retired,
                BTreeMap::from([("disconnected".to_owned(), 1)])
            );
            // Once its teardown has run, no peer is live.
            tokio::time::advance(Duration::from_millis(101)).await;
            for _ in 0..32 {
                tokio::task::yield_now().await;
            }
            assert_eq!(
                sessions.outcomes().await.oldest_secs,
                None,
                "{scope:?}: no peer is live"
            );
        }
        sessions.reported_states.lock().unwrap().clear();
        let _ = pc.close().await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_host_peer_back_on_a_path_after_the_connect_timer_stays_in_service() {
        lose_the_path_before_the_connect_timer(Reaped::Host, true).await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_host_peer_that_lost_its_path_before_the_connect_timer_is_the_graces() {
        lose_the_path_before_the_connect_timer(Reaped::Host, false).await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_session_peer_back_on_a_path_after_the_connect_timer_stays_in_service() {
        lose_the_path_before_the_connect_timer(Reaped::Session, true).await;
    }

    #[tokio::test(start_paused = true)]
    async fn a_session_peer_that_lost_its_path_before_the_connect_timer_is_the_graces() {
        lose_the_path_before_the_connect_timer(Reaped::Session, false).await;
    }

    /// A host peer whose connection closes while it is still in the host
    /// map — a protocol-1 peer whose handler refused a channel — is retired
    /// as it closes, after the connect timer as before it, whether or not
    /// its acceptor heard; and with what the acceptor watch would say.
    #[tokio::test(start_paused = true)]
    async fn a_host_peer_whose_connection_closes_in_the_map_is_retired_as_it_closes() {
        let sessions = RtcSessions::new();
        let (tx, mut rx) = mpsc::channel(8);
        sessions.signaling.install(tx);
        sessions.deferred_pruned.store(true, Ordering::Release);
        let pc = Arc::new(
            APIBuilder::new()
                .build()
                .new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        let life = insert_reaped_host_peer(&sessions, "closed-in-map", &pc).await;
        life.connected(None);
        for _ in 0..8 {
            tokio::task::yield_now().await;
        }
        tokio::time::advance(RTC_CONNECT_TIMEOUT + Duration::from_secs(10)).await;
        for _ in 0..32 {
            tokio::task::yield_now().await;
        }
        assert!(rx.try_recv().is_err());
        let _ = pc.close().await;
        for _ in 0..32 {
            tokio::task::yield_now().await;
        }
        let said = next_status(&mut rx);
        assert!(rx.try_recv().is_err(), "one status");
        assert_eq!(said["session_id"], "closed-in-map");
        assert_eq!(said["status"], "unavailable");
        assert_eq!(said["message"], "data channel acceptor ended");
        assert_eq!(said["code"], "acceptor_ended");
        assert!(sessions.host_peers.lock().await.is_empty());
    }

    /// A peer whose path the connect line could not name is warned of
    /// without one; a retirement of a peer that never connected is counted
    /// and not warned of.
    #[tokio::test(start_paused = true)]
    async fn a_retirement_warning_names_the_path_only_when_it_is_known() {
        let (logged, guard) = pair::tests::capture_warnings("spawnd::rtc", None);
        let _second = tracing::Dispatch::new(tracing_subscriber::registry());
        let sessions = RtcSessions::new();
        let connected = PeerLife::default();
        let never = PeerLife::default();
        tokio::time::advance(Duration::from_secs(90)).await;
        connected.connected(None);
        sessions.note_retired("session", "unnamed-path", RtcCode::SessionEnded, &connected);
        sessions.note_retired("session", "never", RtcCode::NeverConnected, &never);
        let lines = logged.lines();
        drop(guard);
        assert_eq!(lines.len(), 1, "{lines:#?}");
        assert!(
            lines[0].ends_with(
                "rtc peer retired scope=\"session\" signal_id=\"unnamed-path\" rtc_code=\"session_ended\" lived_secs=90"
            ),
            "{}",
            lines[0]
        );
        assert_eq!(
            sessions.outcomes().await.retired,
            BTreeMap::from([
                ("never_connected".to_owned(), 1),
                ("session_ended".to_owned(), 1)
            ])
        );
    }
}
