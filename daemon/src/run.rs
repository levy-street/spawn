//! `spawnd run` — foreground service loop. Connects WSS, registers, services
//! frames forever (with reconnect + exponential backoff).

use std::cell::Cell;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::ffi::OsString;
use std::fs;
use std::future::Future;
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::{Component, Path, PathBuf};
use std::pin::Pin;
use std::sync::mpsc as std_mpsc;
use std::sync::Arc;
use std::sync::Mutex as StdMutex;
use std::sync::Once;
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{anyhow, Context, Result};
use futures_util::StreamExt;
use tokio::process::Command;
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;

use crate::cli::RunArgs;
use crate::config;
use crate::creds::{self, CredentialRevision, StoredCreds};
use crate::proto::{
    CarriedEndorsement, HostAgentInstallResult, HostAgentStatus, HostAgentTarget, Inbound,
    Outbound, SessionCreate,
};
use crate::pty::{self, WsOutbound};
use crate::rtc::{HostRtcSignal, RtcAnswerSigner, RtcCode, RtcSessions};
use crate::sessions::{SessionLifecycleSnapshot, SessionRegistry};
use crate::worker_backend;
use crate::ws::{self, WsInbound};
use spawnd::acct_endorsement::{signature_from_wire, AcctEndorsementTranscript};
use spawnd::endorsement_chain::{
    find_valid_chain, ChainEdge, RevocationSet, DEFAULT_MAX_CHAIN_EDGES, MAX_CARRIED_ENDORSEMENTS,
};
use spawnd::host_pair_approval::account_id_bytes;
use spawnd::signed_signal::{
    public_key_from_wire, ScopeType, SenderRole, SignalKind, SignedSignalTranscript,
};
use spawnd::signed_signal_wire::{envelope_sender, verify_rtc_signal_wire, VerifiedRtcSignal};

const HEARTBEAT_INTERVAL: Duration = Duration::from_secs(30);
const WS_PING_INTERVAL: Duration = Duration::from_secs(15);
const OUTBOUND_CHANNEL_DEPTH: usize = 1024;
const TOOL_VERSION_TIMEOUT: Duration = Duration::from_secs(5);
#[cfg(unix)]
const SHELL_PATH_PROBE_TIMEOUT: Duration = Duration::from_secs(2);
/// The whole of a host agents check, from the request to the reply. The
/// server stops waiting at 15 s and answers its caller 504; inside this the
/// daemon answers with what it has found, and a probe still running then is
/// stopped.
const HOST_AGENTS_CHECK_DEADLINE: Duration = Duration::from_secs(10);
/// The part of that deadline the user's shell gets to say which PATH the
/// agents are looked up on: one shell, both modes, at their own timeout.
const HOST_AGENTS_ENV_SHARE: Duration = Duration::from_secs(4);
/// At most this many host agents checks run at once; one more waits for a
/// place within its own deadline. Only the host's owner can ask
/// (`routes/hosts.py`, `_get_owned_host`) and every ask from one owner names
/// the same agents, which `AgentCheckFlights` runs once: two covers that
/// list changing while a check runs.
const MAX_CONCURRENT_AGENT_CHECKS: usize = 2;
/// At most this many of one check's agents are probed at once; the five
/// built-in agents all are.
const MAX_AGENTS_PROBED_AT_ONCE: usize = 8;
/// How long a check's reply may wait for room on the connection it answers.
const AGENT_CHECK_REPLY_SEND_TIMEOUT: Duration = Duration::from_secs(5);
/// A probe that ran out of time is logged once per this interval for each
/// agent and probe: the clients ask every minute.
const PROBE_DEADLINE_WARN_EVERY: Duration = Duration::from_secs(600);
/// How long a program's output is read after it exits. Its own output is in
/// the pipe by then; what can hold a pipe open past this is something it
/// started and left running with the output it inherited, and the caller
/// does not wait for that (`finish_leftovers` does, until the program's own
/// timeout).
const EXITED_PROGRAM_DRAIN: Duration = Duration::from_millis(200);
const DEFAULT_SESSION_COLS: u16 = 120;
const DEFAULT_SESSION_ROWS: u16 = 32;
/// Credential storage has no portable cross-process notification primitive.
/// One daemon-wide poll schedules detection within 500 ms while keeping
/// keyring/file reads serial and avoiding one watcher per connection. The
/// separate load deadline below bounds I/O response or fatal fail-stop.
const CREDENTIAL_RELOAD_INTERVAL: Duration = Duration::from_millis(500);
/// A synchronous credential backend can block in a cross-process lock, the
/// filesystem, or a native keyring. Keep that work off Tokio and stop trusting
/// the active generation if one complete load has not replied by this bound.
const CREDENTIAL_LOAD_DEADLINE: Duration = Duration::from_secs(2);
/// Once a credential reload stops inbound work, give the write half one short
/// bounded chance to put a close frame on the wire. Dropping both split halves
/// is not reliably observed by a Windows peer under socket load; this keeps the
/// explicit close inside the existing fail-stop budget and still aborts on any
/// stalled write.
const CREDENTIAL_WS_CLOSE_TIMEOUT: Duration = Duration::from_millis(100);
const CREDENTIAL_LOADER_THREAD_NAME: &str = "spawnd-credential-loader";
const CREDENTIAL_LOADER_PANIC_DIAGNOSTIC: &[u8] =
    b"spawnd: credential loader failed; trust disabled\n";

thread_local! {
    /// Private non-user-controlled identity for the one blocking credential
    /// worker. A thread name alone can be copied by unrelated code; the panic
    /// hook therefore keys on this internal TLS marker instead.
    static IS_CREDENTIAL_LOADER_THREAD: Cell<bool> = const { Cell::new(false) };
}

static INSTALL_CREDENTIAL_LOADER_PANIC_HOOK: Once = Once::new();

fn install_credential_loader_panic_hook() {
    INSTALL_CREDENTIAL_LOADER_PANIC_HOOK.call_once(|| {
        let previous = std::panic::take_hook();
        std::panic::set_hook(Box::new(move |info| {
            let is_credential_loader = IS_CREDENTIAL_LOADER_THREAD
                .try_with(Cell::get)
                .unwrap_or(false);
            if is_credential_loader {
                // Panic hooks run before catch_unwind. Never format `info`:
                // its payload and source location can contain credential
                // backend secrets. Ignore stderr failures without panicking.
                let mut stderr = std::io::stderr().lock();
                let _ = std::io::Write::write_all(&mut stderr, CREDENTIAL_LOADER_PANIC_DIAGNOSTIC);
            } else {
                previous(info);
            }
        }));
    });
}

enum CredentialLoadReply {
    Loaded(StoredCreds),
    Failed,
}

struct CredentialLoadRequest {
    reply: oneshot::Sender<CredentialLoadReply>,
}

struct PendingCredentialLoad {
    reply: oneshot::Receiver<CredentialLoadReply>,
    deadline: tokio::time::Instant,
}

/// One daemon-wide, single-flight boundary around all blocking credential I/O.
///
/// The worker is a dedicated standard thread, not a Tokio blocking task, so a
/// backend that ignores cancellation cannot make runtime shutdown wait or
/// amplify into abandoned `spawn_blocking` jobs. The async side retains the
/// pending reply across cancellation (for example, when a WebSocket handshake
/// wins a `select!`) and never enqueues a second request while it is live. A
/// hard deadline or any worker/channel failure permanently closes the request
/// channel: callers must invalidate trust and terminate the daemon run.
struct CredentialLoader {
    requests: Option<std_mpsc::SyncSender<CredentialLoadRequest>>,
    pending: Option<PendingCredentialLoad>,
    load_deadline: Duration,
    failed: bool,
}

impl CredentialLoader {
    fn for_daemon() -> Result<Self> {
        // Preserve the ordinary initial-load warning behavior, then keep the
        // 500 ms live monitor quiet on Unix's designed file fallback.
        let mut initial = true;
        Self::start(CREDENTIAL_LOAD_DEADLINE, move || {
            if std::mem::take(&mut initial) {
                creds::load()
            } else {
                creds::load_for_live_reload()
            }
        })
    }

    fn start<F>(load_deadline: Duration, load: F) -> Result<Self>
    where
        F: FnMut() -> Result<StoredCreds> + Send + 'static,
    {
        Self::start_inner(load_deadline, load, None, None)
    }

    fn start_inner<F>(
        load_deadline: Duration,
        mut load: F,
        worker_exit: Option<std_mpsc::Sender<()>>,
        reply_attempted: Option<std_mpsc::Sender<()>>,
    ) -> Result<Self>
    where
        F: FnMut() -> Result<StoredCreds> + Send + 'static,
    {
        // Install once before the internal thread can possibly panic. The
        // captured preexisting hook remains the exact delegate for every
        // unrelated thread; no load/run swaps process-global hooks.
        install_credential_loader_panic_hook();
        // Capacity one plus the async-side `pending` slot is intentionally
        // conservative: only one request is ever sent, and `try_send` ensures
        // Tokio is never blocked even if the worker has not reached `recv`.
        let (requests, receiver) = std_mpsc::sync_channel::<CredentialLoadRequest>(1);
        thread::Builder::new()
            .name(CREDENTIAL_LOADER_THREAD_NAME.to_owned())
            .spawn(move || {
                IS_CREDENTIAL_LOADER_THREAD.with(|marker| marker.set(true));
                while let Ok(request) = receiver.recv() {
                    let loaded = catch_unwind(AssertUnwindSafe(&mut load));
                    let (reply, stop) = match loaded {
                        Ok(Ok(record)) => (CredentialLoadReply::Loaded(record), false),
                        Ok(Err(_)) | Err(_) => (CredentialLoadReply::Failed, true),
                    };
                    // When the supervisor timed out or shut down, this send
                    // drops the complete StoredCreds reply (whose Drop wipes
                    // token/private seed) and the closed request channel ends
                    // the thread without another backend invocation.
                    let reply_failed = request.reply.send(reply).is_err();
                    if let Some(reply_attempted) = reply_attempted.as_ref() {
                        let _ = reply_attempted.send(());
                    }
                    if reply_failed || stop {
                        break;
                    }
                }
                if let Some(worker_exit) = worker_exit {
                    let _ = worker_exit.send(());
                }
            })
            .context("starting bounded credential loader")?;
        Ok(Self {
            requests: Some(requests),
            pending: None,
            load_deadline,
            failed: false,
        })
    }

    #[cfg(test)]
    fn start_observed<F>(
        load_deadline: Duration,
        load: F,
        worker_exit: std_mpsc::Sender<()>,
    ) -> Result<Self>
    where
        F: FnMut() -> Result<StoredCreds> + Send + 'static,
    {
        Self::start_inner(load_deadline, load, Some(worker_exit), None)
    }

    #[cfg(test)]
    fn start_observed_replies<F>(
        load_deadline: Duration,
        load: F,
        worker_exit: std_mpsc::Sender<()>,
        reply_attempted: std_mpsc::Sender<()>,
    ) -> Result<Self>
    where
        F: FnMut() -> Result<StoredCreds> + Send + 'static,
    {
        Self::start_inner(
            load_deadline,
            load,
            Some(worker_exit),
            Some(reply_attempted),
        )
    }

    async fn load(&mut self) -> Result<StoredCreds> {
        if self.failed {
            return Err(anyhow!("credential loader is permanently unavailable"));
        }
        // A watcher future can be cancelled while this one request remains in
        // flight. Deadline precedence must be checked before polling a queued
        // reply: Tokio's `timeout_at` polls the inner future first and could
        // otherwise accept credentials that arrived only after expiry.
        if self
            .pending
            .as_ref()
            .is_some_and(|pending| tokio::time::Instant::now() >= pending.deadline)
        {
            self.fail_permanently();
            return Err(anyhow!("credential reload exceeded its hard deadline"));
        }
        if self.pending.is_none() {
            let (reply_tx, reply_rx) = oneshot::channel();
            let request = CredentialLoadRequest { reply: reply_tx };
            let sent = self
                .requests
                .as_ref()
                .ok_or_else(|| anyhow!("credential loader is permanently unavailable"))?
                .try_send(request);
            if sent.is_err() {
                self.fail_permanently();
                return Err(anyhow!("credential loader request channel failed"));
            }
            self.pending = Some(PendingCredentialLoad {
                reply: reply_rx,
                deadline: tokio::time::Instant::now() + self.load_deadline,
            });
        }

        enum AwaitedReply {
            Expired,
            Reply(Result<CredentialLoadReply, oneshot::error::RecvError>),
        }
        let awaited = {
            let pending = self.pending.as_mut().expect("pending load");
            let deadline = pending.deadline;
            let expiry = tokio::time::sleep_until(deadline);
            tokio::pin!(expiry);
            tokio::select! {
                biased;
                _ = &mut expiry => AwaitedReply::Expired,
                reply = &mut pending.reply => AwaitedReply::Reply(reply),
            }
        };
        match awaited {
            AwaitedReply::Reply(Ok(CredentialLoadReply::Loaded(record))) => {
                self.pending = None;
                Ok(record)
            }
            AwaitedReply::Reply(Ok(CredentialLoadReply::Failed)) => {
                self.fail_permanently();
                Err(anyhow!("credential loader failed"))
            }
            AwaitedReply::Reply(Err(_)) => {
                self.fail_permanently();
                Err(anyhow!("credential loader reply channel failed"))
            }
            AwaitedReply::Expired => {
                self.fail_permanently();
                Err(anyhow!("credential reload exceeded its hard deadline"))
            }
        }
    }

    fn fail_permanently(&mut self) {
        self.failed = true;
        self.pending = None;
        self.requests = None;
    }
}

struct LiveCredentialSnapshot {
    /// Token, host signing key, trust domain, and browser pins are owned as one
    /// indivisible loaded record. No live code reloads individual fields.
    record: StoredCreds,
    support_trust: Arc<crate::support::Trust>,
    revision: CredentialRevision,
    generation: u64,
    record_id: Uuid,
    server_origin: String,
    host_id: Uuid,
}

impl LiveCredentialSnapshot {
    fn initial(record: StoredCreds, configured_server: &url::Url) -> Result<Self> {
        let server_origin = creds::canonical_server_origin(configured_server.as_str())
            .context("validating configured server trust origin")?;
        Self::validated(record, server_origin, None)
    }

    fn validated(
        record: StoredCreds,
        server_origin: String,
        expected_host_id: Option<Uuid>,
    ) -> Result<Self> {
        creds::validate_live_record(&record).context("validating live credential record")?;
        let access_token = record
            .access_token
            .as_deref()
            .ok_or_else(|| anyhow!("no daemon token; run `spawnd login` first"))?;
        creds::validate_login_access_token(access_token)
            .context("validating live daemon access token")?;
        let host_id = record
            .host_id
            .context("stored credentials have no registered Host ID")?;
        if expected_host_id.is_some_and(|expected| expected != host_id) {
            return Err(anyhow!(
                "credential reload changed the registered Host ID; refusing live trust rotation"
            ));
        }
        let stored_server = record
            .server_url
            .as_deref()
            .context("stored credentials have no server trust origin")?;
        let stored_origin = creds::canonical_server_origin(stored_server)
            .context("validating stored server trust origin")?;
        if stored_origin != server_origin {
            return Err(anyhow!(
                "stored credential server origin does not match the configured server"
            ));
        }
        creds::host_identity(&record)?
            .context("stored credentials have no host signing identity")?;
        let revision = creds::credential_revision(&record)?;
        let (generation, record_id) = revision.current_parts().ok_or_else(|| {
            anyhow!(
                "stored credentials have no revisioned whole-record generation; run `spawnd login` again"
            )
        })?;
        let support_trust = Arc::new(crate::support::Trust::from_record(&record));
        Ok(Self {
            record,
            support_trust,
            revision,
            generation,
            record_id,
            server_origin,
            host_id,
        })
    }

    fn classify_reload(&self, record: StoredCreds) -> Result<Option<Self>> {
        let next = Self::validated(record, self.server_origin.clone(), Some(self.host_id))?;
        if next.revision == self.revision {
            if next.record == self.record {
                return Ok(None);
            }
            return Err(anyhow!(
                "credential contents changed without a new whole-record revision"
            ));
        }
        if next.generation <= self.generation {
            return Err(anyhow!(
                "credential generation rolled back or did not advance"
            ));
        }
        if next.record_id == self.record_id {
            return Err(anyhow!(
                "credential generation advanced without a fresh record identity"
            ));
        }
        Ok(Some(next))
    }
}

enum ServeOutcome {
    SessionEnded(SessionEnd),
    CredentialsChanged(Box<LiveCredentialSnapshot>),
}

struct SessionEnd {
    result: Result<()>,
    registered_for: Option<Duration>,
}

#[derive(Default)]
struct RevokedLoginBackoff {
    credential_generation: u64,
    refusals: usize,
}

impl RevokedLoginBackoff {
    fn after_session(
        &mut self,
        generation: u64,
        registered_for: Option<Duration>,
        refusal: Option<ws::AuthRefusal>,
    ) -> Option<Duration> {
        // The credential monitor already interrupts the sleep on a new generation.
        if generation != self.credential_generation || registered_for.is_some() {
            self.credential_generation = generation;
            self.refusals = 0;
        }
        if refusal != Some(ws::AuthRefusal::Revoked) {
            return None;
        }
        const MINUTES: [u64; 4] = [1, 5, 30, 60];
        let delay = Duration::from_secs(MINUTES[self.refusals] * 60);
        self.refusals = (self.refusals + 1).min(MINUTES.len() - 1);
        Some(delay)
    }
}

enum ActiveSessionEvent {
    SessionEnded(Result<()>),
    CredentialReload(Result<Box<LiveCredentialSnapshot>>),
}

async fn wait_for_credential_change(
    active: &LiveCredentialSnapshot,
    loader: &mut CredentialLoader,
    support: Option<&crate::support::Collector>,
) -> Result<LiveCredentialSnapshot> {
    wait_for_credential_change_with(active, CREDENTIAL_RELOAD_INTERVAL, loader, support).await
}

async fn credential_change_now(
    active: &LiveCredentialSnapshot,
    loader: &mut CredentialLoader,
    support: Option<&crate::support::Collector>,
) -> Result<Option<LiveCredentialSnapshot>> {
    credential_change_now_with(active, loader, support).await
}

// A competing wake can cancel the monitor while its backend read is in flight.
// Finish that read before a state-file lock or fsync can use up its deadline.
async fn pending_credential_change(
    active: &LiveCredentialSnapshot,
    loader: &mut CredentialLoader,
    support: Option<&crate::support::Collector>,
) -> Option<Result<LiveCredentialSnapshot>> {
    loader.pending.as_ref()?;
    credential_change_now(active, loader, support)
        .await
        .transpose()
}

async fn credential_change_now_with(
    active: &LiveCredentialSnapshot,
    loader: &mut CredentialLoader,
    support: Option<&crate::support::Collector>,
) -> Result<Option<LiveCredentialSnapshot>> {
    let observed = loader
        .load()
        .await
        .context("reloading credentials before websocket admission")
        .and_then(|record| active.classify_reload(record));
    deliver_credential_observation(active, support, &observed);
    observed
}

fn deliver_credential_observation(
    active: &LiveCredentialSnapshot,
    support: Option<&crate::support::Collector>,
    observed: &Result<Option<LiveCredentialSnapshot>>,
) {
    let Some(support) = support else {
        return;
    };
    match observed {
        Ok(Some(next)) if next.support_trust != active.support_trust => {
            support.trust(Arc::clone(&next.support_trust), None, None)
        }
        Err(_) => support.fence(),
        _ => {} // Unchanged credentials are observations, not support inputs.
    }
}

async fn wait_for_credential_change_with(
    active: &LiveCredentialSnapshot,
    poll_interval: Duration,
    loader: &mut CredentialLoader,
    support: Option<&crate::support::Collector>,
) -> Result<LiveCredentialSnapshot> {
    let start = tokio::time::Instant::now() + poll_interval;
    let mut ticker = tokio::time::interval_at(start, poll_interval);
    ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    loop {
        // The ticker is the guarantee; the notify is a latency optimization
        // that observes this daemon's own pin writes without waiting out the
        // interval.
        tokio::select! {
            _ = ticker.tick() => {}
            _ = credentials_touched_notify().notified() => {}
        }
        let observed = loader
            .load()
            .await
            .context("reloading the complete credential record")
            .and_then(|record| active.classify_reload(record));
        deliver_credential_observation(active, support, &observed);
        if let Some(next) = observed? {
            return Ok(next);
        }
    }
}

/// The soft limit on open files the daemon asks for when it starts to run.
/// Every peer connection costs a handful of descriptors, and a peer that
/// cannot bind a socket gathers no ICE candidate at all; systemd's 1024 and
/// launchd's 256 run out at a laptop's worth of sessions (#80).
const OPEN_FILE_LIMIT_TARGET: u64 = 65_536;

/// Replace this process with `path`, same argv and environment. Returns only
/// on failure.
#[cfg(unix)]
fn exec_into(path: &Path) -> std::io::Error {
    use std::os::unix::process::CommandExt;
    let mut argv = std::env::args_os();
    let argv0 = argv.next();
    let mut command = std::process::Command::new(path);
    if let Some(argv0) = argv0 {
        command.arg0(argv0);
    }
    command.args(argv);
    crate::support_log::flush_before_exit();
    command.exec()
}

fn raise_open_file_limit() {
    let ceiling = |limit: &crate::platform::OpenFileLimit| {
        limit
            .maximum
            .map_or_else(|| "unlimited".to_string(), |maximum| maximum.to_string())
    };
    // `after` is the rlimit, which on macOS 11 and later the kernel accepts
    // above its own per-process maximum (`kern.maxfilesperproc`, 24576 on
    // many Intel Macs) and enforces at the lower of the two when a file is
    // opened; the effective ceiling there can be below the number logged.
    match crate::platform::raise_open_file_limit(OPEN_FILE_LIMIT_TARGET) {
        Ok(limit) if limit.after > limit.before => tracing::info!(
            before = limit.before,
            after = limit.after,
            hard = %ceiling(&limit),
            target = OPEN_FILE_LIMIT_TARGET,
            refused = limit.refused,
            "raised the open-file limit for this daemon"
        ),
        Ok(limit) if limit.refused => tracing::debug!(
            current = limit.after,
            hard = %ceiling(&limit),
            target = OPEN_FILE_LIMIT_TARGET,
            "the kernel refused an open-file limit above what this daemon holds"
        ),
        Ok(limit) if limit.after < OPEN_FILE_LIMIT_TARGET => tracing::debug!(
            current = limit.after,
            hard = %ceiling(&limit),
            target = OPEN_FILE_LIMIT_TARGET,
            "the hard limit caps the open-file limit below the target"
        ),
        Ok(limit) => tracing::debug!(
            current = limit.after,
            hard = %ceiling(&limit),
            "the open-file limit already meets the target"
        ),
        Err(error) if error.kind() == std::io::ErrorKind::Unsupported => {}
        Err(error) => tracing::warn!(
            %error,
            target = OPEN_FILE_LIMIT_TARGET,
            "could not raise the open-file limit; sessions are capped by the inherited one"
        ),
    }
}

pub async fn run(server_cli: Option<String>, _args: RunArgs) -> Result<()> {
    // Before anything else: a daemon launched from the shared legacy pair
    // moves into the release store and, on Unix, re-executes from there, so
    // every worker it launches from here on is the worker of its own release.
    // Nothing below has run yet, so the exec loses nothing; the same PID
    // continues under its service manager.
    let config_dir = crate::config::config_dir()?;
    match crate::install::prepare_launch(&config_dir) {
        #[cfg(unix)]
        Ok(crate::install::LaunchRedirect::Exec(target)) => {
            #[cfg(unix)]
            {
                tracing::info!(target = %target.display(), "re-executing from the release store");
                let error = exec_into(&target);
                tracing::warn!(
                    %error,
                    "could not re-execute from the release store; continuing from the legacy path"
                );
            }
            #[cfg(not(unix))]
            let _ = target;
        }
        Ok(_) => {}
        Err(error) => tracing::warn!(
            %error,
            "could not move this instance into the release store; continuing from the legacy path"
        ),
    }
    // Every session costs descriptors, and the inherited limit is a laptop's
    // worth of them (#80).
    raise_open_file_limit();
    install_sighup_handler();
    #[cfg(windows)]
    crate::service::refresh_user_path()?;
    crate::update::prepare_probation()?;
    crate::update::arm_probation_deadline();
    crate::update::refresh_worker_pair_status().await;
    let mut credential_loader = CredentialLoader::for_daemon()?;
    let stored = credential_loader
        .load()
        .await
        .context("loading stored credentials")?;
    // Prefer the explicit --server flag, then $SPAWN_SERVER_URL (already
    // wired into clap), then the URL we logged in against.
    let server_url = config::server_url_for_instance(server_cli, stored.server_url.as_deref())?;
    let ws_url = crate::routes::ws_url(&server_url)?;
    let live_credentials = LiveCredentialSnapshot::initial(stored, &server_url)?;

    // The actor processes inputs lazily as they arrive; startup opens no support storage.
    // Its delivery queue already exists, so early trust/withdrawal is retained.
    let support = crate::support::Collector::start(config_dir.clone(), server_url.to_string());
    let registry = SessionRegistry::new();
    #[cfg(windows)]
    crate::service::instance_state_dir(&config_dir)?;
    #[cfg(windows)]
    crate::service::start_control_listener(&config_dir, reconnect_notify(), shutdown_notify())?;
    let task_breakaway_denied = crate::service::probe_task_breakaway(&config_dir);
    let state_store = Arc::new(crate::state::StateStore::new_with_breakaway(
        &config_dir,
        server_url.as_str(),
        task_breakaway_denied,
    ));
    crate::state::install_active(Arc::clone(&state_store));
    state_store.heartbeat(0, None);
    let rtc_sessions = RtcSessions::new();
    let state_registry = registry.clone();
    let state_rtc_sessions = rtc_sessions.clone();
    let heartbeat_store = Arc::clone(&state_store);
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_secs(30));
        interval.tick().await;
        loop {
            interval.tick().await;
            // Sessions, the RTC peer cap and what the peers have come to,
            // for `spawnd status`. Written here, on the daemon's own clock
            // and off the offer path: peers keep opening and closing through
            // a server outage, and the state file write is an fsync.
            heartbeat_store.rtc_heartbeat(
                state_registry.ids().len(),
                state_rtc_sessions.admission_gauge().await,
                state_rtc_sessions.outcomes().await,
            );
        }
    });
    // Keep the OS temp cleaner off live workers' reservation files and
    // scrollback: once at startup (the first tick is immediate), then hourly.
    tokio::spawn(async {
        let mut interval = tokio::time::interval(worker_backend::WORKER_FILE_REFRESH_INTERVAL);
        interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            interval.tick().await;
            let refreshed = tokio::task::spawn_blocking(worker_backend::refresh_worker_files)
                .await
                .unwrap_or(0);
            tracing::debug!(refreshed, "refreshed worker file timestamps");
        }
    });
    // What each Codex window is in, kept on this host so a restart after
    // Codex has gone still names its thread (`host_conv`).
    if let Some(memory) = conversation_notes() {
        let windows = registry.clone();
        let runs = registry.clone();
        tokio::spawn(crate::host_conv::watch(
            move || windows.foregrounds(),
            move |id| runs.shell_pid(id),
            memory,
        ));
    }
    supervise_connections(
        server_url,
        ws_url,
        live_credentials,
        credential_loader,
        registry,
        rtc_sessions,
        state_store,
        support,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn supervise_connections(
    server_url: url::Url,
    ws_url: url::Url,
    mut live_credentials: LiveCredentialSnapshot,
    mut credential_loader: CredentialLoader,
    registry: SessionRegistry,
    rtc_sessions: RtcSessions,
    state_store: Arc<crate::state::StateStore>,
    support: Option<crate::support::Collector>,
) -> Result<()> {
    // Process-lifetime monotonic floor for the account deny-list (device mesh
    // §3). Owned here — above the per-connection loop — so a reconnect cannot
    // reset it: a key revoked on one control connection stays revoked on every
    // later one, whatever the server's next frames say. Deliberately in-memory
    // only: the server's permanent tombstone (R10) is the durable store across
    // restarts, and a server malicious enough to withhold a revocation after a
    // daemon restart could equally have withheld it before the daemon ever
    // learned it — a local disk cache would close no attack class while adding
    // a write path into credential storage from the hostile-input WS handler.
    let mut daemon_revoked = RevocationSet::new();
    if !rtc_sessions
        .bind_registered_host_id(live_credentials.host_id)
        .await
    {
        return Err(anyhow!("could not bind the stored Host ID"));
    }

    // Ctrl-C closes only this supervisor. Session workers remain alive and
    // are adopted by the next `spawnd` process.
    let mut attempt: u32 = 0;
    let mut last_protocol_update_error: Option<Instant> = None;
    let mut last_supersession: Option<Instant> = None;
    let mut supersession_count = 0_u8;
    let mut supersession_logged = false;
    let mut unauthorized_logged = false;
    let mut revoked_login = RevokedLoginBackoff::default();

    loop {
        // A session close or backoff timer can become ready in the same
        // scheduler turn as a credential write. Never let that select race
        // carry the stale snapshot into another socket: reread the whole
        // record through the hard-deadline loader before every attempt.
        let immediate_reload = match credential_change_now(
            &live_credentials,
            &mut credential_loader,
            support.as_ref(),
        )
        .await
        {
            Ok(reload) => reload,
            Err(error) => {
                rtc_sessions.invalidate_trust_and_close_all().await;
                return Err(error);
            }
        };
        if let Some(next) = immediate_reload {
            // The prior socket-end branch may have won over a simultaneously
            // ready reload. Its ordinary close cannot authorize an offer that
            // was already waiting at RTC insertion, so advance the trust
            // epoch here before accepting the newly observed generation.
            rtc_sessions.invalidate_trust_and_close_all().await;
            live_credentials = next;
            attempt = 0;
        }
        let outcome = {
            let session_fut = serve_one_connection(
                &live_credentials,
                &ws_url,
                &registry,
                &rtc_sessions,
                &mut credential_loader,
                &mut daemon_revoked,
                support.as_ref(),
            );
            tokio::pin!(session_fut);

            tokio::select! {
                r = &mut session_fut => r,
                r = tokio::signal::ctrl_c() => {
                    r.context("ctrl-c handler")?;
                    tracing::info!("Ctrl-C received; exiting (session workers are preserved)");
                    return Ok(());
                }
                _ = shutdown_signal() => {
                    tracing::info!("graceful service shutdown requested; exiting (session workers are preserved)");
                    return Ok(());
                }
            }
        }?;
        let ended = match outcome {
            ServeOutcome::CredentialsChanged(next) => {
                tracing::info!(
                    generation = next.generation,
                    "credential generation changed; reconnecting with the new whole record"
                );
                live_credentials = *next;
                attempt = 0;
                continue;
            }
            ServeOutcome::SessionEnded(ended) => {
                if ended
                    .registered_for
                    .is_some_and(|age| age >= Duration::from_secs(60))
                {
                    attempt = 0;
                    unauthorized_logged = false;
                } else {
                    attempt = attempt.saturating_add(1);
                }
                ended
            }
        };
        let res = ended.result;
        let refusal = res.as_ref().err().and_then(ws::auth_refusal);
        let revoked_delay =
            revoked_login.after_session(live_credentials.generation, ended.registered_for, refusal);
        let (kind, detail) = if let Err(error) = &res {
            let class = ws::failure_class(error);
            let (kind, default_detail) = crate::state::connection_error_class(class);
            let detail = refusal
                .map(ws::AuthRefusal::as_str)
                .unwrap_or(default_detail);
            (kind, detail)
        } else {
            ("protocol", "socket_closed")
        };
        let revoked_deadline =
            state_store.disconnected(kind, detail, registry.ids().len(), revoked_delay);
        let protocol_required = matches!(&res, Err(error) if ws::is_protocol_required(error));
        let reconnect_now = res.as_ref().err().and_then(ws::close_disposition)
            == Some(ws::CloseDisposition::ImmediateReconnect);
        let delay = if protocol_required {
            let failure =
                match crate::update::apply_from_release(&server_url, crate::update::Mode::Daemon)
                    .await
                {
                    Ok(crate::update::HttpUpdateOutcome::Applied(applied)) => {
                        Some(crate::update::exec(applied))
                    }
                    Ok(crate::update::HttpUpdateOutcome::NoUpdate(reason)) => {
                        Some(crate::update::UpdateFailure {
                            stage: crate::update::UpdateStage::Precondition,
                            error: reason,
                        })
                    }
                    Err(failure) => Some(failure),
                };
            if let Some(failure) = failure {
                let now = Instant::now();
                let should_log = last_protocol_update_error
                    .is_none_or(|last| now.duration_since(last) >= Duration::from_secs(60 * 60));
                if should_log {
                    last_protocol_update_error = Some(now);
                    let reinstall = crate::update::reinstall_command(&server_url);
                    tracing::error!(
                        stage = failure.stage.as_str(),
                        error = failure.error,
                        reinstall = %reinstall,
                        "SPAWN D daemon cannot satisfy the server protocol; reinstall it"
                    );
                }
            }
            ws::self_update_backoff()
        } else {
            let disposition = res.as_ref().err().and_then(ws::close_disposition);
            if disposition != Some(ws::CloseDisposition::Superseded) {
                last_supersession = None;
                supersession_count = 0;
                supersession_logged = false;
            }
            match disposition {
                Some(ws::CloseDisposition::ClientBug) => {
                    return Err(anyhow!(
                        "server rejected this daemon as a client bug (close 4002)"
                    ));
                }
                Some(ws::CloseDisposition::ImmediateReconnect) => Duration::ZERO,
                Some(ws::CloseDisposition::Unauthorized) => {
                    if !unauthorized_logged {
                        unauthorized_logged = true;
                        if refusal == Some(ws::AuthRefusal::Revoked) {
                            tracing::error!(
                                class = "unauthorized",
                                "the server revoked this machine's token — see spawnd status"
                            );
                        } else {
                            tracing::error!(
                                class = "unauthorized",
                                "token expired — run spawnd login"
                            );
                        }
                    }
                    revoked_delay.unwrap_or(Duration::from_secs(60))
                }
                Some(ws::CloseDisposition::Superseded) => {
                    let now = Instant::now();
                    supersession_count = if last_supersession
                        .is_some_and(|last| now.duration_since(last) <= Duration::from_secs(60))
                    {
                        supersession_count.saturating_add(1)
                    } else {
                        1
                    };
                    last_supersession = Some(now);
                    if supersession_count >= 2 {
                        if !supersession_logged {
                            supersession_logged = true;
                            tracing::error!("another daemon instance is using these credentials");
                        }
                        Duration::from_secs(60)
                    } else {
                        ws::backoff_for_attempt(attempt.saturating_sub(1))
                    }
                }
                _ => {
                    match &res {
                        Ok(()) => tracing::info!("ws closed cleanly; reconnecting"),
                        Err(error) => tracing::warn!(
                            class = ws::failure_class(error),
                            "daemon control websocket session ended with error"
                        ),
                    }
                    if res
                        .as_ref()
                        .err()
                        .is_some_and(|error| ws::failure_class(error) == "unauthorized")
                    {
                        if !unauthorized_logged {
                            unauthorized_logged = true;
                            tracing::error!(
                                class = "unauthorized",
                                "daemon credentials were refused by the control server"
                            );
                        }
                        Duration::from_secs(60)
                    } else {
                        ws::backoff_for_attempt(attempt.saturating_sub(1))
                    }
                }
            }
        };
        tracing::info!(?delay, "reconnecting after backoff");
        if reconnect_now {
            attempt = 0;
        }
        match wait_for_retry(
            revoked_deadline,
            delay,
            &live_credentials,
            &mut credential_loader,
            support.as_ref(),
            &rtc_sessions,
            sighup_signal(),
            async { state_store.clear_pending_retry() },
        )
        .await?
        {
            RetryWake::Timer => {}
            RetryWake::Reconnect => attempt = 0,
            RetryWake::Shutdown => return Ok(()),
            RetryWake::Credentials(reloaded) => {
                live_credentials = reloaded?;
                attempt = 0;
            }
        }
    }
}

#[derive(Debug, PartialEq, Eq)]
enum RetryWake<T> {
    Timer,
    Reconnect,
    Credentials(T),
    Shutdown,
}

#[allow(clippy::too_many_arguments)]
async fn wait_for_retry(
    revoked_deadline: Option<tokio::time::Instant>,
    delay: Duration,
    active: &LiveCredentialSnapshot,
    loader: &mut CredentialLoader,
    support: Option<&crate::support::Collector>,
    rtc_sessions: &RtcSessions,
    reconnect: impl Future<Output = ()>,
    clear_pending_retry: impl Future<Output = ()>,
) -> Result<RetryWake<Result<LiveCredentialSnapshot>>> {
    let sleep = match revoked_deadline {
        Some(deadline) => tokio::time::sleep_until(deadline),
        None => tokio::time::sleep(delay),
    };
    let mut wake = tokio::select! {
        _ = sleep => RetryWake::Timer,
        reloaded = wait_for_credential_change(active, loader, support) => RetryWake::Credentials(reloaded),
        _ = reconnect => RetryWake::Reconnect,
        r = tokio::signal::ctrl_c() => {
            r.context("ctrl-c handler")?;
            tracing::info!("Ctrl-C received; exiting (session workers are preserved)");
            RetryWake::Shutdown
        }
        _ = shutdown_signal() => {
            tracing::info!("graceful service shutdown requested; exiting (session workers are preserved)");
            RetryWake::Shutdown
        }
    };
    if revoked_deadline.is_some() {
        match wake {
            RetryWake::Timer | RetryWake::Reconnect => {
                if let Some(reload) = pending_credential_change(active, loader, support).await {
                    wake = RetryWake::Credentials(reload);
                }
            }
            RetryWake::Shutdown => drop(loader.pending.take()),
            RetryWake::Credentials(_) => {}
        }
    }
    if matches!(wake, RetryWake::Credentials(_)) {
        rtc_sessions.invalidate_trust_and_close_all().await;
    }
    if revoked_deadline.is_some() {
        clear_pending_retry.await;
    }
    Ok(wake)
}

fn reconnect_notify() -> &'static tokio::sync::Notify {
    static RECONNECT: std::sync::OnceLock<tokio::sync::Notify> = std::sync::OnceLock::new();
    RECONNECT.get_or_init(tokio::sync::Notify::new)
}

fn shutdown_notify() -> &'static tokio::sync::Notify {
    static SHUTDOWN: std::sync::OnceLock<tokio::sync::Notify> = std::sync::OnceLock::new();
    SHUTDOWN.get_or_init(tokio::sync::Notify::new)
}

#[cfg(unix)]
fn install_sighup_handler() {
    tokio::spawn(async {
        let Ok(mut signal) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup())
        else {
            return;
        };
        while signal.recv().await.is_some() {
            reconnect_notify().notify_one();
        }
    });
}

#[cfg(not(unix))]
fn install_sighup_handler() {}

async fn sighup_signal() {
    reconnect_notify().notified().await;
}

async fn shutdown_signal() {
    shutdown_notify().notified().await;
}

async fn serve_one_connection(
    live_credentials: &LiveCredentialSnapshot,
    ws_url: &url::Url,
    registry: &SessionRegistry,
    rtc_sessions: &RtcSessions,
    loader: &mut CredentialLoader,
    daemon_revoked: &mut RevocationSet,
    support: Option<&crate::support::Collector>,
) -> Result<ServeOutcome> {
    let outcome = serve_one_connection_with_loader(
        live_credentials,
        ws_url,
        registry,
        rtc_sessions,
        CREDENTIAL_RELOAD_INTERVAL,
        loader,
        daemon_revoked,
        support,
    )
    .await?;
    // Only a revoked login adds a retry deadline write. Other closes keep
    // their disposition and leave the monitor read for the supervisor.
    let revoked = matches!(&outcome, ServeOutcome::SessionEnded(ended)
        if ended.result.as_ref().err().and_then(ws::auth_refusal) == Some(ws::AuthRefusal::Revoked));
    if revoked {
        if let Some(reload) = pending_credential_change(live_credentials, loader, support).await {
            rtc_sessions.invalidate_trust_and_close_all().await;
            return Ok(ServeOutcome::CredentialsChanged(Box::new(reload?)));
        }
    }
    Ok(outcome)
}

#[allow(clippy::too_many_arguments)]
async fn serve_one_connection_with_loader(
    live_credentials: &LiveCredentialSnapshot,
    ws_url: &url::Url,
    registry: &SessionRegistry,
    rtc_sessions: &RtcSessions,
    poll_interval: Duration,
    loader: &mut CredentialLoader,
    daemon_revoked: &mut RevocationSet,
    support: Option<&crate::support::Collector>,
) -> Result<ServeOutcome> {
    let _support_teardown = crate::support::Fence::connection(support);
    // Keep this boundary self-contained as well as guarding it in `run`: a
    // caller cannot open a websocket from a snapshot that was already stale
    // when the connection operation began.
    match credential_change_now_with(live_credentials, loader, support).await {
        Ok(Some(next)) => {
            rtc_sessions.invalidate_trust_and_close_all().await;
            return Ok(ServeOutcome::CredentialsChanged(Box::new(next)));
        }
        Ok(None) => {}
        Err(error) => {
            rtc_sessions.invalidate_trust_and_close_all().await;
            return Err(error);
        }
    }
    let token = live_credentials
        .record
        .access_token
        .as_deref()
        .ok_or_else(|| anyhow!("no access token"))?;

    enum ConnectOutcome<S> {
        Connected(S),
        Reloaded(Result<Box<LiveCredentialSnapshot>>),
    }
    let connect_outcome = {
        let reload_fut =
            wait_for_credential_change_with(live_credentials, poll_interval, loader, support);
        tokio::pin!(reload_fut);
        tokio::select! {
            connected = ws::connect(ws_url, token) => match connected {
                Ok(stream) => ConnectOutcome::Connected(stream),
                Err(error) => return Ok(ServeOutcome::SessionEnded(SessionEnd {
                    result: Err(error),
                    registered_for: None,
                })),
            },
            reloaded = &mut reload_fut => ConnectOutcome::Reloaded(reloaded.map(Box::new)),
        }
    };
    let stream = match connect_outcome {
        ConnectOutcome::Connected(stream) => stream,
        ConnectOutcome::Reloaded(reloaded) => {
            let reloaded = match reloaded {
                Ok(reloaded) => reloaded,
                Err(error) => {
                    rtc_sessions.invalidate_trust_and_close_all().await;
                    return Err(error);
                }
            };
            rtc_sessions.invalidate_trust_and_close_all().await;
            return Ok(ServeOutcome::CredentialsChanged(reloaded));
        }
    };
    // A durable commit can land while DNS/TCP/TLS/WebSocket negotiation is in
    // flight after the pre-connect gate. Recheck before splitting the socket,
    // registering the host, installing sinks, or accepting any control/RTC
    // frame; a stale handshake is dropped without becoming an admitted daemon
    // session.
    match credential_change_now_with(live_credentials, loader, support).await {
        Ok(Some(next)) => {
            drop(stream);
            rtc_sessions.invalidate_trust_and_close_all().await;
            return Ok(ServeOutcome::CredentialsChanged(Box::new(next)));
        }
        Ok(None) => {}
        Err(error) => {
            drop(stream);
            rtc_sessions.invalidate_trust_and_close_all().await;
            return Err(error);
        }
    }
    tracing::info!(%ws_url, "ws connected");
    crate::state::active_connected(registry.ids().len(), rtc_sessions.admission_gauge().await);

    let (write_half, read_half) = stream.split();

    // mpsc that the dispatch loop and heartbeat task push outbound frames
    // into. Per-session forwarder tasks ALSO ship into here, but indirectly:
    // each session owns its own outbox and a long-lived forwarder task; we
    // install/clear this session's `out_tx` as the forwarder's "sink" on
    // connect/disconnect so reader threads survive WS reconnects.
    let (out_tx, out_rx) = mpsc::channel::<WsOutbound>(OUTBOUND_CHANNEL_DEPTH);
    rtc_sessions.install_ws_sender(out_tx.clone());
    // Exits go out on this connection once its registration is acknowledged,
    // whatever connection their sessions started on; its heartbeats count
    // from here, since their answers confirm them (`exit_reports`).
    registry.exit_reports().connected(
        &out_tx,
        (
            live_credentials.host_id,
            live_credentials.server_origin.clone(),
        ),
    );

    // mpsc for inbound frames so we have a single dispatch loop.
    let (in_tx, mut in_rx) = mpsc::channel::<WsInbound>(256);

    let pong_count = Arc::new(std::sync::atomic::AtomicU64::new(0));
    let mut sender_task = tokio::spawn(ws::run_sender_loop(write_half, out_rx));
    let mut reader_task = tokio::spawn(ws::run_reader_loop(
        read_half,
        in_tx,
        Arc::clone(&pong_count),
    ));
    let registered_at = Arc::new(StdMutex::new(None::<Instant>));

    // First WS session of this daemon process: scan for live session workers
    // left behind by a previous instance, adopt each, and surface them in
    // `existing_sessions`. This makes daemon restart non-destructive.
    if registry.claim_discovery() {
        rediscover_existing_sessions(registry, rtc_sessions, &out_tx).await;
    }

    // The sessions' forwarders get this connection as their sink only once
    // the server has acknowledged `register` (the `Registered` arm of the
    // dispatch loop): the server drops every earlier frame with an
    // `invalid_frame` and a warning, and the foreground re-announcement for
    // every session used to be exactly that, on every reconnect.

    // Send `register`.
    let host_name = hostname::get()
        .ok()
        .and_then(|h| h.into_string().ok())
        .unwrap_or_else(|| "unknown-host".into());

    // The GPU name is the one part of the spec that needs a subprocess, so it
    // is probed off to the side and folded in whenever it lands. Registering
    // without it costs a host its GPU label until the next reconnect, which is
    // strictly better than making the connection wait on `nvidia-smi`.
    crate::host_metrics::sampler().probe_gpu();

    let update_capability = crate::update::capability();
    let live_bindings = rtc_sessions.live_bindings().await;
    // What this registration tells the server it has; the server keeps
    // exactly these and drops the rest, and the replay after the ack prunes
    // against this list, not the live map at that later moment.
    let registered_bindings = live_bindings
        .iter()
        .map(|binding| binding.session_id.clone())
        .collect::<std::collections::HashSet<_>>();
    let register = Outbound::Register {
        host_name,
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        version: crate::version::build_version(),
        daemon_tree: crate::version::daemon_tree().map(str::to_string),
        self_update: update_capability.self_update,
        self_update_blocked: update_capability.blocked.map(str::to_string),
        worker_mismatch: crate::update::worker_mismatch(),
        keeps_peers_across_reconnect: true,
        live_bindings,
        session_ice_policy: true,
        existing_sessions: registry.ids(),
        spec: crate::host_metrics::sampler().spec(),
        supports_account_chains: true,
        supports_device_connections: true,
        supports_support_log: true,
        reliable_exit_reports: true,
    };
    let register_json = serde_json::to_string(&register)?;
    out_tx
        .send(WsOutbound::json(register_json))
        .await
        .map_err(|_| anyhow!("ws sender already closed"))?;

    // Heartbeat task: also functions as the keepalive. If the write side
    // can't reach the channel (sender_task died) we know the WS is dead.
    let hb_tx = out_tx.clone();
    let flush_sessions = rtc_sessions.clone();
    let exits = registry.clone();
    let mut heartbeat_task = tokio::spawn(async move {
        let mut heartbeat = tokio::time::interval(HEARTBEAT_INTERVAL);
        let mut ping = tokio::time::interval(WS_PING_INTERVAL);
        heartbeat.tick().await;
        ping.tick().await;
        let mut pong_liveness =
            crate::ws::PongLiveness::new(pong_count.load(std::sync::atomic::Ordering::Relaxed));
        loop {
            tokio::select! {
                _ = ping.tick() => {
                    let current = pong_count.load(std::sync::atomic::Ordering::Relaxed);
                    if pong_liveness.before_ping(current) {
                        tracing::warn!("two websocket pongs missed; treating control socket as disconnected");
                        break;
                    }
                    if hb_tx.send(WsOutbound::ping()).await.is_err() {
                        tracing::warn!("websocket ping send failed; ws likely dead");
                        break;
                    }
                }
                _ = heartbeat.tick() => {
                    // A status deferred for want of channel room is retried
                    // here; a terminal one is what frees the server's binding.
                    flush_sessions.flush_deferred_statuses();
                    // So is an exit report; this heartbeat's answer then
                    // confirms it.
                    exits.exit_reports().retry();
                    let (cpu_bucket, mem_bucket) = crate::host_metrics::sampler().heartbeat_buckets();
                    let frame = match serde_json::to_string(&Outbound::HostHeartbeat {
                        cpu_bucket,
                        mem_bucket,
                    }) {
                        Ok(s) => s,
                        Err(_) => continue,
                    };
                    exits.exit_reports().heartbeat_sending(&hb_tx);
                    if hb_tx.send(WsOutbound::json(frame)).await.is_err() {
                        tracing::warn!("heartbeat send failed; ws likely dead");
                        break;
                    }
                }
            }
        }
    });

    // Race the dispatch loop against the IO tasks. Whichever finishes
    // first ends the session — this is what makes WS death reliably
    // visible even when the read-side EOF detection misbehaves at the
    // kernel/tungstenite layer. Scoped so `dispatch_fut`'s borrow of
    // `out_tx` releases before we drop it below.
    let dispatch_result = {
        if let Some(support) = support {
            support.trust(Arc::clone(&live_credentials.support_trust), None, None);
        }
        let dispatch_fut = dispatch_loop(
            &mut in_rx,
            registry,
            rtc_sessions,
            &out_tx,
            live_credentials,
            daemon_revoked,
            Arc::clone(&registered_at),
            registered_bindings,
            support,
        );
        tokio::pin!(dispatch_fut);
        tokio::select! {
            biased;
            reader = &mut reader_task => {
                let result = match reader {
                    Ok(ws::ReaderOutcome::Closed(disposition, auth_refusal)) => {
                        Err(ws::close_error_with_auth(disposition, auth_refusal))
                    }
                    Err(_) => Ok(()),
                };
                tracing::info!("ws reader task ended; ending session");
                ActiveSessionEvent::SessionEnded(result)
            }
            r = &mut dispatch_fut => ActiveSessionEvent::SessionEnded(r),
            _ = &mut sender_task => {
                tracing::info!("ws sender task ended (write error); ending session");
                ActiveSessionEvent::SessionEnded(Ok(()))
            }
            _ = &mut heartbeat_task => {
                tracing::info!("heartbeat task ended; ending session");
                ActiveSessionEvent::SessionEnded(Ok(()))
            }
            reloaded = wait_for_credential_change_with(live_credentials, poll_interval, loader, support) => {
                if let Some(support) = support { support.fence(); }
                ActiveSessionEvent::CredentialReload(reloaded.map(Box::new))
            }
            _ = sighup_signal() => {
                tracing::info!("SIGHUP received; reconnecting now");
                ActiveSessionEvent::SessionEnded(Err(ws::close_error(
                    ws::CloseDisposition::ImmediateReconnect,
                )))
            }
        }
    };

    if let Some(support) = support {
        support.fence();
    }
    // An exit from here on waits for the next registration, and one sent on
    // this connection that no heartbeat answer confirmed goes again then.
    registry.exit_reports().disconnected(&out_tx);
    // Tear down this session. A trust reload stops and joins inbound WebSocket
    // work before peer/sink cleanup so a hard loader failure cannot retain a
    // stale control transport. It then gives the write half one bounded close
    // attempt: dropping both split halves alone is not reliably observed by a
    // Windows peer under socket load, while an unbounded graceful close can
    // hang. Ordinary socket endings clear per-session sinks first; forwarders
    // keep draining bounded worker output into direct viewers and reconnect
    // catches up from worker replay.
    let credential_reload = matches!(&dispatch_result, ActiveSessionEvent::CredentialReload(_));
    if credential_reload {
        // A hard loader failure is fatal. Stop inbound transport work before
        // any potentially slow sink/peer cleanup so the stale control socket
        // can no longer deliver work after the reply deadline fires.
        heartbeat_task.abort();
        reader_task.abort();
        let _ = tokio::join!(&mut heartbeat_task, &mut reader_task);
        rtc_sessions.clear_ws_sender();
        clear_session_sinks(registry).await;
        let close_flushed = tokio::time::timeout(CREDENTIAL_WS_CLOSE_TIMEOUT, async {
            let (close, flushed) = WsOutbound::tracked_close();
            out_tx.send(close).await.map_err(|_| ())?;
            flushed.notified().await;
            Ok::<(), ()>(())
        })
        .await;
        if !matches!(close_flushed, Ok(Ok(()))) {
            tracing::warn!("credential reload websocket close exceeded its bounded window");
        }
        sender_task.abort();
        let _ = (&mut sender_task).await;
        rtc_sessions.invalidate_trust_and_close_all().await;
    } else {
        rtc_sessions.clear_ws_sender();
        clear_session_sinks(registry).await;
    }
    heartbeat_task.abort();
    reader_task.abort();
    sender_task.abort();
    drop(out_tx);
    drop(sender_task);
    drop(reader_task);
    drop(heartbeat_task);
    match dispatch_result {
        ActiveSessionEvent::SessionEnded(result) => {
            let registered_for = registered_at
                .lock()
                .expect("registered timestamp lock")
                .map(|registered| registered.elapsed());
            Ok(ServeOutcome::SessionEnded(SessionEnd {
                result,
                registered_for,
            }))
        }
        ActiveSessionEvent::CredentialReload(result) => {
            Ok(ServeOutcome::CredentialsChanged(result?))
        }
    }
}

/// Install this WS connection's outbound sender as the forwarder sink for
/// every session currently in the registry. Browser reconnects request a
/// checkpoint replay from the owning worker, so no daemon-side repaint is
/// needed; foreground reports emitted while no connection existed are
/// re-announced so the server converges without waiting for a change.
async fn install_session_sinks(registry: &SessionRegistry, out_tx: &mpsc::Sender<WsOutbound>) {
    for (session_id, control) in registry.snapshot_controls() {
        control.set_sink(out_tx.clone()).await;
        control.resend_foreground(session_id).await;
    }
}

/// Clear all forwarder sinks. Called when the session ends. Forwarders park
/// on `notified()` until a new session runs `install_session_sinks`.
async fn clear_session_sinks(registry: &SessionRegistry) {
    for (_, control) in registry.snapshot_controls() {
        control.clear_sink().await;
    }
}

// Verify an opaque signed RTC offer against this host's identity and each
// locally-approved browser pin. Returns the verified signal on the first pin
// that matches (the browser that signed it is `sender_public_key`); `None`
// when no local pin verifies it, so an unverifiable offer is never downgraded.
// Whether this daemon refuses RTC offers that carry no verified signed
// envelope.
//
// On by default (see `require_signed_rtc_offers`): an unsigned offer to a
// daemon that has never pinned the offering browser is exactly the attack
// signed signaling refuses. `SPAWND_REQUIRE_SIGNED_RTC=0` is the escape hatch
// for operators who accept raw first-contact (e.g. recovering a deployment
// whose browser identities were lost).
//
// While it is off, the browser-side pin gate still protects the operator's own
// browser from being downgraded, but does not stop a server from opening its
// own unsigned session to this daemon — so authentication soundness (P5 in
// docs/TRUST_DEVICE_MESH.md) holds only with enforcement on (assumption A7).

/// Run one blocking credential mutation off the Tokio dispatch task with the
/// exact isolation the single-flight loader uses for the same backend:
///
///  * the credential-loader thread-local marker, so a keyring/file backend
///    panic is redacted by the installed hook to the fixed diagnostic instead
///    of printing the raw payload (which can carry secret material); and
///  * a `catch_unwind`, so such a panic can never unwind across the async
///    boundary or abort the process.
///
/// `creds::load()`/`save()` reach a cross-process lock, the filesystem, and a
/// native keyring; running them inline on a Tokio task both blocks the runtime
/// and bypasses this redaction. The work is bounded by the same hard deadline
/// as a loader load: on timeout the abandoned blocking job still runs to
/// completion on its pool thread, but no longer stalls dispatch.
async fn run_isolated_credential_blocking<T, F>(work: F) -> Result<T>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    // Idempotent (`Once`): the daemon run path installs this when it builds the
    // loader, but keep the invariant independent of call order.
    install_credential_loader_panic_hook();
    let handle = tokio::task::spawn_blocking(move || {
        IS_CREDENTIAL_LOADER_THREAD.with(|marker| marker.set(true));
        let outcome = catch_unwind(AssertUnwindSafe(work));
        // Return the pooled blocking thread to a neutral identity so a later
        // unrelated blocking task on it is not mistaken for the loader and its
        // panic wrongly redacted. This always runs: `catch_unwind` returns.
        IS_CREDENTIAL_LOADER_THREAD.with(|marker| marker.set(false));
        outcome
    });
    match tokio::time::timeout(CREDENTIAL_LOAD_DEADLINE, handle).await {
        // Never format the caught payload: like the loader's diagnostic, it can
        // carry credential-backend secrets. Drop it and surface a fixed error.
        Ok(Ok(Ok(value))) => Ok(value),
        Ok(Ok(Err(_panic))) => Err(anyhow!("credential reconcile failed; trust unchanged")),
        Ok(Err(_join)) => Err(anyhow!("credential reconcile task failed; trust unchanged")),
        Err(_elapsed) => Err(anyhow!("credential reconcile exceeded its hard deadline")),
    }
}

/// Bring local browser pins in line with what the server reports.
///
/// Adoption first, then pruning: a device admitted by this very frame would
/// otherwise be dropped immediately for being absent from the id list. Only an
/// endorsement verifiable against a key already pinned here can add anything;
/// removals are taken from the server, which can only reduce access.
///
/// The backing `creds::load()`/`save()` calls run through
/// [`run_isolated_credential_blocking`], never inline on this Tokio task, so a
/// backend panic during reconcile is redacted exactly like the loader's and
/// cannot leak secret material to stderr/logs.
async fn reconcile_browser_pins(
    account_id: Option<&str>,
    proposed: Option<&[crate::proto::InboundBrowserPin]>,
    live_device_ids: Option<&[String]>,
    out_tx: &mpsc::Sender<WsOutbound>,
) {
    // Snapshot the frame into owned values on the async task; only the blocking
    // keyring/file load+save is moved off Tokio below.
    let adopt = match (account_id, proposed) {
        (Some(account), Some(proposed)) => {
            let account = account.to_owned();
            let candidates: Vec<creds::ProposedBrowserPin> = proposed
                .iter()
                .map(|pin| creds::ProposedBrowserPin {
                    device_id: pin.browser_device_id.clone(),
                    key_algorithm: pin.browser_key_algorithm.clone(),
                    public_key: pin.browser_public_key.clone(),
                    fingerprint: pin.browser_key_fingerprint.clone(),
                    endorser_public_key: pin.endorser_public_key.clone(),
                    endorsement_signature: pin.endorsement_signature.clone(),
                })
                .collect();
            Some((account, candidates))
        }
        _ => None,
    };
    // Absent the field nothing is dropped, so an older server cannot empty the
    // local pins by staying silent.
    let proposed_ids = proposed
        .unwrap_or_default()
        .iter()
        .map(|pin| pin.browser_device_id.clone())
        .collect::<Vec<_>>();
    let prune = live_device_ids.map(<[String]>::to_vec);
    if adopt.is_none() && prune.is_none() {
        return;
    }

    type ReconcileOutcomes = (
        Option<Result<Vec<creds::PinAdoptionOutcome>>>,
        Option<Result<usize>>,
    );
    let outcome = run_isolated_credential_blocking(move || -> ReconcileOutcomes {
        // Ordinary (non-panic) backend errors on one side do not skip the
        // other, matching the previous inline behavior; only a genuine panic
        // short-circuits both, which the isolation redacts and fails closed.
        let adopted = adopt.as_ref().map(|(account, candidates)| {
            creds::adopt_endorsed_browser_pins_report(account, candidates)
        });
        let removed = prune
            .as_ref()
            .map(|live| creds::prune_browser_pins_to_live_set(live));
        (adopted, removed)
    })
    .await;

    let (adopted, removed) = match outcome {
        Ok(outcomes) => outcomes,
        Err(error) => {
            tracing::warn!(
                error = format!("{error:#}"),
                "could not reconcile browser pins off the dispatch task"
            );
            send_pin_adoption_failures(out_tx, &proposed_ids, "other").await;
            return;
        }
    };

    let mut changed = false;
    match adopted {
        None => {}
        Some(Ok(outcomes)) => {
            let adopted = outcomes
                .iter()
                .filter(|outcome| outcome.newly_adopted)
                .count();
            changed |= adopted > 0;
            if adopted > 0 {
                tracing::info!(
                    adopted,
                    "adopted browser pins endorsed by an already-trusted device"
                );
            }
            for outcome in outcomes {
                let frame = match outcome.reason {
                    None => Outbound::HostPinAdopted {
                        browser_device_id: outcome.device_id,
                    },
                    Some(reason) => Outbound::HostPinAdoptFailed {
                        browser_device_id: outcome.device_id,
                        reason: reason.to_string(),
                    },
                };
                if let Ok(frame) = serde_json::to_string(&frame) {
                    let _ = out_tx.send(WsOutbound::json(frame)).await;
                }
            }
        }
        Some(Err(error)) => {
            tracing::warn!(
                error = format!("{error:#}"),
                "could not adopt endorsed browser pins"
            );
            send_pin_adoption_failures(out_tx, &proposed_ids, "other").await;
        }
    }
    match removed {
        None | Some(Ok(0)) => {}
        Some(Ok(removed)) => {
            changed = true;
            tracing::warn!(removed, "dropped browser pins the server no longer lists");
        }
        Some(Err(error)) => tracing::warn!(
            error = format!("{error:#}"),
            "could not reconcile browser pins against the server"
        ),
    }
    if changed {
        // A revocation (or adoption) this daemon just wrote must reach the
        // in-memory verifier snapshot now, not on the next poll tick: nudge
        // the credential-change waiter so the ~500 ms stale-pin window (during
        // which a revoked browser's signed offers still verify) collapses to
        // the reload itself.
        credentials_touched_notify().notify_one();
    }
}

async fn send_pin_adoption_failures(
    out_tx: &mpsc::Sender<WsOutbound>,
    device_ids: &[String],
    reason: &str,
) {
    for browser_device_id in device_ids {
        let frame = Outbound::HostPinAdoptFailed {
            browser_device_id: browser_device_id.clone(),
            reason: reason.to_owned(),
        };
        if let Ok(frame) = serde_json::to_string(&frame) {
            let _ = out_tx.send(WsOutbound::json(frame)).await;
        }
    }
}

/// Wakes the credential-change poller immediately after a local write that
/// must be observed promptly (browser-pin adoption/revocation). At most one
/// session loop waits at a time; a missed wake degrades to the poll interval.
fn credentials_touched_notify() -> &'static tokio::sync::Notify {
    static CREDENTIALS_TOUCHED: std::sync::OnceLock<tokio::sync::Notify> =
        std::sync::OnceLock::new();
    CREDENTIALS_TOUCHED.get_or_init(tokio::sync::Notify::new)
}

/// The account chained endorsements are scoped to (device mesh §3).
///
/// The server names one on every `registered` / `host.browser_pins` frame,
/// and that used to be taken as read. This host's own pins hold a better
/// answer: the account id each browser approval was signed over, re-verified
/// on load (`StoredCreds::proven_account_id`). A wrong account could only
/// ever deny the chain path — it matches no legitimate chain — never grant
/// one, so nothing here was exploitable; but a server-controlled input to a
/// trust decision is one thing fewer to reason about when the local copy
/// wins. The server's value fills in only while no pin carries a proof.
fn resolve_daemon_account(proven: Option<[u8; 16]>, reported: Option<&str>) -> Option<[u8; 16]> {
    let reported = reported.and_then(|value| account_id_bytes(value).ok());
    match (proven, reported) {
        (Some(local), Some(server)) => {
            if local != server {
                tracing::warn!(
                    "server named a different account for this host than its own approval proofs do; keeping the proven one"
                );
            }
            Some(local)
        }
        (Some(local), None) => Some(local),
        (None, server) => server,
    }
}

fn require_signed_rtc_offers() -> bool {
    // Enforcement is the default: an unsigned offer to a daemon that has never
    // pinned the offering browser is exactly the attack signed signaling
    // exists to refuse. `SPAWND_REQUIRE_SIGNED_RTC=0` (or `false`) is the
    // explicit escape hatch for operators who accept raw first-contact
    // connections — e.g. while recovering a deployment whose every browser
    // identity was lost.
    !std::env::var_os("SPAWND_REQUIRE_SIGNED_RTC")
        .is_some_and(|value| value == "0" || value == "false")
}

/// The fingerprint of whoever signed a refused offer, for the console line the
/// operator is standing in front of. The envelope failed verification, so this
/// is the sender's own unverified claim about itself — useful only for naming
/// the device to approve, never for a trust decision.
fn claimed_offer_fingerprint(envelope: &str) -> Option<String> {
    let parsed: serde_json::Value = serde_json::from_str(envelope).ok()?;
    let claimed = parsed.get("sender_identity_public_key")?.as_str()?;
    public_key_from_wire(claimed).ok()?;
    creds::browser_key_fingerprint(claimed).ok()
}

/// Answer a refused RTC offer instead of dropping it.
///
/// A daemon that simply `continue`s leaves the browser watching an indefinite
/// "connecting" spinner: the relay has a live binding, no answer ever arrives,
/// and nothing distinguishes an unapproved device from a host that is asleep.
/// Echoing the offer's own routing tuple is what lets the relay match this
/// status to that binding and forward it.
#[allow(clippy::too_many_arguments)]
fn refuse_rtc_offer(
    out_tx: &mpsc::Sender<WsOutbound>,
    rtc_sessions: &RtcSessions,
    signal_id: &str,
    binding_nonce: Option<&String>,
    scope_type: Option<&String>,
    scope_id: Option<Uuid>,
    protocol: Option<&String>,
    protocol_version: Option<u16>,
    message: &str,
    code: RtcCode,
) {
    // Without the nonce the relay cannot bind the status to the offer, so
    // there is nobody to tell.
    let Some(nonce) = binding_nonce else {
        return;
    };
    rtc_sessions.note_refused(code);
    let frame = Outbound::RtcStatus {
        session_id: signal_id.to_string(),
        binding_nonce: Some(nonce.clone()),
        scope_type: scope_type.cloned(),
        scope_id,
        protocol: protocol.cloned(),
        protocol_version,
        status: "failed".to_string(),
        message: Some(message.to_string()),
        code: Some(code.as_str().to_owned()),
    };
    if let Ok(text) = serde_json::to_string(&frame) {
        let _ = out_tx.try_send(WsOutbound::json(text));
    }
}

/// The code for a signed offer no pin and no chain admitted. Only a verdict
/// on the offering device is `not_approved`. A host that cannot read its own
/// identity refuses every signed offer for its own fault (`other`), and an
/// envelope whose claimed sender cannot be read names no device to judge
/// (`bad_offer`). The verifier says only that it refused, not why, so an
/// envelope whose sender reads but that is otherwise malformed, too large, or
/// of an algorithm or version this daemon does not accept is still
/// `not_approved`.
fn unadmitted_offer_code(record: &StoredCreds, claimed_sender: Option<&str>) -> RtcCode {
    let host_key = creds::host_identity(record)
        .ok()
        .flatten()
        .and_then(|identity| public_key_from_wire(&identity.public_key).ok());
    if host_key.is_none() {
        RtcCode::Other
    } else if claimed_sender.is_none() {
        RtcCode::BadOffer
    } else {
        RtcCode::NotApproved
    }
}

const RTC_REFUSED_UNPINNED_BROWSER: &str =
    "This host has not approved this device. Approve it from a device this host already trusts, or pair the host again.";

fn verify_signed_rtc_offer(envelope: &str, record: &StoredCreds) -> Option<VerifiedRtcSignal> {
    let host_identity = creds::host_identity(record).ok().flatten()?;
    let host_key = public_key_from_wire(&host_identity.public_key).ok()?;
    for pin in record.browser_pins() {
        let Ok(browser_key) = public_key_from_wire(pin.public_key()) else {
            continue;
        };
        if let Ok(verified) = verify_rtc_signal_wire(envelope, &browser_key, &host_key) {
            return Some(verified);
        }
    }
    None
}

/// Reconstruct verifiable endorsement edges from the wire form carried on an
/// offer. Malformed edges are dropped rather than fatal — the chain search
/// simply won't use them, and a genuine chain is unaffected.
fn parse_carried_endorsements(carried: &[CarriedEndorsement]) -> Vec<ChainEdge> {
    carried
        .iter()
        .filter_map(|edge| {
            let transcript = AcctEndorsementTranscript::from_wire(
                &edge.account_id,
                &edge.endorser_public_key,
                &edge.endorsed_public_key,
                &edge.endorsed_device_id,
            )
            .ok()?;
            let signature = signature_from_wire(&edge.signature).ok()?;
            Some(ChainEdge {
                transcript,
                signature,
            })
        })
        .collect()
}

/// Admit a signed RTC offer either because the offering key is directly pinned
/// (the shipped single-hop path) or because it reaches one of this host's pins —
/// its anchors — through a carried account-endorsement chain (device mesh §3).
///
/// The chain path still proves possession: the offer must verify against its own
/// claimed sender key (an EUF-CMA signature that binds the offer's DTLS
/// fingerprint), exactly as the direct path proves it against a pinned key.
/// `find_valid_chain` then decides whether that proven-possessed key is trusted
/// for this account. So the server, holding no private key, can neither sign a
/// valid offer nor forge a chain edge; carried edges only ever *extend reach*,
/// never grant it. `None` (falling through to the caller's rejection) whenever
/// the account is unknown, no edges are carried, or no chain reaches an anchor.
fn verify_signed_rtc_offer_admitted(
    envelope: &str,
    record: &StoredCreds,
    account_id: Option<&[u8; 16]>,
    revoked: &RevocationSet,
    carried: &[CarriedEndorsement],
) -> Option<VerifiedRtcSignal> {
    // Fast path: a directly-pinned browser key.
    if let Some(verified) = verify_signed_rtc_offer(envelope, record) {
        // Fail-closed: a revoked key never connects, even if a pin still lingers
        // (the deny-list is delivered independently of pin reconciliation).
        if revoked.contains(&verified.sender_public_key().to_bytes()) {
            tracing::warn!(reason = "revoked-pinned-key", "signed RTC offer refused");
            return None;
        }
        return Some(verified);
    }
    // Chain path only when the offer carries edges and we know our own account.
    // Each refusal names its reason: an uninformative reject line made a real
    // admission failure undiagnosable in the field.
    let Some(account_id) = account_id else {
        tracing::warn!(reason = "no-account-anchor", "signed RTC offer refused");
        return None;
    };
    if carried.is_empty() {
        tracing::warn!(
            reason = "no-carried-endorsements",
            "signed RTC offer refused"
        );
        return None;
    }
    // Independent daemon-side cap, before any parse or signature work. The
    // honest relay bounds carried sets to the same 64, so an over-cap list only
    // ever comes from a party driving this socket directly; the wire
    // deserializer already refuses such frames, and this re-check keeps the
    // bound local to the admission path (defense in depth, named refusal).
    if carried.len() > MAX_CARRIED_ENDORSEMENTS {
        tracing::warn!(
            reason = "carried-endorsements-over-cap",
            carried = carried.len(),
            max = MAX_CARRIED_ENDORSEMENTS,
            "signed RTC offer refused"
        );
        return None;
    }
    let Some(host_identity) = creds::host_identity(record).ok().flatten() else {
        tracing::warn!(reason = "no-host-identity", "signed RTC offer refused");
        return None;
    };
    let Ok(host_key) = public_key_from_wire(&host_identity.public_key) else {
        tracing::warn!(reason = "bad-host-key", "signed RTC offer refused");
        return None;
    };
    // Verify against the sender the envelope CLAIMS: this proves possession of
    // that private key. Only a proven-possessed key is a candidate for a chain.
    let Ok(claimed_sender) = envelope_sender(envelope) else {
        tracing::warn!(
            reason = "unreadable-envelope-sender",
            "signed RTC offer refused"
        );
        return None;
    };
    let Ok(verified) = verify_rtc_signal_wire(envelope, &claimed_sender, &host_key) else {
        tracing::warn!(
            reason = "envelope-verification-failed",
            "signed RTC offer refused"
        );
        return None;
    };
    let anchors: Vec<_> = record
        .browser_pins()
        .iter()
        .filter_map(|pin| public_key_from_wire(pin.public_key()).ok())
        .collect();
    let edges = parse_carried_endorsements(carried);
    // find_valid_chain rejects any chain whose keys (anchor, intermediates, or
    // the connecting key) are on the deny-list.
    match find_valid_chain(
        account_id,
        &anchors,
        revoked,
        verified.sender_public_key(),
        &edges,
        DEFAULT_MAX_CHAIN_EDGES,
    ) {
        Ok(()) => Some(verified),
        Err(error) => {
            tracing::warn!(
                reason = "no-valid-chain",
                ?error,
                sender = %short_key(verified.sender_public_key()),
                carried = carried.len(),
                parsed_edges = edges.len(),
                anchors = anchors.len(),
                "signed RTC offer refused"
            );
            None
        }
    }
}

/// First bytes of a key, hex, for log correlation (never a trust input).
fn short_key(key: &ed25519_dalek::VerifyingKey) -> String {
    key.to_bytes()[..6]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

#[cfg(test)]
pub(crate) fn support_test_connection_admission(revoked: &RevocationSet) -> bool {
    use base64::Engine;
    use spawnd::signed_signal_wire::{sign_rtc_signal_wire, RtcProtocol};
    let signer = ed25519_dalek::SigningKey::from_bytes(&[7; 32]);
    let host = ed25519_dalek::SigningKey::from_bytes(&[5; 32]);
    let key = spawnd::signed_signal::public_key_to_wire(&signer.verifying_key());
    let mut record = StoredCreds::default();
    record.host_private_key_seed =
        Some(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode([5; 32]));
    let pin = creds::browser_pin_from_approval(
        &Uuid::from_bytes([2; 16]).to_string(),
        "ed25519",
        &key,
        &creds::browser_key_fingerprint(&key).unwrap(),
    )
    .unwrap();
    creds::merge_browser_pin(&mut record, pin).unwrap();
    let offer = SignedSignalTranscript::new(
        SignalKind::Offer,
        2,
        Uuid::from_bytes([3; 16]).to_string(),
        ScopeType::Session,
        Uuid::from_bytes([4; 16]).to_string(),
        SenderRole::Browser,
        host.verifying_key().to_bytes(),
        "v=0\r\n",
    )
    .unwrap();
    let wire = sign_rtc_signal_wire(&signer, RtcProtocol::Session, &offer).unwrap();
    verify_signed_rtc_offer_admitted(&wire, &record, None, revoked, &[]).is_some()
}

/// Support uses the same direct-pin/chain rule as connection admission, with
/// verified device attribution. Keep the connection path above unchanged.
pub(crate) fn admitted_device(
    signer: &ed25519_dalek::VerifyingKey,
    pins: &[creds::BrowserPin],
    account_id: Option<&[u8; 16]>,
    revoked: &RevocationSet,
    carried: &[CarriedEndorsement],
    device: Option<Uuid>,
) -> bool {
    if let Some(pin) = pins
        .iter()
        .find(|pin| public_key_from_wire(pin.public_key()).ok().as_ref() == Some(signer))
    {
        return !revoked.contains(&signer.to_bytes())
            && device.is_none_or(|id| id == pin.device_id());
    }
    let Some(account_id) = account_id else {
        return false;
    };
    if carried.is_empty() || carried.len() > MAX_CARRIED_ENDORSEMENTS {
        return false;
    }
    let anchors: Vec<_> = pins
        .iter()
        .filter_map(|pin| public_key_from_wire(pin.public_key()).ok())
        .collect();
    let mut edges = parse_carried_endorsements(carried);
    if let Some(device) = device {
        edges.retain(|edge| {
            edge.transcript.endorsed_public_key != signer.to_bytes()
                || edge.transcript.endorsed_device_id == *device.as_bytes()
        });
    }
    find_valid_chain(
        account_id,
        &anchors,
        revoked,
        signer,
        &edges,
        DEFAULT_MAX_CHAIN_EDGES,
    )
    .is_ok()
}

/// Build the deny-list from the wire keys the server delivers. Malformed keys
/// are skipped (they can never be a valid connecting key anyway).
fn revocation_set_from_wire(keys: Option<&[String]>) -> RevocationSet {
    let mut set = RevocationSet::new();
    for key in keys.into_iter().flatten() {
        if let Ok(verifying) = public_key_from_wire(key) {
            set.insert(verifying.to_bytes());
        }
    }
    set
}

/// Build the owned answer signer for a verified signed offer. The answer
/// transcript reuses the verified offer's exact session, scope, and protocol,
/// and binds the browser (offer sender) as the intended peer. `None` only when
/// the host identity has gone away.
fn build_rtc_answer_signer(
    record: &StoredCreds,
    verified: &VerifiedRtcSignal,
) -> Result<Option<RtcAnswerSigner>> {
    let Some(host_signer) = creds::host_rtc_answer_signer(record)? else {
        return Ok(None);
    };
    let protocol = verified.protocol();
    let transcript = verified.transcript();
    let protocol_version = transcript.protocol_version();
    let scope_type = transcript.scope_type();
    let scope_id = transcript.scope_id().to_string();
    let session_id = transcript.session_id().to_string();
    let peer_bytes = verified.sender_public_key().to_bytes();
    let signer: RtcAnswerSigner = Arc::new(move |local_sdp: &str| -> Result<String> {
        let answer = SignedSignalTranscript::new(
            SignalKind::Answer,
            protocol_version,
            session_id.clone(),
            scope_type,
            scope_id.clone(),
            SenderRole::Daemon,
            peer_bytes,
            local_sdp,
        )
        .context("building signed RTC answer transcript")?;
        host_signer.sign(protocol, &answer)
    });
    Ok(Some(signer))
}

async fn handle_daemon_update(
    server_origin: url::Url,
    request_id: String,
    request: crate::update::UpdateRequest,
    out_tx: mpsc::Sender<WsOutbound>,
) {
    let tree = request.tree.clone();
    let version_before = crate::version::build_version();
    match crate::update::apply(&server_origin, request).await {
        Ok(applied) => {
            let result = Outbound::DaemonUpdateResult {
                request_id,
                ok: true,
                tree,
                version_before,
                stage: None,
                error: None,
            };
            if let Ok(serialized) = serde_json::to_string(&result) {
                let flushed = tokio::time::timeout(Duration::from_secs(2), async {
                    let (frame, frame_flushed) = WsOutbound::tracked_json(serialized);
                    out_tx.send(frame).await.map_err(|_| ())?;
                    frame_flushed.notified().await;
                    let (close, close_flushed) = WsOutbound::tracked_close();
                    out_tx.send(close).await.map_err(|_| ())?;
                    close_flushed.notified().await;
                    Ok::<(), ()>(())
                })
                .await;
                if !matches!(flushed, Ok(Ok(()))) {
                    tracing::warn!(
                        stage = crate::update::UpdateStage::Exec.as_str(),
                        "self-update result flush exceeded its bounded window"
                    );
                }
            }
            let failure = crate::update::exec(applied);
            tracing::error!(
                stage = failure.stage.as_str(),
                error = failure.error,
                "SPAWN D daemon self-update failed"
            );
        }
        Err(failure) => {
            tracing::warn!(
                stage = failure.stage.as_str(),
                error = failure.error,
                "SPAWN D daemon self-update failed"
            );
            let result = Outbound::DaemonUpdateResult {
                request_id,
                ok: false,
                tree,
                version_before,
                stage: Some(failure.stage.as_str().to_string()),
                error: Some(failure.error.to_string()),
            };
            if let Ok(serialized) = serde_json::to_string(&result) {
                let _ = out_tx.send(WsOutbound::json(serialized)).await;
            }
        }
    }
}

type RtcSignalJob = Pin<Box<dyn Future<Output = ()> + Send>>;

fn enqueue_rtc_job(
    tasks: &mut HashMap<String, mpsc::UnboundedSender<RtcSignalJob>>,
    signal_id: String,
    job: RtcSignalJob,
) {
    let sender = tasks.entry(signal_id).or_insert_with(|| {
        let (sender, mut receiver) = mpsc::unbounded_channel::<RtcSignalJob>();
        tokio::spawn(async move {
            while let Some(job) = receiver.recv().await {
                job.await;
            }
        });
        sender
    });
    let _ = sender.send(job);
}

#[allow(clippy::too_many_arguments)]
async fn dispatch_loop(
    in_rx: &mut mpsc::Receiver<WsInbound>,
    registry: &SessionRegistry,
    rtc_sessions: &RtcSessions,
    out_tx: &mpsc::Sender<WsOutbound>,
    live_credentials: &LiveCredentialSnapshot,
    daemon_revoked: &mut RevocationSet,
    registered_at: Arc<StdMutex<Option<Instant>>>,
    registered_bindings: std::collections::HashSet<String>,
    support: Option<&crate::support::Collector>,
) -> Result<()> {
    let mut rtc_tasks: HashMap<String, mpsc::UnboundedSender<RtcSignalJob>> = HashMap::new();
    // This host's account, as canonical UUID bytes. Used to scope carried
    // endorsement chains at connect (device mesh §3). A wrong/absent value only
    // denies the chain path — it never grants — so a lying server can at most
    // withhold chained admission, not forge it. Even so, the local pins carry
    // the answer (`resolve_daemon_account`), so the server's word is only
    // used while no pin carries an approval proof.
    let proven_account = live_credentials
        .record
        .proven_account_id()
        .and_then(|value| account_id_bytes(&value).ok());
    let mut daemon_account: Option<[u8; 16]> = proven_account;
    // `daemon_revoked` is the account deny-list (device mesh §3): keys the
    // server reports as revoked, subtracted from acceptance. Fail-closed and
    // subtract-only — it can only reject a connection, never admit one, so
    // server authority over it is safe. It is owned by the supervisor, not this
    // connection, and every delivered list is UNIONED in (`absorb`), never
    // assigned: once a key is revoked it stays revoked for the life of the
    // process even if a later frame — or a later connection — omits it. The
    // durable backstop across restarts is the server's permanent tombstone
    // (R10); this floor removes the in-process half of the P3′ residual.
    while let Some(msg) = in_rx.recv().await {
        match msg {
            WsInbound::Closed {
                disposition,
                auth_refusal,
            } => {
                return Err(ws::close_error_with_auth(disposition, auth_refusal));
            }
            WsInbound::Json(frame) => match *frame {
                Inbound::Registered {
                    support: update,
                    browser_device_ids,
                    revoked_browser_keys,
                    host_id,
                    access_token,
                    account_id,
                    browser_pins,
                    late_exit_reports,
                } => {
                    if let Some(support) = support {
                        support.update(&update);
                    }
                    if host_id != live_credentials.host_id {
                        return Err(anyhow!("server registered daemon as an unexpected host"));
                    }
                    if !rtc_sessions.bind_registered_host_id(host_id).await {
                        return Err(anyhow!("server registered daemon as an unexpected host"));
                    }
                    tracing::info!(%host_id, "registered with server");
                    *registered_at.lock().expect("registered timestamp lock") =
                        Some(Instant::now());
                    // Install this connection's sink for every session's
                    // forwarder so PTY bytes route here. (Reattach-discovered
                    // sessions don't have a sink yet; sessions from prior WS
                    // connections had a stale sink to overwrite.) Only now:
                    // anything sent before this acknowledgement the server
                    // refuses.
                    install_session_sinks(registry, out_tx).await;
                    // Exits this connection's predecessors could not deliver
                    // or did not see confirmed, before any frame this loop
                    // reads next: a restart arriving after this
                    // acknowledgement finds them already sent. A server that
                    // does not say it takes late reports gets only those
                    // that never went out.
                    registry
                        .exit_reports()
                        .registered(out_tx, late_exit_reports);
                    crate::update::registered(out_tx).await;
                    // Spawned, never awaited: this can sit for two minutes
                    // waiting on a person, and the dispatch loop is how every
                    // other frame on this socket gets handled.
                    tokio::spawn(prime_macos_permissions_once());
                    if let Some(access_token) = access_token {
                        let persisted = run_isolated_credential_blocking(move || {
                            creds::replace_access_token(&access_token)
                        })
                        .await;
                        match persisted {
                            Ok(Ok(())) => credentials_touched_notify().notify_one(),
                            Ok(Err(error)) | Err(error) => tracing::warn!(
                                error = format!("{error:#}"),
                                "could not persist rotated daemon token"
                            ),
                        }
                    }
                    rtc_sessions
                        .reannounce_live_statuses(&registered_bindings)
                        .await;
                    daemon_account = resolve_daemon_account(proven_account, account_id.as_deref());
                    let newly_revoked = daemon_revoked
                        .absorb(revocation_set_from_wire(revoked_browser_keys.as_deref()));
                    reconcile_browser_pins(
                        account_id.as_deref(),
                        browser_pins.as_deref(),
                        browser_device_ids.as_deref(),
                        out_tx,
                    )
                    .await;
                    if newly_revoked {
                        // RTC channels are peer-to-peer and can outlive a
                        // control-WS reconnect, so a device revoked while this
                        // daemon was disconnected must lose its live channel at
                        // re-registration, not keep it (R1). On the first
                        // registration of a fresh process no sessions exist and
                        // this is a no-op.
                        tracing::info!(
                            "revocations learned at registration: closing live RTC sessions for re-admission"
                        );
                        rtc_sessions.invalidate_trust_and_close_all().await;
                    }
                }
                Inbound::HostBrowserPins {
                    account_id,
                    browser_pins,
                    support: update,
                    browser_device_ids,
                    revoked_browser_keys,
                } => {
                    if let Some(support) = support {
                        support.update(&update);
                    }
                    // Pushed when the set changes, so endorsing OR revoking a
                    // device takes effect immediately instead of waiting for the
                    // daemon to happen to reconnect -- which could be hours.
                    daemon_account = resolve_daemon_account(proven_account, account_id.as_deref());
                    // Union, never replace: a shorter or absent pushed list must
                    // not un-revoke (the deny-list is add-only end to end, R10;
                    // a shrinking frame can only mean a withholding server).
                    let newly_revoked = daemon_revoked
                        .absorb(revocation_set_from_wire(revoked_browser_keys.as_deref()));
                    reconcile_browser_pins(
                        account_id.as_deref(),
                        browser_pins.as_deref(),
                        browser_device_ids.as_deref(),
                        out_tx,
                    )
                    .await;
                    if newly_revoked {
                        // R1: a device revoked mid-session must lose its live
                        // channel NOW, not only be blocked from new connects.
                        // Close every session and force re-admission under the
                        // new deny-list: the revoked device's re-offer is
                        // rejected while legitimate devices reconnect. Blunt but
                        // fail-closed and reuses the trust-invalidation path; a
                        // future refinement could tear down only sessions whose
                        // chain includes a revoked key by tracking admitting keys
                        // per session.
                        tracing::info!(
                            "revocation update: closing live RTC sessions for re-admission"
                        );
                        rtc_sessions.invalidate_trust_and_close_all().await;
                    }
                }
                Inbound::HostSupportLogConsent { support: update } => {
                    if let Some(support) = support {
                        support.update(&update);
                    }
                }
                Inbound::SupportLogCollect {
                    request_id,
                    since_seconds,
                } => {
                    if let Some(support) = support {
                        support.collect(request_id, since_seconds);
                    }
                }
                Inbound::Error { code, frame_type } => {
                    // The server refusing something this daemon sent. It used
                    // to arrive as an unparseable frame and vanish into
                    // "discarding malformed JSON daemon control frame", which
                    // is how a daemon whose every RTC answer was being refused
                    // still looked, from its own log, like a daemon with
                    // nothing to say.
                    tracing::warn!(
                        %code,
                        frame_type = %frame_type
                            .as_ref()
                            .map(ToString::to_string)
                            .unwrap_or_else(|| "unknown".to_owned()),
                        "the server refused a frame this daemon sent"
                    );
                }
                Inbound::HostHeartbeat => {
                    tracing::trace!("host heartbeat ack");
                    // The server handles a connection's frames in order, so
                    // everything sent before that heartbeat has been dealt
                    // with, exit reports included.
                    registry.exit_reports().heartbeat_answered(out_tx);
                }
                Inbound::HostPing { request_id } => {
                    if let Ok(frame) = serde_json::to_string(&Outbound::HostPong { request_id }) {
                        let _ = out_tx.send(WsOutbound::json(frame)).await;
                    }
                }
                Inbound::DaemonUpdate {
                    request_id,
                    version,
                    tree,
                    target,
                    spawnd,
                    spawn_worker,
                    allow_downgrade,
                } => {
                    let server_origin = live_credentials
                        .server_origin
                        .parse::<url::Url>()
                        .expect("validated server origin remains a URL");
                    let out_tx = out_tx.clone();
                    let update_request_id = request_id.clone();
                    tokio::spawn(handle_daemon_update(
                        server_origin,
                        request_id,
                        crate::update::UpdateRequest {
                            request_id: Some(update_request_id),
                            version,
                            tree,
                            target,
                            spawnd,
                            spawn_worker,
                            allow_downgrade,
                        },
                        out_tx,
                    ));
                }
                Inbound::HostAgentsCheck {
                    request_id,
                    targets,
                } => {
                    // Off the loop, like an update: a check runs programs
                    // for seconds, and this loop is how every other frame
                    // on the socket — offers, pings, session frames — is
                    // read. The reply is matched by its request id.
                    AgentCheckFlights::global().request(
                        request_id,
                        targets,
                        out_tx.clone(),
                        tokio::time::Instant::now() + HOST_AGENTS_CHECK_DEADLINE,
                        check_host_agents,
                    );
                }
                Inbound::HostAgentsInstall { request_id, target } => {
                    handle_host_agents_install(request_id, target, out_tx).await;
                }
                Inbound::SessionCreate(create) => {
                    handle_session_create(create, registry, rtc_sessions, out_tx).await;
                }
                Inbound::SessionRestart(create) => {
                    handle_session_restart(create, registry, rtc_sessions, out_tx).await;
                }
                Inbound::SessionKill { session_id, signal } => {
                    handle_session_kill(session_id, signal, registry, rtc_sessions, out_tx).await;
                }
                Inbound::RtcOffer {
                    session_id: signal_id,
                    binding_nonce,
                    binding_generation,
                    scope_type,
                    scope_id,
                    protocol,
                    protocol_version,
                    sdp,
                    signed_envelope,
                    carried_endorsements,
                    ice_servers,
                    ice_transport_policy,
                    ice_restart,
                } => {
                    if signed_envelope.is_some() && sdp.is_some() {
                        tracing::warn!("rejecting mixed signed/raw RTC offer");
                        continue;
                    }
                    // A signed offer must prove possession of a key this host
                    // trusts — directly pinned, or reached through a carried
                    // endorsement chain to an anchor — and describe exactly this
                    // session; it is never downgraded to a raw SDP.
                    let verified_offer = match &signed_envelope {
                        Some(envelope) => {
                            match verify_signed_rtc_offer_admitted(
                                envelope,
                                &live_credentials.record,
                                daemon_account.as_ref(),
                                daemon_revoked,
                                &carried_endorsements,
                            ) {
                                Some(verified)
                                    if verified.transcript().session_id() == signal_id.as_str() =>
                                {
                                    tracing::info!(
                                        scope_type = ?verified.transcript().scope_type(),
                                        scope_id = %verified.transcript().scope_id(),
                                        chained = !carried_endorsements.is_empty(),
                                        sender = %short_key(verified.sender_public_key()),
                                        "verified signed RTC offer against a local browser pin or chain"
                                    );
                                    Some(verified)
                                }
                                Some(_) => {
                                    tracing::warn!(
                                        "rejecting signed RTC offer with mismatched session"
                                    );
                                    refuse_rtc_offer(
                                        out_tx,
                                        rtc_sessions,
                                        &signal_id,
                                        binding_nonce.as_ref(),
                                        scope_type.as_ref(),
                                        scope_id,
                                        protocol.as_ref(),
                                        protocol_version,
                                        "The offer did not describe the session it was routed to.",
                                        RtcCode::BadOffer,
                                    );
                                    continue;
                                }
                                None => {
                                    let claimed = claimed_offer_fingerprint(envelope);
                                    match &claimed {
                                        Some(fingerprint) => tracing::warn!(
                                            claimed_browser_fingerprint = %fingerprint,
                                            "refusing an RTC offer from a browser this host has \
                                             not approved; approve that fingerprint from a \
                                             device this host already trusts, or re-run \
                                             `spawnd login` and approve from the new device"
                                        ),
                                        None => tracing::warn!(
                                            "rejecting signed RTC offer that no local pin verified"
                                        ),
                                    }
                                    let code = unadmitted_offer_code(
                                        &live_credentials.record,
                                        claimed.as_deref(),
                                    );
                                    refuse_rtc_offer(
                                        out_tx,
                                        rtc_sessions,
                                        &signal_id,
                                        binding_nonce.as_ref(),
                                        scope_type.as_ref(),
                                        scope_id,
                                        protocol.as_ref(),
                                        protocol_version,
                                        RTC_REFUSED_UNPINNED_BROWSER,
                                        code,
                                    );
                                    continue;
                                }
                            }
                        }
                        None => None,
                    };
                    let answer_signer = match &verified_offer {
                        Some(verified) => {
                            match build_rtc_answer_signer(&live_credentials.record, verified) {
                                Ok(Some(signer)) => Some(signer),
                                _ => {
                                    tracing::warn!(
                                        "cannot sign RTC answer for verified signed offer"
                                    );
                                    refuse_rtc_offer(
                                        out_tx,
                                        rtc_sessions,
                                        &signal_id,
                                        binding_nonce.as_ref(),
                                        scope_type.as_ref(),
                                        scope_id,
                                        protocol.as_ref(),
                                        protocol_version,
                                        "This host cannot sign an RTC answer right now.",
                                        RtcCode::Other,
                                    );
                                    continue;
                                }
                            }
                        }
                        None => None,
                    };
                    let offer_key = verified_offer
                        .as_ref()
                        .map(|verified| verified.sender_public_key().to_bytes());
                    let offer_sdp = match &verified_offer {
                        Some(verified) => verified.transcript().sdp().to_string(),
                        None => {
                            if require_signed_rtc_offers() {
                                // Without this, the browser-side pin gate can be
                                // bypassed entirely: a server that simply omits
                                // the signed envelope gets a raw peer connection
                                // to the PTY without going near the browser.
                                tracing::warn!(
                                    "rejecting unsigned RTC offer: signed signaling is required"
                                );
                                refuse_rtc_offer(
                                    out_tx,
                                    rtc_sessions,
                                    &signal_id,
                                    binding_nonce.as_ref(),
                                    scope_type.as_ref(),
                                    scope_id,
                                    protocol.as_ref(),
                                    protocol_version,
                                    "This host requires signed RTC signalling.",
                                    RtcCode::NotApproved,
                                );
                                continue;
                            }
                            let Some(sdp) = sdp else {
                                tracing::warn!("rejecting RTC offer without SDP envelope");
                                continue;
                            };
                            sdp
                        }
                    };
                    match (
                        binding_nonce,
                        binding_generation,
                        scope_type,
                        scope_id,
                        protocol,
                        protocol_version,
                    ) {
                        (
                            Some(nonce),
                            Some(owner_generation),
                            Some(scope_type),
                            Some(scope_id),
                            Some(protocol),
                            Some(protocol_version),
                        ) if scope_type == "session"
                            && protocol == "spawn.pty"
                            && protocol_version == 2 =>
                        {
                            // A signed offer's verified scope must match this
                            // session routing, so a relay cannot redirect a
                            // signed offer to a different session.
                            if let Some(verified) = &verified_offer {
                                let t = verified.transcript();
                                if t.scope_type() != ScopeType::Session
                                    || t.scope_id() != scope_id.to_string().as_str()
                                {
                                    tracing::warn!(
                                        "signed RTC offer scope does not match session routing"
                                    );
                                    continue;
                                }
                            }
                            if let Some(binding) = crate::rtc::RtcSignalBinding::from_server(
                                signal_id,
                                nonce,
                                owner_generation,
                                scope_id,
                            ) {
                                let task_key = binding.signal_id().to_string();
                                let rtc_sessions = rtc_sessions.clone();
                                let registry = registry.clone();
                                let out_tx = out_tx.clone();
                                enqueue_rtc_job(
                                    &mut rtc_tasks,
                                    task_key,
                                    Box::pin(async move {
                                        rtc_sessions
                                            .handle_offer(
                                                binding,
                                                offer_sdp,
                                                ice_servers,
                                                ice_transport_policy,
                                                ice_restart,
                                                offer_key,
                                                registry,
                                                out_tx,
                                                answer_signer,
                                            )
                                            .await;
                                    }),
                                );
                            }
                        }
                        (
                            Some(binding_nonce),
                            binding_generation,
                            scope_type,
                            scope_id,
                            protocol,
                            protocol_version,
                        ) => {
                            // A signed host offer's verified scope must match the
                            // host routing for the same reason.
                            if let Some(verified) = &verified_offer {
                                let t = verified.transcript();
                                let scope_ok = t.scope_type() == ScopeType::Host
                                    && Some(t.protocol_version())
                                        == protocol_version.map(u32::from)
                                    && scope_id
                                        .as_ref()
                                        .is_some_and(|id| t.scope_id() == id.to_string().as_str());
                                if !scope_ok {
                                    tracing::warn!(
                                        "signed RTC offer scope does not match host routing"
                                    );
                                    continue;
                                }
                            }
                            let task_key = signal_id.clone();
                            let rtc_sessions = rtc_sessions.clone();
                            let out_tx = out_tx.clone();
                            let registry = registry.clone();
                            enqueue_rtc_job(
                                &mut rtc_tasks,
                                task_key,
                                Box::pin(async move {
                                    let signal = HostRtcSignal {
                                        signal_id,
                                        binding_nonce: Some(binding_nonce),
                                        binding_generation,
                                        scope_type,
                                        scope_id,
                                        protocol,
                                        protocol_version,
                                    };
                                    if signal.protocol_version == Some(2) {
                                        if let (Some(key), Some(signer)) =
                                            (offer_key, answer_signer)
                                        {
                                            rtc_sessions
                                                .handle_device_offer(
                                                    signal,
                                                    offer_sdp,
                                                    ice_servers,
                                                    ice_transport_policy,
                                                    ice_restart,
                                                    key,
                                                    registry,
                                                    out_tx,
                                                    signer,
                                                )
                                                .await;
                                        }
                                    } else {
                                        rtc_sessions
                                            .handle_host_offer(
                                                signal,
                                                offer_sdp,
                                                ice_servers,
                                                ice_transport_policy,
                                                out_tx,
                                                answer_signer,
                                            )
                                            .await;
                                    }
                                }),
                            );
                        }
                        _ => tracing::warn!("rejecting malformed mixed-scope rtc offer"),
                    }
                }
                Inbound::RtcCandidate {
                    session_id: signal_id,
                    binding_nonce,
                    binding_generation,
                    scope_type,
                    scope_id,
                    protocol,
                    protocol_version,
                    candidate,
                } => {
                    match (
                        binding_nonce,
                        binding_generation,
                        scope_type,
                        scope_id,
                        protocol,
                        protocol_version,
                    ) {
                        (
                            Some(nonce),
                            Some(owner_generation),
                            Some(scope_type),
                            Some(scope_id),
                            Some(protocol),
                            Some(protocol_version),
                        ) if scope_type == "session"
                            && protocol == "spawn.pty"
                            && protocol_version == 2 =>
                        {
                            if let Some(binding) = crate::rtc::RtcSignalBinding::from_server(
                                signal_id,
                                nonce,
                                owner_generation,
                                scope_id,
                            ) {
                                let (signal_id, generation, session_id) =
                                    binding.into_routing_parts();
                                let task_key = signal_id.clone();
                                let rtc_sessions = rtc_sessions.clone();
                                enqueue_rtc_job(
                                    &mut rtc_tasks,
                                    task_key,
                                    Box::pin(async move {
                                        rtc_sessions
                                            .handle_candidate(
                                                signal_id, generation, session_id, candidate,
                                            )
                                            .await;
                                    }),
                                );
                            }
                        }
                        (
                            Some(binding_nonce),
                            binding_generation,
                            scope_type,
                            scope_id,
                            protocol,
                            protocol_version,
                        ) => {
                            let task_key = signal_id.clone();
                            let rtc_sessions = rtc_sessions.clone();
                            enqueue_rtc_job(
                                &mut rtc_tasks,
                                task_key,
                                Box::pin(async move {
                                    rtc_sessions
                                        .handle_host_candidate(
                                            HostRtcSignal {
                                                signal_id,
                                                binding_nonce: Some(binding_nonce),
                                                binding_generation,
                                                scope_type,
                                                scope_id,
                                                protocol,
                                                protocol_version,
                                            },
                                            candidate,
                                        )
                                        .await;
                                }),
                            );
                        }
                        _ => tracing::warn!("rejecting malformed mixed-scope rtc candidate"),
                    }
                }
                Inbound::RtcClose {
                    session_id: signal_id,
                    binding_nonce,
                    binding_generation,
                    scope_type,
                    scope_id,
                    protocol,
                    protocol_version,
                } => {
                    match (
                        binding_nonce,
                        binding_generation,
                        scope_type,
                        scope_id,
                        protocol,
                        protocol_version,
                    ) {
                        (
                            Some(nonce),
                            Some(owner_generation),
                            Some(scope_type),
                            Some(scope_id),
                            Some(protocol),
                            Some(protocol_version),
                        ) if scope_type == "session"
                            && protocol == "spawn.pty"
                            && protocol_version == 2 =>
                        {
                            if let Some(binding) = crate::rtc::RtcSignalBinding::from_server(
                                signal_id,
                                nonce,
                                owner_generation,
                                scope_id,
                            ) {
                                let (signal_id, generation, session_id) =
                                    binding.into_routing_parts();
                                let task_key = signal_id.clone();
                                let rtc_sessions = rtc_sessions.clone();
                                enqueue_rtc_job(
                                    &mut rtc_tasks,
                                    task_key,
                                    Box::pin(async move {
                                        rtc_sessions
                                            .close(&signal_id, &generation, session_id)
                                            .await;
                                    }),
                                );
                            }
                        }
                        (
                            Some(binding_nonce),
                            binding_generation,
                            scope_type,
                            scope_id,
                            protocol,
                            protocol_version,
                        ) => {
                            let task_key = signal_id.clone();
                            let rtc_sessions = rtc_sessions.clone();
                            enqueue_rtc_job(
                                &mut rtc_tasks,
                                task_key,
                                Box::pin(async move {
                                    rtc_sessions
                                        .close_host(HostRtcSignal {
                                            signal_id,
                                            binding_nonce: Some(binding_nonce),
                                            binding_generation,
                                            scope_type,
                                            scope_id,
                                            protocol,
                                            protocol_version,
                                        })
                                        .await;
                                }),
                            );
                        }
                        _ => tracing::warn!("rejecting malformed mixed-scope rtc close"),
                    }
                }
            },
        }
    }
    Ok(())
}

/// A request waiting for a check: its id, the connection it came in on, and
/// the order it named its agents in, which its reply keeps.
struct AgentCheckWaiter {
    request_id: String,
    out_tx: mpsc::Sender<WsOutbound>,
    order: Vec<String>,
}

type AgentCheckWaiters = Vec<AgentCheckWaiter>;

/// Host agents checks in flight, by the targets they check. A request for
/// targets already being checked is answered with that check's result
/// instead of starting another: every client on a host page asks once a
/// minute, and a request that comes in while a slow check runs must not
/// stack a second set of probes on the first.
#[derive(Clone)]
struct AgentCheckFlights {
    flights: Arc<StdMutex<HashMap<String, AgentCheckWaiters>>>,
    /// Places for checks running at once (`MAX_CONCURRENT_AGENT_CHECKS`).
    running: Arc<tokio::sync::Semaphore>,
}

impl AgentCheckFlights {
    fn new(running_at_once: usize) -> Self {
        Self {
            flights: Arc::default(),
            running: Arc::new(tokio::sync::Semaphore::new(running_at_once)),
        }
    }

    fn global() -> &'static Self {
        static FLIGHTS: std::sync::OnceLock<AgentCheckFlights> = std::sync::OnceLock::new();
        FLIGHTS.get_or_init(|| Self::new(MAX_CONCURRENT_AGENT_CHECKS))
    }

    /// Answer `request_id` on `out_tx` with a check of `targets` by
    /// `deadline`: the one in flight for the same targets, or a new one,
    /// which a task of its own runs through `check` once one of the places
    /// for checks is free. One that gets no place by its deadline answers
    /// nothing, which the server reports as the timeout it is. Returns the
    /// task if this request started it.
    fn request<F, Fut>(
        &self,
        request_id: String,
        targets: Vec<HostAgentTarget>,
        out_tx: mpsc::Sender<WsOutbound>,
        deadline: tokio::time::Instant,
        check: F,
    ) -> Option<tokio::task::JoinHandle<()>>
    where
        F: FnOnce(Vec<HostAgentTarget>, tokio::time::Instant) -> Fut + Send + 'static,
        Fut: Future<Output = Vec<HostAgentStatus>> + Send + 'static,
    {
        // The same agents in any order are the same check: the server's
        // query for them names no order.
        let mut named = targets
            .iter()
            .map(|target| format!("{target:?}"))
            .collect::<Vec<_>>();
        named.sort();
        let key = named.join("\n");
        let waiter = AgentCheckWaiter {
            request_id,
            out_tx,
            order: targets
                .iter()
                .map(|target| target.agent_id.clone())
                .collect(),
        };
        {
            let mut flights = self.lock();
            if let Some(waiters) = flights.get_mut(&key) {
                waiters.push(waiter);
                return None;
            }
            flights.insert(key.clone(), vec![waiter]);
        }
        let mut landing = FlightLanding {
            flights: self.clone(),
            key,
            landed: false,
        };
        let running = Arc::clone(&self.running);
        Some(tokio::spawn(async move {
            let Ok(Ok(place)) = tokio::time::timeout_at(deadline, running.acquire_owned()).await
            else {
                let waiters = landing.land();
                if probe_deadline_warning_due("host agents check: no place".into()) {
                    tracing::warn!(
                        requests = waiters.len(),
                        running_at_once = MAX_CONCURRENT_AGENT_CHECKS,
                        "a host agents check could not start before its deadline, with as many running already; it is not answered, and the server reports it timed out"
                    );
                }
                return;
            };
            let agents = check(targets, deadline).await;
            // The check is done: the place goes to the next one now, not
            // after the replies, each of which may wait for its connection.
            drop(place);
            let waiters = landing.land();
            let found = agents
                .iter()
                .map(|agent| (agent.agent_id.as_str(), agent))
                .collect::<HashMap<_, _>>();
            futures_util::future::join_all(waiters.into_iter().map(|waiter| {
                let frame = Outbound::HostAgentsCheckResult {
                    request_id: waiter.request_id,
                    agents: waiter
                        .order
                        .iter()
                        .filter_map(|agent_id| {
                            found.get(agent_id.as_str()).map(|&agent| agent.clone())
                        })
                        .collect(),
                };
                let out_tx = waiter.out_tx;
                async move {
                    // Bounded: a connection whose writer is stuck must not
                    // keep this task, or the other waiters, for ever.
                    if let Ok(text) = serde_json::to_string(&frame) {
                        let _ = out_tx
                            .send_timeout(WsOutbound::json(text), AGENT_CHECK_REPLY_SEND_TIMEOUT)
                            .await;
                    }
                }
            }))
            .await;
        }))
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, AgentCheckWaiters>> {
        self.flights
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }
}

/// A flight's end: it takes the waiters when the check is done, and frees
/// the targets if the check never finishes (a panic, a runtime shutting
/// down), so the next request starts a check of its own.
struct FlightLanding {
    flights: AgentCheckFlights,
    key: String,
    landed: bool,
}

impl FlightLanding {
    fn land(&mut self) -> AgentCheckWaiters {
        self.landed = true;
        self.flights.lock().remove(&self.key).unwrap_or_default()
    }
}

impl Drop for FlightLanding {
    fn drop(&mut self) {
        if !self.landed {
            self.flights.lock().remove(&self.key);
        }
    }
}

/// Check `targets` and answer by `deadline`, whatever the programs do.
async fn check_host_agents(
    targets: Vec<HostAgentTarget>,
    deadline: tokio::time::Instant,
) -> Vec<HostAgentStatus> {
    // One environment for every agent, from the user's shell, for at most
    // its share of the deadline.
    let env = if targets
        .iter()
        .any(|target| !target.command.trim().is_empty())
    {
        let asked_until = deadline.min(tokio::time::Instant::now() + HOST_AGENTS_ENV_SHARE);
        resolved_command_env_until(asked_until).await
    } else {
        BTreeMap::new()
    };
    check_host_agents_in(targets, &env, deadline).await
}

/// `check_host_agents` in `env`: up to `MAX_AGENTS_PROBED_AT_ONCE` agents
/// at a time, answered in the order asked.
async fn check_host_agents_in(
    targets: Vec<HostAgentTarget>,
    env: &BTreeMap<String, String>,
    deadline: tokio::time::Instant,
) -> Vec<HostAgentStatus> {
    let target_count = targets.len();
    let mut checks = futures_util::stream::iter(targets.into_iter().enumerate().map(
        |(index, target)| async move { (index, check_host_agent(target, env, deadline).await) },
    ))
    .buffer_unordered(MAX_AGENTS_PROBED_AT_ONCE);

    let mut indexed_agents: Vec<Option<HostAgentStatus>> =
        std::iter::repeat_with(|| None).take(target_count).collect();
    while let Some((index, agent)) = checks.next().await {
        if let Some(slot) = indexed_agents.get_mut(index) {
            *slot = Some(agent);
        }
    }
    indexed_agents.into_iter().flatten().collect()
}

/// Run one of an agent's probes, for at most `TOOL_VERSION_TIMEOUT` and not
/// past the check's `deadline`; None once the deadline has passed. A probe
/// that runs out of time is logged, at most once per agent and probe per
/// `PROBE_DEADLINE_WARN_EVERY`.
async fn run_agent_probe(
    target: &HostAgentTarget,
    program: &str,
    args: &[&str],
    env: &BTreeMap<String, String>,
    deadline: tokio::time::Instant,
) -> Option<CommandCapture> {
    let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
    if remaining.is_zero() {
        return None;
    }
    let timeout = TOOL_VERSION_TIMEOUT.min(remaining);
    let capture = run_program_capture(program, args, timeout, 4096, Some(env)).await;
    if capture.timed_out {
        let probe = std::iter::once(program)
            .chain(args.iter().copied())
            .collect::<Vec<_>>()
            .join(" ");
        if probe_deadline_warning_due(format!("{}\0{probe}", target.agent_id)) {
            tracing::warn!(
                agent_id = %target.agent_id,
                agent = %target.agent_name,
                probe = %probe,
                timeout_ms = timeout.as_millis() as u64,
                limit = if timeout < TOOL_VERSION_TIMEOUT {
                    "the check's deadline"
                } else {
                    "the probe's own timeout"
                },
                "a host agents check probe ran out of time and was stopped; the agent's version is reported unknown"
            );
        }
    }
    Some(capture)
}

/// Whether a probe that ran out of time, named by `key`, is logged now: the
/// first time, then once per `PROBE_DEADLINE_WARN_EVERY`.
fn probe_deadline_warning_due(key: String) -> bool {
    static WARNED: std::sync::OnceLock<StdMutex<HashMap<String, tokio::time::Instant>>> =
        std::sync::OnceLock::new();
    let now = tokio::time::Instant::now();
    let mut warned = WARNED
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    warned.retain(|_, at| now.duration_since(*at) < PROBE_DEADLINE_WARN_EVERY);
    if warned.contains_key(&key) {
        return false;
    }
    warned.insert(key, now);
    true
}

async fn handle_host_agents_install(
    request_id: String,
    target: HostAgentTarget,
    out_tx: &mpsc::Sender<WsOutbound>,
) {
    // This socket authenticates the server, not the operator's device. Neither
    // a request ID nor a server-stored auto-update policy grants code execution.
    // Keep the reply shape for old servers, but never probe or execute the target.
    let result = HostAgentInstallResult {
        agent_id: target.agent_id,
        agent_name: target.agent_name,
        agent_kind: target.agent_kind,
        command: target.command,
        install: target.install,
        success: false,
        exit_code: None,
        output: String::new(),
        error: Some("device_authorization_required: install or update agents in a trusted terminal on this host".into()),
        status: None,
    };
    let frame = Outbound::HostAgentsInstallResult { request_id, result };
    if let Ok(s) = serde_json::to_string(&frame) {
        let _ = out_tx.send(WsOutbound::json(s)).await;
    }
}

async fn check_host_agent(
    target: HostAgentTarget,
    env: &BTreeMap<String, String>,
    deadline: tokio::time::Instant,
) -> HostAgentStatus {
    let command = target.command.trim().to_string();
    if command.is_empty() {
        return HostAgentStatus {
            agent_id: target.agent_id,
            agent_name: target.agent_name,
            agent_kind: target.agent_kind,
            command,
            install: target.install,
            installed: false,
            path: None,
            version: None,
            latest_version: None,
            update_available: None,
            error: Some("agent has no executable command".into()),
        };
    }

    let path = binary_path(&command, env).await;
    let Some(path) = path else {
        return HostAgentStatus {
            agent_id: target.agent_id,
            agent_name: target.agent_name,
            agent_kind: target.agent_kind,
            command,
            install: target.install,
            installed: false,
            path: None,
            version: None,
            latest_version: None,
            update_available: None,
            error: None,
        };
    };

    // Independent programs, so at once. A version neither finds in time is
    // reported unknown (`None`) — what both clients show as installed with
    // no version — never as missing: `installed` is the lookup above.
    let (version, latest_version) = tokio::join!(
        read_tool_version(&target, &command, env, deadline),
        latest_tool_version(&target, env, deadline),
    );
    let (version, error) = match version {
        Ok(version) => (version, None),
        Err(e) => (None, Some(format!("version check failed: {e:#}"))),
    };
    let update_available = match (version.as_deref(), latest_version.as_deref()) {
        (Some(installed), Some(latest)) => version_suggests_update(installed, latest),
        _ => None,
    };

    HostAgentStatus {
        agent_id: target.agent_id,
        agent_name: target.agent_name,
        agent_kind: target.agent_kind,
        command,
        install: target.install,
        installed: true,
        path: Some(path),
        version,
        latest_version,
        update_available,
        error,
    }
}

async fn binary_path(bin: &str, env: &BTreeMap<String, String>) -> Option<String> {
    resolve_program_in_env(Path::new(bin), env).map(|resolved| shown_program_path(&resolved.path))
}

/// An agent's program as the Host Agents panel shows it: only shown, never
/// opened, so on Windows the plain spelling of the canonical path the
/// resolver gives (`platform::plain_windows_path`); elsewhere as it is.
fn shown_program_path(path: &Path) -> String {
    crate::platform::plain_windows_path(&path.to_string_lossy()).into_owned()
}

fn env_get_ci<'a>(env: &'a BTreeMap<String, String>, name: &str) -> Option<&'a String> {
    env.iter()
        .find_map(|(key, value)| key.eq_ignore_ascii_case(name).then_some(value))
}

fn env_key_ci(env: &BTreeMap<String, String>, name: &str) -> Option<String> {
    env.keys()
        .find(|key| key.eq_ignore_ascii_case(name))
        .cloned()
}

fn env_remove_ci(env: &mut BTreeMap<String, String>, name: &str) {
    let keys = env
        .keys()
        .filter(|key| key.eq_ignore_ascii_case(name))
        .cloned()
        .collect::<Vec<_>>();
    for key in keys {
        env.remove(&key);
    }
}

fn env_insert_ci(env: &mut BTreeMap<String, String>, name: &str, value: String) {
    let key = env_key_ci(env, name).unwrap_or_else(|| name.to_string());
    env_remove_ci(env, name);
    env.insert(key, value);
}

pub(crate) fn resolve_program_in_env(
    path: &Path,
    env: &BTreeMap<String, String>,
) -> Option<crate::platform::ResolvedProgram> {
    fn classify(candidate: PathBuf) -> Option<crate::platform::ResolvedProgram> {
        let path = fs::canonicalize(candidate).ok()?;
        if !path.is_file() {
            return None;
        }
        #[cfg(windows)]
        let kind = match path.extension().and_then(|extension| extension.to_str()) {
            Some(extension)
                if extension.eq_ignore_ascii_case("cmd")
                    || extension.eq_ignore_ascii_case("bat") =>
            {
                crate::platform::ProgramKind::CmdShim
            }
            _ => crate::platform::ProgramKind::Native,
        };
        #[cfg(unix)]
        let kind = crate::platform::ProgramKind::Native;
        Some(crate::platform::ResolvedProgram { path, kind })
    }

    #[cfg(unix)]
    let candidates = |base: &Path| vec![base.to_path_buf()];
    #[cfg(windows)]
    let candidates = |base: &Path| {
        if base.extension().is_some() {
            return vec![base.to_path_buf()];
        }
        env_get_ci(env, "PATHEXT")
            .map(String::as_str)
            .unwrap_or(".COM;.EXE;.BAT;.CMD")
            .split(';')
            .filter_map(|extension| {
                let extension = extension.trim();
                if extension.is_empty() {
                    return None;
                }
                let mut name = base.as_os_str().to_os_string();
                if !extension.starts_with('.') {
                    name.push(".");
                }
                name.push(extension);
                Some(PathBuf::from(name))
            })
            .collect::<Vec<_>>()
    };

    if path.is_absolute() || path.components().count() > 1 {
        return candidates(path).into_iter().find_map(classify);
    }
    let search = env_get_ci(env, "PATH")?;
    std::env::split_paths(search).find_map(|directory| {
        candidates(&directory.join(path))
            .into_iter()
            .find_map(classify)
    })
}

async fn read_tool_version(
    target: &HostAgentTarget,
    command: &str,
    env: &BTreeMap<String, String>,
    deadline: tokio::time::Instant,
) -> Result<Option<String>> {
    // One after another: each flag is the fallback for the one before, and
    // a tool can take one of them to mean something else.
    for args in [
        &["--version"][..],
        &["version"][..],
        &["-V"][..],
        &["-v"][..],
    ] {
        let Some(capture) = run_agent_probe(target, command, args, env, deadline).await else {
            break;
        };
        if capture.success {
            if let Some(version) = first_meaningful_line(&capture.output) {
                return Ok(Some(version));
            }
        }
    }
    Ok(None)
}

async fn latest_tool_version(
    target: &HostAgentTarget,
    env: &BTreeMap<String, String>,
    deadline: tokio::time::Instant,
) -> Option<String> {
    let install = target.install.as_deref()?.trim();
    if install.is_empty() {
        return None;
    }

    if let Some(package) = registry_package_for_known_installer(install)
        .map(str::to_string)
        .or_else(|| npm_package_from_install_command(install))
    {
        let capture =
            run_agent_probe(target, "npm", &["view", &package, "version"], env, deadline).await?;
        if capture.success {
            return first_meaningful_line(&capture.output);
        }
    }

    if let Some(package) = python_package_from_install_command(install) {
        let capture = run_agent_probe(
            target,
            "python3",
            &["-m", "pip", "index", "versions", &package],
            env,
            deadline,
        )
        .await?;
        if capture.success {
            return parse_pip_latest_version(&package, &capture.output);
        }
    }

    None
}

/// curl|sh installers reveal no registry, but several known tools publish to
/// npm in lockstep with their script releases — good enough for a
/// latest-version check (updates still run the configured installer).
fn registry_package_for_known_installer(install: &str) -> Option<&'static str> {
    if install.contains("chatgpt.com/codex/install") {
        return Some("@openai/codex");
    }
    if install.contains("claude.ai/install") {
        return Some("@anthropic-ai/claude-code");
    }
    None
}

fn npm_package_from_install_command(command: &str) -> Option<String> {
    let parts = shell_words(command);
    let npm_index = parts
        .iter()
        .position(|part| part == "npm" || part.ends_with("/npm"))?;
    let mut saw_install = false;
    let mut saw_global = false;
    for part in parts.iter().skip(npm_index + 1) {
        match part.as_str() {
            "install" | "i" => saw_install = true,
            "-g" | "--global" => saw_global = true,
            _ if saw_install && saw_global && !part.starts_with('-') => return Some(part.clone()),
            _ => {}
        }
    }
    None
}

fn python_package_from_install_command(command: &str) -> Option<String> {
    let parts = shell_words(command);
    for (idx, part) in parts.iter().enumerate() {
        if part != "pipx" && part != "pip" && !part.ends_with("/pip") && !part.ends_with("/pipx") {
            continue;
        }
        let mut saw_install = false;
        for next in parts.iter().skip(idx + 1) {
            match next.as_str() {
                "install" => saw_install = true,
                _ if saw_install && !next.starts_with('-') => return Some(next.clone()),
                _ => {}
            }
        }
    }
    None
}

fn shell_words(command: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut escaped = false;

    for ch in command.chars() {
        if escaped {
            current.push(ch);
            escaped = false;
            continue;
        }
        if ch == '\\' {
            escaped = true;
            continue;
        }
        if let Some(q) = quote {
            if ch == q {
                quote = None;
            } else {
                current.push(ch);
            }
            continue;
        }
        if ch == '\'' || ch == '"' {
            quote = Some(ch);
        } else if ch.is_whitespace() {
            if !current.is_empty() {
                words.push(std::mem::take(&mut current));
            }
        } else {
            current.push(ch);
        }
    }
    if !current.is_empty() {
        words.push(current);
    }
    words
}

fn parse_pip_latest_version(package: &str, output: &str) -> Option<String> {
    let first = first_meaningful_line(output)?;
    let prefix = format!("{package} (");
    first
        .strip_prefix(&prefix)
        .and_then(|rest| rest.split(')').next())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(str::to_string)
}

fn version_suggests_update(installed: &str, latest: &str) -> Option<bool> {
    let installed = numeric_version(installed)?;
    let latest = numeric_version(latest)?;
    Some(compare_versions(&installed, &latest) == std::cmp::Ordering::Less)
}

fn numeric_version(text: &str) -> Option<Vec<u64>> {
    let mut best: Vec<u64> = Vec::new();
    for raw in text.split(|ch: char| !ch.is_ascii_alphanumeric() && ch != '.') {
        let candidate = raw.trim_start_matches('v');
        if !candidate
            .chars()
            .next()
            .map(|ch| ch.is_ascii_digit())
            .unwrap_or(false)
        {
            continue;
        }
        let parts: Vec<u64> = candidate
            .split('.')
            .take_while(|part| !part.is_empty() && part.chars().all(|ch| ch.is_ascii_digit()))
            .filter_map(|part| part.parse::<u64>().ok())
            .collect();
        if parts.len() > best.len() {
            best = parts;
        }
    }
    if best.is_empty() {
        None
    } else {
        Some(best)
    }
}

fn compare_versions(left: &[u64], right: &[u64]) -> std::cmp::Ordering {
    let len = left.len().max(right.len());
    for idx in 0..len {
        let l = left.get(idx).copied().unwrap_or(0);
        let r = right.get(idx).copied().unwrap_or(0);
        match l.cmp(&r) {
            std::cmp::Ordering::Equal => continue,
            ordering => return ordering,
        }
    }
    std::cmp::Ordering::Equal
}

#[derive(Debug)]
pub(crate) struct CommandCapture {
    pub(crate) success: bool,
    pub(crate) output: String,
    /// The program ran and exited on its own: not missing, not refused by
    /// the system, not stopped at the timeout.
    pub(crate) exited: bool,
    /// The program was still running at the timeout and was stopped.
    pub(crate) timed_out: bool,
}

impl CommandCapture {
    fn failed() -> Self {
        Self {
            success: false,
            output: String::new(),
            exited: false,
            timed_out: false,
        }
    }
}

/// How a program ended and what it wrote, read until it exited — not until
/// its output pipes closed (`EXITED_PROGRAM_DRAIN`).
struct ProgramRun {
    /// None: still running at its timeout, and stopped.
    status: Option<std::io::Result<std::process::ExitStatus>>,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

/// Whether a program leads a process group of its own.
#[derive(Clone, Copy, PartialEq, Eq)]
enum ProgramGroup {
    /// Started with `process_group(0)`: its id is its group's, and what it
    /// starts is stopped with it.
    Own,
    /// In spawnd's own group (the shell PATH probe): never signalled as a
    /// group; only the program itself is stopped.
    #[cfg_attr(not(unix), allow(dead_code))]
    Shared,
}

/// Most bytes kept from one of a program's pipes; the rest is read and
/// dropped.
const MAX_KEPT_OUTPUT: usize = 1 << 20;

/// A program's output pipes, and what has been read from each.
struct OutputPipes {
    stdout: Option<tokio::process::ChildStdout>,
    stderr: Option<tokio::process::ChildStderr>,
    out: Vec<u8>,
    err: Vec<u8>,
}

impl OutputPipes {
    fn take(child: &mut tokio::process::Child) -> Self {
        Self {
            stdout: child.stdout.take(),
            stderr: child.stderr.take(),
            out: Vec::new(),
            err: Vec::new(),
        }
    }

    fn open(&self) -> bool {
        self.stdout.is_some() || self.stderr.is_some()
    }

    /// Read the next chunk from whichever pipe has one; a pipe that ends is
    /// dropped. Never finishes once both have ended.
    async fn read_next(&mut self) {
        tokio::select! {
            () = read_chunk(&mut self.stdout, &mut self.out) => {}
            () = read_chunk(&mut self.stderr, &mut self.err) => {}
        }
    }
}

async fn read_chunk<R: tokio::io::AsyncRead + Unpin>(pipe: &mut Option<R>, into: &mut Vec<u8>) {
    use tokio::io::AsyncReadExt;
    let Some(reader) = pipe.as_mut() else {
        return std::future::pending().await;
    };
    let mut chunk = [0u8; 8192];
    match reader.read(&mut chunk).await {
        Ok(0) | Err(_) => *pipe = None,
        Ok(read) => {
            let room = MAX_KEPT_OUTPUT.saturating_sub(into.len());
            into.extend_from_slice(&chunk[..read.min(room)]);
        }
    }
}

/// Run `child` until it exits, or for `timeout`, reading what it writes,
/// and return as soon as it has exited and its own output is read
/// (`EXITED_PROGRAM_DRAIN`): a server a CLI starts in the background with
/// the stdout it inherited holds that pipe for as long as it lives, and a
/// probe that waited for the pipe to close (`wait_with_output`) ran to its
/// timeout every time and counted as failed.
async fn run_until_exit(
    child: tokio::process::Child,
    timeout: Duration,
    group: ProgramGroup,
) -> ProgramRun {
    run_until_exit_draining(child, timeout, group, EXITED_PROGRAM_DRAIN).await
}

async fn run_until_exit_draining(
    mut child: tokio::process::Child,
    timeout: Duration,
    group: ProgramGroup,
    drain: Duration,
) -> ProgramRun {
    let deadline = tokio::time::Instant::now() + timeout;
    #[cfg(unix)]
    let own_group = group == ProgramGroup::Own;
    // No process groups here: a program is stopped alone, as it always was.
    #[cfg(not(unix))]
    let _ = group;
    let mut pipes = OutputPipes::take(&mut child);
    let exited = {
        // A group leader's exit is observed without reaping it, so its id —
        // its group's — stays its own until whatever it left behind has
        // been dealt with (`finish_leftovers`).
        #[cfg(unix)]
        let exit = async {
            match (own_group, child.id()) {
                (true, Some(pid)) => exited_unreaped(pid).await,
                _ => child.wait().await,
            }
        };
        #[cfg(not(unix))]
        let exit = child.wait();
        tokio::pin!(exit);
        loop {
            tokio::select! {
                status = &mut exit => break Some(status),
                () = pipes.read_next(), if pipes.open() => {}
                () = tokio::time::sleep_until(deadline) => break None,
            }
        }
    };
    let Some(status) = exited else {
        // Still running at its timeout: stopped, with everything in its
        // group. It has not been reaped, so the group's id is still its own.
        #[cfg(unix)]
        if own_group {
            kill_program_group(child.id());
        }
        let _ = child.start_kill();
        return ProgramRun {
            status: None,
            stdout: pipes.out,
            stderr: pipes.err,
        };
    };
    // Its own output is in the pipes by now: read what is there, for a
    // moment and not past its timeout. Whatever happens here, it exited, and
    // the run says so with what it said.
    let drained_by = (tokio::time::Instant::now() + drain).min(deadline);
    while pipes.open() {
        tokio::select! {
            () = pipes.read_next() => {}
            () = tokio::time::sleep_until(drained_by) => break,
        }
    }
    let stdout = std::mem::take(&mut pipes.out);
    let stderr = std::mem::take(&mut pipes.err);
    #[cfg(unix)]
    if own_group && status.is_ok() && pipes.open() {
        // Something it started still holds its output. Left alone until
        // the program's own timeout, as it always was (`finish_leftovers`).
        finish_leftovers_later(child, pipes, deadline).await;
        return ProgramRun {
            status: Some(status),
            stdout,
            stderr,
        };
    }
    drop(pipes);
    // Exited, so reaping it does not wait; bounded all the same, for a
    // status that was an error rather than an exit.
    let _ = tokio::time::timeout_at(deadline, child.wait()).await;
    ProgramRun {
        status: Some(status),
        stdout,
        stderr,
    }
}

/// How often an exit is looked for when no `SIGCHLD` says to look sooner.
#[cfg(unix)]
const EXIT_POLL: Duration = Duration::from_millis(100);

/// `pid`'s exit, observed without reaping it (`platform::exited_unreaped`):
/// looked for at each `SIGCHLD`, and every `EXIT_POLL` in case one was
/// missed.
#[cfg(unix)]
async fn exited_unreaped(pid: u32) -> std::io::Result<std::process::ExitStatus> {
    use tokio::signal::unix::{signal, SignalKind};
    let mut exits = signal(SignalKind::child()).ok();
    loop {
        if let Some(status) = crate::platform::exited_unreaped(pid)? {
            return Ok(status);
        }
        let poll = tokio::time::sleep(EXIT_POLL);
        match exits.as_mut() {
            Some(exits) => {
                tokio::select! {
                    _ = exits.recv() => {}
                    () = poll => {}
                }
            }
            None => poll.await,
        }
    }
}

/// At most this many programs wait at once, exited but unreaped, for what
/// they left holding their output (`finish_leftovers`). Each holds a zombie
/// and two pipes for no longer than its timeout: 5 s for an agent probe.
/// Past this a probe waits for its own leftovers, as every probe did before.
#[cfg(unix)]
const MAX_PENDING_LEFTOVERS: usize = 16;

#[cfg(unix)]
static PENDING_LEFTOVERS: tokio::sync::Semaphore =
    tokio::sync::Semaphore::const_new(MAX_PENDING_LEFTOVERS);

/// `finish_leftovers` in a task of its own when one of the
/// `MAX_PENDING_LEFTOVERS` places is free, here and now when none is.
#[cfg(unix)]
async fn finish_leftovers_later(
    child: tokio::process::Child,
    pipes: OutputPipes,
    deadline: tokio::time::Instant,
) {
    match PENDING_LEFTOVERS.try_acquire() {
        Ok(place) => {
            tokio::spawn(async move {
                let _place = place;
                finish_leftovers(child, pipes, deadline).await;
            });
        }
        Err(_) => finish_leftovers(child, pipes, deadline).await,
    }
}

/// What an exited program left holding its output gets until the program's
/// own timeout, `deadline`, as it did when the probe itself waited for the
/// pipes: one that lets go by then — a cache or telemetry writer finishing
/// — is left alone; one still holding on is stopped with the program's
/// group. The program stays unreaped until then, so its id is still its
/// group's when the group is signalled; it is reaped after.
#[cfg(unix)]
async fn finish_leftovers(
    mut child: tokio::process::Child,
    mut pipes: OutputPipes,
    deadline: tokio::time::Instant,
) {
    let released = tokio::time::timeout_at(deadline, async {
        while pipes.open() {
            pipes.out.clear();
            pipes.err.clear();
            pipes.read_next().await;
        }
    })
    .await
    .is_ok();
    if !released {
        kill_program_group(child.id());
    }
    drop(pipes);
    let _ = child.wait().await;
}

/// SIGKILL the process group `leader` leads. Only ever called for a leader
/// the caller has not reaped, whose id is therefore still its group's;
/// never for spawnd's own group (0), init's (1), or any negative id.
#[cfg(unix)]
fn kill_program_group(leader: Option<u32>) {
    let Some(group) = leader
        .and_then(|id| i32::try_from(id).ok())
        .filter(|id| *id > 1)
    else {
        return;
    };
    let _ = nix::sys::signal::killpg(
        nix::unistd::Pid::from_raw(group),
        nix::sys::signal::Signal::SIGKILL,
    );
}

pub(crate) async fn run_program_capture(
    program: &str,
    args: &[&str],
    timeout: Duration,
    output_limit: usize,
    env: Option<&BTreeMap<String, String>>,
) -> CommandCapture {
    run_program_capture_in(program, args, timeout, output_limit, env, None).await
}

/// `run_program_capture`, run in `cwd` where one is given.
pub(crate) async fn run_program_capture_in(
    program: &str,
    args: &[&str],
    timeout: Duration,
    output_limit: usize,
    env: Option<&BTreeMap<String, String>>,
    cwd: Option<&Path>,
) -> CommandCapture {
    let process_env;
    let resolution_env = match env {
        Some(env) => env,
        None => {
            process_env = std::env::vars().collect::<BTreeMap<_, _>>();
            &process_env
        }
    };
    let Some(resolved) = resolve_program_in_env(Path::new(program), resolution_env) else {
        return CommandCapture::failed();
    };
    #[cfg(windows)]
    if resolved.kind == crate::platform::ProgramKind::CmdShim
        && cmd_shim_command_line(args).is_none()
    {
        return CommandCapture::failed();
    }
    #[cfg(unix)]
    let mut command = {
        let mut command = Command::new(&resolved.path);
        command.args(args);
        command
    };
    // Started, and a cmd shim named to cmd.exe, by the plain path a person
    // would type, never the verbatim one the resolver's canonicalize gives
    // (`platform::plain_windows_path`).
    #[cfg(windows)]
    let program_path = resolved
        .path
        .to_str()
        .map(|text| PathBuf::from(crate::platform::plain_windows_path(text).as_ref()))
        .unwrap_or_else(|| resolved.path.clone());
    #[cfg(windows)]
    let mut command = match resolved.kind {
        crate::platform::ProgramKind::Native => {
            let mut command = Command::new(&program_path);
            command.args(args);
            command
        }
        crate::platform::ProgramKind::CmdShim => {
            let comspec = env_get_ci(resolution_env, "COMSPEC")
                .filter(|value| !value.trim().is_empty())
                .map(PathBuf::from)
                .unwrap_or_else(|| PathBuf::from("cmd.exe"));
            let mut command = Command::new(comspec);
            // The path stays in the variable, expanded inside quotes, where
            // `&`, `|`, `<`, `>` and `^` are literal and a `%` is not expanded
            // again; delayed expansion is off, so a `!` is literal too.
            command.env("SPAWN_CMD_SHIM", &program_path);
            command.args(["/d", "/v:OFF", "/s", "/c"]);
            // As is: cmd.exe reads its own quoting, not the `\"` escapes
            // `arg` would add, which it took as part of the command name, so
            // no shim ever ran. Only the fixed words `cmd_shim_command_line`
            // admits are in it.
            command
                .raw_arg(cmd_shim_command_line(args).expect("fixed shim arguments were checked"));
            command
        }
    };
    #[cfg(windows)]
    {
        use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

        // Agent availability is queried by the browser while spawnd is running
        // without a console. Without this flag, every native version probe and
        // every cmd.exe-backed npm shim allocates a transient visible console.
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true);
    if let Some(env) = env {
        command.envs(env);
    }
    if let Some(cwd) = cwd {
        command.current_dir(cwd);
    }
    // A group of its own, so a timeout stops everything the program started
    // (an npm launcher's native binary, a shell's children), not only it.
    #[cfg(unix)]
    command.process_group(0);

    // `exec` of a file something still has open for writing — one just
    // updated, or written by a test while another thread forks — fails with
    // ETXTBSY for a moment (as `install::spawn_probe` knows): retried briefly.
    let mut busy = 0;
    let child = loop {
        match command.spawn() {
            Ok(child) => break child,
            Err(error) if error.kind() == std::io::ErrorKind::ExecutableFileBusy && busy < 40 => {
                busy += 1;
                tokio::time::sleep(Duration::from_millis(25)).await;
            }
            Err(_) => return CommandCapture::failed(),
        }
    };

    let run = run_until_exit(child, timeout, ProgramGroup::Own).await;
    match run.status {
        Some(Ok(status)) => CommandCapture {
            success: status.success(),
            output: combined_output(&run.stdout, &run.stderr, output_limit),
            exited: true,
            timed_out: false,
        },
        Some(Err(_)) => CommandCapture::failed(),
        None => CommandCapture {
            timed_out: true,
            ..CommandCapture::failed()
        },
    }
}

#[cfg(windows)]
fn cmd_shim_command_line(args: &[&str]) -> Option<String> {
    args.iter()
        .all(|arg| matches!(*arg, "--version" | "version" | "-V" | "-v" | "update"))
        .then(|| format!("\"\"%SPAWN_CMD_SHIM%\" {}\"", args.join(" ")))
}

fn combined_output(stdout: &[u8], stderr: &[u8], limit: usize) -> String {
    let mut bytes = Vec::with_capacity(stdout.len() + stderr.len() + 1);
    bytes.extend_from_slice(stdout);
    if !stdout.is_empty() && !stderr.is_empty() {
        bytes.push(b'\n');
    }
    bytes.extend_from_slice(stderr);

    let (truncated, slice) = if bytes.len() > limit {
        (true, &bytes[bytes.len() - limit..])
    } else {
        (false, bytes.as_slice())
    };
    let text = String::from_utf8_lossy(slice).trim().to_string();
    if truncated {
        format!("[spawn] output truncated to last {limit} bytes\n{text}")
    } else {
        text
    }
}

fn first_meaningful_line(output: &str) -> Option<String> {
    output
        .lines()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(|line| line.chars().take(240).collect())
}

async fn ensure_session_cwd(cwd: &str) -> Option<PathBuf> {
    let path = expand_host_path(cwd);
    match tokio::fs::create_dir_all(&path).await {
        Ok(()) => Some(path),
        Err(error) => {
            tracing::warn!(error = %error, "session cwd creation failed");
            None
        }
    }
}

fn daemon_home_dir() -> Option<PathBuf> {
    dirs::home_dir().or_else(|| std::env::current_dir().ok())
}

fn expand_host_path(input: &str) -> PathBuf {
    let trimmed = input.trim();
    let home = daemon_home_dir();
    let path = if trimmed.is_empty() {
        fallback_host_root(home)
    } else if trimmed == "~" {
        home.unwrap_or_else(|| PathBuf::from(trimmed))
    } else if let Some(rest) = trimmed
        .strip_prefix("~/")
        .or_else(|| trimmed.strip_prefix("~\\"))
    {
        home.map(|h| h.join(rest))
            .unwrap_or_else(|| PathBuf::from(trimmed))
    } else {
        let path = Path::new(trimmed);
        if path.is_absolute() {
            path.to_path_buf()
        } else {
            fallback_host_root(home).join(path)
        }
    };
    lexical_normalize(path)
}

fn fallback_host_root(home: Option<PathBuf>) -> PathBuf {
    #[cfg(unix)]
    {
        home.unwrap_or_else(|| PathBuf::from("/"))
    }
    #[cfg(windows)]
    {
        home.or_else(|| std::env::current_dir().ok())
            .unwrap_or_else(|| PathBuf::from("."))
    }
}

fn lexical_normalize(path: PathBuf) -> PathBuf {
    let mut normalized = PathBuf::new();
    let rooted = path.is_absolute();
    for component in path.components() {
        match component {
            Component::Prefix(prefix) => normalized.push(prefix.as_os_str()),
            Component::RootDir => normalized.push(Path::new(std::path::MAIN_SEPARATOR_STR)),
            Component::CurDir => {}
            Component::ParentDir => {
                if !normalized.pop() && !rooted {
                    normalized.push("..");
                }
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    if normalized.as_os_str().is_empty() {
        if rooted {
            PathBuf::from(std::path::MAIN_SEPARATOR_STR)
        } else {
            PathBuf::from(".")
        }
    } else {
        normalized
    }
}

async fn handle_session_create(
    create: SessionCreate,
    registry: &SessionRegistry,
    rtc_sessions: &RtcSessions,
    out_tx: &mpsc::Sender<WsOutbound>,
) {
    let gate = registry.worker_gate(create.session_id);
    let _change = gate.write().await;
    // The row is this new run's now: an exit still kept for the id is an
    // earlier run's, and must not reach it (under the transition, as in
    // `handle_session_restart`).
    {
        let _transition = registry.lock_generation_transition(create.session_id).await;
        registry.exit_reports().forget(create.session_id);
    }
    launch_session(create, registry, rtc_sessions, out_tx).await;
}

async fn launch_session(
    create: SessionCreate,
    registry: &SessionRegistry,
    rtc_sessions: &RtcSessions,
    out_tx: &mpsc::Sender<WsOutbound>,
) {
    let session_id = create.session_id;
    tracing::info!(%session_id, "session.create");

    let _ = crate::update::refresh_worker_pair_status().await;
    if crate::update::worker_mismatch() {
        send_error_code(
            out_tx,
            Some(session_id),
            "worker_mismatch",
            "spawn-worker does not match spawnd; run spawnd update to repair the installed pair",
        )
        .await;
        send_spawn_failed_exit(session_id, out_tx, "worker mismatch").await;
        return;
    }

    // Build the env for the session's login shell: the daemon's process env
    // (so HOME, XDG_CONFIG_HOME, PATH, etc. flow through naturally and agent
    // CLIs launched from the shell find their own credentials), normalized
    // and PATH-enriched. spawn does not inject credentials.
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    normalize_session_env(&mut env).await;
    if let Err(error) = materialize_session_capabilities(&create, &mut env) {
        tracing::warn!(%session_id, %error, "session capability setup failed");
        send_spawn_failed_exit(session_id, out_tx, "capability setup failed").await;
        return;
    }

    // A session is always the user's login shell; agents are commands typed
    // into it. The frame carries no argv, env, or install command.
    let shell = resolve_login_shell(&env);
    let argv = login_shell_argv(shell);

    let launch_cwd = if create.create_cwd {
        match ensure_session_cwd(&create.cwd).await {
            Some(path) => path,
            None => {
                send_spawn_failed_exit(session_id, out_tx, "cwd create failed").await;
                return;
            }
        }
    } else {
        expand_host_path(&create.cwd)
    };
    let launch_cwd_str = launch_cwd.to_string_lossy().into_owned();

    // Launch through the mandatory per-session worker. There is no backend
    // selector or per-session escape hatch: failing to start the worker is a
    // fail-closed session.create error.
    let spec = pty::LaunchSpec {
        session_id,
        cwd: &launch_cwd_str,
        cols: DEFAULT_SESSION_COLS,
        rows: DEFAULT_SESSION_ROWS,
        argv: &argv,
        env: &env,
    };
    let launched = match worker_backend::launch(spec).await {
        Ok(l) => l,
        Err(e) => {
            tracing::warn!(%session_id, error = %format_args!("{e:#}"), "session failed to start");
            send_error_code(
                out_tx,
                Some(session_id),
                "spawn_failed",
                "session failed to start",
            )
            .await;
            // Update UI status: starting → exited. Sent straight on this
            // connection, as an answer to this launch, never kept: kept, it
            // could only go after a registration, late, and the server
            // applies a late report to a running row alone.
            let exit = Outbound::SessionExit {
                session_id,
                exit_code: None,
                signal: Some("spawn_failed".into()),
                late: false,
            };
            if let Ok(s) = serde_json::to_string(&exit) {
                let _ = out_tx.send(WsOutbound::json(s)).await;
            }
            return;
        }
    };

    // Kept with the window: what a device asks this window's Codex with
    // before typing it (`codex_launch`) is the environment its shell has.
    register_attached(
        session_id,
        launched,
        registry,
        rtc_sessions,
        out_tx,
        true,
        Some(Arc::new(env)),
    )
    .await;
}

/// Ask macOS for the folders this daemon reads — once, here, and never again.
///
/// Here because registration is the first instant the daemon is a real host,
/// and because this is the process whose grant it has to be: TCC files consent
/// against the responsible process, so priming from a child of the desktop app
/// would file it under the app and this daemon would be asked all over again
/// the first time it read a folder.
///
/// It does not ask on its own initiative. A screen has to have said what is
/// coming first, and the app says so by leaving a request marker before the
/// service gets this far — without one, nobody is driving (an `install.sh`
/// run, a possession over SSH) and the ordinary lazy prompts are left alone.
/// See `permissions.rs` for the handshake and why it lives where it does.
async fn prime_macos_permissions_once() {
    if !cfg!(target_os = "macos") || std::env::var_os(spawnd::permissions::NO_PRIME_ENV).is_some() {
        return;
    }
    let Some(shared) = spawnd::permissions::shared_dir() else {
        return;
    };
    if spawnd::permissions::report_path(&shared).exists() {
        return;
    }
    if !spawnd::permissions::request_path(&shared).exists() {
        tracing::debug!("no consent screen is driving; leaving macOS folder consent to first use");
        return;
    }
    if !spawnd::permissions::someone_is_at_this_screen() {
        // A request marker from an app on somebody else's login, or left behind
        // by one that is gone. A dialog nobody can answer is auto-refused and
        // the refusal kept, which is the one outcome worth avoiding.
        tracing::debug!("no console session; ignoring the consent request");
        return;
    }

    let report = match spawnd::permissions::await_consent(&shared).await {
        spawnd::permissions::Consent::Prime => spawnd::permissions::prime().await,
        spawnd::permissions::Consent::Decline => spawnd::permissions::declined_report(),
        spawnd::permissions::Consent::Unanswered => {
            // The window was closed, or nobody chose. Nothing is asked and
            // nothing is written, so the next possession may offer the gate
            // again and the person keeps every prompt they would have had.
            tracing::info!("consent screen went unanswered; nothing was asked");
            spawnd::permissions::clear_gate(&shared);
            return;
        }
    };

    tracing::info!(
        permissions = spawnd::permissions::summary(&report),
        "asked macOS for the folders this daemon reads"
    );
    if let Err(error) = spawnd::permissions::write_report(&shared, &report) {
        // Not fatal: the cost of failing to record is asking again next time,
        // which is worse manners but not a broken host.
        tracing::warn!(error = %error, "could not record the macOS consent answers");
    }
    spawnd::permissions::clear_gate(&shared);
}

/// The user's login shell: `$SHELL` from the daemon's environment when it
/// names an executable file, else the platform default.
fn resolve_login_shell(env: &BTreeMap<String, String>) -> String {
    #[cfg(unix)]
    if let Some(shell) = env_get_ci(env, "SHELL").map(|value| value.trim()) {
        if is_executable_file(Path::new(shell)) {
            return shell.to_string();
        }
    }
    #[cfg(unix)]
    return default_login_shell().to_string();

    #[cfg(windows)]
    {
        for shell in ["pwsh.exe", "powershell.exe"] {
            if let Some(resolved) = resolve_program_in_env(Path::new(shell), env) {
                return resolved.path.to_string_lossy().into_owned();
            }
        }
        if let Some(comspec) = env_get_ci(env, "COMSPEC").filter(|value| !value.trim().is_empty()) {
            if is_executable_file(Path::new(comspec)) {
                return comspec.to_string();
            }
        }
        resolve_program_in_env(Path::new("cmd.exe"), env)
            .map(|resolved| resolved.path.to_string_lossy().into_owned())
            .unwrap_or_else(|| "cmd.exe".to_string())
    }
}

#[cfg(unix)]
fn default_login_shell() -> &'static str {
    if cfg!(target_os = "macos") {
        "/bin/zsh"
    } else {
        "/bin/bash"
    }
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.is_absolute()
        && std::fs::metadata(path)
            .map(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
}

#[cfg(windows)]
fn is_executable_file(path: &Path) -> bool {
    path.is_absolute() && path.is_file()
}

fn login_shell_argv(shell: String) -> Vec<String> {
    #[cfg(unix)]
    {
        vec![shell, "-l".to_string()]
    }
    #[cfg(windows)]
    {
        let is_powershell = Path::new(&shell)
            .file_name()
            .and_then(|name| name.to_str())
            .is_some_and(|name| {
                name.eq_ignore_ascii_case("pwsh.exe") || name.eq_ignore_ascii_case("powershell.exe")
            });
        vec![
            shell,
            if is_powershell { "-NoLogo" } else { "/d" }.to_string(),
        ]
    }
}

/// The environment agents run in, the user's shell asked for its PATH until
/// `deadline` at the latest.
async fn resolved_command_env_until(deadline: tokio::time::Instant) -> BTreeMap<String, String> {
    let mut env: BTreeMap<String, String> = std::env::vars().collect();
    normalize_session_env_until(&mut env, Some(deadline)).await;
    env
}

async fn normalize_session_env(env: &mut BTreeMap<String, String>) {
    normalize_session_env_until(env, None).await;
}

async fn normalize_session_env_until(
    env: &mut BTreeMap<String, String>,
    deadline: Option<tokio::time::Instant>,
) {
    env_remove_ci(env, "NO_COLOR");
    env_insert_ci(env, "TERM", "xterm-256color".into());
    env_insert_ci(env, "COLORTERM", "truecolor".into());
    if env_get_ci(env, "CLICOLOR").is_none() {
        env_insert_ci(env, "CLICOLOR", "1".into());
    }
    enrich_path_from_user_shell(env, deadline).await;
}

async fn enrich_path_from_user_shell(
    env: &mut BTreeMap<String, String>,
    deadline: Option<tokio::time::Instant>,
) {
    let mut preferred = shell_path_entries(env, deadline).await;
    preferred.extend(common_user_bin_entries(env));
    prepend_path_entries(env, preferred);
}

#[cfg(windows)]
async fn shell_path_entries(
    _env: &BTreeMap<String, String>,
    _deadline: Option<tokio::time::Instant>,
) -> Vec<PathBuf> {
    Vec::new()
}

/// The PATH the user's shell gives, asked of each candidate shell in both
/// modes until one answers — and, with a `deadline`, not past it.
#[cfg(not(windows))]
async fn shell_path_entries(
    env: &BTreeMap<String, String>,
    deadline: Option<tokio::time::Instant>,
) -> Vec<PathBuf> {
    #[cfg(unix)]
    for shell in candidate_shells(env) {
        let mut entries = Vec::new();
        for mode in ["-ic", "-lc"] {
            let now = tokio::time::Instant::now();
            let mut asked_until = now + SHELL_PATH_PROBE_TIMEOUT;
            if let Some(deadline) = deadline {
                if deadline <= now {
                    return entries;
                }
                asked_until = asked_until.min(deadline);
            }
            if let Some(path) = probe_shell_path(&shell, mode, env, asked_until).await {
                entries.extend(std::env::split_paths(&path));
            }
        }
        if !entries.is_empty() {
            return entries;
        }
    }
    #[cfg(not(unix))]
    let _ = (env, deadline);
    Vec::new()
}

#[cfg(unix)]
async fn probe_shell_path(
    shell: &Path,
    mode: &str,
    env: &BTreeMap<String, String>,
    deadline: tokio::time::Instant,
) -> Option<String> {
    let mut command = Command::new(shell);
    command
        .arg(mode)
        .arg("printf '%s\\n' \"$PATH\"")
        .envs(env)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .kill_on_drop(true);

    // Read until the shell exits, not until its output closes: a job an rc
    // file starts in the background holds that output for as long as it
    // runs. The shell is in spawnd's own process group, so no group is
    // signalled here; only a shell still running at the deadline is killed.
    let child = command.spawn().ok()?;
    let timeout = deadline.saturating_duration_since(tokio::time::Instant::now());
    let run = run_until_exit(child, timeout, ProgramGroup::Shared).await;
    if run.status.is_none() {
        if probe_deadline_warning_due(format!("{}\0{mode}", shell.display())) {
            tracing::warn!(
                shell = %shell.display(),
                mode,
                "the user's shell did not say its PATH in time and was stopped; what it would have added is not used"
            );
        }
        return None;
    }
    if !run.status?.ok()?.success() {
        return None;
    }
    String::from_utf8_lossy(&run.stdout)
        .lines()
        .rev()
        .map(str::trim)
        .find(|line| !line.is_empty())
        .map(str::to_string)
}

#[cfg(unix)]
fn candidate_shells(env: &BTreeMap<String, String>) -> Vec<PathBuf> {
    let mut candidates = Vec::new();
    let mut seen = HashSet::new();

    let mut push = |path: PathBuf| {
        if !path.is_absolute() || !path.exists() {
            return;
        }
        if seen.insert(path.clone()) {
            candidates.push(path);
        }
    };

    if let Some(shell) = env_get_ci(env, "SHELL").filter(|value| !value.trim().is_empty()) {
        push(PathBuf::from(shell));
    }
    for shell in [
        "/bin/bash",
        "/usr/bin/bash",
        "/bin/zsh",
        "/usr/bin/zsh",
        "/bin/sh",
        "/usr/bin/sh",
    ] {
        push(PathBuf::from(shell));
    }

    candidates
}

fn common_user_bin_entries(env: &BTreeMap<String, String>) -> Vec<PathBuf> {
    #[cfg(unix)]
    let Some(home) = env_get_ci(env, "HOME").filter(|value| !value.is_empty()) else {
        return Vec::new();
    };
    #[cfg(unix)]
    let home = PathBuf::from(home);
    #[cfg(unix)]
    {
        [
            home.join(".local/bin"),
            home.join("bin"),
            home.join(".bun/bin"),
            home.join(".cargo/bin"),
        ]
        .into_iter()
        .collect()
    }

    #[cfg(windows)]
    {
        let mut paths = Vec::new();
        if let Some(local) = env_get_ci(env, "LOCALAPPDATA").filter(|value| !value.is_empty()) {
            let local = PathBuf::from(local);
            paths.push(local.join("spawn/bin"));
            paths.push(local.join("pnpm"));
            paths.push(local.join("Programs/Git/cmd"));
        }
        if let Some(roaming) = env_get_ci(env, "APPDATA").filter(|value| !value.is_empty()) {
            paths.push(PathBuf::from(roaming).join("npm"));
        }
        if let Some(pnpm) = env_get_ci(env, "PNPM_HOME").filter(|value| !value.is_empty()) {
            paths.push(PathBuf::from(pnpm));
        }
        if let Some(profile) = env_get_ci(env, "USERPROFILE").filter(|value| !value.is_empty()) {
            let profile = PathBuf::from(profile);
            paths.push(profile.join(".cargo/bin"));
            paths.push(profile.join(".bun/bin"));
            paths.push(profile.join(".local/bin"));
        }
        if let Some(program_files) =
            env_get_ci(env, "ProgramFiles").filter(|value| !value.is_empty())
        {
            paths.push(PathBuf::from(program_files).join("Git/cmd"));
        }
        paths
    }
}

fn prepend_path_entries(env: &mut BTreeMap<String, String>, preferred: Vec<PathBuf>) {
    let existing = env_get_ci(env, "PATH")
        .map(|path| std::env::split_paths(path).collect::<Vec<_>>())
        .unwrap_or_default();
    let mut merged = Vec::new();
    let mut seen = HashSet::new();

    for entry in preferred.into_iter().chain(existing) {
        if entry.as_os_str().is_empty() || !seen.insert(path_comparison_key(&entry)) {
            continue;
        }
        merged.push(entry);
    }

    if let Ok(joined) = std::env::join_paths(merged) {
        env_insert_ci(env, "PATH", joined.to_string_lossy().into_owned());
    }
}

fn path_comparison_key(path: &Path) -> OsString {
    #[cfg(unix)]
    {
        path.as_os_str().to_os_string()
    }
    #[cfg(windows)]
    {
        OsString::from(path.to_string_lossy().to_ascii_lowercase())
    }
}

fn materialize_session_capabilities(
    create: &SessionCreate,
    env: &mut BTreeMap<String, String>,
) -> Result<()> {
    if create.skills.is_empty() {
        return Ok(());
    }
    let homes = config::window_homes_dir()?;
    let default_codex_home = dirs::home_dir().map(|home| home.join(".codex"));
    materialize_window_home(&homes, create, env, default_codex_home.as_deref())
}

/// `<homes>/<session id>/`: the skills spawnd gives a window and the Codex
/// home that carries them. Reconciled each time the window starts or
/// restarts, never wiped — a restart that wiped it deleted the window's
/// Codex conversations with it (`codex_home`).
fn materialize_window_home(
    homes: &Path,
    create: &SessionCreate,
    env: &mut BTreeMap<String, String>,
    default_codex_home: Option<&Path>,
) -> Result<()> {
    let root = homes.join(create.session_id.to_string());
    crate::platform::create_private_dir_all(&root)
        .with_context(|| format!("creating {}", root.display()))?;

    // The skills are spawnd's alone and written fresh, so a skill taken off
    // the window leaves it. A link in their place is removed, not followed.
    let skills_file = root.join("skills.json");
    let skills_dir = root.join("skills");
    match fs::remove_dir_all(&skills_dir) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(error).with_context(|| format!("clearing {}", skills_dir.display()));
        }
    }
    crate::platform::create_private_dir_all(&skills_dir)
        .with_context(|| format!("creating {}", skills_dir.display()))?;

    crate::codex_home::replace_private_file(
        &skills_file,
        &serde_json::to_vec_pretty(&create.skills)?,
    )
    .with_context(|| format!("writing {}", skills_file.display()))?;

    let mut skill_paths = Vec::with_capacity(create.skills.len());
    for skill in &create.skills {
        let dir = skills_dir.join(safe_file_component(&skill.name));
        crate::platform::create_private_dir_all(&dir)
            .with_context(|| format!("creating {}", dir.display()))?;
        let path = dir.join("SKILL.md");
        write_private_file(
            &path,
            skill_markdown(&skill.name, &skill.description, &skill.content).as_bytes(),
        )
        .with_context(|| format!("writing {}", path.display()))?;
        skill_paths.push(path);
    }

    env.insert(
        "SPAWN_AGENT_CONFIG_DIR".into(),
        root.to_string_lossy().into_owned(),
    );
    env.insert(
        "SPAWN_SKILLS_FILE".into(),
        skills_file.to_string_lossy().into_owned(),
    );
    env.insert(
        "SPAWN_SKILLS_DIR".into(),
        skills_dir.to_string_lossy().into_owned(),
    );

    // Shell-first sessions no longer know which agent will run, so the Codex
    // projection is materialized for every skilled session: if the user types
    // (or clicks) `codex`, it inherits this CODEX_HOME and sees the skills.
    let codex_home = root.join("codex-home");
    let source = codex_source_home(env, homes, default_codex_home);
    if let Some(default) = default_codex_home.filter(|default| source.as_deref() == Some(*default))
    {
        ensure_default_codex_home(default);
    }
    let trusted_project = (!create.cwd.trim().is_empty()).then(|| expand_host_path(&create.cwd));
    crate::codex_home::reconcile(&crate::codex_home::Plan {
        codex_home: &codex_home,
        source: source.as_deref(),
        skills: &skill_paths,
        trusted_project: trusted_project.as_deref(),
    })?;
    env_insert_ci(env, "CODEX_HOME", codex_home.to_string_lossy().into_owned());

    Ok(())
}

/// The user's own Codex home, which a window's draws from: `CODEX_HOME` as
/// the session's environment has it (a window may be given another), else
/// `~/.codex`. One inside spawnd's own window homes — a daemon started from a
/// skilled window inherits that window's — is never a source; nor is a
/// relative one, which a link could not name.
fn codex_source_home(
    env: &BTreeMap<String, String>,
    homes: &Path,
    default: Option<&Path>,
) -> Option<PathBuf> {
    let configured = env_get_ci(env, "CODEX_HOME")
        .filter(|value| !value.trim().is_empty())
        .map(PathBuf::from)
        .filter(|path| path.is_absolute() && !path.starts_with(homes));
    configured.or_else(|| default.map(Path::to_path_buf))
}

/// `~/.codex`, made where it is missing, as Codex makes it on its first run:
/// a window opened before the user ever ran Codex then links its stores and
/// sign-in into the user's from its first start, rather than keeping its own
/// from then on. A configured `CODEX_HOME` that is missing is not made — Codex
/// itself refuses one — and nothing here stops the window starting.
fn ensure_default_codex_home(path: &Path) {
    match fs::create_dir(path) {
        Ok(()) => tracing::info!(path = %path.display(), "created the user's Codex home"),
        Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
        Err(error) => tracing::warn!(
            path = %path.display(),
            %error,
            "could not create the user's Codex home; this window's Codex keeps its own"
        ),
    }
}

fn write_private_file(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut file = crate::platform::create_private_file_new(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

fn skill_markdown(name: &str, description: &str, content: &str) -> String {
    if content.trim_start().starts_with("---") {
        return content.to_string();
    }
    format!(
        "---\nname: \"{}\"\ndescription: \"{}\"\n---\n\n{}",
        yaml_string(name),
        yaml_string(description),
        content
    )
}

fn safe_file_component(value: &str) -> String {
    let mut out = String::new();
    let mut last_dash = false;
    for ch in value.chars() {
        let next = if ch.is_ascii_alphanumeric() {
            ch.to_ascii_lowercase()
        } else if matches!(ch, '-' | '_' | '.') {
            ch
        } else {
            '-'
        };
        if next == '-' {
            if last_dash || out.is_empty() {
                continue;
            }
            last_dash = true;
        } else {
            last_dash = false;
        }
        out.push(next);
        if out.len() >= 80 {
            break;
        }
    }
    while out.ends_with(['-', '.', '_']) {
        out.pop();
    }
    if out.is_empty() {
        "skill".into()
    } else {
        out
    }
}

fn yaml_string(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"")
}

#[allow(clippy::items_after_test_module, reason = "a move churns too much")]
#[cfg(test)]
mod tests {
    use super::*;
    use crate::proto::{SessionCreate, SkillConfig};
    use base64::engine::general_purpose::URL_SAFE_NO_PAD;
    use base64::Engine;
    use futures_util::SinkExt;
    use std::sync::{Arc, Mutex as StdMutex};
    use tokio_tungstenite::tungstenite::http::{header::SEC_WEBSOCKET_PROTOCOL, HeaderValue};

    #[test]
    fn revoked_login_backoff_tracks_registration_and_credential_generation() {
        use ws::AuthRefusal::{Expired, Revoked};
        let mut backoff = RevokedLoginBackoff::default();
        for (generation, registered_for, refusal, expected_seconds) in [
            (1, None, Some(Revoked), Some(60)),
            (1, None, Some(Revoked), Some(300)),
            (1, None, Some(Revoked), Some(1800)),
            (1, None, Some(Revoked), Some(3600)),
            (1, None, Some(Expired), None),
            (1, None, Some(Revoked), Some(3600)),
            (1, Some(Duration::ZERO), None, None),
            (1, None, Some(Revoked), Some(60)),
            (1, None, Some(Revoked), Some(300)),
            (2, None, Some(Revoked), Some(60)),
            (2, Some(Duration::from_secs(1)), Some(Revoked), Some(60)),
        ] {
            assert_eq!(
                backoff.after_session(generation, registered_for, refusal),
                expected_seconds.map(Duration::from_secs),
            );
        }
    }

    fn controlled_credential_loader(
    ) -> (CredentialLoader, std_mpsc::Receiver<CredentialLoadRequest>) {
        let (requests, reads) = std_mpsc::sync_channel(1);
        let loader = CredentialLoader {
            requests: Some(requests),
            pending: None,
            load_deadline: CREDENTIAL_LOAD_DEADLINE,
            failed: false,
        };
        (loader, reads)
    }

    async fn check_revoked_retry(expected: RetryWake<u64>) {
        use crate::state::{parse_rfc3339_seconds, read_path, StateStore};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let store = StateStore::at_path(path.clone(), "", None);
        let last_error = || read_path(&path).unwrap().unwrap().last_error.unwrap();
        let hour = Duration::from_secs(3600);
        let start = tokio::time::Instant::now();
        let deadline = store.disconnected("auth", "token_revoked", 0, Some(hour));
        let error = last_error();
        let refused_at = parse_rfc3339_seconds(&error.at).unwrap();
        let advertised = parse_rfc3339_seconds(error.next_attempt_at.as_ref().unwrap()).unwrap();
        assert_eq!(advertised, refused_at + 3600);

        // Charge time between recording the deadline and entering the select,
        // as would happen with a slow heartbeat write.
        tokio::time::advance(Duration::from_secs(5)).await;
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let origin =
            url::Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let host = Uuid::new_v4();
        let record = |generation| {
            credential_record(
                generation,
                generation.into(),
                "token",
                host,
                origin.as_str(),
                1,
                &[],
            )
        };
        let active = LiveCredentialSnapshot::initial(record(1), &origin).unwrap();
        // Answer the real monitor's read in memory, at a chosen clock tick.
        let (mut loader, reads) = controlled_credential_loader();
        let reply = |request: CredentialLoadRequest, generation| {
            assert!(request
                .reply
                .send(CredentialLoadReply::Loaded(record(generation)))
                .is_ok());
        };
        let elapsed = match expected {
            RetryWake::Timer => hour,
            _ => Duration::from_secs(15),
        };
        let slow_write = CREDENTIAL_LOAD_DEADLINE + Duration::from_secs(1);
        let reconnect = tokio::sync::Notify::new();
        let rtc = RtcSessions::new();
        let epoch = rtc.trust_epoch_for_test();
        let mut wait = Box::pin(wait_for_retry(
            deadline,
            hour,
            &active,
            &mut loader,
            None,
            &rtc,
            reconnect.notified(),
            async {
                assert_eq!(start.elapsed(), elapsed);
                assert_eq!(
                    rtc.trust_epoch_for_test(),
                    epoch + u64::from(matches!(expected, RetryWake::Credentials(_)))
                );
                tokio::time::advance(slow_write).await;
                store.clear_pending_retry();
            },
        ));

        // Start the monitor close enough to the wake for its read to be timely.
        tokio::time::advance(
            elapsed - start.elapsed() - CREDENTIAL_RELOAD_INTERVAL - Duration::from_secs(1),
        )
        .await;
        assert!(futures_util::poll!(&mut wait).is_pending());
        tokio::time::advance(CREDENTIAL_RELOAD_INTERVAL).await;
        assert!(futures_util::poll!(&mut wait).is_pending());
        let pending = reads.try_recv().unwrap();
        assert_eq!(last_error().next_attempt_at, error.next_attempt_at);
        tokio::time::advance(Duration::from_secs(1)).await;
        if expected == RetryWake::Timer {
            assert_eq!(refused_at + start.elapsed().as_secs() as i64, advertised);
        }
        match expected {
            RetryWake::Credentials(next) => reply(pending, next),
            RetryWake::Timer | RetryWake::Reconnect => {
                if expected == RetryWake::Reconnect {
                    reconnect.notify_one();
                }
                // Let the timer/signal win, then queue the unchanged reply.
                assert!(futures_util::poll!(&mut wait).is_pending());
                reply(pending, active.generation);
            }
            RetryWake::Shutdown => unreachable!(),
        }
        let active = match (wait.await.unwrap(), expected) {
            (RetryWake::Timer, RetryWake::Timer) | (RetryWake::Reconnect, RetryWake::Reconnect) => {
                active
            }
            (RetryWake::Credentials(Ok(next)), RetryWake::Credentials(generation)) => {
                assert_eq!(next.generation, generation);
                next
            }
            _ => panic!("unexpected retry wake"),
        };
        assert_eq!(start.elapsed(), elapsed + slow_write);
        assert!(last_error().next_attempt_at.is_none());

        let ws_url = crate::routes::ws_url(&origin).unwrap();
        let registry = SessionRegistry::new();
        let mut revoked = RevocationSet::new();
        let connect = async {
            assert!(credential_change_now(&active, &mut loader, None)
                .await
                .unwrap()
                .is_none());
            serve_one_connection(
                &active,
                &ws_url,
                &registry,
                &rtc,
                &mut loader,
                &mut revoked,
                None,
            )
            .await
        };
        tokio::pin!(connect);
        // Both the supervisor and the socket admission check read afresh after the write.
        assert!(futures_util::poll!(&mut connect).is_pending());
        reply(reads.try_recv().unwrap(), active.generation);
        assert!(futures_util::poll!(&mut connect).is_pending());
        reply(reads.try_recv().unwrap(), active.generation);
        // The handshake below is real loopback I/O. Whenever the runtime would
        // park, the paused clock jumps to the next timer, finished I/O or not,
        // so a handshake the kernel completes a moment late (macOS) loses to
        // the attempt's own deadlines: the monitor read this test never
        // answers fails it. Tokio does not auto-advance while a blocking task
        // runs, so park one (as `support::tests::freeze_time` does): no
        // deadline moves until the listener accepts. Dropping `_frozen` lets
        // it go, on a panic too; after 30 s it lets go by itself and the
        // clock moves again.
        let (_frozen, parked) = std_mpsc::channel::<()>();
        tokio::task::spawn_blocking(move || {
            let _ = parked.recv_timeout(Duration::from_secs(30));
        });
        tokio::select! {
            _ = &mut connect => panic!("supervisor exited before connecting"),
            accepted = listener.accept() => { accepted.unwrap(); }
        }
    }

    #[tokio::test(start_paused = true)]
    async fn revoked_retry_starts_at_its_advertised_time() {
        check_revoked_retry(RetryWake::Timer).await;
    }

    #[tokio::test(start_paused = true)]
    async fn new_credentials_interrupt_the_hourly_retry() {
        check_revoked_retry(RetryWake::Credentials(2)).await;
    }

    #[tokio::test(start_paused = true)]
    async fn reconnect_signal_interrupts_the_hourly_retry() {
        check_revoked_retry(RetryWake::Reconnect).await;
    }

    #[derive(Clone, Copy)]
    enum PendingRead {
        Changed,
        Invalid,
        Failed,
    }

    async fn check_trust_before_retry_write(read: PendingRead, reconnect: bool) {
        let origin = config::server_url(None).unwrap();
        let host = Uuid::new_v4();
        let record = |generation: u64| {
            credential_record(
                generation,
                generation.into(),
                "token",
                host,
                origin.as_str(),
                1,
                &[],
            )
        };
        let active = LiveCredentialSnapshot::initial(record(1), &origin).unwrap();
        let (mut loader, reads) = controlled_credential_loader();
        let rtc = RtcSessions::new();
        let epoch = rtc.trust_epoch_for_test();
        let delay = CREDENTIAL_RELOAD_INTERVAL * 2;
        let signal = tokio::sync::Notify::new();
        let (release, blocked_write) = oneshot::channel();
        let mut wait = Box::pin(wait_for_retry(
            Some(tokio::time::Instant::now() + delay),
            delay,
            &active,
            &mut loader,
            None,
            &rtc,
            signal.notified(),
            async {
                assert_eq!(rtc.trust_epoch_for_test(), epoch + 1);
                blocked_write.await.unwrap();
            },
        ));
        assert!(futures_util::poll!(&mut wait).is_pending());
        tokio::time::advance(CREDENTIAL_RELOAD_INTERVAL).await;
        assert!(futures_util::poll!(&mut wait).is_pending());
        let pending = reads.try_recv().unwrap();
        if reconnect {
            signal.notify_one();
        } else {
            tokio::time::advance(CREDENTIAL_RELOAD_INTERVAL).await;
        }
        // Commit to the timer or signal before the monitor can see the reply.
        assert!(futures_util::poll!(&mut wait).is_pending());
        assert_eq!(rtc.trust_epoch_for_test(), epoch);
        let reply = match read {
            PendingRead::Changed => CredentialLoadReply::Loaded(record(2)),
            PendingRead::Invalid => {
                let mut invalid = record(2);
                invalid.access_token = None;
                CredentialLoadReply::Loaded(invalid)
            }
            PendingRead::Failed => CredentialLoadReply::Failed,
        };
        assert!(pending.reply.send(reply).is_ok());
        assert!(futures_util::poll!(&mut wait).is_pending());
        assert_eq!(rtc.trust_epoch_for_test(), epoch + 1);
        release.send(()).unwrap();
        match (wait.await.unwrap(), read) {
            (RetryWake::Credentials(Ok(next)), PendingRead::Changed) => {
                assert_eq!(next.generation, 2)
            }
            (RetryWake::Credentials(Err(_)), PendingRead::Invalid | PendingRead::Failed) => {}
            _ => panic!("unexpected credential result"),
        }
    }

    #[tokio::test(start_paused = true)]
    async fn changed_credentials_invalidate_trust_before_retry_write() {
        check_trust_before_retry_write(PendingRead::Changed, false).await;
        check_trust_before_retry_write(PendingRead::Changed, true).await;
    }

    #[tokio::test(start_paused = true)]
    async fn invalid_credentials_invalidate_trust_before_retry_write() {
        check_trust_before_retry_write(PendingRead::Invalid, false).await;
        check_trust_before_retry_write(PendingRead::Invalid, true).await;
    }

    #[tokio::test(start_paused = true)]
    async fn failed_credential_read_invalidates_trust_before_retry_write() {
        check_trust_before_retry_write(PendingRead::Failed, false).await;
        check_trust_before_retry_write(PendingRead::Failed, true).await;
    }

    async fn check_close_with_changed_credentials(code: u16) {
        use std::sync::atomic::{AtomicBool, Ordering};
        use tokio::io::AsyncReadExt;
        use tokio_tungstenite::tungstenite::handshake::server::{Callback, Request};
        use tokio_tungstenite::tungstenite::protocol::CloseFrame;

        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("state.json");
        let store = Arc::new(crate::state::StateStore::at_path(path.clone(), "", None));
        let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
            .await
            .unwrap();
        let origin =
            url::Url::parse(&format!("http://{}", listener.local_addr().unwrap())).unwrap();
        let ws_url = crate::routes::ws_url(&origin).unwrap();
        let host = Uuid::new_v4();
        let record = credential_record(1, 1, "first", host, origin.as_str(), 1, &[]);
        let next = credential_record(2, 2, "second", host, origin.as_str(), 1, &[]);
        let active = LiveCredentialSnapshot::initial(record.clone(), &origin).unwrap();
        let registered = Arc::new(AtomicBool::new(false));
        let monitor_registered = Arc::clone(&registered);
        let (pending, read_started) = oneshot::channel();
        let mut pending = Some(pending);
        let (release, closed) = std_mpsc::channel();
        let loader = CredentialLoader::start(HANDSHAKE_LIVENESS, move || {
            if !monitor_registered.load(Ordering::Acquire) {
                return Ok(record.clone());
            }
            if let Some(pending) = pending.take() {
                pending.send(()).unwrap();
                closed.recv()?;
            }
            Ok(next.clone())
        })
        .unwrap();
        let rtc = RtcSessions::new();
        let epoch = rtc.trust_epoch_for_test();
        let registry = SessionRegistry::new();
        assert!(registry.claim_discovery());
        const BLOCKED: &str = "test_no_installation";
        let supervisor = Box::pin(crate::update::FIXED_CAPABILITY.scope(
            || crate::update::Capability {
                self_update: false,
                blocked: Some(BLOCKED),
            },
            supervise_connections(
                origin,
                ws_url,
                active,
                loader,
                registry,
                rtc.clone(),
                store,
                None,
            ),
        ));
        let (retried, retry_seen) = oneshot::channel();
        let peer = async {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_hdr_async(tcp, SelectDaemonSubprotocol)
                .await
                .unwrap();
            let frame = socket.next().await.unwrap().unwrap();
            let register: serde_json::Value =
                serde_json::from_str(frame.to_text().unwrap()).unwrap();
            assert_eq!(register["type"], "register");
            assert_eq!(register["self_update"], false);
            assert_eq!(register["self_update_blocked"], BLOCKED);
            registered.store(true, Ordering::Release);
            read_started.await.unwrap();
            socket
                .close(Some(CloseFrame {
                    code: code.into(),
                    reason: "".into(),
                }))
                .await
                .unwrap();
            // The read stays pending until socket teardown, so the close wins
            // even if both sides run on a single executor thread.
            let _ = socket.get_mut().read_to_end(&mut Vec::new()).await;
            release.send(()).unwrap();
            if code != 4002 {
                let (tcp, _) = listener.accept().await.unwrap();
                #[allow(clippy::result_large_err)]
                let check_token = |request: &Request, response| {
                    assert_eq!(request.headers()["Authorization"], "Bearer second");
                    SelectDaemonSubprotocol.on_request(request, response)
                };
                let socket = tokio_tungstenite::accept_hdr_async(tcp, check_token)
                    .await
                    .unwrap();
                assert!(retried.send(socket).is_ok());
            }
        };
        let check = async {
            if code == 4002 {
                assert_eq!(
                    supervisor.await.unwrap_err().to_string(),
                    "server rejected this daemon as a client bug (close 4002)"
                );
            } else {
                tokio::select! {
                    result = supervisor => panic!("ordinary close ended the supervisor: {result:?}"),
                    retry = retry_seen => drop(retry.unwrap()),
                }
            }
        };
        tokio::time::timeout(HANDSHAKE_LIVENESS, async { tokio::join!(peer, check) })
            .await
            .unwrap();
        let mut files = std::fs::read_dir(dir.path()).unwrap();
        assert_eq!(files.next().unwrap().unwrap().path(), path);
        assert!(files.next().is_none());
        let state = crate::state::read_path(&path).unwrap().unwrap();
        assert!(!state.connected);
        let error = state.last_error.unwrap();
        assert_eq!(error.kind, "http");
        assert_eq!(error.detail, "websocket_handshake");
        assert!(error.next_attempt_at.is_none());
        assert_eq!(rtc.trust_epoch_for_test(), epoch + u64::from(code != 4002));
    }

    #[tokio::test]
    async fn close_4002_records_disconnect_and_exits_with_a_changed_read_pending() {
        check_close_with_changed_credentials(4002).await;
    }

    #[tokio::test]
    async fn ordinary_close_records_disconnect_and_reconnects_with_a_changed_read_pending() {
        check_close_with_changed_credentials(1000).await;
    }

    /// A program that hangs past a capture's timeout is stopped with
    /// everything it started: its process group goes whole.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_capture_that_times_out_takes_what_it_started_with_it() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let pidfile = dir.path().join("grandchild.pid");
        let program = dir.path().join("hangs");
        std::fs::write(
            &program,
            format!(
                "#!/bin/sh\nPATH=/bin:/usr/bin\nsleep 30 &\necho $! > '{}'\nwait\n",
                pidfile.display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        // Generous, for a loaded runner: the grandchild's id is read as soon
        // as it is written, while the capture waits out its timeout.
        let timeout = Duration::from_secs(2);
        let written = async {
            let deadline = std::time::Instant::now() + timeout;
            loop {
                if let Some(pid) = std::fs::read_to_string(&pidfile)
                    .ok()
                    .and_then(|text| text.trim().parse::<i32>().ok())
                {
                    return Some(pid);
                }
                if std::time::Instant::now() > deadline {
                    return None;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        };
        let (capture, grandchild) = tokio::join!(
            run_program_capture_in(
                program.to_str().unwrap(),
                &[],
                timeout,
                4096,
                None,
                Some(dir.path()),
            ),
            written,
        );
        assert!(!capture.exited);
        let grandchild = grandchild.expect("the program never started its grandchild");
        // Gone, or a zombie its new parent has yet to reap.
        let running = |pid: i32| {
            nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None).is_ok()
                && std::fs::read_to_string(format!("/proc/{pid}/stat"))
                    .map_or(true, |stat| !stat.contains(") Z "))
        };
        let deadline = std::time::Instant::now() + Duration::from_secs(5);
        while running(grandchild) {
            if std::time::Instant::now() > deadline {
                let _ = nix::sys::signal::kill(
                    nix::unistd::Pid::from_raw(grandchild),
                    nix::sys::signal::Signal::SIGKILL,
                );
                panic!("the capture's grandchild {grandchild} outlived its timeout");
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// A program that says something and exits, on every platform: the
    /// capture's ordinary path, run where `run_until_exit` has no process
    /// groups too.
    #[tokio::test]
    async fn a_capture_returns_what_an_exited_program_said() {
        #[cfg(unix)]
        let (program, args) = ("/bin/sh", &["-c", "echo fixture-ok"][..]);
        #[cfg(windows)]
        let (program, args) = ("cmd", &["/d", "/c", "echo fixture-ok"][..]);
        let capture = run_program_capture(program, args, Duration::from_secs(20), 4096, None).await;
        assert!(
            capture.exited && capture.success && !capture.timed_out,
            "{capture:?}"
        );
        assert_eq!(capture.output, "fixture-ok");
    }

    /// A program is started by its plain path: the resolver's canonicalize
    /// gives the verbatim one, which would otherwise be the program's own
    /// name on its command line. cmd.exe says what it was started with.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_program_is_started_by_its_plain_path() {
        let env: BTreeMap<String, String> = std::env::vars().collect();
        let resolved = resolve_program_in_env(Path::new("cmd"), &env).unwrap();
        assert_eq!(resolved.kind, crate::platform::ProgramKind::Native);
        let expected =
            crate::platform::plain_windows_path(resolved.path.to_str().unwrap()).into_owned();
        assert!(!expected.starts_with(r"\\?\"), "{expected:?}");
        let capture = run_program_capture(
            "cmd",
            &["/d", "/c", "echo", "%CMDCMDLINE%"],
            Duration::from_secs(20),
            4096,
            None,
        )
        .await;
        assert!(capture.exited && capture.success, "{capture:?}");
        assert!(
            capture
                .output
                .trim_start_matches('"')
                .to_lowercase()
                .starts_with(&expected.to_lowercase()),
            "cmd.exe was started as {:?}, not by {expected:?}",
            capture.output
        );
        assert!(!capture.output.contains(r"\\?\"), "{capture:?}");
    }

    /// A cmd shim runs, and is named to cmd.exe by its plain path: the
    /// resolver's canonicalize gives the verbatim one, which the shim would
    /// otherwise see as its own name (`%~f0`) and build its paths from. The
    /// folder has a space and an `&`, which cmd.exe must take as part of the
    /// name.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_cmd_shim_is_started_by_its_plain_path() {
        let temp = tempfile::tempdir().unwrap();
        let folder = temp.path().join("npm & co");
        fs::create_dir(&folder).unwrap();
        let shim = folder.join("agent.cmd");
        fs::write(&shim, b"@echo off\r\necho \"shim:%~f0:%1\"\r\n").unwrap();
        let canonical = fs::canonicalize(&shim).unwrap();
        let expected =
            crate::platform::plain_windows_path(canonical.to_str().unwrap()).into_owned();
        assert!(!expected.starts_with(r"\\?\"), "{expected:?}");
        let capture = run_program_capture(
            shim.to_str().unwrap(),
            &["--version"],
            Duration::from_secs(20),
            4096,
            None,
        )
        .await;
        assert!(capture.exited && capture.success, "{capture:?}");
        assert!(
            capture
                .output
                .eq_ignore_ascii_case(&format!("\"shim:{expected}:--version\"")),
            "the shim saw itself as {:?}, not {expected:?}",
            capture.output
        );
    }

    /// The agent path the Host Agents panel shows: plain where the resolver
    /// gave the verbatim form, byte for byte otherwise.
    #[test]
    fn an_agent_path_sent_to_clients_is_plain() {
        for (resolved, shown) in [
            (
                r"\\?\C:\Users\someone\AppData\Roaming\npm\claude.cmd",
                r"C:\Users\someone\AppData\Roaming\npm\claude.cmd",
            ),
            (
                r"\\?\UNC\fileserver\share\tools\codex.exe",
                r"\\fileserver\share\tools\codex.exe",
            ),
            (
                r"C:\Users\someone\.local\bin\claude.exe",
                r"C:\Users\someone\.local\bin\claude.exe",
            ),
            (
                "/home/someone/.local/bin/claude",
                "/home/someone/.local/bin/claude",
            ),
        ] {
            assert_eq!(shown_program_path(Path::new(resolved)), shown);
        }
        let deep = format!(r"\\?\C:\Users\someone\{}\claude.exe", "d".repeat(250));
        assert_eq!(shown_program_path(Path::new(&deep)), deep);
    }

    /// A process id, read from a file the fixture wrote it to.
    #[cfg(unix)]
    fn written_pid(path: &Path) -> i32 {
        std::fs::read_to_string(path)
            .unwrap()
            .trim()
            .parse::<i32>()
            .unwrap()
    }

    /// Whether `pid` is a process that has not ended: alive, or (on Linux,
    /// where it can be told) not yet a zombie.
    #[cfg(unix)]
    fn still_running(pid: i32) -> bool {
        nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None).is_ok()
            && std::fs::read_to_string(format!("/proc/{pid}/stat"))
                .map_or(true, |stat| !stat.contains(") Z "))
    }

    /// Whether `pid` exists at all, a zombie included.
    #[cfg(unix)]
    fn exists(pid: i32) -> bool {
        nix::sys::signal::kill(nix::unistd::Pid::from_raw(pid), None).is_ok()
    }

    #[cfg(unix)]
    async fn until_gone(pid: i32, what: &str, within: Duration) {
        let deadline = std::time::Instant::now() + within;
        while still_running(pid) {
            if std::time::Instant::now() > deadline {
                let _ = nix::sys::signal::kill(
                    nix::unistd::Pid::from_raw(pid),
                    nix::sys::signal::Signal::SIGKILL,
                );
                panic!("{what} ({pid}) was never stopped");
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    #[cfg(unix)]
    fn script(dir: &Path, name: &str, body: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let program = dir.join(name);
        std::fs::write(&program, format!("#!/bin/sh\nPATH=/bin:/usr/bin\n{body}\n")).unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        program
    }

    /// A program that prints and exits, leaving something it started
    /// holding its output — a background server a CLI starts with the
    /// stdout it inherited — is a program that answered: the capture
    /// returns when it exits, with what it said. What it left is not
    /// touched before the program's own timeout, and the program stays
    /// unreaped until then, its id still its group's; at the timeout what
    /// still holds the output goes with the group and the program is
    /// reaped. Nothing outside the group is touched: not a process with a
    /// group of its own, and not one in this test's (spawnd's) group.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_leftover_is_stopped_at_the_programs_timeout_and_only_its_group() {
        use std::os::unix::process::CommandExt;

        let dir = tempfile::tempdir().unwrap();
        let leader_file = dir.path().join("leader.pid");
        let leftover_file = dir.path().join("leftover.pid");
        let program = script(
            dir.path(),
            "cli",
            &format!(
                "echo $$ > '{}'\necho 'fixture-cli 2.0.0'\nsleep 30 &\necho $! > '{}'\nexit 0",
                leader_file.display(),
                leftover_file.display()
            ),
        );
        let mut own_group = std::process::Command::new("/bin/sleep")
            .arg("30")
            .process_group(0)
            .spawn()
            .unwrap();
        let mut our_group = std::process::Command::new("/bin/sleep")
            .arg("30")
            .spawn()
            .unwrap();

        let timeout = Duration::from_secs(6);
        let started = std::time::Instant::now();
        let capture = run_program_capture(
            program.to_str().unwrap(),
            &["--version"],
            timeout,
            4096,
            None,
        )
        .await;
        assert!(
            capture.exited && capture.success && !capture.timed_out,
            "a program that exited 0 was not taken at its word: {capture:?}"
        );
        assert_eq!(capture.output, "fixture-cli 2.0.0");
        let leader = written_pid(&leader_file);
        let leftover = written_pid(&leftover_file);
        assert!(
            started.elapsed() < timeout,
            "the capture waited for what the program left behind"
        );
        // Time enough for any cleanup that would act early to have acted,
        // well inside the program's timeout.
        tokio::time::sleep(Duration::from_secs(1)).await;
        assert!(
            still_running(leftover),
            "what the program left was stopped before the program's timeout"
        );
        assert!(
            exists(leader),
            "the program was reaped before its group was dealt with"
        );

        until_gone(
            leftover,
            "what held the program's output",
            timeout + Duration::from_secs(10),
        )
        .await;
        let reaped_by = std::time::Instant::now() + Duration::from_secs(10);
        while exists(leader) {
            assert!(
                std::time::Instant::now() < reaped_by,
                "the program was never reaped"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        for bystander in [&mut own_group, &mut our_group] {
            assert!(
                bystander.try_wait().unwrap().is_none(),
                "a process outside the program's group was stopped"
            );
            let _ = bystander.kill();
            let _ = bystander.wait();
        }
    }

    /// Something a program starts that finishes by itself within the
    /// program's timeout — a cache or telemetry writer holding the output it
    /// inherited — finishes: nothing stops it early.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_helper_that_finishes_within_the_timeout_is_left_to_finish() {
        let dir = tempfile::tempdir().unwrap();
        let fifo = dir.path().join("go");
        let marker = dir.path().join("finished");
        nix::unistd::mkfifo(&fifo, nix::sys::stat::Mode::S_IRWXU).unwrap();
        let program = script(
            dir.path(),
            "cli",
            &format!(
                "echo 'fixture-cli 1.0'\n(read line < '{}'; echo done > '{}') &\nexit 0",
                fifo.display(),
                marker.display()
            ),
        );
        let capture = run_program_capture(
            program.to_str().unwrap(),
            &["--version"],
            Duration::from_secs(30),
            4096,
            None,
        )
        .await;
        assert!(capture.exited && capture.success, "{capture:?}");
        // Time enough for any cleanup that would act early to have acted,
        // well inside the program's timeout; only then may the helper finish.
        tokio::time::sleep(Duration::from_secs(1)).await;
        {
            use std::io::Write;
            use std::os::unix::fs::OpenOptionsExt;
            // Without waiting: with the helper gone there is no reader, and
            // this fails at once instead of waiting for one for ever.
            let mut writer = std::fs::OpenOptions::new()
                .write(true)
                .custom_flags(nix::libc::O_NONBLOCK)
                .open(&fifo)
                .expect("the helper was stopped before it could finish");
            writer.write_all(b"go\n").unwrap();
        }
        let finished_by = std::time::Instant::now() + Duration::from_secs(20);
        while !marker.exists() {
            assert!(
                std::time::Instant::now() < finished_by,
                "the helper was stopped before it could finish"
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// The program exited and its timeout came while its output was still
    /// being read: it still exited, and the run says so with what it said.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_timeout_during_the_drain_still_reports_the_exit() {
        let dir = tempfile::tempdir().unwrap();
        let leftover_file = dir.path().join("leftover.pid");
        let program = script(
            dir.path(),
            "cli",
            &format!(
                "echo 'fixture-cli 3.0'\nsleep 30 &\necho $! > '{}'\nexit 0",
                leftover_file.display()
            ),
        );
        let mut command = tokio::process::Command::new(&program);
        command
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .kill_on_drop(true)
            .process_group(0);
        let child = command.spawn().unwrap();
        // A drain far longer than the timeout: the timeout ends it.
        let run = run_until_exit_draining(
            child,
            Duration::from_secs(3),
            ProgramGroup::Own,
            Duration::from_secs(60),
        )
        .await;
        let status = run
            .status
            .expect("an exited program was reported still running")
            .unwrap();
        assert!(status.success());
        assert_eq!(String::from_utf8_lossy(&run.stdout), "fixture-cli 3.0\n");
        until_gone(
            written_pid(&leftover_file),
            "what held the program's output",
            Duration::from_secs(10),
        )
        .await;
    }

    /// The shell asked for its PATH (by every session launch, and by the
    /// agents check) answers when it exits, though a job its rc file started
    /// in the background holds its output — which the probe, in spawnd's
    /// own process group, never signals.
    #[cfg(unix)]
    #[tokio::test]
    async fn the_shell_path_probe_answers_though_a_background_job_holds_its_output() {
        let dir = tempfile::tempdir().unwrap();
        let job_file = dir.path().join("job.pid");
        let shell = script(
            dir.path(),
            "shell",
            &format!(
                "sleep 30 &\necho $! > '{}'\nprintf '%s\\n' /fixture/bin",
                job_file.display()
            ),
        );
        let env = BTreeMap::from([("PATH".to_string(), "/bin:/usr/bin".to_string())]);
        let path = probe_shell_path(
            &shell,
            "-ic",
            &env,
            tokio::time::Instant::now() + Duration::from_secs(30),
        )
        .await;
        let job = written_pid(&job_file);
        let job_alive = still_running(job);
        let _ = nix::sys::signal::kill(
            nix::unistd::Pid::from_raw(job),
            nix::sys::signal::Signal::SIGKILL,
        );
        assert_eq!(path.as_deref(), Some("/fixture/bin"));
        assert!(job_alive, "the shell's background job was signalled");
    }

    #[cfg(unix)]
    fn agent_fixture(dir: &Path, name: &str, script: &str) -> HostAgentTarget {
        use std::os::unix::fs::PermissionsExt;

        let program = dir.join(name);
        std::fs::write(
            &program,
            format!("#!/bin/sh\nPATH=/bin:/usr/bin\n{script}\n"),
        )
        .unwrap();
        std::fs::set_permissions(&program, std::fs::Permissions::from_mode(0o755)).unwrap();
        HostAgentTarget {
            agent_id: format!("{name}-{}", Uuid::new_v4()),
            agent_name: name.to_string(),
            agent_kind: "cli".to_string(),
            command: program.to_string_lossy().into_owned(),
            install: None,
        }
    }

    fn check_result(frame: WsOutbound) -> serde_json::Value {
        let value: serde_json::Value = serde_json::from_str(frame.as_str()).unwrap();
        assert_eq!(value["type"], "host.agents.check_result");
        value
    }

    /// A check whose agent never answers still answers its request, by the
    /// check's deadline: the probe is stopped there and the agent is
    /// reported installed with its version unknown — never missing — so
    /// the server has a reply to give instead of a 504.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_check_whose_agent_never_answers_replies_by_its_deadline() {
        let dir = tempfile::tempdir().unwrap();
        let target = agent_fixture(dir.path(), "silent-agent", "exec sleep 60");
        let env = BTreeMap::from([("PATH".to_string(), "/bin:/usr/bin".to_string())]);
        let flights = AgentCheckFlights::new(MAX_CONCURRENT_AGENT_CHECKS);
        let (out_tx, mut out_rx) = mpsc::channel(4);
        flights
            .request(
                "silent".into(),
                vec![target],
                out_tx,
                tokio::time::Instant::now() + Duration::from_millis(500),
                move |targets, deadline| async move {
                    check_host_agents_in(targets, &env, deadline).await
                },
            )
            .expect("the first request starts the check");

        let reply = tokio::time::timeout(Duration::from_secs(10), out_rx.recv())
            .await
            .expect("a check whose agent never answers replied by its deadline")
            .unwrap();
        let reply = check_result(reply);
        assert_eq!(reply["request_id"], "silent");
        let agent = &reply["agents"][0];
        assert_eq!(agent["installed"], true);
        assert!(agent["version"].is_null(), "{agent}");
        assert!(agent["error"].is_null(), "{agent}");
    }

    fn test_agent(id: &str) -> HostAgentTarget {
        HostAgentTarget {
            agent_id: id.into(),
            agent_name: id.into(),
            agent_kind: "cli".into(),
            command: format!("{id}-agent"),
            install: None,
        }
    }

    /// A check that says it started on `started` and finishes when
    /// `release` is sent, finding each agent at "1.0".
    fn gated_check(
        started: mpsc::UnboundedSender<String>,
        release: oneshot::Receiver<()>,
    ) -> impl FnOnce(
        Vec<HostAgentTarget>,
        tokio::time::Instant,
    ) -> Pin<Box<dyn Future<Output = Vec<HostAgentStatus>> + Send>>
           + Send
           + 'static {
        move |targets, _deadline| {
            Box::pin(async move {
                let _ = started.send(targets[0].agent_id.clone());
                let _ = release.await;
                targets
                    .into_iter()
                    .map(|target| HostAgentStatus {
                        agent_id: target.agent_id,
                        agent_name: target.agent_name,
                        agent_kind: target.agent_kind,
                        command: target.command,
                        install: target.install,
                        installed: true,
                        path: None,
                        version: Some("1.0".into()),
                        latest_version: None,
                        update_available: None,
                        error: None,
                    })
                    .collect()
            })
        }
    }

    /// Requests for targets already being checked join that check, whatever
    /// order they name them in: one set of probes, every request answered by
    /// its own id on its own connection, in the order it asked. A check that
    /// never lands frees its targets.
    #[tokio::test]
    async fn overlapping_requests_for_the_same_agents_share_one_check() {
        let flights = AgentCheckFlights::new(MAX_CONCURRENT_AGENT_CHECKS);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
        let (one, two) = (test_agent("one"), test_agent("two"));
        let (started_tx, mut started) = mpsc::unbounded_channel();
        let (release, released) = oneshot::channel::<()>();
        let (first_tx, mut first_rx) = mpsc::channel(4);
        let (second_tx, mut second_rx) = mpsc::channel(4);
        let flight = flights
            .request(
                "first".into(),
                vec![one.clone(), two.clone()],
                first_tx,
                deadline,
                gated_check(started_tx.clone(), released),
            )
            .expect("the first request starts the check");
        let (_unused_release, unused) = oneshot::channel::<()>();
        assert!(
            flights
                .request(
                    "second".into(),
                    vec![two.clone(), one.clone()],
                    second_tx,
                    deadline,
                    gated_check(started_tx.clone(), unused),
                )
                .is_none(),
            "a request for agents being checked, named in another order, started a check of its own"
        );
        release.send(()).unwrap();
        flight.await.unwrap();
        for (rx, id, order) in [
            (&mut first_rx, "first", ["one", "two"]),
            (&mut second_rx, "second", ["two", "one"]),
        ] {
            let reply = check_result(rx.try_recv().expect("every waiting request is answered"));
            assert_eq!(reply["request_id"], id);
            let answered = reply["agents"]
                .as_array()
                .unwrap()
                .iter()
                .map(|agent| agent["agent_id"].as_str().unwrap().to_string())
                .collect::<Vec<_>>();
            assert_eq!(
                answered, order,
                "a reply out of the order its request asked"
            );
            assert_eq!(reply["agents"][0]["version"], "1.0");
        }
        assert_eq!(started.try_recv().unwrap(), "one");
        assert!(started.try_recv().is_err(), "one set of probes, not two");

        // Landed: the next request is a check of its own. One that never
        // lands (aborted here) frees its targets all the same.
        let (third_tx, _third_rx) = mpsc::channel(4);
        let (_hold, held) = oneshot::channel::<()>();
        let aborted = flights
            .request(
                "third".into(),
                vec![one.clone(), two.clone()],
                third_tx,
                deadline,
                gated_check(started_tx.clone(), held),
            )
            .expect("a check that landed is not joined");
        aborted.abort();
        let _ = aborted.await;
        let (fourth_tx, _fourth_rx) = mpsc::channel(4);
        let (_hold, held) = oneshot::channel::<()>();
        let fourth = flights
            .request(
                "fourth".into(),
                vec![one, two],
                fourth_tx,
                deadline,
                gated_check(started_tx, held),
            )
            .expect("a check that never landed freed its targets");
        fourth.abort();
    }

    /// A finished check gives its place to the next at once, not after its
    /// replies: one waiting for room on a connection that is not reading
    /// can take `AGENT_CHECK_REPLY_SEND_TIMEOUT`.
    #[tokio::test(start_paused = true)]
    async fn a_finished_check_frees_its_place_before_it_replies() {
        let flights = AgentCheckFlights::new(1);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(60);
        let (started_tx, mut started) = mpsc::unbounded_channel();
        // A connection with no room: the first check's reply waits on it.
        let (stuck_tx, _stuck_rx) = mpsc::channel(1);
        stuck_tx.try_send(WsOutbound::json("{}".into())).unwrap();
        let (release, released) = oneshot::channel::<()>();
        release.send(()).unwrap();
        let first = flights
            .request(
                "stuck".into(),
                vec![test_agent("first")],
                stuck_tx,
                deadline,
                gated_check(started_tx.clone(), released),
            )
            .unwrap();
        assert_eq!(started.recv().await.unwrap(), "first");
        let began = tokio::time::Instant::now();
        let (next_tx, _next_rx) = mpsc::channel(4);
        let (_hold, held) = oneshot::channel::<()>();
        let next = flights
            .request(
                "next".into(),
                vec![test_agent("second")],
                next_tx,
                deadline,
                gated_check(started_tx, held),
            )
            .unwrap();
        assert_eq!(started.recv().await.unwrap(), "second");
        assert!(
            began.elapsed() < AGENT_CHECK_REPLY_SEND_TIMEOUT,
            "the next check waited for the first one's reply"
        );
        first.await.unwrap();
        next.abort();
    }

    /// Checks of different agents run at most `running_at_once` at a time;
    /// one more waits for a place, and starts when one frees within its
    /// deadline. One that gets no place by its deadline answers nothing —
    /// the server reports the timeout — and frees its targets.
    #[tokio::test(start_paused = true)]
    async fn checks_beyond_the_cap_wait_for_a_place_within_their_deadline() {
        let flights = AgentCheckFlights::new(2);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        let (started_tx, mut started) = mpsc::unbounded_channel();
        let mut releases = HashMap::new();
        let mut replies = HashMap::new();
        for id in ["a", "b", "c"] {
            let (release, released) = oneshot::channel::<()>();
            let (out_tx, out_rx) = mpsc::channel(4);
            flights
                .request(
                    id.into(),
                    vec![test_agent(id)],
                    out_tx,
                    deadline,
                    gated_check(started_tx.clone(), released),
                )
                .expect("different agents are different checks");
            releases.insert(id, release);
            replies.insert(id, out_rx);
        }
        // Everything runnable has run: two checks hold the places.
        tokio::time::sleep(Duration::from_secs(1)).await;
        let mut running = vec![started.try_recv().unwrap(), started.try_recv().unwrap()];
        running.sort();
        assert_eq!(running, ["a", "b"]);
        assert!(
            started.try_recv().is_err(),
            "a third check ran past the cap"
        );

        releases.remove("a").unwrap().send(()).unwrap();
        let reply = check_result(replies.get_mut("a").unwrap().recv().await.unwrap());
        assert_eq!(reply["request_id"], "a");
        assert_eq!(
            started.recv().await.unwrap(),
            "c",
            "the waiting check took the freed place"
        );
        for id in ["b", "c"] {
            releases.remove(id).unwrap().send(()).unwrap();
            let reply = check_result(replies.get_mut(id).unwrap().recv().await.unwrap());
            assert_eq!(reply["request_id"], id);
        }

        // One place, held past the deadline of a check waiting for it.
        let flights = AgentCheckFlights::new(1);
        let (_hold, held) = oneshot::channel::<()>();
        let (holder_tx, _holder_rx) = mpsc::channel(4);
        let holder = flights
            .request(
                "holder".into(),
                vec![test_agent("holder")],
                holder_tx,
                tokio::time::Instant::now() + Duration::from_secs(60),
                gated_check(started_tx.clone(), held),
            )
            .unwrap();
        let (late_tx, mut late_rx) = mpsc::channel(4);
        let late = flights
            .request(
                "late".into(),
                vec![test_agent("late")],
                late_tx,
                tokio::time::Instant::now() + Duration::from_secs(1),
                gated_check(started_tx.clone(), oneshot::channel().1),
            )
            .unwrap();
        late.await.unwrap();
        assert!(
            late_rx.recv().await.is_none(),
            "a check that never got a place answered anyway"
        );
        let (again_tx, _again_rx) = mpsc::channel(4);
        assert!(
            flights
                .request(
                    "again".into(),
                    vec![test_agent("late")],
                    again_tx,
                    tokio::time::Instant::now() + Duration::from_secs(1),
                    gated_check(started_tx, oneshot::channel().1),
                )
                .is_some(),
            "a check that never started freed its targets"
        );
        holder.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn a_probe_that_runs_out_of_time_is_logged_once_per_interval() {
        let key = format!("rate-limit-{}", Uuid::new_v4());
        assert!(probe_deadline_warning_due(key.clone()));
        assert!(!probe_deadline_warning_due(key.clone()));
        tokio::time::advance(PROBE_DEADLINE_WARN_EVERY - Duration::from_millis(1)).await;
        assert!(!probe_deadline_warning_due(key.clone()));
        tokio::time::advance(Duration::from_millis(1)).await;
        assert!(probe_deadline_warning_due(key));
    }

    /// The agents check that made a host answer offers half a minute late:
    /// run on the dispatch loop, it held every frame on the socket for as
    /// long as its programs took. An agent here waits on a FIFO the test
    /// opens only at the end, so the check is in progress for the whole
    /// exchange; an offer and a ping sent meanwhile must be answered.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_slow_agents_check_does_not_hold_up_offers_or_pings() {
        let dir = tempfile::tempdir().unwrap();
        let fifo = dir.path().join("release");
        nix::unistd::mkfifo(&fifo, nix::sys::stat::Mode::S_IRWXU).unwrap();
        let target = agent_fixture(
            dir.path(),
            "waiting-agent",
            &format!(
                "read line < '{}'\necho 'waiting-agent 3.1.4'",
                fifo.display()
            ),
        );
        let host_id = Uuid::from_u128(43);
        let record = credential_record(
            1,
            1,
            "test-token",
            host_id,
            "https://spawn.example/control",
            7,
            &[],
        );
        let live = live_snapshot(record);
        let registry = SessionRegistry::new();
        let rtc_sessions = RtcSessions::new();
        let mut revoked = RevocationSet::new();
        let (in_tx, mut in_rx) = mpsc::channel(4);
        let (out_tx, mut out_rx) = mpsc::channel(16);

        let dispatch = dispatch_loop(
            &mut in_rx,
            &registry,
            &rtc_sessions,
            &out_tx,
            &live,
            &mut revoked,
            Arc::new(StdMutex::new(None)),
            std::collections::HashSet::new(),
            None,
        );
        let exercise = async move {
            in_tx
                .send(WsInbound::Json(Box::new(Inbound::HostAgentsCheck {
                    request_id: "slow-check".into(),
                    targets: vec![target],
                })))
                .await
                .unwrap();
            in_tx
                .send(WsInbound::Json(Box::new(Inbound::RtcOffer {
                    session_id: "offer-during-check".into(),
                    binding_nonce: Some("n".repeat(32)),
                    binding_generation: Some(1),
                    scope_type: Some("host".into()),
                    scope_id: Some(host_id),
                    protocol: Some("spawn.host.ctl".into()),
                    protocol_version: Some(2),
                    sdp: None,
                    signed_envelope: Some("{}".into()),
                    carried_endorsements: Vec::new(),
                    ice_servers: Vec::new(),
                    ice_transport_policy: None,
                    ice_restart: false,
                })))
                .await
                .unwrap();
            in_tx
                .send(WsInbound::Json(Box::new(Inbound::HostPing {
                    request_id: "ping-during-check".into(),
                })))
                .await
                .unwrap();
            for expected in ["rtc.status", "host.pong"] {
                let frame = tokio::time::timeout(Duration::from_secs(5), out_rx.recv())
                    .await
                    .unwrap_or_else(|_| {
                        panic!("{expected} waited on a host agents check still in progress")
                    })
                    .unwrap();
                let value: serde_json::Value = serde_json::from_str(frame.as_str()).unwrap();
                assert_eq!(value["type"], expected, "{value}");
            }

            // Now let the agent answer: the check finishes and replies.
            let release = fifo.clone();
            tokio::task::spawn_blocking(move || {
                use std::io::Write;
                let mut writer = std::fs::OpenOptions::new()
                    .write(true)
                    .open(release)
                    .unwrap();
                writer.write_all(b"go\n").unwrap();
            });
            let reply = tokio::time::timeout(Duration::from_secs(20), out_rx.recv())
                .await
                .expect("the check replied once its agent answered")
                .unwrap();
            let reply = check_result(reply);
            assert_eq!(reply["request_id"], "slow-check");
            assert_eq!(reply["agents"][0]["version"], "waiting-agent 3.1.4");
            drop(in_tx);
        };

        let (_, dispatch_result) = tokio::time::timeout(Duration::from_secs(40), async {
            tokio::join!(exercise, dispatch)
        })
        .await
        .expect("dispatch agents check test timeout");
        dispatch_result.unwrap();
    }

    /// A deleted, archived or moved window leaves no note of its Codex
    /// thread on this host: not the one it had, and not one a last look
    /// wrote while its worker was stopping.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_stopped_window_leaves_no_codex_note_behind() {
        use crate::host_conv::{ConversationMemory, ConversationState, Inspection, Source};
        use std::sync::atomic::{AtomicBool, Ordering};

        let notes = tempfile::tempdir().unwrap();
        let memory = ConversationMemory::new(notes.path().join("conversations"));
        let window = Uuid::new_v4();
        let codex = Inspection {
            agent: Some("codex"),
            conversation_id: Some("01a1851d-2f36-76d1-98ee-b27aeae4a30d".into()),
            state: ConversationState::Unknown,
            cli_version: None,
            live_elsewhere: false,
            fresh: false,
            source: Source::OpenFile,
            fresh_thread: None,
            shared_server: false,
        };
        memory.note(window, &codex);
        assert!(memory.recall(window).is_some());

        let running = Arc::new(AtomicBool::new(true));
        let stopping = tokio::spawn(forget_stopped_window(memory.clone(), window, {
            let running = Arc::clone(&running);
            move || running.load(Ordering::SeqCst)
        }));
        // Forgotten at once, while its worker is still stopping.
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        while memory.recall(window).is_some() && tokio::time::Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(memory.recall(window), None);
        // A look that read the window's Codex before it stopped writes late.
        memory.note(window, &codex);
        running.store(false, Ordering::SeqCst);
        stopping.await.unwrap();
        assert_eq!(memory.recall(window), None);

        // A window that does not run here is forgotten all the same.
        memory.note(window, &codex);
        forget_stopped_window(memory.clone(), window, || false).await;
        assert_eq!(memory.recall(window), None);
    }

    #[derive(Clone, Copy)]
    struct SelectDaemonSubprotocol;

    impl tokio_tungstenite::tungstenite::handshake::server::Callback for SelectDaemonSubprotocol {
        fn on_request(
            self,
            _request: &tokio_tungstenite::tungstenite::handshake::server::Request,
            mut response: tokio_tungstenite::tungstenite::handshake::server::Response,
        ) -> std::result::Result<
            tokio_tungstenite::tungstenite::handshake::server::Response,
            tokio_tungstenite::tungstenite::handshake::server::ErrorResponse,
        > {
            response.headers_mut().insert(
                SEC_WEBSOCKET_PROTOCOL,
                HeaderValue::from_static("spawn.control.v3"),
            );
            Ok(response)
        }
    }

    /// Chain scope comes from this host's own approval proofs first; the
    /// server's account only fills in while no pin carries one, and never
    /// displaces a proven value.
    #[test]
    fn the_proven_account_outranks_the_servers_word_for_chain_scope() {
        let local = account_id_bytes("9f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f").expect("uuid");
        let server = "1f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f";
        assert_eq!(
            resolve_daemon_account(Some(local), Some(server)),
            Some(local)
        );
        assert_eq!(resolve_daemon_account(Some(local), None), Some(local));
        assert_eq!(
            resolve_daemon_account(None, Some(server)),
            account_id_bytes(server).ok()
        );
        assert_eq!(resolve_daemon_account(None, Some("not-a-uuid")), None);
        assert_eq!(resolve_daemon_account(None, None), None);
    }

    const TEST_BROWSER_KEY_ONE: &str = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo";
    const TEST_BROWSER_KEY_TWO: &str = "PUAXw-hDiVqStwqnTRt-vJyYLM8uxJaMwM1V8Sr0Zgw";
    const PANIC_SUBPROCESS_ENV: &str = "SPAWN_TEST_CREDENTIAL_LOADER_PANIC_SUBPROCESS";
    const PANIC_CANARY_TOKEN: &str = "panic-canary-token-7f9c";
    const PANIC_CANARY_PATH: &str = "/panic/canary/private/credentials.json";

    #[tokio::test]
    async fn rtc_signal_queues_order_each_peer_without_blocking_other_peers() {
        let mut queues = HashMap::new();
        let events = Arc::new(tokio::sync::Mutex::new(Vec::new()));
        let release_first = Arc::new(tokio::sync::Notify::new());

        enqueue_rtc_job(&mut queues, "peer-a".into(), {
            let events = Arc::clone(&events);
            let release = Arc::clone(&release_first);
            Box::pin(async move {
                release.notified().await;
                events.lock().await.push("a1");
            })
        });
        enqueue_rtc_job(&mut queues, "peer-a".into(), {
            let events = Arc::clone(&events);
            Box::pin(async move { events.lock().await.push("a2") })
        });
        enqueue_rtc_job(&mut queues, "peer-b".into(), {
            let events = Arc::clone(&events);
            Box::pin(async move { events.lock().await.push("b1") })
        });

        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if !events.lock().await.is_empty() {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(&*events.lock().await, &["b1"]);

        release_first.notify_one();
        tokio::time::timeout(Duration::from_secs(1), async {
            loop {
                if events.lock().await.len() == 3 {
                    break;
                }
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
        assert_eq!(&*events.lock().await, &["b1", "a1", "a2"]);
    }

    /// A liveness bound, not an assertion about timing: it exists so a hung
    /// handshake fails the test instead of hanging it, and nothing is proved by
    /// making it tight. On a Windows CI runner it cannot be tight — handshakes
    /// that take milliseconds on this laptop have stalled past a second there,
    /// with nothing wrong. Being generous costs a slow failure at worst.
    const HANDSHAKE_LIVENESS: Duration = Duration::from_secs(10);

    async fn receive_std_signal(
        receiver: &std_mpsc::Receiver<()>,
        bound: Duration,
        description: &str,
    ) {
        tokio::time::timeout(bound, async {
            loop {
                match receiver.try_recv() {
                    Ok(()) => break,
                    Err(std_mpsc::TryRecvError::Empty) => {
                        tokio::time::sleep(Duration::from_millis(1)).await;
                    }
                    Err(std_mpsc::TryRecvError::Disconnected) => {
                        panic!("{description} channel disconnected")
                    }
                }
            }
        })
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {description}"));
    }

    fn receive_std_signal_blocking(receiver: &std_mpsc::Receiver<()>, description: &str) {
        receiver
            .recv_timeout(Duration::from_secs(1))
            .unwrap_or_else(|_| panic!("timed out waiting for {description}"));
    }

    async fn poll_and_cancel_credential_load(loader: &mut CredentialLoader) {
        let load = loader.load();
        tokio::pin!(load);
        tokio::select! {
            biased;
            result = &mut load => panic!("credential load unexpectedly completed: {}", result.is_ok()),
            _ = tokio::task::yield_now() => {}
        }
    }

    fn credential_record(
        generation: u64,
        record_id: u128,
        token: &str,
        host_id: Uuid,
        server_url: &str,
        seed_byte: u8,
        pins: &[(Uuid, &str)],
    ) -> StoredCreds {
        let pins = pins
            .iter()
            .map(|(device_id, public_key)| {
                serde_json::json!({
                    "browser_device_id": device_id.to_string(),
                    "browser_key_algorithm": creds::BROWSER_KEY_ALGORITHM,
                    "browser_public_key": public_key,
                    "browser_key_fingerprint": creds::browser_key_fingerprint(public_key)
                        .expect("test key fingerprint"),
                })
            })
            .collect::<Vec<_>>();
        serde_json::from_value(serde_json::json!({
            "credential_record_version": 1,
            "credential_generation": generation,
            "credential_record_id": Uuid::from_u128(record_id).to_string(),
            "access_token": token,
            "host_id": host_id,
            "server_url": server_url,
            "host_private_key_seed": URL_SAFE_NO_PAD.encode([seed_byte; 32]),
            "browser_pins": pins,
        }))
        .expect("complete test credential record")
    }

    fn live_snapshot(record: StoredCreds) -> LiveCredentialSnapshot {
        LiveCredentialSnapshot::initial(
            record,
            &url::Url::parse("https://spawn.example/control").unwrap(),
        )
        .expect("live credential snapshot")
    }

    #[tokio::test]
    async fn daemon_update_runs_off_dispatch_and_busy_result_keeps_frames_serving() {
        let host_id = Uuid::from_u128(42);
        let record = credential_record(
            1,
            1,
            "test-token",
            host_id,
            "https://spawn.example/control",
            7,
            &[],
        );
        let live = live_snapshot(record);
        let registry = SessionRegistry::new();
        let rtc_sessions = RtcSessions::new();
        let mut revoked = RevocationSet::new();
        let (in_tx, mut in_rx) = mpsc::channel(4);
        let (out_tx, mut out_rx) = mpsc::channel(4);
        let _active_update = crate::update::acquire_update().expect("hold update guard");

        let dispatch = dispatch_loop(
            &mut in_rx,
            &registry,
            &rtc_sessions,
            &out_tx,
            &live,
            &mut revoked,
            Arc::new(StdMutex::new(None)),
            std::collections::HashSet::new(),
            None,
        );
        let exercise = async move {
            in_tx
                .send(WsInbound::Json(Box::new(Inbound::DaemonUpdate {
                    request_id: "update-request".into(),
                    version: "0.1.0+g123456789abc".into(),
                    tree: "a".repeat(40),
                    target: "darwin-aarch64".into(),
                    spawnd: crate::proto::DaemonUpdateArtifact {
                        path: "/api/install/spawnd/darwin-aarch64".into(),
                        sha256: "b".repeat(64),
                    },
                    spawn_worker: crate::proto::DaemonUpdateArtifact {
                        path: "/api/install/spawn-worker/darwin-aarch64".into(),
                        sha256: "c".repeat(64),
                    },
                    allow_downgrade: false,
                })))
                .await
                .unwrap();
            let result: serde_json::Value =
                serde_json::from_str(out_rx.recv().await.expect("busy update result").as_str())
                    .unwrap();
            assert_eq!(result["type"], "daemon.update_result");
            assert_eq!(result["ok"], false);
            assert_eq!(result["stage"], "precondition");
            assert_eq!(result["error"], "busy");

            in_tx
                .send(WsInbound::Json(Box::new(Inbound::HostPing {
                    request_id: "ping-after-update".into(),
                })))
                .await
                .unwrap();
            let pong: serde_json::Value =
                serde_json::from_str(out_rx.recv().await.expect("pong after update").as_str())
                    .unwrap();
            assert_eq!(pong["type"], "host.pong");
            assert_eq!(pong["request_id"], "ping-after-update");
            drop(in_tx);
        };

        let (_, dispatch_result) = tokio::time::timeout(Duration::from_secs(2), async {
            tokio::join!(exercise, dispatch)
        })
        .await
        .expect("dispatch update test timeout");
        dispatch_result.unwrap();
    }

    #[test]
    fn signed_rtc_offer_verifies_and_answer_round_trips() {
        use ed25519_dalek::SigningKey;
        use spawnd::signed_signal::{
            public_key_from_wire, public_key_to_wire, ScopeType, SenderRole, SignalKind,
            SignedSignalTranscript,
        };
        use spawnd::signed_signal_wire::{
            sign_rtc_signal_wire, verify_rtc_signal_wire, RtcProtocol,
        };

        // Deterministic browser + host identities.
        let browser_key = SigningKey::from_bytes(&[7u8; 32]);
        let browser_pub_wire = public_key_to_wire(&browser_key.verifying_key());
        let host_seed = [9u8; 32];
        let host_key = SigningKey::from_bytes(&host_seed);
        let host_pub_wire = public_key_to_wire(&host_key.verifying_key());
        let host_peer = public_key_from_wire(&host_pub_wire).unwrap();

        // A record holding this host identity and an approved pin for the browser.
        let mut record = StoredCreds::default();
        record.host_private_key_seed = Some(URL_SAFE_NO_PAD.encode(host_seed));
        let fingerprint = creds::browser_key_fingerprint(&browser_pub_wire).unwrap();
        let pin = creds::browser_pin_from_approval(
            &Uuid::from_u128(1).to_string(),
            "ed25519",
            &browser_pub_wire,
            &fingerprint,
        )
        .unwrap();
        creds::merge_browser_pin(&mut record, pin).unwrap();

        let session_id = Uuid::from_u128(2).to_string();
        let scope_id = Uuid::from_u128(3).to_string();

        // The browser signs a session offer intended for this host.
        let offer = SignedSignalTranscript::new(
            SignalKind::Offer,
            2,
            session_id.clone(),
            ScopeType::Session,
            scope_id.clone(),
            SenderRole::Browser,
            host_peer.to_bytes(),
            "v=0\r\no=browser\r\n",
        )
        .unwrap();
        let offer_wire = sign_rtc_signal_wire(&browser_key, RtcProtocol::Session, &offer).unwrap();

        // The daemon verifies the offer against its host identity + pins.
        let carried = vec![
            CarriedEndorsement {
                account_id: Uuid::nil().to_string(),
                endorser_public_key: String::new(),
                endorsed_public_key: String::new(),
                endorsed_device_id: Uuid::nil().to_string(),
                signature: String::new(),
            };
            MAX_CARRIED_ENDORSEMENTS + 1
        ];
        assert!(verify_signed_rtc_offer_admitted(
            &offer_wire,
            &record,
            None,
            &RevocationSet::new(),
            &carried
        )
        .is_some());
        let verified = verify_signed_rtc_offer(&offer_wire, &record).expect("offer verifies");
        assert_eq!(verified.transcript().session_id(), session_id);
        assert_eq!(verified.transcript().sdp(), "v=0\r\no=browser\r\n");
        assert_eq!(verified.sender_public_key(), &browser_key.verifying_key());

        // The daemon signs an answer that the browser can verify against its pins.
        let signer = build_rtc_answer_signer(&record, &verified)
            .unwrap()
            .expect("answer signer");
        let answer_wire = signer("v=0\r\no=daemon\r\n").expect("sign answer");
        let browser_peer = public_key_from_wire(&browser_pub_wire).unwrap();
        let answer = verify_rtc_signal_wire(&answer_wire, &host_peer, &browser_peer)
            .expect("browser verifies the daemon answer");
        assert_eq!(answer.transcript().sdp(), "v=0\r\no=daemon\r\n");
        assert_eq!(answer.transcript().session_id(), session_id);
        assert_eq!(answer.transcript().scope_id(), scope_id);

        // An offer from an unknown (unpinned) browser must never verify.
        let stranger = SigningKey::from_bytes(&[11u8; 32]);
        let stranger_offer = SignedSignalTranscript::new(
            SignalKind::Offer,
            2,
            session_id,
            ScopeType::Session,
            scope_id,
            SenderRole::Browser,
            host_peer.to_bytes(),
            "v=0\r\no=stranger\r\n",
        )
        .unwrap();
        let stranger_wire =
            sign_rtc_signal_wire(&stranger, RtcProtocol::Session, &stranger_offer).unwrap();
        assert!(verify_signed_rtc_offer(&stranger_wire, &record).is_none());
    }

    #[tokio::test]
    async fn a_hanging_support_upload_does_not_hold_up_dispatch_pings() {
        crate::support::tests::bounded(async {
            let _clock = crate::support::tests::freeze_time();
            let tmp = crate::support_log::capture::private_tempdir();
            let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0))
                .await
                .unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let (trust, consent) = crate::support::tests::fixture();
            let record = credential_record(
                1,
                4,
                "test-token",
                Uuid::from_bytes([3; 16]),
                &origin,
                5,
                &[],
            );
            crate::support_store::apply(tmp.path(), Some(consent), &trust, 1000).unwrap();
            let live = LiveCredentialSnapshot::initial(record, &url::Url::parse(&origin).unwrap())
                .unwrap();
            let support =
                crate::support::tests::test_collector(tmp.path().to_owned(), trust, origin).await;
            crate::support::tests::settled(&support).await;
            let registry = SessionRegistry::new();
            let rtc = RtcSessions::new();
            let mut revoked = RevocationSet::new();
            let (in_tx, mut in_rx) = mpsc::channel(4);
            let (out_tx, mut out_rx) = mpsc::channel(4);
            let dispatch = dispatch_loop(
                &mut in_rx,
                &registry,
                &rtc,
                &out_tx,
                &live,
                &mut revoked,
                Arc::new(StdMutex::new(None)),
                HashSet::new(),
                Some(&support),
            );
            let exercise = async {
                in_tx
                    .send(WsInbound::Json(Box::new(Inbound::SupportLogCollect {
                        request_id: Uuid::new_v4(),
                        since_seconds: 60,
                    })))
                    .await
                    .unwrap();
                let (mut connection, _) = listener.accept().await.unwrap();
                let (headers, _) = crate::support::tests::receive_request(&mut connection).await;
                assert!(headers
                    .to_lowercase()
                    .contains("content-type: application/x-ndjson"));
                // The listener deliberately never sends an HTTP response.
                in_tx
                    .send(WsInbound::Json(Box::new(Inbound::HostPing {
                        request_id: "during-upload".into(),
                    })))
                    .await
                    .unwrap();
                let pong = crate::support::tests::bounded(out_rx.recv()).await.unwrap();
                let value: serde_json::Value = serde_json::from_str(pong.as_str()).unwrap();
                assert_eq!(value["type"], "host.pong");
                assert_eq!(value["request_id"], "during-upload");
                drop(in_tx);
                drop(connection);
            };
            let (result, ()) = tokio::join!(dispatch, exercise);
            result.unwrap();
        })
        .await;
    }

    #[tokio::test]
    async fn support_collection_completes_across_unchanged_credential_monitor_ticks() {
        crate::support::tests::bounded(async {
            use tokio::io::AsyncWriteExt;
            let tmp = crate::support_log::capture::private_tempdir();
            let listener = tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, 0)).await.unwrap();
            let origin = format!("http://{}", listener.local_addr().unwrap());
            let (trust, consent) = crate::support::tests::fixture();
            crate::support_store::apply(tmp.path(), Some(consent), &trust, 1000).unwrap();
            let record = credential_record(1, 4, "test-token", Uuid::from_bytes([3; 16]), &origin, 5, &[]);
            let live = LiveCredentialSnapshot::initial(record.clone(), &url::Url::parse(&origin).unwrap()).unwrap();
            let support = crate::support::tests::test_collector(tmp.path().to_owned(), trust, origin).await;
            crate::support::tests::settled(&support).await;
            let ticks = Arc::new(tokio::sync::Notify::new());
            let observed = Arc::clone(&ticks);
            let mut polls = 0;
            let mut loader = CredentialLoader::start(CREDENTIAL_LOAD_DEADLINE, move || {
                polls += 1;
                if polls == 3 { observed.notify_one(); }
                Ok(record.clone())
            }).unwrap();
            let monitor = wait_for_credential_change_with(&live, CREDENTIAL_RELOAD_INTERVAL, &mut loader, Some(&support));
            let exercise = async {
                let done = crate::support::tests::collection(&support, 60);
                let (mut socket, _) = listener.accept().await.unwrap();
                crate::support::tests::receive_request(&mut socket).await;
                ticks.notified().await;
                socket.write_all(b"HTTP/1.1 204 No Content\r\nConnection: close\r\n\r\n").await.unwrap();
                done.await.unwrap();
                let receipts = crate::support_store::recent(&tmp.path().join("support")).unwrap();
                assert_eq!(receipts.last().unwrap().outcome, crate::support_store::Outcome::Sent);
                assert_eq!(receipts.iter().filter(|r| r.outcome == crate::support_store::Outcome::Started).count(), 1);
            };
            tokio::select! { result = monitor => panic!("unchanged monitor returned: {}", result.is_ok()), _ = exercise => {} }
        }).await;
    }

    #[tokio::test]
    async fn support_stuck_io_does_not_block_dispatch() {
        crate::support::tests::bounded(async {
            let tmp = crate::support_log::capture::private_tempdir();
            let (trust, _) = crate::support::tests::fixture();
            let support =
                crate::support::tests::test_collector(tmp.path().to_owned(), trust, String::new())
                    .await;
            crate::support::tests::settled(&support).await;
            let release = crate::support::tests::stall_io(&support).await;
            let record = credential_record(
                1,
                1,
                "test-token",
                Uuid::from_u128(1),
                "https://example.invalid",
                5,
                &[],
            );
            let live = LiveCredentialSnapshot::initial(
                record,
                &url::Url::parse("https://example.invalid").unwrap(),
            )
            .unwrap();
            let (input, mut rx) = mpsc::channel(4);
            let (output, mut responses) = mpsc::channel(4);
            let registry = SessionRegistry::new();
            let rtc = RtcSessions::new();
            let mut revoked = RevocationSet::new();
            let dispatch = dispatch_loop(
                &mut rx,
                &registry,
                &rtc,
                &output,
                &live,
                &mut revoked,
                Arc::new(StdMutex::new(None)),
                HashSet::new(),
                Some(&support),
            );
            let exercise = async {
                input
                    .send(WsInbound::Json(Box::new(Inbound::HostPing {
                        request_id: "test".into(),
                    })))
                    .await
                    .unwrap();
                let value: serde_json::Value = serde_json::from_str(
                    crate::support::tests::bounded(responses.recv())
                        .await
                        .unwrap()
                        .as_str(),
                )
                .unwrap();
                assert_eq!(value["type"], "host.pong");
                drop(input);
            };
            let (result, ()) = tokio::join!(dispatch, exercise);
            result.unwrap();
            drop(release);
        })
        .await;
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn malformed_support_registration_installs_session_sinks_and_keeps_frame_order() {
        let Some(root) = std::env::var_os("SPAWN_TEST_REGISTRATION_ROOT") else {
            let tmp = crate::support_log::capture::private_tempdir();
            let output = crate::support::tests::bounded(
                tokio::process::Command::new(std::env::current_exe().unwrap())
                    .args(["--exact", "run::tests::malformed_support_registration_installs_session_sinks_and_keeps_frame_order", "--nocapture"])
                    .env("SPAWN_TEST_REGISTRATION_ROOT", tmp.path())
                    .env("SPAWN_CONFIG_DIR", tmp.path().join("config"))
                    .env("SPAWN_INSTALL_ROOT", tmp.path().join("install"))
                    .env("XDG_CONFIG_HOME", tmp.path().join("settings"))
                    .env("XDG_STATE_HOME", tmp.path().join("state"))
                    .env("SPAWND_NO_PERMISSION_PRIME", "1")
                    .kill_on_drop(true).output()
            ).await.unwrap();
            assert!(
                output.status.success(),
                "{}\n{}",
                String::from_utf8_lossy(&output.stdout),
                String::from_utf8_lossy(&output.stderr)
            );
            return;
        };
        let root = std::path::PathBuf::from(root);
        let config = crate::config::config_dir().unwrap();
        for path in [
            config.clone(),
            crate::platform::default_config_base().unwrap(),
            crate::install::layout_for_instance(&config)
                .unwrap()
                .root()
                .to_owned(),
            crate::service::instance_state_path(&config).unwrap(),
            crate::support_log::support_dir(&config).unwrap(),
        ] {
            assert!(
                path.starts_with(&root) && path != root,
                "registration path escapes test root"
            );
        }
        assert_eq!(std::env::var("SPAWND_NO_PERMISSION_PRIME").unwrap(), "1");
        crate::support::tests::bounded(async {
            let (_, consent) = crate::support::tests::fixture();
            let edge = CarriedEndorsement { account_id: consent.account_id.clone(), endorser_public_key: consent.signer_public_key.clone(), endorsed_public_key: consent.signer_public_key.clone(), endorsed_device_id: consent.signer_device_id.clone(), signature: consent.signature.clone() };
            let mut over = consent.clone();
            over.carried_endorsements = vec![edge; MAX_CARRIED_ENDORSEMENTS + 1];
            let mut unknown = serde_json::to_value(&consent).unwrap();
            unknown["unknown"] = serde_json::json!(true);
            for extension in [serde_json::json!({}), serde_json::to_value(over).unwrap(), unknown, serde_json::json!(42)] {
                let tmp = tempfile::tempdir_in(&root).unwrap();
                use std::os::unix::fs::PermissionsExt;
                std::fs::set_permissions(tmp.path(), std::fs::Permissions::from_mode(0o700)).unwrap();
                let (trust, _) = crate::support::tests::fixture();
                let support = crate::support::tests::test_collector(tmp.path().to_owned(), trust, String::new()).await;
                crate::support::tests::settled(&support).await;
                let host = Uuid::from_bytes([3; 16]);
                let record = credential_record(1, 1, "test-token", host, "https://example.invalid", 5, &[]);
                let live = LiveCredentialSnapshot::initial(record, &url::Url::parse("https://example.invalid").unwrap()).unwrap();
                let registry = SessionRegistry::new();
                let control = pty::ForwarderControl::new();
                let session = Uuid::from_bytes([4; 16]);
                let (cmd_tx, _cmd_rx) = mpsc::channel(1);
                let (outbox_tx, _outbox_rx) = mpsc::channel(1);
                registry.insert(pty::SessionHandle::new_worker(pty::WorkerHandleParts {
                    session_id: session, cwd: tmp.path().to_string_lossy().into_owned(), cmd_tx,
                    lifecycle: pty::SessionLifecycle::new(tmp.path().join("unused"), Uuid::new_v4()),
                    alive: Arc::new(std::sync::atomic::AtomicBool::new(true)), cols: 80, rows: 24, outbox_tx, control: control.clone(),
                }));
                control.note_foreground(session, "test").await;
                let rtc = RtcSessions::new();
                let mut revoked = RevocationSet::new();
                let (input, mut rx) = mpsc::channel(8);
                let (output, mut responses) = mpsc::channel(8);
                let registered = Arc::new(StdMutex::new(None));
                let dispatch = dispatch_loop(&mut rx, &registry, &rtc, &output, &live, &mut revoked, Arc::clone(&registered), HashSet::new(), Some(&support));
                let exercise = async {
                    for frame in [
                        serde_json::json!({"type":"host.ping", "request_id":"before"}),
                        serde_json::json!({"type":"registered", "host_id":host, "support_log_consent":extension}),
                        serde_json::json!({"type":"host.support_log_consent", "consent":{}}),
                        serde_json::json!({"type":"support_log.collect", "request_id":null, "since_seconds":{}}),
                        serde_json::json!({"type":"host.ping", "request_id":"after"}),
                    ] {
                        match crate::proto::parse_inbound(&frame.to_string()) {
                            Ok(frame) => input.send(WsInbound::Json(Box::new(frame))).await.unwrap(),
                            Err(_) => assert_eq!(frame["type"], "support_log.collect"),
                        }
                    }
                    let before: serde_json::Value = serde_json::from_str(crate::support::tests::bounded(responses.recv()).await.unwrap().as_str()).unwrap();
                    assert_eq!(before["request_id"], "before");
                    let mut saw_foreground = false;
                    let mut saw_after = false;
                    for _ in 0..2 {
                        let response: serde_json::Value = serde_json::from_str(crate::support::tests::bounded(responses.recv()).await.unwrap().as_str()).unwrap();
                        if response["type"] == "session.foreground" { saw_foreground = true; }
                        else { assert_eq!(response["request_id"], "after"); saw_after = true; }
                    }
                    assert!(saw_foreground && saw_after);
                    assert!(registered.try_lock().expect("test registration lock busy").is_some());
                    drop(input);
                };
                let (result, ()) = tokio::join!(dispatch, exercise);
                result.unwrap();
            }
        }).await;
    }

    #[test]
    fn whole_record_reload_activates_add_revoke_and_atomic_rotation() {
        let host_id = Uuid::from_u128(10);
        let browser_one = Uuid::from_u128(101);
        let browser_two = Uuid::from_u128(102);
        let active = live_snapshot(credential_record(
            1,
            1,
            "old-token",
            host_id,
            "https://spawn.example/login",
            7,
            &[(browser_one, TEST_BROWSER_KEY_ONE)],
        ));

        let added_record = credential_record(
            2,
            2,
            "new-token",
            host_id,
            "https://spawn.example/another-path",
            9,
            &[
                (browser_one, TEST_BROWSER_KEY_ONE),
                (browser_two, TEST_BROWSER_KEY_TWO),
            ],
        );
        let expected_identity = creds::host_identity(&added_record)
            .unwrap()
            .unwrap()
            .public_key;
        let added = active
            .classify_reload(added_record)
            .unwrap()
            .expect("new generation");
        assert_eq!(added.record.access_token.as_deref(), Some("new-token"));
        assert_eq!(added.record.browser_pins().len(), 2);
        assert_eq!(
            creds::host_identity(&added.record)
                .unwrap()
                .unwrap()
                .public_key,
            expected_identity
        );
        assert_eq!(added.generation, 2);

        let revoked = added
            .classify_reload(credential_record(
                3,
                3,
                "rotated-token",
                host_id,
                "https://spawn.example/",
                11,
                &[(browser_two, TEST_BROWSER_KEY_TWO)],
            ))
            .unwrap()
            .expect("revocation generation");
        assert_eq!(revoked.record.browser_pins().len(), 1);
        assert_eq!(revoked.record.browser_pins()[0].device_id(), browser_two);
        assert_eq!(
            revoked.record.access_token.as_deref(),
            Some("rotated-token")
        );
        assert_eq!(revoked.generation, 3);
    }

    #[test]
    fn reload_rejects_substitution_rollback_domain_and_corruption() {
        let host_id = Uuid::from_u128(10);
        let active_record = credential_record(
            5,
            50,
            "secret-token",
            host_id,
            "https://spawn.example/",
            7,
            &[(Uuid::from_u128(101), TEST_BROWSER_KEY_ONE)],
        );
        let active = live_snapshot(active_record.clone());
        assert!(active
            .classify_reload(active_record.clone())
            .unwrap()
            .is_none());

        let mut same_revision: serde_json::Value =
            serde_json::to_value(&active_record).expect("serialize record");
        same_revision["access_token"] = serde_json::json!("substituted-token");
        let same_revision: StoredCreds =
            serde_json::from_value(same_revision).expect("mutated record");
        let error = active
            .classify_reload(same_revision)
            .err()
            .expect("same-revision substitution must fail");
        assert!(error
            .to_string()
            .contains("without a new whole-record revision"));
        assert!(!error.to_string().contains("secret-token"));
        assert!(!error.to_string().contains("substituted-token"));

        let rollback = credential_record(
            4,
            40,
            "rollback-token",
            host_id,
            "https://spawn.example/",
            7,
            &[],
        );
        assert!(active
            .classify_reload(rollback)
            .err()
            .expect("rollback must fail")
            .to_string()
            .contains("rolled back"));

        let reused_record_id =
            credential_record(6, 50, "token", host_id, "https://spawn.example/", 8, &[]);
        assert!(active
            .classify_reload(reused_record_id)
            .err()
            .expect("record identity reuse must fail")
            .to_string()
            .contains("fresh record identity"));

        let wrong_host = credential_record(
            6,
            60,
            "token",
            Uuid::from_u128(11),
            "https://spawn.example/",
            8,
            &[],
        );
        assert!(active
            .classify_reload(wrong_host)
            .err()
            .expect("host change must fail")
            .to_string()
            .contains("Host ID"));

        let wrong_origin =
            credential_record(6, 60, "token", host_id, "https://hostile.example/", 8, &[]);
        assert!(active
            .classify_reload(wrong_origin)
            .err()
            .expect("origin change must fail")
            .to_string()
            .contains("server origin"));

        let mut corrupt: serde_json::Value = serde_json::to_value(credential_record(
            6,
            60,
            "token",
            host_id,
            "https://spawn.example/",
            8,
            &[(Uuid::from_u128(102), TEST_BROWSER_KEY_TWO)],
        ))
        .unwrap();
        corrupt["browser_pins"][0]["browser_key_fingerprint"] =
            serde_json::json!("SHA256:AAAAAAAAAAAAAAAA");
        let corrupt: StoredCreds = serde_json::from_value(corrupt).unwrap();
        assert!(format!(
            "{:#}",
            active
                .classify_reload(corrupt)
                .err()
                .expect("corrupt pin must fail")
        )
        .contains("fingerprint"));

        let missing = StoredCreds::default();
        assert!(format!(
            "{:#}",
            active
                .classify_reload(missing)
                .err()
                .expect("missing backend record must fail")
        )
        .contains("no daemon token"));
    }

    #[tokio::test]
    async fn bounded_poll_activates_change_and_backend_failure_fails_closed() {
        let host_id = Uuid::from_u128(10);
        let old_record = credential_record(
            1,
            1,
            "never-log-this-token",
            host_id,
            "https://spawn.example/",
            7,
            &[],
        );
        let active = live_snapshot(old_record.clone());
        let next = credential_record(
            2,
            2,
            "new-token",
            host_id,
            "https://spawn.example/",
            8,
            &[(Uuid::from_u128(101), TEST_BROWSER_KEY_ONE)],
        );
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let load_calls = Arc::clone(&calls);
        let mut loader = CredentialLoader::start(Duration::from_millis(200), move || {
            if load_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0 {
                Ok(old_record.clone())
            } else {
                Ok(next.clone())
            }
        })
        .expect("credential loader");
        let changed =
            wait_for_credential_change_with(&active, Duration::from_millis(10), &mut loader, None)
                .await
                .expect("bounded reload");
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 2);
        assert_eq!(changed.generation, 2);
        assert_eq!(changed.record.browser_pins().len(), 1);

        let mut failed_loader = CredentialLoader::start(Duration::from_millis(200), || {
            Err(anyhow!(
                "credential backend unavailable with never-log-this-token"
            ))
        })
        .expect("failed credential loader");
        let error = wait_for_credential_change_with(
            &active,
            Duration::from_millis(10),
            &mut failed_loader,
            None,
        )
        .await
        .err()
        .expect("backend failure must fail closed");
        let message = format!("{error:#}");
        assert!(message.contains("credential loader failed"));
        assert!(!message.contains("never-log-this-token"));
        assert_eq!(
            active.generation, 1,
            "failed reload cannot mutate active trust"
        );
    }

    #[tokio::test]
    async fn stalled_loader_has_one_hard_deadline_no_amplification_and_redacted_error() {
        let record = credential_record(
            1,
            1,
            "deadline-secret-token",
            Uuid::from_u128(10),
            "https://spawn.example/",
            7,
            &[],
        );
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let load_calls = Arc::clone(&calls);
        let (started_tx, started_rx) = std_mpsc::channel();
        let (release_tx, release_rx) = std_mpsc::channel();
        let (exit_tx, exit_rx) = std_mpsc::channel();
        let mut loader = CredentialLoader::start_observed(
            Duration::from_millis(80),
            move || {
                load_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                let _ = started_tx.send(());
                release_rx.recv().expect("release stalled loader");
                Ok(record.clone())
            },
            exit_tx,
        )
        .expect("credential loader");

        let began = tokio::time::Instant::now();
        let error = loader
            .load()
            .await
            .err()
            .expect("stalled credential load must fail closed");
        assert!(began.elapsed() >= Duration::from_millis(70));
        assert!(began.elapsed() < Duration::from_millis(500));
        receive_std_signal(&started_rx, Duration::from_secs(1), "loader start").await;
        let message = format!("{error:#}");
        assert!(message.contains("hard deadline"));
        assert!(!message.contains("deadline-secret-token"));

        let second = loader
            .load()
            .await
            .err()
            .expect("timed-out loader must remain permanently failed");
        assert!(second.to_string().contains("permanently unavailable"));
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);

        release_tx.send(()).expect("release loader worker");
        receive_std_signal(&exit_rx, Duration::from_secs(1), "loader exit").await;
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn cancelled_pending_late_reply_cannot_bypass_its_absolute_deadline() {
        let record = credential_record(
            1,
            1,
            "cancelled-late-secret-token",
            Uuid::from_u128(10),
            "https://spawn.example/",
            7,
            &[],
        );
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let load_calls = Arc::clone(&calls);
        let (started_tx, started_rx) = std_mpsc::channel();
        let (release_tx, release_rx) = std_mpsc::channel();
        let (reply_tx, reply_rx) = std_mpsc::channel();
        let (exit_tx, exit_rx) = std_mpsc::channel();
        let mut loader = CredentialLoader::start_observed_replies(
            Duration::from_millis(100),
            move || {
                load_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                started_tx.send(()).expect("announce loader start");
                release_rx.recv().expect("release late loader");
                Ok(record.clone())
            },
            exit_tx,
            reply_tx,
        )
        .expect("credential loader");

        poll_and_cancel_credential_load(&mut loader).await;
        receive_std_signal_blocking(&started_rx, "cancelled loader start");
        let deadline = loader
            .pending
            .as_ref()
            .expect("retained pending load")
            .deadline;
        tokio::time::advance(Duration::from_millis(101)).await;
        assert!(tokio::time::Instant::now() > deadline);
        release_tx.send(()).expect("release late loader");
        receive_std_signal_blocking(&reply_rx, "late queued credential reply");

        let error = loader
            .load()
            .await
            .err()
            .expect("late queued reply must lose to retained deadline");
        assert!(error.to_string().contains("hard deadline"));
        assert!(!error.to_string().contains("cancelled-late-secret-token"));
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        assert!(loader.load().await.is_err());
        // Worker exit occurs only after fail_permanently dropped the queued
        // StoredCreds (zeroizing its sensitive fields) and closed requests.
        receive_std_signal_blocking(&exit_rx, "late loader exit after queued record drop");
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn credential_reply_and_deadline_same_instant_expiry_wins() {
        let record = credential_record(
            1,
            1,
            "same-instant-secret-token",
            Uuid::from_u128(10),
            "https://spawn.example/",
            7,
            &[],
        );
        let (started_tx, started_rx) = std_mpsc::channel();
        let (release_tx, release_rx) = std_mpsc::channel();
        let (reply_tx, reply_rx) = std_mpsc::channel();
        let (exit_tx, exit_rx) = std_mpsc::channel();
        let mut loader = CredentialLoader::start_observed_replies(
            Duration::from_millis(100),
            move || {
                started_tx.send(()).expect("announce loader start");
                release_rx.recv().expect("release same-instant loader");
                Ok(record.clone())
            },
            exit_tx,
            reply_tx,
        )
        .expect("credential loader");

        {
            let load = loader.load();
            tokio::pin!(load);
            tokio::select! {
                biased;
                result = &mut load => panic!("credential load unexpectedly completed: {}", result.is_ok()),
                _ = tokio::task::yield_now() => {}
            }
            receive_std_signal_blocking(&started_rx, "same-instant loader start");
            release_tx.send(()).expect("release same-instant loader");
            receive_std_signal_blocking(&reply_rx, "same-instant queued reply");
            tokio::time::advance(Duration::from_millis(100)).await;
            let error = load
                .await
                .err()
                .expect("biased expiry must beat reply at exact deadline");
            assert!(error.to_string().contains("hard deadline"));
            assert!(!error.to_string().contains("same-instant-secret-token"));
        }
        receive_std_signal_blocking(&exit_rx, "same-instant loader exit");
    }

    #[tokio::test(start_paused = true)]
    async fn cancelled_pending_timely_reply_is_accepted_before_original_deadline() {
        let record = credential_record(
            1,
            1,
            "timely-reattach-token",
            Uuid::from_u128(10),
            "https://spawn.example/",
            7,
            &[],
        );
        let (started_tx, started_rx) = std_mpsc::channel();
        let (release_tx, release_rx) = std_mpsc::channel();
        let (reply_tx, reply_rx) = std_mpsc::channel();
        let (exit_tx, exit_rx) = std_mpsc::channel();
        let mut loader = CredentialLoader::start_observed_replies(
            Duration::from_millis(100),
            move || {
                started_tx.send(()).expect("announce loader start");
                release_rx.recv().expect("release timely loader");
                Ok(record.clone())
            },
            exit_tx,
            reply_tx,
        )
        .expect("credential loader");

        poll_and_cancel_credential_load(&mut loader).await;
        receive_std_signal_blocking(&started_rx, "timely loader start");
        let original_deadline = loader.pending.as_ref().expect("pending load").deadline;
        tokio::time::advance(Duration::from_millis(50)).await;
        release_tx.send(()).expect("release timely loader");
        receive_std_signal_blocking(&reply_rx, "timely queued reply");
        let loaded = loader
            .load()
            .await
            .expect("pre-deadline reattachment must accept reply");
        assert_eq!(
            loaded.access_token.as_deref(),
            Some("timely-reattach-token")
        );
        assert!(tokio::time::Instant::now() < original_deadline);
        drop(loader);
        receive_std_signal_blocking(&exit_rx, "timely loader exit");
    }

    #[tokio::test(start_paused = true)]
    async fn repeated_cancellation_never_resets_or_extends_pending_deadline() {
        let record = credential_record(
            1,
            1,
            "repeat-cancel-secret-token",
            Uuid::from_u128(10),
            "https://spawn.example/",
            7,
            &[],
        );
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let load_calls = Arc::clone(&calls);
        let (started_tx, started_rx) = std_mpsc::channel();
        let (release_tx, release_rx) = std_mpsc::channel();
        let (reply_tx, reply_rx) = std_mpsc::channel();
        let (exit_tx, exit_rx) = std_mpsc::channel();
        let mut loader = CredentialLoader::start_observed_replies(
            Duration::from_millis(100),
            move || {
                load_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                started_tx.send(()).expect("announce loader start");
                release_rx.recv().expect("release repeated-cancel loader");
                Ok(record.clone())
            },
            exit_tx,
            reply_tx,
        )
        .expect("credential loader");

        poll_and_cancel_credential_load(&mut loader).await;
        receive_std_signal_blocking(&started_rx, "repeated-cancel loader start");
        let original_deadline = loader.pending.as_ref().expect("pending load").deadline;
        tokio::time::advance(Duration::from_millis(40)).await;
        poll_and_cancel_credential_load(&mut loader).await;
        assert_eq!(
            loader.pending.as_ref().expect("pending load").deadline,
            original_deadline
        );
        tokio::time::advance(Duration::from_millis(40)).await;
        poll_and_cancel_credential_load(&mut loader).await;
        assert_eq!(
            loader.pending.as_ref().expect("pending load").deadline,
            original_deadline
        );
        tokio::time::advance(Duration::from_millis(21)).await;
        release_tx.send(()).expect("release repeated-cancel loader");
        receive_std_signal_blocking(&reply_rx, "repeated-cancel late reply");
        let error = loader
            .load()
            .await
            .err()
            .expect("original deadline must survive repeated cancellation");
        assert!(error.to_string().contains("hard deadline"));
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        receive_std_signal_blocking(&exit_rx, "repeated-cancel loader exit");
    }

    #[tokio::test]
    async fn loader_panic_and_disconnected_channel_fail_permanently_without_details() {
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let load_calls = Arc::clone(&calls);
        let (exit_tx, exit_rx) = std_mpsc::channel();
        let mut panicked = CredentialLoader::start_observed(
            Duration::from_millis(200),
            move || -> Result<StoredCreds> {
                load_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                panic!("credential loader test panic");
            },
            exit_tx,
        )
        .expect("credential loader");
        let panic_error = panicked
            .load()
            .await
            .err()
            .expect("worker panic must fail closed");
        assert!(panic_error.to_string().contains("credential loader failed"));
        assert!(!panic_error.to_string().contains("test panic"));
        receive_std_signal(&exit_rx, Duration::from_secs(1), "panicked loader exit").await;
        assert!(panicked.load().await.is_err());
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);

        let (requests, receiver) = std_mpsc::sync_channel(1);
        drop(receiver);
        let mut disconnected = CredentialLoader {
            requests: Some(requests),
            pending: None,
            load_deadline: Duration::from_millis(200),
            failed: false,
        };
        let channel_error = disconnected
            .load()
            .await
            .err()
            .expect("disconnected request channel must fail closed");
        assert!(channel_error.to_string().contains("request channel failed"));
        assert!(disconnected.load().await.is_err());
    }

    #[test]
    fn credential_loader_panic_subprocess_redacts_stderr_and_delegates_unrelated_hook() {
        let output = std::process::Command::new(std::env::current_exe().expect("current test exe"))
            .arg("--exact")
            .arg("run::tests::credential_loader_panic_subprocess_helper")
            .arg("--nocapture")
            .arg("--test-threads=1")
            .env(PANIC_SUBPROCESS_ENV, "1")
            .output()
            .expect("run credential loader panic subprocess");
        assert!(
            !output.status.success(),
            "helper must surface one generic daemon failure"
        );
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        let combined = format!("{stdout}\n{stderr}");
        assert!(!combined.contains(PANIC_CANARY_TOKEN));
        assert!(!combined.contains(PANIC_CANARY_PATH));
        assert!(!combined.contains("panicked at"));
        let fixed = std::str::from_utf8(CREDENTIAL_LOADER_PANIC_DIAGNOSTIC)
            .expect("static diagnostic utf8")
            .trim_end();
        assert_eq!(combined.matches(fixed).count(), 1);
        assert!(combined.contains("preexisting-hook:ordinary-thread-panic"));
        assert!(combined.contains("credential loader failed"));
    }

    #[tokio::test]
    #[allow(clippy::result_large_err)]
    async fn credential_loader_panic_subprocess_helper() -> Result<()> {
        if std::env::var_os(PANIC_SUBPROCESS_ENV).is_none() {
            return Ok(());
        }

        // The loader hook must compose with and preserve an already-installed
        // application hook for every unrelated thread.
        std::panic::set_hook(Box::new(|info| {
            let payload = info
                .payload()
                .downcast_ref::<&str>()
                .copied()
                .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
                .unwrap_or("non-string-panic");
            let mut stderr = std::io::stderr().lock();
            let _ = std::io::Write::write_all(
                &mut stderr,
                format!("preexisting-hook:{payload}\n").as_bytes(),
            );
        }));

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local websocket");
        let address = listener.local_addr().unwrap();
        let server_url = url::Url::parse(&format!("http://{address}")).unwrap();
        let ws_url = crate::routes::ws_url(&server_url).unwrap();
        let registered_state = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let server_registered_state = Arc::clone(&registered_state);
        let (registered_tx, registered_rx) = oneshot::channel();
        let (closed_tx, closed_rx) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.expect("accept daemon socket");
            let mut socket = tokio_tungstenite::accept_hdr_async(
                tcp,
                |_: &tokio_tungstenite::tungstenite::handshake::server::Request,
                 mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    response.headers_mut().insert(
                        SEC_WEBSOCKET_PROTOCOL,
                        HeaderValue::from_static("spawn.control.v3"),
                    );
                    Ok(response)
                },
            )
            .await
            .expect("daemon websocket handshake");
            socket
                .next()
                .await
                .expect("daemon register frame")
                .expect("valid daemon register frame");
            server_registered_state.store(true, std::sync::atomic::Ordering::SeqCst);
            let _ = registered_tx.send(());
            while socket.next().await.is_some() {}
            let _ = closed_tx.send(());
        });

        let host_id = Uuid::from_u128(10);
        let record = credential_record(
            1,
            1,
            "panic-active-token",
            host_id,
            server_url.as_str(),
            7,
            &[],
        );
        let active = LiveCredentialSnapshot::initial(record.clone(), &server_url).unwrap();
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let load_calls = Arc::clone(&calls);
        let load_registered_state = Arc::clone(&registered_state);
        let mut loader = CredentialLoader::start(Duration::from_millis(200), move || {
            load_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            if load_registered_state.load(std::sync::atomic::Ordering::SeqCst) {
                panic!("{PANIC_CANARY_TOKEN} {PANIC_CANARY_PATH}");
            }
            Ok(record.clone())
        })
        .expect("credential loader");
        let registry = SessionRegistry::new();
        assert!(registry.claim_discovery());
        let rtc_sessions = RtcSessions::new();
        assert!(rtc_sessions.bind_registered_host_id(host_id).await);
        let epoch_before = rtc_sessions.trust_epoch_for_test();
        let mut daemon_revoked = RevocationSet::new();

        {
            let connection = serve_one_connection_with_loader(
                &active,
                &ws_url,
                &registry,
                &rtc_sessions,
                Duration::from_millis(5),
                &mut loader,
                &mut daemon_revoked,
                None,
            );
            tokio::pin!(connection);
            tokio::time::timeout(Duration::from_secs(1), async {
                tokio::select! {
                    registered = registered_rx => {
                        registered.expect("daemon registration sender");
                    }
                    result = &mut connection => {
                        panic!("connection ended before registration: {}", result.is_ok());
                    }
                }
            })
            .await
            .expect("daemon registration timeout");
            let error = tokio::time::timeout(Duration::from_secs(1), &mut connection)
                .await
                .expect("credential panic did not fail active session")
                .err()
                .expect("credential panic must return fatal error");
            let message = format!("{error:#}");
            assert!(message.contains("credential loader failed"));
            assert!(!message.contains(PANIC_CANARY_TOKEN));
            assert!(!message.contains(PANIC_CANARY_PATH));
        }
        assert!(rtc_sessions.trust_epoch_for_test() > epoch_before);
        tokio::time::timeout(Duration::from_secs(1), closed_rx)
            .await
            .expect("panic did not close stale websocket")
            .expect("websocket close observation");
        let calls_at_failure = calls.load(std::sync::atomic::Ordering::SeqCst);
        assert!(loader.load().await.is_err());
        assert_eq!(
            calls.load(std::sync::atomic::Ordering::SeqCst),
            calls_at_failure
        );
        tokio::time::timeout(Duration::from_secs(1), server)
            .await
            .expect("local websocket server timeout")
            .expect("local websocket server task");

        let unrelated = std::thread::spawn(|| panic!("ordinary-thread-panic"));
        assert!(unrelated.join().is_err());
        Err(anyhow!("credential loader failed"))
    }

    #[tokio::test]
    async fn reconcile_credential_blocking_runs_under_marker_and_fails_closed_on_panic() {
        // The reconcile-path credential work must execute under the loader's
        // redaction marker, so a keyring/file backend panic hits the redacting
        // hook rather than the ordinary one.
        let marker_seen =
            run_isolated_credential_blocking(|| IS_CREDENTIAL_LOADER_THREAD.with(Cell::get))
                .await
                .expect("isolated credential work returns its value");
        assert!(
            marker_seen,
            "reconcile backend work must set the credential-loader redaction marker"
        );

        // A panic in that work is caught and surfaced as a fixed error rather
        // than unwinding across the async boundary; the secret-bearing payload
        // never reaches the returned message.
        let panicked = run_isolated_credential_blocking(|| -> () {
            panic!("{PANIC_CANARY_TOKEN} {PANIC_CANARY_PATH}");
        })
        .await;
        let error = panicked.expect_err("a reconcile backend panic must fail closed");
        let message = format!("{error:#}");
        assert!(!message.contains(PANIC_CANARY_TOKEN));
        assert!(!message.contains(PANIC_CANARY_PATH));
    }

    #[test]
    fn reconcile_credential_panic_subprocess_redacts_stderr() {
        let output = std::process::Command::new(std::env::current_exe().expect("current test exe"))
            .arg("--exact")
            .arg("run::tests::reconcile_credential_panic_subprocess_helper")
            .arg("--nocapture")
            .arg("--test-threads=1")
            .env(PANIC_SUBPROCESS_ENV, "1")
            .output()
            .expect("run reconcile credential panic subprocess");
        assert!(
            !output.status.success(),
            "helper must surface the redacted failure and exit nonzero"
        );
        let stdout = String::from_utf8_lossy(&output.stdout);
        let stderr = String::from_utf8_lossy(&output.stderr);
        let combined = format!("{stdout}\n{stderr}");
        // A backend panic on the reconcile path is redacted to the fixed
        // diagnostic; its secret-bearing payload/location never reaches stderr.
        assert!(!combined.contains(PANIC_CANARY_TOKEN));
        assert!(!combined.contains(PANIC_CANARY_PATH));
        assert!(!combined.contains("panicked at"));
        let fixed = std::str::from_utf8(CREDENTIAL_LOADER_PANIC_DIAGNOSTIC)
            .expect("static diagnostic utf8")
            .trim_end();
        assert_eq!(combined.matches(fixed).count(), 1);
        // An unrelated panic on an ordinary thread still reaches the preexisting
        // application hook, proving the marker keys redaction to this path only.
        assert!(combined.contains("preexisting-hook:ordinary-thread-panic"));
    }

    #[tokio::test]
    #[allow(clippy::result_large_err)]
    async fn reconcile_credential_panic_subprocess_helper() -> Result<()> {
        if std::env::var_os(PANIC_SUBPROCESS_ENV).is_none() {
            return Ok(());
        }

        // The loader hook must compose with and preserve an already-installed
        // application hook for every unrelated thread.
        std::panic::set_hook(Box::new(|info| {
            let payload = info
                .payload()
                .downcast_ref::<&str>()
                .copied()
                .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
                .unwrap_or("non-string-panic");
            let mut stderr = std::io::stderr().lock();
            let _ = std::io::Write::write_all(
                &mut stderr,
                format!("preexisting-hook:{payload}\n").as_bytes(),
            );
        }));

        // Drive the exact reconcile isolation with a backend that panics
        // carrying a secret token and path, as a hostile keyring/file panic
        // could. The redacting hook must fire (marker set) and the payload must
        // never reach stderr or the returned error.
        let outcome: Result<()> = run_isolated_credential_blocking(|| {
            assert!(
                IS_CREDENTIAL_LOADER_THREAD.with(Cell::get),
                "reconcile backend work must run under the loader redaction marker"
            );
            panic!("{PANIC_CANARY_TOKEN} {PANIC_CANARY_PATH}");
        })
        .await;
        let error = outcome.expect_err("a reconcile backend panic must fail closed");
        let message = format!("{error:#}");
        assert!(!message.contains(PANIC_CANARY_TOKEN));
        assert!(!message.contains(PANIC_CANARY_PATH));

        let unrelated = std::thread::spawn(|| panic!("ordinary-thread-panic"));
        assert!(unrelated.join().is_err());
        Err(anyhow!("reconcile credential backend failed"))
    }

    #[tokio::test]
    async fn loader_accepts_near_deadline_success_and_ordinary_polls_stay_single_flight() {
        let record = credential_record(
            1,
            1,
            "near-deadline-token",
            Uuid::from_u128(10),
            "https://spawn.example/",
            7,
            &[],
        );
        let near_record = record.clone();
        let (release_tx, release_rx) = std_mpsc::channel();
        let mut near = CredentialLoader::start(Duration::from_millis(250), move || {
            release_rx.recv().expect("release near-deadline load");
            Ok(near_record.clone())
        })
        .expect("credential loader");
        let release = tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(150)).await;
            release_tx.send(()).expect("release loader");
        });
        let began = tokio::time::Instant::now();
        let loaded = near.load().await.expect("near-deadline load must succeed");
        assert_eq!(loaded.access_token.as_deref(), Some("near-deadline-token"));
        assert!(began.elapsed() >= Duration::from_millis(130));
        release.await.unwrap();

        let active = live_snapshot(record.clone());
        let next = credential_record(
            2,
            2,
            "single-flight-new-token",
            Uuid::from_u128(10),
            "https://spawn.example/",
            8,
            &[],
        );
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let concurrent = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let maximum = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let load_calls = Arc::clone(&calls);
        let load_concurrent = Arc::clone(&concurrent);
        let load_maximum = Arc::clone(&maximum);
        let mut ordinary = CredentialLoader::start(Duration::from_millis(200), move || {
            let in_flight = load_concurrent.fetch_add(1, std::sync::atomic::Ordering::SeqCst) + 1;
            load_maximum.fetch_max(in_flight, std::sync::atomic::Ordering::SeqCst);
            std::thread::sleep(Duration::from_millis(5));
            let index = load_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            load_concurrent.fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            if index < 2 {
                Ok(record.clone())
            } else {
                Ok(next.clone())
            }
        })
        .expect("credential loader");
        let changed =
            wait_for_credential_change_with(&active, Duration::from_millis(2), &mut ordinary, None)
                .await
                .expect("ordinary polling change");
        assert_eq!(changed.generation, 2);
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 3);
        assert_eq!(maximum.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn shutdown_during_active_load_detaches_one_worker_and_ends_it_after_completion() {
        let record = credential_record(
            1,
            1,
            "shutdown-secret-token",
            Uuid::from_u128(10),
            "https://spawn.example/",
            7,
            &[],
        );
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let load_calls = Arc::clone(&calls);
        let (started_tx, started_rx) = std_mpsc::channel();
        let (release_tx, release_rx) = std_mpsc::channel();
        let (exit_tx, exit_rx) = std_mpsc::channel();
        let loader = CredentialLoader::start_observed(
            Duration::from_secs(10),
            move || {
                load_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                started_tx.send(()).expect("announce loader start");
                release_rx.recv().expect("release loader");
                Ok(record.clone())
            },
            exit_tx,
        )
        .expect("credential loader");
        let task = tokio::spawn(async move {
            let mut loader = loader;
            loader.load().await
        });
        receive_std_signal(&started_rx, Duration::from_secs(1), "loader start").await;
        task.abort();
        assert!(task
            .await
            .err()
            .expect("load task must be cancelled")
            .is_cancelled());
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
        release_tx.send(()).expect("release loader");
        receive_std_signal(&exit_rx, Duration::from_secs(1), "loader exit").await;
        assert_eq!(calls.load(std::sync::atomic::Ordering::SeqCst), 1);
    }

    #[tokio::test]
    async fn immediate_gate_catches_commit_when_session_end_wins_ready_race() {
        let host_id = Uuid::from_u128(10);
        let active = live_snapshot(credential_record(
            1,
            1,
            "old-token",
            host_id,
            "https://spawn.example/",
            7,
            &[],
        ));
        let committed = credential_record(
            2,
            2,
            "committed-token",
            host_id,
            "https://spawn.example/",
            8,
            &[(Uuid::from_u128(101), TEST_BROWSER_KEY_ONE)],
        );

        // Both futures are ready; model the session-ended branch winning and
        // therefore dropping the periodic reload future.
        tokio::select! {
            biased;
            _ = async {} => {}
            _ = async {} => panic!("biased session-end branch should win"),
        }
        let mut loader =
            CredentialLoader::start(Duration::from_millis(200), move || Ok(committed.clone()))
                .expect("credential loader");
        let admitted = credential_change_now_with(&active, &mut loader, None)
            .await
            .unwrap()
            .expect("pre-connect gate must observe committed generation");
        assert_eq!(admitted.generation, 2);
        assert_eq!(
            admitted.record.access_token.as_deref(),
            Some("committed-token")
        );
    }

    #[tokio::test]
    // Tungstenite's mandatory handshake callback owns its large HTTP error
    // response type; this local test never constructs or returns that branch.
    #[allow(clippy::result_large_err)]
    async fn local_daemon_connection_reloads_complete_record_before_reconnect() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local websocket");
        let address = listener.local_addr().unwrap();
        let server_url = url::Url::parse(&format!("http://{address}")).unwrap();
        let ws_url = crate::routes::ws_url(&server_url).unwrap();
        let (auth_tx, mut auth_rx) = tokio::sync::mpsc::unbounded_channel::<String>();
        let server = tokio::spawn(async move {
            for connection_index in 0..2 {
                let (tcp, _) = listener.accept().await.expect("accept daemon socket");
                let auth_tx = auth_tx.clone();
                let mut socket = tokio_tungstenite::accept_hdr_async(
                    tcp,
                    move |request: &tokio_tungstenite::tungstenite::handshake::server::Request,
                          mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                        let authorization = request
                            .headers()
                            .get("Authorization")
                            .and_then(|value| value.to_str().ok())
                            .unwrap_or("(missing)")
                            .to_owned();
                        auth_tx.send(authorization).expect("auth observation");
                        response.headers_mut().insert(
                            SEC_WEBSOCKET_PROTOCOL,
                            HeaderValue::from_static("spawn.control.v3"),
                        );
                        Ok(response)
                    },
                )
                .await
                .expect("daemon websocket handshake");
                if connection_index == 0 {
                    while socket.next().await.is_some() {}
                } else {
                    socket.close(None).await.expect("close second socket");
                }
            }
        });

        let host_id = Uuid::from_u128(10);
        let initial_record = credential_record(
            1,
            1,
            "old-local-token",
            host_id,
            server_url.as_str(),
            7,
            &[],
        );
        let committed_record = credential_record(
            2,
            2,
            "new-local-token",
            host_id,
            server_url.as_str(),
            8,
            &[(Uuid::from_u128(101), TEST_BROWSER_KEY_ONE)],
        );
        let active = LiveCredentialSnapshot::initial(initial_record.clone(), &server_url).unwrap();
        let backend = Arc::new(StdMutex::new(initial_record));
        let load = {
            let backend = Arc::clone(&backend);
            move || Ok(backend.lock().expect("credential backend").clone())
        };
        let mut loader =
            CredentialLoader::start(Duration::from_secs(1), load).expect("credential loader");
        let registry = SessionRegistry::new();
        assert!(
            registry.claim_discovery(),
            "disable ambient worker discovery"
        );
        let rtc_sessions = RtcSessions::new();
        assert!(rtc_sessions.bind_registered_host_id(host_id).await);

        let mut daemon_revoked = RevocationSet::new();
        let first_outcome = {
            let first = serve_one_connection_with_loader(
                &active,
                &ws_url,
                &registry,
                &rtc_sessions,
                Duration::from_millis(10),
                &mut loader,
                &mut daemon_revoked,
                None,
            );
            tokio::pin!(first);
            let first_auth = tokio::select! {
                auth = auth_rx.recv() => auth.expect("first authorization"),
                result = &mut first => panic!("first connection ended before mutation: {}", result.is_ok()),
            };
            assert_eq!(first_auth, "Bearer old-local-token");
            *backend.lock().expect("credential backend") = committed_record;
            tokio::time::timeout(Duration::from_secs(2), &mut first)
                .await
                .expect("live reload timeout")
                .expect("live reload result")
        };
        let active = match first_outcome {
            ServeOutcome::CredentialsChanged(next) => next,
            ServeOutcome::SessionEnded(_) => panic!("credential commit did not end old session"),
        };
        assert_eq!(active.generation, 2);
        assert_eq!(active.record.browser_pins().len(), 1);

        let second_outcome = tokio::time::timeout(
            Duration::from_secs(2),
            serve_one_connection_with_loader(
                &active,
                &ws_url,
                &registry,
                &rtc_sessions,
                Duration::from_millis(10),
                &mut loader,
                &mut daemon_revoked,
                None,
            ),
        )
        .await
        .expect("second local connection timeout")
        .expect("second local connection result");
        assert!(matches!(second_outcome, ServeOutcome::SessionEnded(_)));
        assert_eq!(
            auth_rx.recv().await.expect("second authorization"),
            "Bearer new-local-token"
        );
        tokio::time::timeout(Duration::from_secs(2), server)
            .await
            .expect("local websocket server timeout")
            .expect("local websocket server task");
    }

    #[tokio::test]
    #[allow(clippy::result_large_err)]
    async fn local_daemon_rejects_ambiguous_signed_offer_values_before_rtc_dispatch() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local websocket");
        let address = listener.local_addr().unwrap();
        let server_url = url::Url::parse(&format!("http://{address}")).unwrap();
        let ws_url = crate::routes::ws_url(&server_url).unwrap();
        let (observed_tx, observed_rx) = oneshot::channel();
        let (close_tx, close_rx) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.expect("accept daemon socket");
            let mut socket = tokio_tungstenite::accept_hdr_async(
                tcp,
                |_: &tokio_tungstenite::tungstenite::handshake::server::Request,
                 mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    response.headers_mut().insert(
                        SEC_WEBSOCKET_PROTOCOL,
                        HeaderValue::from_static("spawn.control.v3"),
                    );
                    Ok(response)
                },
            )
            .await
            .expect("daemon websocket handshake");
            let register = socket
                .next()
                .await
                .expect("daemon register frame")
                .expect("valid daemon register frame")
                .into_text()
                .expect("text daemon register frame");
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&register).unwrap()["type"],
                "register"
            );

            let signal_id = "018f0f77-86d2-7a8e-9b1c-1f3b847ca2a1";
            let session_id = "11111111-2222-4333-8444-555555555555";
            let frames = [
                serde_json::json!({
                    "type": "rtc.offer",
                    "session_id": signal_id,
                    "binding_nonce": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                    "binding_generation": 7,
                    "scope_type": "session",
                    "scope_id": session_id,
                    "protocol": "spawn.pty",
                    "protocol_version": 2,
                    "signed_envelope": null,
                    "sdp": "v=0\r\nraw downgrade"
                })
                .to_string(),
                serde_json::json!({
                    "type": "rtc.offer",
                    "session_id": session_id,
                    "signed_envelope": null
                })
                .to_string(),
                serde_json::json!({
                    "type": "rtc.offer",
                    "session_id": session_id,
                    "signed_envelope": {"unknown": true}
                })
                .to_string(),
                format!(r#"{{"type":"rtc.offer","session_id":"{session_id}","signed_envelope":}}"#),
                // A valid string selects signed mode. F1 deliberately refuses
                // it before RTC until F2 verifies and extracts transcript SDP.
                serde_json::json!({
                    "type": "rtc.offer",
                    "session_id": session_id,
                    "signed_envelope": "{\"opaque\":true}"
                })
                .to_string(),
                // Even a valid signed string cannot fall through to its raw
                // sibling, and an absent signed field still parses as legacy.
                serde_json::json!({
                    "type": "rtc.offer",
                    "session_id": session_id,
                    "signed_envelope": "{\"opaque\":true}",
                    "sdp": "v=0\r\nraw sibling"
                })
                .to_string(),
                serde_json::json!({
                    "type": "rtc.offer",
                    "session_id": session_id,
                    "sdp": "v=0\r\n",
                })
                .to_string(),
            ];
            for frame in frames {
                socket
                    .send(tokio_tungstenite::tungstenite::Message::Text(frame))
                    .await
                    .expect("send adversarial RTC frame");
            }
            socket
                .send(tokio_tungstenite::tungstenite::Message::Text(
                    r#"{"type":"host.ping","request_id":"after-rejected-rtc"}"#.into(),
                ))
                .await
                .expect("send post-rejection ping");

            let mut unexpected = Vec::new();
            loop {
                let message = tokio::time::timeout(Duration::from_secs(1), socket.next())
                    .await
                    .expect("post-rejection pong timeout")
                    .expect("post-rejection websocket close")
                    .expect("post-rejection websocket read")
                    .into_text()
                    .expect("post-rejection text frame");
                let value: serde_json::Value = serde_json::from_str(&message).unwrap();
                if value["type"] == "host.pong" && value["request_id"] == "after-rejected-rtc" {
                    break;
                }
                unexpected.push(value);
            }
            assert_eq!(unexpected, Vec::<serde_json::Value>::new());
            observed_tx.send(()).expect("rejection observation");
            close_rx.await.expect("close request");
            socket.close(None).await.expect("close daemon socket");
        });

        let host_id = Uuid::from_u128(10);
        let record = credential_record(
            1,
            1,
            "signed-presence-test-token",
            host_id,
            server_url.as_str(),
            7,
            &[],
        );
        let active = LiveCredentialSnapshot::initial(record.clone(), &server_url).unwrap();
        let stable_record = record.clone();
        let mut loader =
            CredentialLoader::start(Duration::from_secs(1), move || Ok(stable_record.clone()))
                .expect("credential loader");
        let registry = SessionRegistry::new();
        assert!(registry.claim_discovery());
        let rtc_sessions = RtcSessions::new();
        assert!(rtc_sessions.bind_registered_host_id(host_id).await);

        let mut daemon_revoked = RevocationSet::new();
        let connection = serve_one_connection_with_loader(
            &active,
            &ws_url,
            &registry,
            &rtc_sessions,
            Duration::from_secs(5),
            &mut loader,
            &mut daemon_revoked,
            None,
        );
        tokio::pin!(connection);
        tokio::time::timeout(Duration::from_secs(2), async {
            tokio::select! {
                observed = observed_rx => observed.expect("server rejection observation"),
                result = &mut connection => {
                    panic!("daemon connection ended before rejection proof: {}", result.is_ok());
                }
            }
        })
        .await
        .expect("live signed-presence rejection timeout");
        assert_eq!(rtc_sessions.resident_session_count().await, 0);
        close_tx.send(()).expect("close test websocket");
        let outcome = tokio::time::timeout(Duration::from_secs(1), &mut connection)
            .await
            .expect("daemon connection close timeout")
            .expect("daemon connection result");
        assert!(matches!(outcome, ServeOutcome::SessionEnded(_)));
        assert_eq!(rtc_sessions.resident_session_count().await, 0);
        tokio::time::timeout(Duration::from_secs(1), server)
            .await
            .expect("local websocket server timeout")
            .expect("local websocket server task");
    }

    #[test]
    fn carried_edge_cap_admits_at_cap_and_refuses_over_cap() {
        use ed25519_dalek::SigningKey;
        use spawnd::acct_endorsement::{sign_transcript, signature_to_wire};
        use spawnd::signed_signal::public_key_to_wire;
        use spawnd::signed_signal_wire::{sign_rtc_signal_wire, RtcProtocol};

        let user = "9f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f";
        let account = account_id_bytes(user).expect("account bytes");

        // Host identity, an anchor device X (the only pinned key), and a
        // browser B admitted only through the carried chain X→B.
        let host_seed = [9u8; 32];
        let host_key = SigningKey::from_bytes(&host_seed);
        let host_peer =
            public_key_from_wire(&public_key_to_wire(&host_key.verifying_key())).unwrap();
        let anchor_key = SigningKey::from_bytes(&[1u8; 32]);
        let anchor_wire = public_key_to_wire(&anchor_key.verifying_key());
        let browser_key = SigningKey::from_bytes(&[7u8; 32]);
        let browser_wire = public_key_to_wire(&browser_key.verifying_key());

        let mut record = StoredCreds::default();
        record.host_private_key_seed = Some(URL_SAFE_NO_PAD.encode(host_seed));
        let fingerprint = creds::browser_key_fingerprint(&anchor_wire).unwrap();
        let pin = creds::browser_pin_from_approval(
            &Uuid::from_u128(1).to_string(),
            "ed25519",
            &anchor_wire,
            &fingerprint,
        )
        .unwrap();
        creds::merge_browser_pin(&mut record, pin).unwrap();

        // The signed offer proves possession of B.
        let offer = SignedSignalTranscript::new(
            SignalKind::Offer,
            2,
            Uuid::from_u128(2).to_string(),
            ScopeType::Session,
            Uuid::from_u128(3).to_string(),
            SenderRole::Browser,
            host_peer.to_bytes(),
            "v=0\r\no=browser\r\n",
        )
        .unwrap();
        let envelope = sign_rtc_signal_wire(&browser_key, RtcProtocol::Session, &offer).unwrap();

        // One genuine X→B edge, presented as duplicate copies up to the cap —
        // the honest relay's own maximum. Duplicates collapse before the
        // search, so this admits, and cheaply.
        let device_id = Uuid::from_u128(4).to_string();
        let transcript =
            AcctEndorsementTranscript::from_wire(user, &anchor_wire, &browser_wire, &device_id)
                .unwrap();
        let signature = signature_to_wire(&sign_transcript(&anchor_key, &transcript));
        let edge = CarriedEndorsement {
            account_id: user.to_string(),
            endorser_public_key: anchor_wire.clone(),
            endorsed_public_key: browser_wire.clone(),
            endorsed_device_id: device_id,
            signature,
        };
        let at_cap = vec![edge.clone(); MAX_CARRIED_ENDORSEMENTS];
        let verified = verify_signed_rtc_offer_admitted(
            &envelope,
            &record,
            Some(&account),
            &RevocationSet::new(),
            &at_cap,
        )
        .expect("an at-cap carried set with a genuine chain admits");
        assert_eq!(verified.sender_public_key(), &browser_key.verifying_key());

        // One over the daemon's independent cap: refused outright, even though
        // the same genuine chain is inside. Only a server driving the socket
        // directly can present this — the honest relay bounds at the same 64.
        let over_cap = vec![edge; MAX_CARRIED_ENDORSEMENTS + 1];
        assert!(
            verify_signed_rtc_offer_admitted(
                &envelope,
                &record,
                Some(&account),
                &RevocationSet::new(),
                &over_cap,
            )
            .is_none(),
            "an over-cap carried set must be refused"
        );
    }

    #[tokio::test]
    #[allow(clippy::result_large_err)]
    async fn a_revoked_key_stays_denied_when_a_later_frame_omits_it() {
        use ed25519_dalek::SigningKey;
        use spawnd::signed_signal::public_key_to_wire;
        use spawnd::signed_signal_wire::{sign_rtc_signal_wire, RtcProtocol};

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local websocket");
        let address = listener.local_addr().unwrap();
        let server_url = url::Url::parse(&format!("http://{address}")).unwrap();
        let ws_url = crate::routes::ws_url(&server_url).unwrap();

        let host_id = Uuid::from_u128(10);
        let host_seed = [9u8; 32];
        let host_key = SigningKey::from_bytes(&host_seed);
        let host_peer =
            public_key_from_wire(&public_key_to_wire(&host_key.verifying_key())).unwrap();
        let browser_key = SigningKey::from_bytes(&[7u8; 32]);
        let browser_wire = public_key_to_wire(&browser_key.verifying_key());
        let browser_pk_bytes = browser_key.verifying_key().to_bytes();

        // A fully well-formed signed host-scope offer from the browser: absent
        // the revocation it would verify against the pin and reach RTC.
        let session_id = Uuid::from_u128(2).to_string();
        let offer = SignedSignalTranscript::new(
            SignalKind::Offer,
            1,
            session_id.clone(),
            ScopeType::Host,
            host_id.to_string(),
            SenderRole::Browser,
            host_peer.to_bytes(),
            "v=0\r\no=browser\r\n",
        )
        .unwrap();
        let envelope = sign_rtc_signal_wire(&browser_key, RtcProtocol::Host, &offer).unwrap();

        let account_id = "9f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f";
        let (observed_tx, observed_rx) = oneshot::channel();
        let (close_tx, close_rx) = oneshot::channel();
        let server_session_id = session_id.clone();
        let server_browser_wire = browser_wire.clone();
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.expect("accept daemon socket");
            let mut socket = tokio_tungstenite::accept_hdr_async(
                tcp,
                |_: &tokio_tungstenite::tungstenite::handshake::server::Request,
                 mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    response.headers_mut().insert(
                        SEC_WEBSOCKET_PROTOCOL,
                        HeaderValue::from_static("spawn.control.v3"),
                    );
                    Ok(response)
                },
            )
            .await
            .expect("daemon websocket handshake");
            let register = socket
                .next()
                .await
                .expect("daemon register frame")
                .expect("valid daemon register frame")
                .into_text()
                .expect("text daemon register frame");
            assert_eq!(
                serde_json::from_str::<serde_json::Value>(&register).unwrap()["type"],
                "register"
            );

            let frames = [
                // The revocation lands in the registration frame...
                serde_json::json!({
                    "type": "registered",
                    "host_id": host_id,
                    "account_id": account_id,
                    "revoked_browser_keys": [server_browser_wire],
                })
                .to_string(),
                // ...then a later push replaces the list with an EMPTY one —
                // the whole-replace un-revoke attack (P3′ residual). Pin
                // fields stay absent so pin reconciliation never runs.
                serde_json::json!({
                    "type": "host.browser_pins",
                    "account_id": account_id,
                    "revoked_browser_keys": [],
                })
                .to_string(),
                // The revoked (but still locally pinned) key now offers. The
                // monotonic floor must refuse it before any RTC work; with a
                // whole-replace deny-list this would verify, reach the RTC
                // path, and emit an answer or failure-status frame.
                serde_json::json!({
                    "type": "rtc.offer",
                    "session_id": server_session_id,
                    "binding_nonce": "a".repeat(32),
                    "scope_type": "host",
                    "scope_id": host_id,
                    "protocol": "spawn.host.ctl",
                    "protocol_version": 1,
                    "signed_envelope": envelope,
                    "ice_servers": [],
                })
                .to_string(),
            ];
            for frame in frames {
                socket
                    .send(tokio_tungstenite::tungstenite::Message::Text(frame))
                    .await
                    .expect("send revocation-ratchet frame");
            }
            socket
                .send(tokio_tungstenite::tungstenite::Message::Text(
                    r#"{"type":"host.ping","request_id":"after-revoked-offer"}"#.into(),
                ))
                .await
                .expect("send post-offer ping");

            // Dispatch is serial, so by pong time the offer was fully handled.
            // A revoked key is now answered with an explicit refusal so the
            // client does not spin forever. The refusal is not admission: no
            // RTC answer or resident session may be produced.
            let mut unexpected = Vec::new();
            loop {
                let message = tokio::time::timeout(Duration::from_secs(1), socket.next())
                    .await
                    .expect("post-offer pong timeout")
                    .expect("post-offer websocket close")
                    .expect("post-offer websocket read")
                    .into_text()
                    .expect("post-offer text frame");
                let value: serde_json::Value = serde_json::from_str(&message).unwrap();
                if value["type"] == "host.pong" && value["request_id"] == "after-revoked-offer" {
                    break;
                }
                unexpected.push(value);
            }
            assert_eq!(unexpected.len(), 1);
            assert_eq!(unexpected[0]["type"], "rtc.status");
            assert_eq!(unexpected[0]["status"], "failed");
            assert_eq!(unexpected[0]["message"], RTC_REFUSED_UNPINNED_BROWSER);
            assert_eq!(unexpected[0]["code"], "not_approved");
            assert_eq!(unexpected[0]["session_id"], server_session_id);
            observed_tx.send(()).expect("refusal observation");
            close_rx.await.expect("close request");
            socket.close(None).await.expect("close daemon socket");
        });

        // The browser key IS pinned: only the deny-list stands between the
        // revoked device and admission.
        let record = credential_record(
            1,
            1,
            "revocation-ratchet-test-token",
            host_id,
            server_url.as_str(),
            9,
            &[(Uuid::from_u128(1), browser_wire.as_str())],
        );
        let active = LiveCredentialSnapshot::initial(record.clone(), &server_url).unwrap();
        let stable_record = record.clone();
        let mut loader =
            CredentialLoader::start(Duration::from_secs(1), move || Ok(stable_record.clone()))
                .expect("credential loader");
        let registry = SessionRegistry::new();
        assert!(registry.claim_discovery());
        let rtc_sessions = RtcSessions::new();
        assert!(rtc_sessions.bind_registered_host_id(host_id).await);

        let mut daemon_revoked = RevocationSet::new();
        {
            let connection = serve_one_connection_with_loader(
                &active,
                &ws_url,
                &registry,
                &rtc_sessions,
                Duration::from_secs(5),
                &mut loader,
                &mut daemon_revoked,
                None,
            );
            tokio::pin!(connection);
            tokio::time::timeout(HANDSHAKE_LIVENESS, async {
                tokio::select! {
                    observed = observed_rx => observed.expect("server refusal observation"),
                    result = &mut connection => {
                        panic!("daemon connection ended before refusal proof: {}", result.is_ok());
                    }
                }
            })
            .await
            .expect("live revocation-ratchet refusal timeout");
            assert_eq!(rtc_sessions.resident_session_count().await, 0);
            close_tx.send(()).expect("close test websocket");
            let outcome = tokio::time::timeout(Duration::from_secs(1), &mut connection)
                .await
                .expect("daemon connection close timeout")
                .expect("daemon connection result");
            assert!(matches!(outcome, ServeOutcome::SessionEnded(_)));
        }
        // The floor outlives the connection: a reconnect (a fresh dispatch
        // loop) starts from this state, so the omitted key stays denied for
        // the life of the process, not just the socket.
        assert!(daemon_revoked.contains(&browser_pk_bytes));
        assert_eq!(rtc_sessions.resident_session_count().await, 0);
        tokio::time::timeout(Duration::from_secs(1), server)
            .await
            .expect("local websocket server timeout")
            .expect("local websocket server task");
    }

    #[tokio::test]
    #[allow(clippy::result_large_err)]
    async fn stalled_live_loader_closes_websocket_invalidates_trust_and_returns_fatal_error() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local websocket");
        let address = listener.local_addr().unwrap();
        let server_url = url::Url::parse(&format!("http://{address}")).unwrap();
        let ws_url = crate::routes::ws_url(&server_url).unwrap();
        let (registered_tx, registered_rx) = oneshot::channel();
        let (closed_tx, closed_rx) = oneshot::channel();
        let registered_state = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let server_registered_state = Arc::clone(&registered_state);
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.expect("accept daemon socket");
            let mut socket = tokio_tungstenite::accept_hdr_async(
                tcp,
                |request: &tokio_tungstenite::tungstenite::handshake::server::Request,
                 mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    assert_eq!(
                        request
                            .headers()
                            .get("Authorization")
                            .and_then(|value| value.to_str().ok()),
                        Some("Bearer live-stall-secret-token")
                    );
                    response.headers_mut().insert(
                        SEC_WEBSOCKET_PROTOCOL,
                        HeaderValue::from_static("spawn.control.v3"),
                    );
                    Ok(response)
                },
            )
            .await
            .expect("daemon websocket handshake");
            socket
                .next()
                .await
                .expect("daemon register frame")
                .expect("valid daemon register frame");
            server_registered_state.store(true, std::sync::atomic::Ordering::SeqCst);
            let _ = registered_tx.send(());
            while socket.next().await.is_some() {}
            let _ = closed_tx.send(tokio::time::Instant::now());
        });

        let host_id = Uuid::from_u128(10);
        let record = credential_record(
            1,
            1,
            "live-stall-secret-token",
            host_id,
            server_url.as_str(),
            7,
            &[],
        );
        let active = LiveCredentialSnapshot::initial(record.clone(), &server_url).unwrap();
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let load_calls = Arc::clone(&calls);
        let load_registered_state = Arc::clone(&registered_state);
        let (stall_tx, stall_rx) = std_mpsc::channel();
        let (release_tx, release_rx) = std_mpsc::channel();
        let (exit_tx, exit_rx) = std_mpsc::channel();
        let mut stall_tx = Some(stall_tx);
        let mut release_rx = Some(release_rx);
        let mut loader = CredentialLoader::start_observed(
            Duration::from_millis(100),
            move || {
                load_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if !load_registered_state.load(std::sync::atomic::Ordering::SeqCst) {
                    return Ok(record.clone());
                }
                stall_tx.take().expect("one stalled load").send(()).ok();
                release_rx
                    .take()
                    .expect("one stalled load release")
                    .recv()
                    .expect("release stalled live load");
                Ok(record.clone())
            },
            exit_tx,
        )
        .expect("credential loader");
        let registry = SessionRegistry::new();
        assert!(registry.claim_discovery());
        let rtc_sessions = RtcSessions::new();
        assert!(rtc_sessions.bind_registered_host_id(host_id).await);
        let epoch_before = rtc_sessions.trust_epoch_for_test();
        let mut daemon_revoked = RevocationSet::new();

        {
            let connection = serve_one_connection_with_loader(
                &active,
                &ws_url,
                &registry,
                &rtc_sessions,
                Duration::from_millis(5),
                &mut loader,
                &mut daemon_revoked,
                None,
            );
            tokio::pin!(connection);
            tokio::time::timeout(Duration::from_secs(1), async {
                tokio::select! {
                    registered = registered_rx => {
                        registered.expect("daemon registration sender");
                    }
                    result = &mut connection => {
                        panic!("daemon connection ended before registration: {}", result.is_ok());
                    }
                }
            })
            .await
            .expect("daemon registration timeout");
            tokio::select! {
                _ = receive_std_signal(
                    &stall_rx,
                    Duration::from_secs(1),
                    "live loader stall",
                ) => {}
                result = &mut connection => {
                    panic!("daemon connection ended before loader stall: {}", result.is_ok());
                }
            }
            let deadline_started = tokio::time::Instant::now();
            let error = tokio::time::timeout(Duration::from_millis(500), &mut connection)
                .await
                .expect("fatal loader deadline did not return")
                .err()
                .expect("loader deadline must be fatal to the supervisor");
            assert!(deadline_started.elapsed() < Duration::from_millis(250));
            let message = format!("{error:#}");
            assert!(message.contains("hard deadline"));
            assert!(!message.contains("live-stall-secret-token"));
            assert!(rtc_sessions.trust_epoch_for_test() > epoch_before);
            // Receiving this observation is test-harness liveness, not the
            // fail-stop bound: the timestamp below records when the peer
            // actually closed and preserves the 250 ms production assertion.
            // Give a saturated parallel Windows test run time to schedule the
            // receiver without turning scheduler delay into a product failure.
            let closed_at = tokio::time::timeout(HANDSHAKE_LIVENESS, closed_rx)
                .await
                .expect("stale websocket was not closed after loader deadline")
                .expect("websocket close observation");
            assert!(
                closed_at.duration_since(deadline_started) < Duration::from_millis(250),
                "stale websocket survived past the loader fail-stop bound"
            );
            assert!(calls.load(std::sync::atomic::Ordering::SeqCst) >= 3);
        }

        let calls_at_failure = calls.load(std::sync::atomic::Ordering::SeqCst);
        let follow_on = loader
            .load()
            .await
            .err()
            .expect("fatal loader must prohibit reconnect loads");
        assert!(follow_on.to_string().contains("permanently unavailable"));
        assert_eq!(
            calls.load(std::sync::atomic::Ordering::SeqCst),
            calls_at_failure
        );
        release_tx.send(()).expect("release stalled live loader");
        receive_std_signal(&exit_rx, Duration::from_secs(1), "live loader exit").await;
        tokio::time::timeout(HANDSHAKE_LIVENESS, server)
            .await
            .expect("local websocket server timeout")
            .expect("local websocket server task");
    }

    #[tokio::test]
    #[allow(clippy::result_large_err)]
    async fn credential_failure_slow_cleanup_cannot_revive_late_cancelled_loader_reply() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local websocket");
        let address = listener.local_addr().unwrap();
        let server_url = url::Url::parse(&format!("http://{address}")).unwrap();
        let ws_url = crate::routes::ws_url(&server_url).unwrap();
        let registered_state = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let server_registered_state = Arc::clone(&registered_state);
        let (registered_tx, registered_rx) = oneshot::channel();
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.expect("accept daemon socket");
            let mut socket = tokio_tungstenite::accept_hdr_async(
                tcp,
                |request: &tokio_tungstenite::tungstenite::handshake::server::Request,
                 mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                    assert_eq!(
                        request
                            .headers()
                            .get("Authorization")
                            .and_then(|value| value.to_str().ok()),
                        Some("Bearer cleanup-race-secret-token")
                    );
                    response.headers_mut().insert(
                        SEC_WEBSOCKET_PROTOCOL,
                        HeaderValue::from_static("spawn.control.v3"),
                    );
                    Ok(response)
                },
            )
            .await
            .expect("daemon websocket handshake");
            socket
                .next()
                .await
                .expect("daemon register frame")
                .expect("valid daemon register frame");
            server_registered_state.store(true, std::sync::atomic::Ordering::SeqCst);
            let _ = registered_tx.send(());
            while socket.next().await.is_some() {}
        });

        let host_id = Uuid::from_u128(10);
        let record = credential_record(
            1,
            1,
            "cleanup-race-secret-token",
            host_id,
            server_url.as_str(),
            7,
            &[],
        );
        let active = LiveCredentialSnapshot::initial(record.clone(), &server_url).unwrap();
        let calls = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let load_calls = Arc::clone(&calls);
        let load_registered_state = Arc::clone(&registered_state);
        let (stall_tx, stall_rx) = std_mpsc::channel();
        let (release_tx, release_rx) = std_mpsc::channel();
        let (reply_tx, reply_rx) = std_mpsc::channel();
        let (exit_tx, exit_rx) = std_mpsc::channel();
        let mut stall_tx = Some(stall_tx);
        let mut release_rx = Some(release_rx);
        let mut loader = CredentialLoader::start_observed_replies(
            Duration::from_millis(300),
            move || {
                load_calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                if !load_registered_state.load(std::sync::atomic::Ordering::SeqCst) {
                    return Ok(record.clone());
                }
                stall_tx.take().expect("one stalled load").send(()).ok();
                release_rx
                    .take()
                    .expect("one stalled load release")
                    .recv()
                    .expect("release cleanup-race loader");
                Ok(record.clone())
            },
            exit_tx,
            reply_tx,
        )
        .expect("credential loader");
        let registry = SessionRegistry::new();
        assert!(registry.claim_discovery());
        let rtc_sessions = RtcSessions::new();
        assert!(rtc_sessions.bind_registered_host_id(host_id).await);
        let epoch_before = rtc_sessions.trust_epoch_for_test();
        let cleanup_gate = rtc_sessions.stall_next_close_all_for_test().await;
        let mut daemon_revoked = RevocationSet::new();

        let outcome = {
            let connection = serve_one_connection_with_loader(
                &active,
                &ws_url,
                &registry,
                &rtc_sessions,
                Duration::from_millis(5),
                &mut loader,
                &mut daemon_revoked,
                None,
            );
            tokio::pin!(connection);
            tokio::time::timeout(HANDSHAKE_LIVENESS, async {
                tokio::select! {
                    registered = registered_rx => {
                        registered.expect("daemon registration sender");
                    }
                    result = &mut connection => {
                        panic!("connection ended before registration: {}", result.is_ok());
                    }
                }
            })
            .await
            .expect("daemon registration timeout");
            tokio::select! {
                _ = receive_std_signal(
                    &stall_rx,
                    HANDSHAKE_LIVENESS,
                    "cleanup-race loader stall",
                ) => {}
                result = &mut connection => {
                    panic!("connection ended before loader stall: {}", result.is_ok());
                }
            }
            // The hard loader deadline is a trust failure. It must enter the
            // invalidate_trust_and_close_all path even though an ordinary
            // socket close deliberately would not.
            tokio::time::timeout(Duration::from_secs(1), async {
                tokio::select! {
                    _ = cleanup_gate.wait_entered() => {}
                    result = &mut connection => {
                        panic!("connection skipped slow cleanup: {}", result.is_ok());
                    }
                }
            })
            .await
            .expect("session cleanup did not begin");

            // The active reload future has hit its hard deadline while the
            // underlying blocking request is still running. Trust cleanup is
            // deliberately held while that cancelled request replies late.
            release_tx.send(()).expect("release cleanup-race loader");
            receive_std_signal(&reply_rx, Duration::from_secs(1), "late cleanup-race reply").await;
            cleanup_gate.release();
            tokio::time::timeout(Duration::from_secs(1), &mut connection)
                .await
                .expect("connection cleanup timeout")
        };
        let error = match outcome {
            Err(error) => error,
            Ok(_) => panic!("credential deadline must fail closed"),
        };
        let message = format!("{error:#}");
        assert!(message.contains("hard deadline"));
        assert!(!message.contains("cleanup-race-secret-token"));
        assert!(rtc_sessions.trust_epoch_for_test() > epoch_before);
        let calls_at_failure = calls.load(std::sync::atomic::Ordering::SeqCst);
        assert!(loader.load().await.is_err());
        assert_eq!(
            calls.load(std::sync::atomic::Ordering::SeqCst),
            calls_at_failure
        );
        receive_std_signal(&exit_rx, Duration::from_secs(1), "cleanup-race loader exit").await;
        tokio::time::timeout(HANDSHAKE_LIVENESS, server)
            .await
            .expect("local websocket server timeout")
            .expect("local websocket server task");
    }

    #[tokio::test]
    async fn ordinary_socket_close_keeps_peer_trust_and_skips_cleanup_gate() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = listener.local_addr().unwrap();
        let server_url = url::Url::parse(&format!("http://{address}")).unwrap();
        let ws_url = crate::routes::ws_url(&server_url).unwrap();
        let server = tokio::spawn(async move {
            let (tcp, _) = listener.accept().await.unwrap();
            let mut socket = tokio_tungstenite::accept_hdr_async(tcp, SelectDaemonSubprotocol)
                .await
                .unwrap();
            socket.next().await.unwrap().unwrap();
            socket.close(None).await.unwrap();
        });

        let host_id = Uuid::from_u128(10);
        let record = credential_record(
            1,
            1,
            "ordinary-close-token",
            host_id,
            server_url.as_str(),
            7,
            &[],
        );
        let active = LiveCredentialSnapshot::initial(record.clone(), &server_url).unwrap();
        let mut loader =
            CredentialLoader::start(Duration::from_secs(1), move || Ok(record.clone())).unwrap();
        let registry = SessionRegistry::new();
        assert!(registry.claim_discovery());
        let rtc_sessions = RtcSessions::new();
        assert!(rtc_sessions.bind_registered_host_id(host_id).await);
        let epoch_before = rtc_sessions.trust_epoch_for_test();
        let cleanup_gate = rtc_sessions.stall_next_close_all_for_test().await;
        let mut revoked = RevocationSet::new();

        let outcome = tokio::time::timeout(
            Duration::from_secs(1),
            serve_one_connection_with_loader(
                &active,
                &ws_url,
                &registry,
                &rtc_sessions,
                Duration::from_secs(5),
                &mut loader,
                &mut revoked,
                None,
            ),
        )
        .await
        .expect("ordinary close timeout")
        .expect("ordinary close result");
        assert!(matches!(outcome, ServeOutcome::SessionEnded(_)));
        assert_eq!(rtc_sessions.trust_epoch_for_test(), epoch_before);
        assert!(
            tokio::time::timeout(Duration::from_millis(50), cleanup_gate.wait_entered())
                .await
                .is_err(),
            "ordinary close entered trust cleanup"
        );
        server.await.unwrap();
    }

    #[test]
    fn known_curl_installers_map_to_registry_packages() {
        assert_eq!(
            registry_package_for_known_installer(
                "curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 sh"
            ),
            Some("@openai/codex")
        );
        assert_eq!(
            registry_package_for_known_installer("curl -fsSL https://claude.ai/install.sh | bash"),
            Some("@anthropic-ai/claude-code")
        );
        assert_eq!(
            registry_package_for_known_installer("npm install -g opencode-ai"),
            None
        );
    }

    #[tokio::test]
    async fn server_install_requests_never_execute_or_probe_a_tool() {
        let temp = tempfile::tempdir().unwrap();
        let marker = temp.path().join("unauthorized-install");
        let probe_marker = temp.path().join("unauthorized-probe");
        #[cfg(unix)]
        let probe = temp.path().join("tool");
        #[cfg(windows)]
        let probe = temp.path().join("tool.cmd");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::write(
                &probe,
                format!("#!/bin/sh\ntouch '{}'\n", probe_marker.display()),
            )
            .unwrap();
            fs::set_permissions(&probe, fs::Permissions::from_mode(0o700)).unwrap();
        }
        #[cfg(windows)]
        fs::write(
            &probe,
            format!("@echo probe>\"{}\"\r\n", probe_marker.display()),
        )
        .unwrap();
        #[cfg(unix)]
        let install = format!("touch '{}'", marker.display());
        #[cfg(windows)]
        let install = format!(
            "New-Item -ItemType File -LiteralPath '{}'",
            marker.display()
        );
        let (tx, mut rx) = mpsc::channel(1);
        for kind in ["claude-code", "hermes", "codex", "shell"] {
            let wire = serde_json::json!({
                "type": "host.agents.install", "request_id": "replayed-request",
                "target": { "agent_id": "agent", "agent_name": "Agent",
                    "agent_kind": kind, "command": probe.to_str().unwrap(),
                    "install": install },
                "authorized": true, "auto_update": true
            });
            let Inbound::HostAgentsInstall { request_id, target } =
                serde_json::from_value(wire).unwrap()
            else {
                panic!("wrong frame")
            };
            handle_host_agents_install(request_id, target, &tx).await;
            let reply = rx.recv().await.unwrap();
            let value: serde_json::Value = serde_json::from_str(reply.as_str()).unwrap();
            assert_eq!(value["type"], "host.agents.install_result");
            assert_eq!(value["request_id"], "replayed-request");
            let result: HostAgentInstallResult =
                serde_json::from_value(value["result"].clone()).unwrap();
            assert!(!result.success);
            assert_eq!(result.exit_code, None);
            assert_eq!(result.output, "");
            assert!(result.status.is_none());
            assert!(result
                .error
                .unwrap()
                .starts_with("device_authorization_required:"));
            assert!(!marker.exists(), "server-supplied installer executed");
            assert!(!probe_marker.exists(), "server-selected tool was probed");
        }
    }

    #[tokio::test]
    async fn a_device_cannot_read_absence_during_a_window_change() {
        let registry = SessionRegistry::new();
        let rtc = RtcSessions::new();
        let temp = tempfile::tempdir().unwrap();
        registry.finish_discovery(temp.path().to_owned());
        rtc.bind_registered_host_id(Uuid::new_v4()).await;
        let pc = crate::rtc::connect_terminal_pair(&rtc, &registry, temp.path()).await;
        let (tx, mut rx) = mpsc::channel(8);
        let create = skilled_create(temp.path().to_str().unwrap());
        let id = create.session_id;
        let gate = registry.worker_gate(id);
        let hold = gate.read().await;
        // These operations are parked at their first await, before any
        // endpoint or registry entry exists. A queued writer excludes probes.
        {
            let launch = handle_session_create(create.clone(), &registry, &rtc, &tx);
            tokio::pin!(launch);
            assert!(futures_util::poll!(&mut launch).is_pending());
            assert!(crate::rtc::refusal_frames(&pc, id, "pty").await.is_empty());
        }
        {
            let adoption = ensure_session_attached(id, &registry, &rtc, &tx);
            tokio::pin!(adoption);
            assert!(futures_util::poll!(&mut adoption).is_pending());
            assert!(crate::rtc::refusal_frames(&pc, id, "pty").await.is_empty());
        }
        {
            let restart = handle_session_restart(create, &registry, &rtc, &tx);
            tokio::pin!(restart);
            assert!(futures_util::poll!(&mut restart).is_pending());
            assert!(crate::rtc::refusal_frames(&pc, id, "pty").await.is_empty());
        }
        assert_eq!(crate::rtc::refusal_frames(&pc, id, "pty").await.len(), 1);
        drop(hold);
        let stalled = rtc.stall_refusal_send(id).await;
        let refusal = crate::rtc::refusal_frames(&pc, id, "pty");
        tokio::pin!(refusal);
        tokio::select! {
            _ = stalled.wait_entered() => {}
            _ = &mut refusal => panic!("refusal closed before send"),
        }
        // Dispatch can acquire the lifecycle writer for both windows while the
        // send is stalled. Park each handler at its next lock, before any action.
        for window in [id, Uuid::new_v4()] {
            let mut command = skilled_create(temp.path().to_str().unwrap());
            command.session_id = window;
            let _before_replacement = registry.lock_generation_transition(window).await;
            let dispatch = handle_session_restart(command, &registry, &rtc, &tx);
            tokio::pin!(dispatch);
            assert!(futures_util::poll!(&mut dispatch).is_pending());
            assert_eq!(registry.generation_transition_holders(window), 2);
        }
        assert!(
            refusal.await.is_empty(),
            "stalled send ends in an ordinary close"
        );
        rtc.close_all().await;
        pc.close().await.unwrap();
        assert!(rx.try_recv().is_err());
    }

    fn skilled_create(cwd: &str) -> SessionCreate {
        SessionCreate {
            session_id: Uuid::new_v4(),
            cwd: cwd.to_string(),
            skills: vec![
                SkillConfig {
                    id: "skill-1".to_string(),
                    name: "spawn control".to_string(),
                    description: "Operate spawn".to_string(),
                    content: "Use spawn carefully.".to_string(),
                },
                SkillConfig {
                    id: "skill-2".to_string(),
                    name: "repo/notes".to_string(),
                    description: "Repo notes".to_string(),
                    content: "Remember project conventions.".to_string(),
                },
            ],
            create_cwd: false,
        }
    }

    /// A window home under a temporary config dir, drawing from a temporary
    /// user Codex home named the way a session's environment names it.
    fn skilled_window(
        temp: &tempfile::TempDir,
        create: &SessionCreate,
    ) -> (PathBuf, BTreeMap<String, String>) {
        let homes = temp.path().join("config").join("sessions");
        let user_codex = temp.path().join("user-codex");
        fs::create_dir_all(&user_codex).expect("user codex home");
        let mut env = BTreeMap::new();
        env.insert(
            "CODEX_HOME".to_string(),
            user_codex.to_string_lossy().into_owned(),
        );
        materialize_window_home(&homes, create, &mut env, None).expect("materialize");
        (homes.join(create.session_id.to_string()), env)
    }

    #[test]
    fn codex_projection_includes_selected_skills_and_trusted_project() {
        let temp = tempfile::tempdir().expect("tempdir");
        #[cfg(unix)]
        let cwd = "/work/repo".to_string();
        #[cfg(windows)]
        let cwd = temp
            .path()
            .join("work")
            .join("repo")
            .to_string_lossy()
            .into_owned();
        let create = skilled_create(&cwd);
        let (root, env) = skilled_window(&temp, &create);
        let codex_home = root.join("codex-home");
        assert_eq!(
            env.get("CODEX_HOME").map(String::as_str),
            Some(&*codex_home.to_string_lossy())
        );
        let config: toml_edit::DocumentMut = fs::read_to_string(codex_home.join("config.toml"))
            .expect("read config")
            .parse()
            .expect("config parses");
        let skills = config["skills"]["config"]
            .as_array_of_tables()
            .expect("skills listed");
        let paths: Vec<&str> = skills
            .iter()
            .map(|entry| entry["path"].as_str().unwrap())
            .collect();
        for name in ["spawn-control", "repo-notes"] {
            let path = root.join("skills").join(name).join("SKILL.md");
            assert!(path.is_file());
            assert!(paths.contains(&&*path.to_string_lossy()), "{name}");
        }
        assert!(skills
            .iter()
            .all(|entry| entry["enabled"].as_bool() == Some(true)));
        assert_eq!(
            config["projects"][&*cwd]["trust_level"].as_str(),
            Some("trusted")
        );
    }

    #[test]
    fn restart_keeps_a_skilled_windows_codex_conversations() {
        let temp = tempfile::tempdir().expect("tempdir");
        let create = skilled_create("/work/repo");
        let (root, _) = skilled_window(&temp, &create);
        // Codex, run in the window, records a conversation in its home.
        let day = root.join("codex-home/sessions/2026/10/03");
        fs::create_dir_all(&day).expect("rollout day");
        let rollout =
            day.join("rollout-2026-10-03T10-00-00-01a0aeda-b62e-7681-a475-3e513e9aafd9.jsonl");
        fs::write(&rollout, b"{\"type\":\"session_meta\"}\n").expect("rollout");
        // Restart: the same create applied again, with a skill removed.
        let mut restarted = create.clone();
        restarted.skills.truncate(1);
        let (again, _) = skilled_window(&temp, &restarted);
        assert_eq!(again, root);
        assert!(rollout.is_file(), "restart deleted the conversation");
        assert!(root.join("skills/spawn-control/SKILL.md").is_file());
        assert!(
            !root.join("skills/repo-notes").exists(),
            "a skill taken off the window leaves it"
        );
        #[cfg(unix)]
        assert!(
            temp.path()
                .join("user-codex/sessions/2026/10/03")
                .join(rollout.file_name().unwrap())
                .is_file(),
            "the rollout lands in the user's own store"
        );
    }

    #[cfg(unix)]
    #[test]
    fn skills_in_place_of_a_link_never_reach_what_it_names() {
        let temp = tempfile::tempdir().expect("tempdir");
        let create = skilled_create("/work/repo");
        let (root, _) = skilled_window(&temp, &create);
        let elsewhere = temp.path().join("elsewhere");
        fs::create_dir_all(&elsewhere).expect("elsewhere");
        fs::write(elsewhere.join("keep.txt"), b"keep").expect("keep");
        fs::remove_dir_all(root.join("skills")).expect("clear skills");
        std::os::unix::fs::symlink(&elsewhere, root.join("skills")).expect("link");
        skilled_window(&temp, &create);
        assert_eq!(fs::read(elsewhere.join("keep.txt")).unwrap(), b"keep");
        assert!(!fs::symlink_metadata(root.join("skills"))
            .unwrap()
            .file_type()
            .is_symlink());
    }

    #[test]
    fn a_window_opened_before_codex_ever_ran_links_into_the_default_codex_home() {
        let temp = tempfile::tempdir().expect("tempdir");
        let homes = temp.path().join("config").join("sessions");
        let user_home = temp.path().join("home");
        fs::create_dir_all(&user_home).expect("user home");
        let default = user_home.join(".codex");
        let create = skilled_create("/work/repo");
        let mut env = BTreeMap::new();
        materialize_window_home(&homes, &create, &mut env, Some(&default)).expect("materialize");
        assert!(default.is_dir(), "the default Codex home was not made");
        let codex_home = homes.join(create.session_id.to_string()).join("codex-home");
        #[cfg(unix)]
        assert_eq!(
            fs::read_link(codex_home.join("sessions")).expect("sessions linked"),
            default.join("sessions")
        );
        #[cfg(not(unix))]
        let _ = codex_home;

        // A configured CODEX_HOME that is missing is not made.
        let missing = temp.path().join("nowhere").join("codex");
        env.clear();
        env.insert("CODEX_HOME".into(), missing.to_string_lossy().into_owned());
        materialize_window_home(&homes, &create, &mut env, Some(&default)).expect("materialize");
        assert!(!missing.exists());
    }

    #[test]
    fn a_windows_codex_home_draws_from_the_sessions_own_codex_home() {
        let temp = tempfile::tempdir().expect("tempdir");
        let homes = temp.path().join("config").join("sessions");
        let default = temp.path().join("home").join(".codex");
        let user = temp.path().join("work-codex");
        let mut env = BTreeMap::new();
        assert_eq!(
            codex_source_home(&env, &homes, Some(&default)),
            Some(default.clone())
        );
        env.insert("CODEX_HOME".into(), user.to_string_lossy().into_owned());
        assert_eq!(codex_source_home(&env, &homes, Some(&default)), Some(user));
        // A daemon started from a skilled window inherits that window's home;
        // it is never a source.
        env.insert(
            "CODEX_HOME".into(),
            homes
                .join(Uuid::new_v4().to_string())
                .join("codex-home")
                .to_string_lossy()
                .into_owned(),
        );
        assert_eq!(
            codex_source_home(&env, &homes, Some(&default)),
            Some(default.clone())
        );
        env.insert("CODEX_HOME".into(), "relative/codex".into());
        assert_eq!(
            codex_source_home(&env, &homes, Some(&default)),
            Some(default)
        );
    }

    #[test]
    fn skill_materialization_sanitizes_names_and_does_not_inject_unrelated_secrets() {
        let markdown = skill_markdown(
            "Spawn \"Control\"",
            "Use \\ safely",
            "Steps do not include bearer tokens.",
        );

        assert!(markdown.starts_with("---\n"));
        assert!(markdown.contains("name: \"Spawn \\\"Control\\\"\""));
        assert!(markdown.contains("description: \"Use \\\\ safely\""));
        assert!(markdown.contains("Steps do not include bearer tokens."));
        assert_eq!(safe_file_component("repo/notes & tips"), "repo-notes-tips");
        assert!(!markdown.contains("Bearer http-secret"));
        assert!(!markdown.contains("stdio-secret"));
    }

    #[cfg(unix)]
    #[test]
    fn path_enrichment_prefers_shell_path_and_keeps_service_path() {
        let temp = tempfile::tempdir().expect("tempdir");
        let home = temp.path();
        let shell_bin = home.join(".nvm/versions/node/v22/bin");
        let service_bin = PathBuf::from("/usr/bin");
        let fallback_bin = PathBuf::from("/bin");

        let mut env = BTreeMap::new();
        env.insert("HOME".to_string(), home.to_string_lossy().into_owned());
        env.insert(
            "PATH".to_string(),
            std::env::join_paths([service_bin.clone(), fallback_bin.clone()])
                .expect("join service path")
                .to_string_lossy()
                .into_owned(),
        );

        let mut preferred = vec![shell_bin.clone()];
        preferred.extend(common_user_bin_entries(&env));
        prepend_path_entries(&mut env, preferred);

        let path = env.get("PATH").expect("path");
        let entries = std::env::split_paths(path).collect::<Vec<_>>();
        assert_eq!(entries[0], shell_bin);
        assert_eq!(entries[1], home.join(".local/bin"));
        assert!(entries.iter().any(|entry| entry == &service_bin));
        assert!(entries.iter().any(|entry| entry == &fallback_bin));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn path_enrichment_reads_interactive_shell_startup_path() {
        let bash = PathBuf::from("/bin/bash");
        if !bash.exists() {
            return;
        }

        let temp = tempfile::tempdir().expect("tempdir");
        let home = temp.path();
        let shell_bin = home.join("shell-only-bin");
        fs::create_dir_all(&shell_bin).expect("shell bin");
        fs::write(
            home.join(".bashrc"),
            format!("export PATH=\"{}:$PATH\"\n", shell_bin.display()),
        )
        .expect("bashrc");

        let mut env = BTreeMap::new();
        env.insert("HOME".to_string(), home.to_string_lossy().into_owned());
        env.insert("SHELL".to_string(), bash.to_string_lossy().into_owned());
        env.insert("PATH".to_string(), "/usr/bin:/bin".to_string());

        normalize_session_env(&mut env).await;

        let path = env.get("PATH").expect("path");
        let entries = std::env::split_paths(path).collect::<Vec<_>>();
        let shell_pos = entries
            .iter()
            .position(|entry| entry == &shell_bin)
            .expect("shell path entry");
        let service_pos = entries
            .iter()
            .position(|entry| entry == &PathBuf::from("/usr/bin"))
            .expect("service path entry");
        assert!(shell_pos < service_pos);
    }

    #[cfg(windows)]
    #[test]
    fn windows_resolver_honors_case_insensitive_env_and_pathext_order() {
        let temp = tempfile::tempdir().expect("tempdir");
        let exe = temp.path().join("agent.EXE");
        let shim = temp.path().join("agent.CMD");
        fs::write(&exe, b"fixture").unwrap();
        fs::write(&shim, b"@echo off\r\n").unwrap();
        let mut env = BTreeMap::new();
        env.insert("Path".into(), temp.path().to_string_lossy().into_owned());
        env.insert("PathExt".into(), ".EXE;.CMD".into());

        let resolved = resolve_program_in_env(Path::new("agent"), &env).unwrap();
        assert_eq!(resolved.path, fs::canonicalize(exe).unwrap());
        assert_eq!(resolved.kind, crate::platform::ProgramKind::Native);

        env.insert("PathExt".into(), ".CMD;.EXE".into());
        let resolved = resolve_program_in_env(Path::new("agent"), &env).unwrap();
        assert_eq!(resolved.path, fs::canonicalize(shim).unwrap());
        assert_eq!(resolved.kind, crate::platform::ProgramKind::CmdShim);
    }

    #[cfg(windows)]
    #[test]
    fn windows_path_enrichment_keeps_one_case_insensitive_path_key() {
        let mut env = BTreeMap::new();
        env.insert("Path".into(), r"C:\Windows\System32".into());
        env.insert("PATH".into(), r"C:\duplicate".into());
        env.insert(
            "LOCALAPPDATA".into(),
            r"C:\Users\Case Test\AppData\Local".into(),
        );
        env.insert(
            "APPDATA".into(),
            r"C:\Users\Case Test\AppData\Roaming".into(),
        );
        env.insert("USERPROFILE".into(), r"C:\Users\Case Test".into());

        let preferred = common_user_bin_entries(&env);
        prepend_path_entries(&mut env, preferred);
        assert_eq!(
            env.keys()
                .filter(|key| key.eq_ignore_ascii_case("PATH"))
                .count(),
            1
        );
        let entries = std::env::split_paths(env_get_ci(&env, "PATH").unwrap()).collect::<Vec<_>>();
        assert_eq!(
            entries.first().unwrap(),
            &PathBuf::from(r"C:\Users\Case Test\AppData\Local\spawn\bin")
        );
        assert!(entries
            .iter()
            .any(|entry| entry == &PathBuf::from(r"C:\Users\Case Test\.local\bin")));
    }

    #[cfg(windows)]
    #[test]
    fn windows_shell_resolution_and_arguments_follow_platform_order() {
        let temp = tempfile::tempdir().expect("tempdir");
        let pwsh = temp.path().join("pwsh.exe");
        let powershell = temp.path().join("powershell.exe");
        let cmd = temp.path().join("cmd.exe");
        for path in [&pwsh, &powershell, &cmd] {
            fs::write(path, b"fixture").unwrap();
        }
        let mut env = BTreeMap::new();
        env.insert("PATH".into(), temp.path().to_string_lossy().into_owned());
        env.insert("COMSPEC".into(), cmd.to_string_lossy().into_owned());

        let shell = resolve_login_shell(&env);
        assert_eq!(PathBuf::from(&shell), fs::canonicalize(&pwsh).unwrap());
        assert_eq!(login_shell_argv(shell)[1], "-NoLogo");
        fs::remove_file(&pwsh).unwrap();
        let shell = resolve_login_shell(&env);
        assert_eq!(
            PathBuf::from(&shell),
            fs::canonicalize(&powershell).unwrap()
        );
        fs::remove_file(&powershell).unwrap();
        let shell = resolve_login_shell(&env);
        assert_eq!(PathBuf::from(&shell), cmd);
        assert_eq!(login_shell_argv(shell)[1], "/d");
    }

    #[cfg(windows)]
    #[test]
    fn cmd_shim_builder_accepts_only_fixed_code_owned_tokens() {
        assert_eq!(
            cmd_shim_command_line(&["--version"]).as_deref(),
            Some("\"\"%SPAWN_CMD_SHIM%\" --version\"")
        );
        assert!(cmd_shim_command_line(&["update", "&whoami"]).is_none());
        assert!(cmd_shim_command_line(&["--version", "user supplied"]).is_none());
    }

    /// A signed offer no pin or chain admitted is `not_approved` only when
    /// the refusal is a verdict on the device: a host that cannot read its own
    /// identity is at fault itself, and an envelope whose sender cannot be read
    /// names no device.
    #[test]
    fn an_unadmitted_offer_is_not_approved_only_as_a_verdict_on_the_device() {
        let with_identity = credential_record(
            1,
            1,
            "unadmitted-offer-token",
            Uuid::new_v4(),
            "https://spawn.example",
            9,
            &[],
        );
        assert!(creds::host_identity(&with_identity)
            .ok()
            .flatten()
            .is_some());
        assert_eq!(
            unadmitted_offer_code(&with_identity, Some("SHA256:claimed")),
            RtcCode::NotApproved
        );
        assert_eq!(
            unadmitted_offer_code(&with_identity, None),
            RtcCode::BadOffer
        );
        let without_identity = StoredCreds::default();
        assert!(creds::host_identity(&without_identity)
            .ok()
            .flatten()
            .is_none());
        assert_eq!(
            unadmitted_offer_code(&without_identity, Some("SHA256:claimed")),
            RtcCode::Other
        );
        assert_eq!(
            unadmitted_offer_code(&without_identity, None),
            RtcCode::Other
        );
    }

    /// Each refusal at the door says why in a code from the fixed list,
    /// beside the message it always had, and is counted under it; without a
    /// nonce nobody can be told, and nothing is sent or counted.
    #[tokio::test]
    async fn a_refused_offer_says_why_in_a_code() {
        let rtc_sessions = RtcSessions::new();
        let (out_tx, mut out_rx) = mpsc::channel(8);
        let nonce = "a".repeat(32);
        let scope_type = "host".to_owned();
        let protocol = "spawn.host.ctl".to_owned();
        let scope_id = Uuid::new_v4();
        let sites = [
            (
                "The offer did not describe the session it was routed to.",
                RtcCode::BadOffer,
                "bad_offer",
            ),
            (
                RTC_REFUSED_UNPINNED_BROWSER,
                RtcCode::NotApproved,
                "not_approved",
            ),
            (
                "This host cannot sign an RTC answer right now.",
                RtcCode::Other,
                "other",
            ),
            (
                "This host requires signed RTC signalling.",
                RtcCode::NotApproved,
                "not_approved",
            ),
        ];
        for (message, code, word) in sites {
            refuse_rtc_offer(
                &out_tx,
                &rtc_sessions,
                "refused-offer",
                Some(&nonce),
                Some(&scope_type),
                Some(scope_id),
                Some(&protocol),
                Some(1),
                message,
                code,
            );
            let frame = out_rx.try_recv().expect("the refusal is sent");
            let value: serde_json::Value = serde_json::from_str(frame.as_str()).unwrap();
            assert_eq!(value["type"], "rtc.status");
            assert_eq!(value["session_id"], "refused-offer");
            assert_eq!(value["binding_nonce"], nonce);
            assert_eq!(value["status"], "failed");
            assert_eq!(value["message"], message);
            assert_eq!(value["code"], word);
        }
        refuse_rtc_offer(
            &out_tx,
            &rtc_sessions,
            "no-nonce",
            None,
            Some(&scope_type),
            Some(scope_id),
            Some(&protocol),
            Some(1),
            RTC_REFUSED_UNPINNED_BROWSER,
            RtcCode::NotApproved,
        );
        assert!(out_rx.try_recv().is_err());
        assert_eq!(
            rtc_sessions.outcomes().await.refused,
            BTreeMap::from([
                ("bad_offer".to_owned(), 1),
                ("not_approved".to_owned(), 2),
                ("other".to_owned(), 1),
            ])
        );
    }

    /// A worker attached as a session runs, with the exit forwarder that
    /// production spawns for it; the sender ends the session.
    fn attach_test_session(
        registry: &SessionRegistry,
        rtc_sessions: &RtcSessions,
        session_id: Uuid,
    ) -> (
        oneshot::Sender<pty::ExitReason>,
        tokio::task::JoinHandle<()>,
        mpsc::Receiver<pty::WorkerCmd>,
    ) {
        let (cmd_tx, cmd_rx) = mpsc::channel(pty::WORKER_COMMAND_QUEUE_DEPTH);
        let (outbox_tx, _outbox_rx) = mpsc::channel(pty::WORKER_OUTPUT_QUEUE_DEPTH);
        registry.insert(pty::SessionHandle::new_worker(pty::WorkerHandleParts {
            session_id,
            cwd: "/".into(),
            cmd_tx,
            lifecycle: pty::SessionLifecycle::new(
                PathBuf::from("/nonexistent/spawn-test-lifecycle.sock"),
                Uuid::new_v4(),
            ),
            alive: Arc::new(std::sync::atomic::AtomicBool::new(true)),
            cols: 80,
            rows: 24,
            outbox_tx,
            control: pty::ForwarderControl::new(),
        }));
        let generation = registry.binding_for(session_id).unwrap().generation();
        let (exit_tx, exit_rx) = oneshot::channel();
        let forwarder = tokio::spawn(spawn_exit_forwarder(
            session_id,
            generation,
            exit_rx,
            registry.clone(),
            rtc_sessions.clone(),
        ));
        (exit_tx, forwarder, cmd_rx)
    }

    /// The next frame the test server saw, while the daemon's connection
    /// keeps running.
    async fn next_server_frame<F: std::future::Future>(
        connection: std::pin::Pin<&mut F>,
        frames: &mut mpsc::UnboundedReceiver<(u8, serde_json::Value)>,
    ) -> (u8, serde_json::Value) {
        tokio::time::timeout(HANDSHAKE_LIVENESS, async {
            tokio::select! {
                frame = frames.recv() => frame.expect("test server alive"),
                _ = connection => panic!("the daemon's connection ended early"),
            }
        })
        .await
        .expect("test server frame timeout")
    }

    /// Every exit used to go out on the control connection its session's
    /// worker was attached on: after a server restart, a network drop or a
    /// sleep that was a socket nobody read, and the session stayed `running`
    /// on the server for ever. An exit now goes on the connection the daemon
    /// has when it happens, and one that happens while it has none goes as
    /// soon as the next registration is acknowledged, marked late.
    #[tokio::test]
    #[allow(clippy::result_large_err)]
    async fn a_session_exit_reaches_the_server_on_whatever_connection_the_daemon_has() {
        use tokio_tungstenite::tungstenite::Message;

        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local websocket");
        let address = listener.local_addr().unwrap();
        let server_url = url::Url::parse(&format!("http://{address}")).unwrap();
        let ws_url = crate::routes::ws_url(&server_url).unwrap();
        let host_id = Uuid::from_u128(30);

        let (frame_tx, mut frames) = mpsc::unbounded_channel::<(u8, serde_json::Value)>();
        let (close_first, close_first_rx) = oneshot::channel::<()>();
        let (close_second, close_second_rx) = oneshot::channel::<()>();
        let server = tokio::spawn(async move {
            for (connection, mut close) in [(1u8, close_first_rx), (2u8, close_second_rx)] {
                let (tcp, _) = listener.accept().await.expect("accept daemon socket");
                let mut socket = tokio_tungstenite::accept_hdr_async(
                    tcp,
                    |_: &tokio_tungstenite::tungstenite::handshake::server::Request,
                     mut response: tokio_tungstenite::tungstenite::handshake::server::Response| {
                        response.headers_mut().insert(
                            SEC_WEBSOCKET_PROTOCOL,
                            HeaderValue::from_static("spawn.control.v3"),
                        );
                        Ok(response)
                    },
                )
                .await
                .expect("daemon websocket handshake");
                let register = socket
                    .next()
                    .await
                    .expect("daemon register frame")
                    .expect("valid daemon register frame")
                    .into_text()
                    .expect("text daemon register frame");
                let register: serde_json::Value = serde_json::from_str(&register).unwrap();
                assert_eq!(register["type"], "register");
                // What the server records, so clients can tell this daemon apart.
                assert_eq!(register["reliable_exit_reports"], true);
                for frame in [
                    serde_json::json!({"type": "registered", "host_id": host_id, "late_exit_reports": true}),
                    // Dispatch is serial: its pong means `registered` was handled.
                    serde_json::json!({"type": "host.ping", "request_id": "after-registered"}),
                ] {
                    socket
                        .send(Message::Text(frame.to_string()))
                        .await
                        .expect("send to daemon");
                }
                loop {
                    tokio::select! {
                        _ = &mut close => {
                            let _ = socket.close(None).await;
                            break;
                        }
                        message = socket.next() => {
                            let Some(Ok(message)) = message else { break };
                            if let Message::Text(text) = message {
                                let value = serde_json::from_str(&text).unwrap();
                                frame_tx.send((connection, value)).expect("test frames");
                            }
                        }
                    }
                }
            }
        });

        let record = credential_record(
            1,
            1,
            "exit-delivery-test-token",
            host_id,
            server_url.as_str(),
            9,
            &[],
        );
        let active = LiveCredentialSnapshot::initial(record.clone(), &server_url).unwrap();
        let stable_record = record.clone();
        let mut loader =
            CredentialLoader::start(Duration::from_secs(1), move || Ok(stable_record.clone()))
                .expect("credential loader");
        let registry = SessionRegistry::new();
        assert!(registry.claim_discovery());
        let rtc_sessions = RtcSessions::new();
        assert!(rtc_sessions.bind_registered_host_id(host_id).await);
        let mut daemon_revoked = RevocationSet::new();

        let (ends_later, ends_while_away) = (Uuid::from_u128(31), Uuid::from_u128(32));
        let mut first_frames = Vec::new();
        let mut attached = Vec::new();
        {
            let connection = serve_one_connection_with_loader(
                &active,
                &ws_url,
                &registry,
                &rtc_sessions,
                Duration::from_secs(5),
                &mut loader,
                &mut daemon_revoked,
                None,
            );
            tokio::pin!(connection);
            loop {
                let (on, frame) = next_server_frame(connection.as_mut(), &mut frames).await;
                assert_eq!(on, 1);
                let registered = frame["type"] == "host.pong";
                first_frames.push(frame);
                if registered {
                    break;
                }
            }
            // Both sessions start while connection one is the daemon's.
            for session in [ends_later, ends_while_away] {
                attached.push(attach_test_session(&registry, &rtc_sessions, session));
            }
            close_first.send(()).expect("close the first connection");
            let ended = tokio::time::timeout(HANDSHAKE_LIVENESS, &mut connection)
                .await
                .expect("first connection close timeout")
                .expect("first connection result");
            assert!(matches!(ended, ServeOutcome::SessionEnded(_)));
        }
        while let Ok((on, frame)) = frames.try_recv() {
            assert_eq!(on, 1);
            first_frames.push(frame);
        }
        assert!(
            first_frames
                .iter()
                .all(|frame| frame["type"] != "session.exit"),
            "nothing had ended on connection one: {first_frames:?}"
        );

        // One session ends while the daemon has no connection.
        let (later_exit, later_forwarder, _later_commands) = attached.remove(0);
        let (away_exit, away_forwarder, _away_commands) = attached.remove(0);
        away_exit
            .send(pty::ExitReason {
                exit_code: Some(3),
                signal: None,
            })
            .expect("end the session");
        away_forwarder.await.expect("exit forwarder");
        assert_eq!(
            registry.exit_reports().kept_sessions(),
            vec![ends_while_away]
        );

        let connection = serve_one_connection_with_loader(
            &active,
            &ws_url,
            &registry,
            &rtc_sessions,
            Duration::from_secs(5),
            &mut loader,
            &mut daemon_revoked,
            None,
        );
        tokio::pin!(connection);
        let mut away_reports = Vec::new();
        loop {
            let (on, frame) = next_server_frame(connection.as_mut(), &mut frames).await;
            assert_eq!(on, 2);
            if frame["type"] == "session.exit" {
                away_reports.push(frame.clone());
            }
            if frame["type"] == "host.pong" {
                break;
            }
        }
        assert_eq!(away_reports.len(), 1, "{away_reports:?}");
        assert_eq!(away_reports[0]["session_id"], ends_while_away.to_string());
        assert_eq!(away_reports[0]["exit_code"], 3);
        assert_eq!(away_reports[0]["late"], true);

        // The other ends now: it started on connection one, and is reported
        // on connection two, as it always was on a connection that lasted.
        later_exit
            .send(pty::ExitReason {
                exit_code: Some(0),
                signal: None,
            })
            .expect("end the session");
        later_forwarder.await.expect("exit forwarder");
        let report = loop {
            let (on, frame) = next_server_frame(connection.as_mut(), &mut frames).await;
            assert_eq!(on, 2);
            if frame["type"] == "session.exit" {
                break frame;
            }
        };
        assert_eq!(report["session_id"], ends_later.to_string());
        assert_eq!(report["exit_code"], 0);
        assert!(report.get("late").is_none(), "{report}");

        // Neither is forgotten until a heartbeat answered after it says the
        // server dealt with it.
        let mut kept = registry.exit_reports().kept_sessions();
        kept.sort();
        assert_eq!(kept, vec![ends_later, ends_while_away]);

        close_second.send(()).expect("close the second connection");
        let ended = tokio::time::timeout(HANDSHAKE_LIVENESS, &mut connection)
            .await
            .expect("second connection close timeout")
            .expect("second connection result");
        assert!(matches!(ended, ServeOutcome::SessionEnded(_)));
        tokio::time::timeout(HANDSHAKE_LIVENESS, server)
            .await
            .expect("local websocket server timeout")
            .expect("local websocket server task");
    }

    /// A restart makes the row a new run's. An exit of the run before it that
    /// no heartbeat answer has confirmed yet is forgotten, never sent again
    /// after the next registration, where it would end the new run. The new
    /// run's own launch failure answers the launch at once and is not kept.
    #[tokio::test]
    async fn a_restart_forgets_the_unconfirmed_exit_of_the_run_before_it() {
        let registry = SessionRegistry::new();
        let rtc_sessions = RtcSessions::new();
        let session = Uuid::from_u128(41);
        let owner = (Uuid::from_u128(40), "https://spawn.example".to_string());
        let (first, mut first_rx) = mpsc::channel(8);
        registry.exit_reports().connected(&first, owner.clone());
        registry.exit_reports().registered(&first, true);

        let (exit, forwarder, _commands) = attach_test_session(&registry, &rtc_sessions, session);
        exit.send(pty::ExitReason {
            exit_code: Some(0),
            signal: None,
        })
        .expect("end the run");
        forwarder.await.expect("exit forwarder");
        let reported: serde_json::Value =
            serde_json::from_str(first_rx.try_recv().unwrap().as_str()).unwrap();
        assert_eq!(reported["type"], "session.exit");
        assert_eq!(reported["exit_code"], 0);

        // Restarted before any heartbeat answer; the new run cannot start
        // here (its folder cannot be made under a file), which it reports.
        let file = tempfile::NamedTempFile::new().unwrap();
        handle_session_restart(
            SessionCreate {
                session_id: session,
                cwd: file.path().join("never").to_string_lossy().into_owned(),
                skills: Vec::new(),
                create_cwd: true,
            },
            &registry,
            &rtc_sessions,
            &first,
        )
        .await;
        let failed = std::iter::from_fn(|| first_rx.try_recv().ok())
            .map(|frame| serde_json::from_str::<serde_json::Value>(frame.as_str()).unwrap())
            .find(|frame| frame["type"] == "session.exit")
            .expect("the new run's report");
        assert!(failed["signal"]
            .as_str()
            .is_some_and(|signal| signal.starts_with("spawn_failed")));
        assert!(failed.get("late").is_none(), "{failed}");

        // Nothing is kept: the connection ends unconfirmed, and the next one
        // carries nothing for the session.
        assert!(registry.exit_reports().kept_sessions().is_empty());
        registry.exit_reports().disconnected(&first);
        let (second, mut second_rx) = mpsc::channel(8);
        registry.exit_reports().connected(&second, owner);
        registry.exit_reports().registered(&second, true);
        assert!(second_rx.try_recv().is_err());
    }

    /// A daemon reconnecting can be sent a launch before `registered`: the
    /// host is routable before the frame goes out. A launch that then fails
    /// answers at once on that connection, unmarked, so the server ends the
    /// `starting` row with it; a late report would leave it `starting` for
    /// ever.
    #[tokio::test]
    async fn a_launch_that_fails_before_registered_is_answered_unmarked() {
        let host = Uuid::from_u128(50);
        let record = credential_record(1, 1, "test-token", host, "https://example.invalid", 5, &[]);
        let live = LiveCredentialSnapshot::initial(
            record,
            &url::Url::parse("https://example.invalid").unwrap(),
        )
        .unwrap();
        let registry = SessionRegistry::new();
        let rtc = RtcSessions::new();
        let mut revoked = RevocationSet::new();
        let (input, mut rx) = mpsc::channel(8);
        let (output, mut responses) = mpsc::channel(8);
        registry
            .exit_reports()
            .connected(&output, (host, live.server_origin.clone()));
        let session = Uuid::from_u128(51);
        let file = tempfile::NamedTempFile::new().unwrap();
        let cwd = file.path().join("never").to_string_lossy().into_owned();
        let dispatch = dispatch_loop(
            &mut rx,
            &registry,
            &rtc,
            &output,
            &live,
            &mut revoked,
            Arc::new(StdMutex::new(None)),
            HashSet::new(),
            None,
        );
        let exercise = async {
            for frame in [
                serde_json::json!({"type": "session.create", "session_id": session, "cwd": cwd, "create_cwd": true}),
                serde_json::json!({"type": "host.ping", "request_id": "after-create"}),
            ] {
                let frame = crate::proto::parse_inbound(&frame.to_string()).unwrap();
                input.send(WsInbound::Json(Box::new(frame))).await.unwrap();
            }
            let mut exits = Vec::new();
            loop {
                let frame = tokio::time::timeout(HANDSHAKE_LIVENESS, responses.recv())
                    .await
                    .expect("daemon answer timeout")
                    .expect("daemon answer");
                let value: serde_json::Value = serde_json::from_str(frame.as_str()).unwrap();
                if value["type"] == "host.pong" {
                    break;
                }
                if value["type"] == "session.exit" {
                    exits.push(value);
                }
            }
            assert_eq!(exits.len(), 1, "{exits:?}");
            assert_eq!(exits[0]["session_id"], session.to_string());
            assert!(exits[0]["signal"]
                .as_str()
                .is_some_and(|signal| signal.starts_with("spawn_failed")));
            assert!(exits[0].get("late").is_none(), "{}", exits[0]);
            assert!(registry.exit_reports().kept_sessions().is_empty());
            drop(input);
        };
        let (result, ()) = tokio::join!(dispatch, exercise);
        result.unwrap();
    }
}

async fn handle_session_restart(
    create: SessionCreate,
    registry: &SessionRegistry,
    rtc_sessions: &RtcSessions,
    out_tx: &mpsc::Sender<WsOutbound>,
) {
    let session_id = create.session_id;
    let gate = registry.worker_gate(session_id);
    let _change = gate.write().await;
    let daemon_pid = std::process::id();
    tracing::info!(daemon_pid, %session_id, "session.restart");

    // Hold the generation transition across every lifecycle delivery. This
    // lets each TERM/KILL revalidate the exact atomic lifecycle snapshot and
    // prevents replacement from linearizing between validation and the
    // worker-owned signal syscall.
    let transition = registry.lock_generation_transition(session_id).await;
    // The row is this new run's now. An earlier run's exit reported before
    // this point (under the transition, `spawn_exit_forwarder`) is kept no
    // longer and must not reach it; the run this restart ends is removed
    // below under the same transition, so its exit is never reported.
    registry.exit_reports().forget(session_id);
    let current = registry.lifecycle_snapshot(session_id);
    let mut announcements = None;
    if let Some(snapshot) = &current {
        let binding = snapshot.binding();
        tracing::info!(daemon_pid, %session_id, phase = "closing_peers", "session restart progress");
        announcements = Some(
            rtc_sessions
                .close_for_session(session_id, binding.generation(), "session restarting")
                .await,
        );
        tracing::info!(daemon_pid, %session_id, phase = "peers_closed", "session restart progress");
        if let Some(control) = registry.control_for_binding(binding) {
            control.clear_sink().await;
        }
        // Lifecycle delivery bypasses the potentially saturated worker input
        // socket. Check each result and deterministically escalate to KILL.
        tracing::info!(daemon_pid, %session_id, phase = "sending_term", "session restart progress");
        let term_result = if registry.is_current(binding) {
            snapshot
                .lifecycle()
                .shutdown(spawnd::sessiond::wire::LifecycleSignal::Term)
                .await
        } else {
            Err(anyhow!("stale session lifecycle generation"))
        };
        tracing::info!(
            daemon_pid, %session_id, phase = "term_completed",
            acknowledged = term_result.is_ok(), "session restart progress"
        );
        if let Err(error) = &term_result {
            tracing::warn!(%session_id, %error, "restart TERM delivery failed; escalating now");
        }
        let mut kill_attempted = false;
        for attempt in 0..30u32 {
            if !worker_backend::socket_exists(session_id) {
                break;
            }
            if !kill_attempted && (attempt == 15 || term_result.is_err()) {
                kill_attempted = true;
                tracing::info!(daemon_pid, %session_id, phase = "sending_kill", "session restart progress");
                let kill_result = if registry.is_current(binding) {
                    snapshot
                        .lifecycle()
                        .shutdown(spawnd::sessiond::wire::LifecycleSignal::Kill)
                        .await
                } else {
                    Err(anyhow!("stale session lifecycle generation"))
                };
                tracing::info!(
                    daemon_pid, %session_id, phase = "kill_completed",
                    acknowledged = kill_result.is_ok(), "session restart progress"
                );
                if let Err(error) = kill_result {
                    tracing::error!(%session_id, %error, "restart KILL delivery failed");
                }
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let _ = registry.remove_if_generation(session_id, binding.generation());
        crate::state::active_heartbeat(registry.ids().len());
    }
    drop(transition);

    if worker_backend::socket_exists(session_id) {
        tracing::warn!(daemon_pid, %session_id, phase = "worker_exit_timeout", "session restart stopped");
        send_spawn_failed_exit(session_id, out_tx, "restart timeout").await;
        if let Some(announcements) = announcements {
            announcements.send();
        }
        return;
    }
    tracing::info!(daemon_pid, %session_id, phase = "launching_replacement", "session restart progress");
    launch_session(create, registry, rtc_sessions, out_tx).await;
    // The replacement is registered (or its failure is on the wire): a device
    // re-offering on this word is not refused for a session that is gone.
    if let Some(announcements) = announcements {
        announcements.send();
    }
}

/// Where this daemon notes each Codex window's thread (`host_conv`), on a
/// platform where it inspects windows at all.
fn conversation_notes() -> Option<crate::host_conv::ConversationMemory> {
    if !crate::host_conv::SUPPORTED {
        return None;
    }
    config::conversation_notes_dir()
        .ok()
        .map(crate::host_conv::ConversationMemory::new)
}

/// How long a stopped window's worker is waited for before its note is
/// forgotten a second time regardless.
const STOPPED_WINDOW_WAIT: Duration = Duration::from_secs(10);

/// A window stopped here for good — deleted, archived, or moved to another
/// host; `session.kill` is only ever sent for those — forgets the Codex
/// thread noted for it: at once, which is all a window that does not run
/// here needs, and again once `running` says its worker has gone, so that a
/// look that read the window's Codex just before it stopped cannot leave
/// its note behind.
async fn forget_stopped_window(
    notes: crate::host_conv::ConversationMemory,
    session_id: Uuid,
    running: impl Fn() -> bool,
) {
    let forget = |notes: crate::host_conv::ConversationMemory| async move {
        let _ = tokio::task::spawn_blocking(move || notes.forget(session_id)).await;
    };
    forget(notes.clone()).await;
    let deadline = tokio::time::Instant::now() + STOPPED_WINDOW_WAIT;
    while running() && tokio::time::Instant::now() < deadline {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    forget(notes).await;
}

async fn handle_session_kill(
    session_id: Uuid,
    signal: Option<spawnd::sessiond::wire::LifecycleSignal>,
    registry: &SessionRegistry,
    rtc_sessions: &RtcSessions,
    out_tx: &mpsc::Sender<WsOutbound>,
) {
    // Signal through the worker, adopting first if this daemon process has
    // not attached yet. The worker Exit frame drives session.exit.
    if !registry.contains(session_id) {
        let _ = ensure_session_attached(session_id, registry, rtc_sessions, out_tx).await;
    }
    let stopping = registry.lifecycle_snapshot(session_id);
    if let Some(notes) = conversation_notes() {
        let registry = registry.clone();
        let worker = stopping.as_ref().map(SessionLifecycleSnapshot::binding);
        tokio::spawn(forget_stopped_window(notes, session_id, move || {
            worker.is_some_and(|worker| registry.is_current(worker))
        }));
    }
    let Some(snapshot) = stopping else {
        send_error(
            out_tx,
            Some(session_id),
            "kill_failed",
            &anyhow!("session lifecycle is unavailable"),
        )
        .await;
        return;
    };
    let requested = signal.unwrap_or(spawnd::sessiond::wire::LifecycleSignal::Term);
    if let Err(error) = registry.shutdown_if_current(&snapshot, requested).await {
        tracing::warn!(%session_id, %error, "session signal delivery failed");
        let final_error = if requested == spawnd::sessiond::wire::LifecycleSignal::Kill {
            error
        } else {
            match registry
                .shutdown_if_current(&snapshot, spawnd::sessiond::wire::LifecycleSignal::Kill)
                .await
            {
                Ok(()) => return,
                Err(kill_error) => kill_error,
            }
        };
        send_error(
            out_tx,
            Some(session_id),
            "kill_failed",
            &final_error.context("lifecycle delivery failed after escalation"),
        )
        .await;
    } else if requested == spawnd::sessiond::wire::LifecycleSignal::Term {
        // TERM is graceful but bounded. Fence the delayed escalation to this
        // exact backend generation so a fast restart cannot be killed.
        let registry = registry.clone();
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_millis(1500)).await;
            if let Err(error) = registry
                .shutdown_if_current(&snapshot, spawnd::sessiond::wire::LifecycleSignal::Kill)
                .await
            {
                tracing::warn!(%session_id, %error, "delayed session KILL delivery failed");
            }
        });
    }
    // The worker reports exit and emits `session.exit`. We do not
    // remove from the registry here — let the exit handler do it once it has
    // the exit code.
}

async fn send_error(
    out_tx: &mpsc::Sender<WsOutbound>,
    session_id: Option<Uuid>,
    code: &str,
    err: &anyhow::Error,
) {
    let frame = Outbound::Error {
        session_id,
        code: code.into(),
        message: format!("{err:#}"),
        request_id: None,
        client_id: None,
    };
    if let Ok(s) = serde_json::to_string(&frame) {
        let _ = out_tx.send(WsOutbound::json(s)).await;
    }
    tracing::warn!(?session_id, code, error = %err, "sent error frame");
}

async fn send_error_code(
    out_tx: &mpsc::Sender<WsOutbound>,
    session_id: Option<Uuid>,
    code: &str,
    message: &str,
) {
    let frame = Outbound::Error {
        session_id,
        code: code.into(),
        message: message.into(),
        request_id: None,
        client_id: None,
    };
    if let Ok(serialized) = serde_json::to_string(&frame) {
        let _ = out_tx.send(WsOutbound::json(serialized)).await;
    }
}

/// A launch that failed answers that launch on the connection it came on, at
/// once and unmarked, whether or not the registration has been acknowledged:
/// it is not a session's exit to keep (`exit_reports`), and a late report
/// would leave the row `starting` for ever.
async fn send_spawn_failed_exit(session_id: Uuid, out_tx: &mpsc::Sender<WsOutbound>, reason: &str) {
    let exit = Outbound::SessionExit {
        session_id,
        exit_code: None,
        signal: Some(format!("spawn_failed: {reason}")),
        late: false,
    };
    if let Ok(s) = serde_json::to_string(&exit) {
        let _ = out_tx.send(WsOutbound::json(s)).await;
    }
}

pub(crate) async fn spawn_exit_forwarder(
    session_id: Uuid,
    generation: u64,
    exit_rx: tokio::sync::oneshot::Receiver<pty::ExitReason>,
    registry: SessionRegistry,
    rtc_sessions: RtcSessions,
) {
    let reason = exit_rx.await.unwrap_or(pty::ExitReason {
        exit_code: None,
        signal: None,
    });
    let transition = registry.lock_generation_transition(session_id).await;
    let removed = registry.remove_if_generation(session_id, generation);
    let announcements = rtc_sessions
        .close_for_session(session_id, generation, "session ended")
        .await;
    if removed.is_some() {
        // On whatever control connection the daemon has now, or the next
        // one, never the one this worker was attached on (`exit_reports`).
        // Under the transition: a new run forgets kept exits under it, so
        // this report is either forgotten by it or never made.
        registry
            .exit_reports()
            .report(session_id, reason.exit_code, reason.signal);
    }
    drop(transition);
    if removed.is_none() {
        tracing::debug!(%session_id, generation, "ignoring stale session exit");
        announcements.send();
        return;
    }
    crate::state::active_heartbeat(registry.ids().len());
    // Only now: a device told `unavailable` before the exit would re-offer
    // into a session that is gone and be refused.
    announcements.send();
}

/// Adopt a running session worker for this session (spawnd restart / lazy
/// attach). Returns false when no live worker exists.
async fn adopt_worker_session(
    session_id: Uuid,
    registry: &SessionRegistry,
    rtc_sessions: &RtcSessions,
    out_tx: &mpsc::Sender<WsOutbound>,
    notify_started: bool,
) -> Result<bool> {
    if registry.contains(session_id) {
        return Ok(true);
    }
    let launched = match worker_backend::adopt(session_id).await? {
        None => return Ok(false),
        Some(worker_backend::Adopted::Exited(Some(reason))) => {
            // It ended while no spawnd was attached, and its worker stayed to
            // say how: the server hears it as from any other exit, after the
            // next registration at the latest.
            tracing::info!(%session_id, "collected the exit of a session that ended while spawnd was away");
            registry
                .exit_reports()
                .report(session_id, reason.exit_code, reason.signal);
            return Ok(false);
        }
        // It ended, but how could not be read: nothing is reported.
        Some(worker_backend::Adopted::Exited(None)) => return Ok(false),
        Some(worker_backend::Adopted::Running(launched)) => launched,
    };
    register_attached(
        session_id,
        launched,
        registry,
        rtc_sessions,
        out_tx,
        notify_started,
        None,
    )
    .await;
    Ok(true)
}

/// Shared tail of launch/adopt: wire the sink, insert into the
/// registry, optionally announce session.started, and spawn the exit forwarder.
async fn register_attached(
    session_id: Uuid,
    launched: pty::Launched,
    registry: &SessionRegistry,
    rtc_sessions: &RtcSessions,
    out_tx: &mpsc::Sender<WsOutbound>,
    notify_started: bool,
    launch_env: Option<crate::sessions::LaunchEnv>,
) {
    let pid = launched.pid;
    let exit_rx = launched.exit_rx;

    launched.handle.control.set_sink(out_tx.clone()).await;
    let transition = registry.lock_generation_transition(session_id).await;
    let mut announcements = None;
    if let Some(previous) = registry.binding_for(session_id) {
        let _ = registry.remove_if_generation(session_id, previous.generation());
        announcements = Some(
            rtc_sessions
                .close_for_session(session_id, previous.generation(), "session replaced")
                .await,
        );
    }
    let generation = registry.insert_launched(launched.handle, launch_env);
    drop(transition);
    crate::state::active_heartbeat(registry.ids().len());

    if notify_started {
        let started = Outbound::SessionStarted { session_id, pid };
        let _ = out_tx
            .send(WsOutbound::json(serde_json::to_string(&started).unwrap()))
            .await;
    }
    // The replacement is registered: a device re-offering on this word finds
    // the session running.
    if let Some(announcements) = announcements {
        announcements.send();
    }

    tokio::spawn(spawn_exit_forwarder(
        session_id,
        generation,
        exit_rx,
        registry.clone(),
        rtc_sessions.clone(),
    ));
}

/// Outcome of a lazy worker adoption attempt.
#[derive(Clone, Copy, PartialEq, Eq)]
enum AttachOutcome {
    Attached,
    /// No live worker socket exists. Old pre-cutover sessions are deliberately
    /// unavailable; there is no transparent cross-backend adoption.
    Unavailable,
    /// Transient worker connection/adoption failure.
    Unknown,
}

async fn ensure_session_attached(
    session_id: Uuid,
    registry: &SessionRegistry,
    rtc_sessions: &RtcSessions,
    out_tx: &mpsc::Sender<WsOutbound>,
) -> AttachOutcome {
    if registry.contains(session_id) {
        return AttachOutcome::Attached;
    }
    // Serialize lazy adoption: snapshot bursts and stdin dispatch racing here
    // would double-connect and displace each other's worker connections.
    let gate = registry.worker_gate(session_id);
    let _change = gate.write().await;
    let _guard = registry.lock_attach().await;
    if registry.contains(session_id) {
        return AttachOutcome::Attached;
    }
    match adopt_worker_session(session_id, registry, rtc_sessions, out_tx, true).await {
        Ok(true) => {
            tracing::info!(%session_id, "lazily adopted session worker");
            AttachOutcome::Attached
        }
        Ok(false) => {
            tracing::debug!(%session_id, "no session worker found for unknown session");
            AttachOutcome::Unavailable
        }
        Err(e) => {
            tracing::warn!(%session_id, error = %e, "worker adoption failed");
            AttachOutcome::Unknown
        }
    }
}

/// On daemon startup, discover worker sockets left behind by a previous
/// instance and adopt each live session.
async fn rediscover_existing_sessions(
    registry: &SessionRegistry,
    rtc_sessions: &RtcSessions,
    out_tx: &mpsc::Sender<WsOutbound>,
) {
    let Ok(dir) = worker_backend::worker_dir() else {
        return;
    };
    use spawnd::sessiond::endpoint;
    for session_id in endpoint::discover_ids(&dir, &endpoint::config_root_tag()) {
        if registry.contains(session_id) {
            continue;
        }
        match adopt_worker_session(session_id, registry, rtc_sessions, out_tx, false).await {
            Ok(true) => tracing::info!(%session_id, "rediscovered worker-backed session"),
            Ok(false) => {}
            Err(e) => {
                tracing::warn!(%session_id, error = %e, "failed to adopt session worker");
            }
        }
    }
    registry.finish_discovery(dir);
}
