//! spawnd-side supervision of mandatory session workers (docs/SESSIOND.md).
//!
//! For each session, spawnd:
//! - spawns `spawn-worker` outside the supervisor's lifetime boundary (so it
//!   survives spawnd restarts and upgrades),
//! - connects to its protected local endpoint and drives the framed `sessiond::wire`
//!   protocol,
//! - bridges worker output into the per-session outbox → forwarder →
//!   {WS sink, DataChannel direct sinks} pipeline,
//! - delivers fixed-size TERM/KILL requests through the worker's independent
//!   lifecycle endpoint, where stable child ownership guards the signal,
//! - adopts already-running workers after a restart from protected endpoint
//!   discovery metadata (the worker greets every connection with `Hello`).

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;

use anyhow::{anyhow, bail, Context, Result};
use tokio::sync::{mpsc, oneshot};
use uuid::Uuid;
use zeroize::Zeroizing;

use spawnd::sessiond::wire;
use spawnd::sessiond::{endpoint, endpoint::LockAttempt};

use crate::config;
use crate::pty::{self, ExitReason, ForwarderControl, SessionHandle, WorkerCmd, WorkerHandleParts};

const CONNECT_TIMEOUT: Duration = Duration::from_secs(5);
const ADOPT_CONNECT_TIMEOUT: Duration = Duration::from_millis(750);
const START_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_HELLO_FRAME_BYTES: usize = 4 * 1024;
const MAX_STARTED_FRAME_BYTES: usize = 1024;
const MAX_LIVE_OUTPUT_FRAME_BYTES: usize = 64 * 1024 + 8;
const MAX_EXIT_FRAME_BYTES: usize = 4 * 1024;
const MAX_WORKER_ERROR_FRAME_BYTES: usize = 16 * 1024;

fn worker_frame_limit(frame_type: u8) -> Option<usize> {
    match frame_type {
        wire::T_HELLO => Some(MAX_HELLO_FRAME_BYTES),
        wire::T_STARTED => Some(MAX_STARTED_FRAME_BYTES),
        wire::T_OUTPUT => Some(MAX_LIVE_OUTPUT_FRAME_BYTES),
        wire::T_REPLAY => Some(wire::MAX_FRAME_LEN),
        wire::T_REPLAY2 => Some(wire::MAX_FRAME_LEN),
        // One committed batch is bounded by the emulator's drain window, but
        // an `ED 2` on a huge screen can commit a full viewport at once.
        wire::T_HISTORY => Some(wire::MAX_FRAME_LEN),
        wire::T_HISTORY_WIPE => Some(8),
        wire::T_FOREGROUND => Some(wire::MAX_FOREGROUND_BASENAME_BYTES),
        wire::T_EXIT => Some(MAX_EXIT_FRAME_BYTES),
        wire::T_ERROR => Some(MAX_WORKER_ERROR_FRAME_BYTES),
        _ => None,
    }
}

/// Process environment is global; worker integration tests that override the
/// binary/socket paths must serialize with RTC acceptance tests doing the same.
#[cfg(test)]
pub(crate) static WORKER_TEST_ENV_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// The `spawn-worker` Cargo built with this test binary, for the tests that
/// launch a real worker.
///
/// Cargo puts the finished worker in the profile directory (`target/debug/`)
/// and a test binary somewhere below it, and where below is Cargo's to
/// change: `deps/` through Rust 1.99, `build/<package>/<hash>/out/` from
/// 1.100. Counting two levels up found nothing there, and a worker that is
/// not found is reported as one that "does not match this spawnd build". So
/// the worker is looked for beside each directory above this binary, nearest
/// first, up to Cargo's target directory and no further, and a missing one is
/// named as missing.
#[cfg(test)]
pub(crate) fn built_worker_bin() -> PathBuf {
    let exe = std::env::current_exe().expect("current_exe");
    let name = crate::platform::executable_name("spawn-worker");
    built_beside(&exe, &name).unwrap_or_else(|| {
        panic!(
            "no {} in any directory above {} up to Cargo's target directory; `cargo test` without a target filter builds it, as does `cargo build`",
            name.to_string_lossy(),
            exe.display()
        )
    })
}

/// The nearest directory above `exe` that holds a file called `name`, up to
/// and including Cargo's target directory — `target/`, or a CARGO_TARGET_DIR
/// of any name, which Cargo marks with `CACHEDIR.TAG` — and never above it,
/// where a file of that name (in a home directory, say) is not this build's.
#[cfg(test)]
fn built_beside(exe: &std::path::Path, name: &std::ffi::OsStr) -> Option<PathBuf> {
    for dir in exe.ancestors().skip(1) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
        if dir.file_name().is_some_and(|dir| dir == "target") || dir.join("CACHEDIR.TAG").is_file()
        {
            return None;
        }
    }
    None
}

/// Directory holding worker sockets or Windows endpoint metadata:
/// `$SPAWND_WORKER_DIR` → `$XDG_RUNTIME_DIR/spawn/workers` → config dir on
/// Unix, or `%LOCALAPPDATA%/spawn/state/<instance>/workers` on Windows. Unix
/// has one hard constraint: the socket paths it hands out must fit the
/// platform's `sun_path` limit (104 bytes on macOS). macOS has no
/// `XDG_RUNTIME_DIR`, so the fallback lands in
/// `~/Library/Application Support/spawn/workers`; the `<uuid>.lifecycle.sock`
/// under it is 107 bytes and `bind(2)` rejects it — every worker fails to
/// start. When the preferred base can't hold a full-length socket leaf we
/// divert to a short private directory instead.
pub fn worker_dir() -> Result<PathBuf> {
    let dir = if let Some(dir) = std::env::var_os("SPAWND_WORKER_DIR").filter(|v| !v.is_empty()) {
        // An explicit override is trusted verbatim; a too-long path here is the
        // operator's to answer for and surfaces loudly at bind time.
        PathBuf::from(dir)
    } else {
        #[cfg(unix)]
        {
            let tag = endpoint::config_root_tag();
            choose_worker_dir(
                dirs::runtime_dir(),
                &tag,
                || Ok(config::config_dir()?.join("workers")),
                socket_dir_fits,
                || short_worker_dir(&tag),
            )?
        }
        #[cfg(windows)]
        {
            crate::service::instance_state_dir(&config::config_dir()?)?.join("workers")
        }
    };
    endpoint::ensure_private_dir(&dir)?;
    Ok(dir)
}

/// Per-config-root suffix that isolates the worker runtime directory when an
/// explicit `SPAWN_CONFIG_DIR` is in use. Two instances under one OS user share
/// `$XDG_RUNTIME_DIR` and `/tmp`, so without this they would land in the same
/// worker dir and adopt each other's workers on restart. Empty for the default
/// single instance, which keeps its path byte-for-byte unchanged.
/// Prefer the runtime dir, fall back to the config dir — but only while the
/// choice can still hold a full-length socket path; otherwise take `short`.
/// `config_workers`/`short` are thunks so neither is materialized (the config
/// dir is created as a side effect) unless actually chosen. Factored out and
/// parameterized on `fits`/`short` so the divert branch is unit-testable on a
/// host whose real `sun_path` limit wouldn't trip it.
#[cfg(unix)]
fn choose_worker_dir(
    runtime_dir: Option<PathBuf>,
    tag: &str,
    config_workers: impl FnOnce() -> Result<PathBuf>,
    fits: impl Fn(&std::path::Path) -> bool,
    short: impl FnOnce() -> Result<PathBuf>,
) -> Result<PathBuf> {
    let preferred = match runtime_dir {
        // The config-dir fallback is already per-root (it *is* SPAWN_CONFIG_DIR);
        // only the shared runtime dir needs the tag to stay per-instance.
        Some(run) => run.join(format!("spawn{tag}")).join("workers"),
        None => config_workers()?,
    };
    if fits(&preferred) {
        Ok(preferred)
    } else {
        short()
    }
}

/// The longest socket leaf `worker_dir()` ever hosts: `<uuid>.lifecycle.sock`
/// (the endpoint module's lifecycle derivation). A UUID renders as 36 characters.
#[cfg(unix)]
const LONGEST_SOCKET_LEAF_LEN: usize = 36 + ".lifecycle.sock".len();

/// Usable `sun_path` length: the fixed buffer minus its NUL terminator.
/// macOS/BSD carry a 104-byte buffer → 103; Linux 108 → 107.
#[cfg(all(unix, target_os = "macos"))]
const SUN_PATH_STRLEN_MAX: usize = 103;
#[cfg(all(unix, not(target_os = "macos")))]
const SUN_PATH_STRLEN_MAX: usize = 107;

/// Whether `dir/<longest-leaf>` still fits an addressable socket path.
#[cfg(unix)]
fn path_fits(dir_len: usize, sun_path_strlen_max: usize) -> bool {
    // dir + '/' + leaf, and the address as a whole still needs its NUL.
    dir_len + 1 + LONGEST_SOCKET_LEAF_LEN <= sun_path_strlen_max
}

/// Whether every socket `worker_dir()` will bind under `dir` fits `sun_path`.
#[cfg(unix)]
fn socket_dir_fits(dir: &std::path::Path) -> bool {
    path_fits(
        dir.as_os_str().as_encoded_bytes().len(),
        SUN_PATH_STRLEN_MAX,
    )
}

/// Shortest reliably-private directory whose socket paths fit `sun_path` on
/// every platform: `/tmp/spawn-<uid>/workers`. `/tmp` is sticky, and
/// `ensure_private_dir` creates our subtree 0700 and rejects any pre-existing
/// node we don't own — so a hostile `/tmp` entry can't redirect the daemon.
/// (`std::env::temp_dir()` is deliberately avoided: `$TMPDIR` on macOS is a
/// ~50-char path that would defeat the whole point.)
#[cfg(unix)]
fn short_worker_dir(tag: &str) -> Result<PathBuf> {
    let uid = nix::unistd::Uid::effective().as_raw();
    let base = PathBuf::from("/tmp").join(format!("spawn-{uid}{tag}"));
    // Harden the per-uid parent too; ensure_private_dir only secures the leaf.
    endpoint::ensure_private_dir(&base)?;
    Ok(base.join("workers"))
}

fn session_endpoint(dir: &std::path::Path, session_id: Uuid) -> Result<endpoint::Endpoint> {
    endpoint::endpoint_for(dir, &endpoint::config_root_tag(), session_id)
}

fn log_dir(dir: &std::path::Path, session_id: Uuid) -> PathBuf {
    dir.join(format!("{session_id}.scrollback"))
}

/// Preserve the explicit worker-directory override as a complete test/operator
/// fixture. The default Windows layout separates transient endpoint metadata
/// from encrypted scrollback and detached stderr logs.
#[cfg(windows)]
fn windows_log_dir(worker_dir: &std::path::Path, session_id: Uuid) -> Result<PathBuf> {
    let root = if std::env::var_os("SPAWND_WORKER_DIR").is_some_and(|value| !value.is_empty()) {
        worker_dir.to_path_buf()
    } else {
        crate::service::instance_log_dir(&config::config_dir()?)?.join("workers")
    };
    endpoint::ensure_private_dir(&root)?;
    Ok(log_dir(&root, session_id))
}

/// Resolve the spawn-worker binary: `$SPAWND_WORKER_BIN` → sibling of the
/// running spawnd → bare name (PATH).
///
/// The sibling is taken beside the *canonical* executable, resolved once for
/// the life of the process (`install::running_exe`). Inside the release store
/// that directory is immutable, so the worker found there is the worker built
/// with this daemon by construction; a pointer that moves while the daemon
/// runs — another instance updating, an operator repointing this one — does
/// not move the worker this process resolves. The identity check in
/// `update::refresh_worker_pair_status` still runs before every session and
/// remains the tripwire for anything that gets past this.
pub(crate) fn worker_bin() -> PathBuf {
    if let Some(bin) = std::env::var_os("SPAWND_WORKER_BIN").filter(|v| !v.is_empty()) {
        return PathBuf::from(bin);
    }
    if let Some(dir) = crate::install::running_exe_dir() {
        let sibling = dir.join(crate::platform::executable_name("spawn-worker"));
        if sibling.exists() {
            return sibling;
        }
    }
    PathBuf::from(crate::platform::executable_name("spawn-worker"))
}

/// Launch a fresh worker for `session.create` and start the login shell inside it.
pub async fn launch(spec: pty::LaunchSpec<'_>) -> Result<pty::Launched> {
    crate::update::ensure_worker_pair().await?;
    let dir = worker_dir()?;
    let worker_endpoint = session_endpoint(&dir, spec.session_id)?;
    #[cfg(unix)]
    let logs = log_dir(&dir, spec.session_id);
    #[cfg(windows)]
    let logs = windows_log_dir(&dir, spec.session_id)?;
    let reservation = match endpoint::try_reserve(&worker_endpoint)? {
        LockAttempt::Acquired(lock) => lock,
        LockAttempt::Busy => bail!("worker endpoint is already owned"),
    };
    let bin = worker_bin();
    #[cfg(unix)]
    let worker_pid = {
        let mut cmd = std::process::Command::new(&bin);
        cmd.arg("--socket")
            .arg(worker_endpoint.main_arg())
            .arg("--session-id")
            .arg(spec.session_id.to_string())
            .arg("--log-dir")
            .arg(&logs)
            .arg("--lock-fd")
            .arg(reservation.raw_fd().to_string())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::inherit());
        {
            use std::os::unix::process::CommandExt;
            // Own process group: the worker (and its session) must not die with
            // spawnd. Note: under systemd, spawnd's unit needs KillMode=process
            // for this to survive `systemctl restart` (docs/SESSIOND.md).
            cmd.process_group(0);
            let lock_fd = reservation.raw_fd();
            // SAFETY: Clear CLOEXEC only in the post-fork child. The
            // multithreaded supervisor never exposes this reservation to
            // unrelated concurrent child launches.
            unsafe {
                cmd.pre_exec(move || {
                    let flags = nix::libc::fcntl(lock_fd, nix::libc::F_GETFD);
                    if flags < 0
                        || nix::libc::fcntl(
                            lock_fd,
                            nix::libc::F_SETFD,
                            flags & !nix::libc::FD_CLOEXEC,
                        ) < 0
                    {
                        return Err(std::io::Error::last_os_error());
                    }
                    Ok(())
                });
            }
        }
        let child_result = cmd
            .spawn()
            .with_context(|| format!("spawning {}", bin.display()));
        let child = child_result?;
        child.id()
    };
    #[cfg(windows)]
    let spawned_worker = {
        let args = vec![
            std::ffi::OsString::from("--pipe-name"),
            worker_endpoint.main_arg().to_os_string(),
            std::ffi::OsString::from("--session-id"),
            std::ffi::OsString::from(spec.session_id.to_string()),
            std::ffi::OsString::from("--log-dir"),
            logs.as_os_str().to_os_string(),
            std::ffi::OsString::from("--metadata-dir"),
            dir.as_os_str().to_os_string(),
            std::ffi::OsString::from("--reservation-handle"),
            std::ffi::OsString::from(reservation.raw_value().to_string()),
        ];
        // A person reads this in the host's log: no verbatim `\\?\` prefix.
        let mode = crate::service::daemon_mode();
        endpoint::spawn_worker(&bin, &args, &reservation, mode).with_context(|| {
            let shown = crate::platform::plain_windows_path(&bin.to_string_lossy()).into_owned();
            format!("spawning {shown}")
        })?
    };
    #[cfg(windows)]
    let worker_pid = spawned_worker.pid;
    drop(reservation);
    tracing::info!(session_id = %spec.session_id, worker_pid, "spawned session worker");
    // Move the worker into its per-session CPU scope before the shell spawns
    // (T_START below) so the whole session tree inherits the cgroup.
    crate::cpu_scopes::enroll_worker(spec.session_id, worker_pid).await;

    let mut stream = connect_with_retry(&worker_endpoint, CONNECT_TIMEOUT)
        .await
        .context("connecting to session worker")?;
    let hello = read_hello(&mut stream, spec.session_id).await?;
    #[cfg(windows)]
    drop(spawned_worker); // Retain the verified process handle through HELLO.
    if hello.state != "awaiting_start" {
        bail!("worker is not available for a new session");
    }
    subscribe_history(&mut stream, &hello).await?;

    let start = wire::StartSpec {
        cwd: spec.cwd.to_string(),
        argv: spec.argv.to_vec(),
        env: spec.env.clone(),
        cols: spec.cols,
        rows: spec.rows,
    };
    wire::write_json_frame(&mut stream, wire::T_START, &start)
        .await
        .context("sending Start to worker")?;
    let started = tokio::time::timeout(START_TIMEOUT, async {
        loop {
            match wire::read_frame_limited(&mut stream, worker_frame_limit).await? {
                Some((wire::T_STARTED, payload)) => {
                    return wire::decode_json::<wire::Started>(&payload)
                }
                Some((wire::T_ERROR, payload)) => {
                    let err: wire::WorkerError = wire::decode_json(&payload)?;
                    bail!("worker failed to start session: {}", err.message);
                }
                Some(_) => continue,
                None => bail!("worker closed connection before Started"),
            }
        }
    })
    .await
    .map_err(|_| anyhow!("timed out waiting for worker Started"))??;

    Ok(assemble(
        spec.session_id,
        started.pid,
        WorkerConnection {
            cwd: started.cwd,
            cols: spec.cols,
            rows: spec.rows,
            endpoint: worker_endpoint,
            lifecycle_instance: hello.instance_id,
            stream,
        },
    ))
}

/// Subscribe to committed-history deltas when the worker advertises support.
/// Workers never emit the new frame types unsubscribed, so old workers (no
/// advertisement) and old daemons (no subscription) both stay on the legacy
/// replay-only flow.
async fn subscribe_history(
    stream: &mut endpoint::SupervisorSideStream,
    hello: &wire::Hello,
) -> Result<()> {
    if hello.history {
        wire::write_frame(stream, wire::T_HISTORY_SUB, &[])
            .await
            .context("subscribing to worker history deltas")?;
    }
    Ok(())
}

/// What `adopt` found for a session.
#[allow(clippy::large_enum_variant)]
pub enum Adopted {
    /// A worker running the session: attach it.
    Running(pty::Launched),
    /// The session's process ended while no spawnd was attached. Its worker
    /// stays a minute to hand over how (`EXIT_LINGER` in `sessiond/worker.rs`),
    /// has now, and goes. None when that exit could not be read: the session
    /// ended, how is not known, and nothing is made up.
    Exited(Option<ExitReason>),
}

/// Adopt an already-running worker (spawnd restart / lazy attach). Returns
/// `Ok(None)` when no live worker socket exists for this session, or when a
/// worker that is gone left nothing to say how its session ended: then
/// nothing can know, and nothing is made up.
pub async fn adopt(session_id: Uuid) -> Result<Option<Adopted>> {
    let dir = worker_dir()?;
    let worker_endpoint = session_endpoint(&dir, session_id)?;
    if !endpoint::endpoint_exists(&worker_endpoint) {
        return Ok(None);
    }
    let mut stream = match connect_with_retry(&worker_endpoint, ADOPT_CONNECT_TIMEOUT).await {
        Ok(s) => s,
        Err(_) => {
            cleanup_crashed_worker_endpoints(&worker_endpoint);
            return Ok(None);
        }
    };
    let hello = read_hello(&mut stream, session_id).await?;
    if hello.state == "exited" {
        // An exited worker sends its exit straight after its hello, then
        // removes its files and ends. Attached as a running one, it raced
        // that ending: the history subscription written to it could fail,
        // and the exit went with it.
        return Ok(Some(Adopted::Exited(read_exit(&mut stream).await)));
    }
    if hello.state == "awaiting_start" {
        // Orphan that never got its Start; tell it to go away.
        let _ = wire::write_json_frame(
            &mut stream,
            wire::T_SHUTDOWN,
            &wire::Shutdown { signal: None },
        )
        .await;
        return Ok(None);
    }
    tracing::info!(%session_id, state = %hello.state, pid = ?hello.pid, "adopting session worker");
    subscribe_history(&mut stream, &hello).await?;
    Ok(Some(Adopted::Running(assemble(
        session_id,
        hello.pid.unwrap_or(0),
        WorkerConnection {
            cwd: hello
                .cwd
                .context("worker did not retain its cwd capability root")?,
            cols: hello.cols.max(1),
            rows: hello.rows.max(1),
            endpoint: worker_endpoint,
            lifecycle_instance: hello.instance_id,
            stream,
        },
    ))))
}

/// The exit an exited worker hands over after its hello. None when it does
/// not arrive in time or does not read as one: the session ended, but how is
/// not known, so nothing is reported.
async fn read_exit(stream: &mut endpoint::SupervisorSideStream) -> Option<ExitReason> {
    let frame = tokio::time::timeout(
        CONNECT_TIMEOUT,
        wire::read_frame_limited(stream, |frame_type| {
            (frame_type == wire::T_EXIT).then_some(MAX_EXIT_FRAME_BYTES)
        }),
    )
    .await
    .ok()?
    .ok()??;
    let (wire::T_EXIT, payload) = frame else {
        return None;
    };
    let payload = Zeroizing::new(payload);
    let info: wire::ExitInfo = wire::decode_json(&payload).ok()?;
    Some(ExitReason {
        exit_code: info.exit_code,
        signal: info.signal,
    })
}

/// Whether the worker socket still exists. This deliberately does not connect:
/// accepting a probe would displace the active supervisor connection and
/// could fence a queued TERM/KILL command during restart.
pub fn socket_exists(session_id: Uuid) -> bool {
    let Ok(dir) = worker_dir() else {
        return false;
    };
    session_endpoint(&dir, session_id)
        .is_ok_and(|worker_endpoint| endpoint::endpoint_exists(&worker_endpoint))
}

/// Session ids with a worker socket present (candidates for adoption).
pub fn discover_ids() -> Vec<Uuid> {
    let Ok(dir) = worker_dir() else {
        return Vec::new();
    };
    endpoint::discover_ids(&dir, &endpoint::config_root_tag())
}

/// How often `spawnd` refreshes the timestamps of its workers' files (see
/// [`refresh_worker_files`]); it also does so once when it starts. macOS
/// deletes a file in `/tmp` that nothing has touched for three days, and the
/// XDG runtime directory asks for one touch every six hours.
pub const WORKER_FILE_REFRESH_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// Keep the OS temp cleaner off the files live workers depend on. Where the
/// worker directory is a temporary location (the short `/tmp` directory macOS
/// is diverted to, the system temp directory, or the XDG runtime directory),
/// set the access and modification times of each live session's reservation
/// file and scrollback segments to now. A full segment is never written
/// again, and a reservation file never is, so without this the cleaner
/// deletes them while their worker runs: the session's history becomes
/// unreadable and its reservation stops proving anything.
///
/// Every session with a `<id>.sock` in the directory counts, the set startup
/// adoption tries: that includes a crashed worker's leftovers until an
/// adoption attempt clears its sockets. Only regular files this user owns are
/// touched, through a handle opened without following links; no file is
/// created, read, or written. Returns how many files were refreshed.
pub fn refresh_worker_files() -> usize {
    #[cfg(unix)]
    {
        let Ok(dir) = worker_dir() else {
            return 0;
        };
        if !is_temporary_location(&dir) {
            return 0;
        }
        let ids = endpoint::discover_ids(&dir, &endpoint::config_root_tag());
        refresh_worker_files_in(&dir, &ids, std::time::SystemTime::now())
    }
    // Windows keeps worker files under %LOCALAPPDATA%, which nothing cleans.
    #[cfg(windows)]
    {
        0
    }
}

/// Whether `dir` lies under a directory the OS may clean by age.
#[cfg(unix)]
fn is_temporary_location(dir: &std::path::Path) -> bool {
    let canonical =
        |path: &std::path::Path| std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let dir = canonical(dir);
    let mut roots = vec![
        PathBuf::from("/tmp"),
        PathBuf::from("/var/tmp"),
        std::env::temp_dir(),
    ];
    roots.extend(dirs::runtime_dir());
    roots.iter().any(|root| dir.starts_with(canonical(root)))
}

#[cfg(unix)]
fn refresh_worker_files_in(
    dir: &std::path::Path,
    ids: &[Uuid],
    now: std::time::SystemTime,
) -> usize {
    let mut refreshed = 0;
    for id in ids {
        refreshed += usize::from(touch_owned_file(&dir.join(format!("{id}.lock")), now));
        let scrollback = log_dir(dir, *id);
        let Ok(metadata) = std::fs::symlink_metadata(&scrollback) else {
            continue;
        };
        if !metadata.file_type().is_dir() {
            continue;
        }
        let Ok(entries) = std::fs::read_dir(&scrollback) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with("seg-") && name.ends_with(".log") {
                refreshed += usize::from(touch_owned_file(&entry.path(), now));
            }
        }
    }
    refreshed
}

/// Set a file's access and modification times, only if it already is a
/// regular file this user owns. Never creates, follows a link, or blocks on a
/// FIFO; checks and touches the same open file.
#[cfg(unix)]
fn touch_owned_file(path: &std::path::Path, now: std::time::SystemTime) -> bool {
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};

    let Ok(file) = std::fs::OpenOptions::new()
        .read(true)
        .custom_flags(nix::libc::O_NOFOLLOW | nix::libc::O_NONBLOCK)
        .open(path)
    else {
        return false;
    };
    let Ok(metadata) = file.metadata() else {
        return false;
    };
    if !metadata.file_type().is_file() || metadata.uid() != nix::unistd::Uid::effective().as_raw() {
        return false;
    }
    file.set_times(
        std::fs::FileTimes::new()
            .set_accessed(now)
            .set_modified(now),
    )
    .is_ok()
}

/// Wire a connected worker stream into the standard per-session plumbing:
/// outbox → forwarder, a command channel for stdin/resize/replay, a separate
/// acknowledged lifecycle channel, and an exit oneshot.
struct WorkerConnection {
    cwd: String,
    cols: u16,
    rows: u16,
    endpoint: endpoint::Endpoint,
    lifecycle_instance: Uuid,
    stream: endpoint::SupervisorSideStream,
}

fn assemble(session_id: Uuid, pid: u32, connection: WorkerConnection) -> pty::Launched {
    let WorkerConnection {
        cwd,
        cols,
        rows,
        endpoint,
        lifecycle_instance,
        stream,
    } = connection;
    let (outbox_tx, outbox_rx) = mpsc::channel::<pty::OutputChunk>(pty::WORKER_OUTPUT_QUEUE_DEPTH);
    let control = ForwarderControl::new();
    tokio::spawn(pty::run_forwarder(session_id, outbox_rx, control.clone()));

    let (cmd_tx, cmd_rx) = mpsc::channel::<WorkerCmd>(pty::WORKER_COMMAND_QUEUE_DEPTH);
    let (exit_tx, exit_rx) = oneshot::channel::<ExitReason>();

    let (read_half, write_half) = endpoint::split_supervisor(stream);
    let pending: PendingReplays = Default::default();
    let alive = Arc::new(AtomicBool::new(true));

    tokio::spawn(run_writer(
        write_half,
        cmd_rx,
        pending.clone(),
        Arc::clone(&alive),
        session_id,
    ));
    tokio::spawn(run_reader(
        read_half,
        outbox_tx.clone(),
        control.clone(),
        exit_tx,
        pending,
        Arc::clone(&alive),
        session_id,
    ));

    let handle = SessionHandle::new_worker(WorkerHandleParts {
        session_id,
        cwd,
        cmd_tx,
        lifecycle: pty::SessionLifecycle::new(endpoint, lifecycle_instance),
        alive,
        cols,
        rows,
        outbox_tx,
        control,
    })
    .with_shell_pid(pid);
    pty::Launched {
        handle,
        pid,
        exit_rx,
    }
}

type ReplayWaiter = oneshot::Sender<pty::WorkerReplayResult>;
type PendingReplays = std::sync::Arc<std::sync::Mutex<std::collections::VecDeque<ReplayWaiter>>>;
const MAX_PENDING_REPLAYS: usize = 8;

/// cmd channel → framed writes. Ends when the handle (and its cmd_tx) is
/// dropped, which also closes the worker connection's write side.
async fn run_writer(
    mut write_half: endpoint::SupervisorWriteHalf,
    mut cmd_rx: mpsc::Receiver<WorkerCmd>,
    pending: PendingReplays,
    alive: Arc<AtomicBool>,
    session_id: Uuid,
) {
    while let Some(cmd) = cmd_rx.recv().await {
        if !alive.load(Ordering::Acquire) {
            break;
        }
        let res = match cmd {
            WorkerCmd::Input(bytes) => {
                let result = wire::write_frame(&mut write_half, wire::T_INPUT, &bytes).await;
                result
            }
            WorkerCmd::Resize { cols, rows } => {
                wire::write_frame(
                    &mut write_half,
                    wire::T_RESIZE,
                    &wire::encode_resize(cols, rows),
                )
                .await
            }
            WorkerCmd::Replay { max_bytes, resp } => {
                if let Err(resp) = enqueue_pending_replay(&pending, resp) {
                    let _ = resp.send(Err(anyhow!("too many pending worker replay requests")));
                    continue;
                }
                wire::write_frame(
                    &mut write_half,
                    wire::T_REPLAY_REQ,
                    &wire::encode_replay_req(max_bytes),
                )
                .await
            }
        };
        if let Err(e) = res {
            tracing::debug!(%session_id, error = %e, "worker write failed");
            break;
        }
    }
    // Fail any replay waiters still queued.
    fail_pending_replays(&pending);
}

fn enqueue_pending_replay(
    pending: &PendingReplays,
    resp: ReplayWaiter,
) -> std::result::Result<(), ReplayWaiter> {
    let mut waiters = pending.lock().expect("pending lock");
    if waiters.len() >= MAX_PENDING_REPLAYS {
        return Err(resp);
    }
    waiters.push_back(resp);
    Ok(())
}

fn fail_pending_replays(pending: &PendingReplays) {
    let mut pending = pending.lock().expect("pending lock");
    while let Some(waiter) = pending.pop_front() {
        let _ = waiter.send(Err(anyhow!("worker connection closed")));
    }
}

// Keep the worker's full cause on stderr. Only the history branch is admitted
// by the support policy; other frame errors may contain commands or JSON values.
pub(crate) fn log_worker_error(session_id: Uuid, message: &str) {
    if pty::unreadable_history(message).is_some() {
        tracing::debug!(%session_id, error = %message, "worker error");
    } else {
        tracing::warn!(%session_id, message = %message, "worker error");
    }
}

/// framed reads → outbox (output), replay responses, exit report.
async fn run_reader(
    mut read_half: endpoint::SupervisorReadHalf,
    outbox_tx: mpsc::Sender<pty::OutputChunk>,
    control: ForwarderControl,
    exit_tx: oneshot::Sender<ExitReason>,
    pending: PendingReplays,
    alive: Arc<AtomicBool>,
    session_id: Uuid,
) {
    let mut exit_tx = Some(exit_tx);
    loop {
        match wire::read_frame_limited(&mut read_half, worker_frame_limit).await {
            Ok(Some((wire::T_OUTPUT, payload))) => {
                let payload = Zeroizing::new(payload);
                match wire::decode_output(&payload) {
                    Ok((watermark, bytes)) => {
                        let chunk = pty::OutputChunk::classify_at_source(
                            bytes.to_vec(),
                            watermark,
                            &control,
                        );
                        if outbox_tx.send(chunk).await.is_err() {
                            break;
                        }
                    }
                    Err(error) => {
                        tracing::warn!(%session_id, %error, "invalid worker output frame");
                        break;
                    }
                }
            }
            Ok(Some((wire::T_REPLAY, payload))) => {
                let payload = Zeroizing::new(payload);
                let waiter = pending.lock().expect("pending lock").pop_front();
                if let Some(waiter) = waiter {
                    let result = match wire::decode_replay(&payload) {
                        Ok((watermark, bytes)) => {
                            let replay = bytes.to_vec();
                            let barrier = pty::OutputChunk::source_barrier(watermark);
                            let _ = outbox_tx.send(barrier).await;
                            Ok(pty::WorkerReplay::new(watermark, replay))
                        }
                        Err(error) => Err(error),
                    };
                    send_replay_result(waiter, result);
                }
            }
            Ok(Some((wire::T_REPLAY2, payload))) => {
                let payload = Zeroizing::new(payload);
                let waiter = pending.lock().expect("pending lock").pop_front();
                if let Some(waiter) = waiter {
                    let result = match wire::decode_replay2(&payload) {
                        Ok((watermark, anchor, bytes)) => {
                            let replay = bytes.to_vec();
                            let barrier = pty::OutputChunk::source_barrier(watermark);
                            let _ = outbox_tx.send(barrier).await;
                            Ok(pty::WorkerReplay::new_with_history(
                                watermark,
                                replay,
                                (anchor.epoch, anchor.offset),
                            ))
                        }
                        Err(error) => Err(error),
                    };
                    send_replay_result(waiter, result);
                }
            }
            Ok(Some((wire::T_HISTORY, payload))) => {
                let payload = Zeroizing::new(payload);
                match wire::decode_history(&payload) {
                    Ok((anchor, bytes)) => {
                        control
                            .route_history(anchor.epoch, Some(anchor.offset), bytes)
                            .await;
                    }
                    Err(error) => {
                        tracing::warn!(%session_id, %error, "invalid worker history frame");
                    }
                }
            }
            Ok(Some((wire::T_HISTORY_WIPE, payload))) => {
                let payload = Zeroizing::new(payload);
                match wire::decode_history_wipe(&payload) {
                    Ok(epoch) => control.route_history(epoch, None, &[]).await,
                    Err(error) => {
                        tracing::warn!(%session_id, %error, "invalid worker history wipe frame");
                    }
                }
            }
            Ok(Some((wire::T_FOREGROUND, payload))) => match wire::decode_foreground(&payload) {
                Ok(basename) => control.note_foreground(session_id, basename).await,
                Err(error) => {
                    tracing::warn!(%session_id, %error, "invalid worker foreground frame");
                }
            },
            Ok(Some((wire::T_EXIT, payload))) => {
                let payload = Zeroizing::new(payload);
                let info: wire::ExitInfo = wire::decode_json(&payload).unwrap_or(wire::ExitInfo {
                    exit_code: None,
                    signal: None,
                });
                if let Some(tx) = exit_tx.take() {
                    let _ = tx.send(ExitReason {
                        exit_code: info.exit_code,
                        signal: info.signal,
                    });
                }
                break;
            }
            Ok(Some((wire::T_ERROR, payload))) => {
                let payload = Zeroizing::new(payload);
                if let Ok(err) = wire::decode_json::<wire::WorkerError>(&payload) {
                    // History the worker can no longer read is reported once
                    // per session by the viewer replay that works around it
                    // (`SessionHandle::viewer_replay`), not on every request.
                    log_worker_error(session_id, &err.message);
                    if let Some(waiter) = pending.lock().expect("pending lock").pop_front() {
                        let _ = waiter.send(Err(anyhow::Error::new(
                            pty::WorkerReplayRefused::new(err.message),
                        )));
                    }
                }
            }
            Ok(Some((wire::T_HELLO, payload))) => {
                drop(Zeroizing::new(payload));
            }
            Ok(Some((other, payload))) => {
                drop(Zeroizing::new(payload));
                tracing::debug!(%session_id, frame_type = other, "ignoring worker frame");
            }
            Ok(None) | Err(_) => {
                // Connection lost without an Exit: distinguish "we dropped
                // the handle" (registry removal; exit already handled
                // elsewhere) from "worker vanished".
                if let Some(tx) = exit_tx.take() {
                    let _ = tx.send(ExitReason {
                        exit_code: None,
                        signal: Some("worker_lost".into()),
                    });
                }
                break;
            }
        }
    }
    alive.store(false, Ordering::Release);
    fail_pending_replays(&pending);
}

fn send_replay_result(waiter: ReplayWaiter, result: pty::WorkerReplayResult) {
    // WorkerReplay owns its zeroization, including the rejected-send value.
    let _ = waiter.send(result);
}

async fn connect_with_retry(
    worker_endpoint: &endpoint::Endpoint,
    timeout: Duration,
) -> Result<endpoint::SupervisorSideStream> {
    endpoint::connect_main(worker_endpoint, tokio::time::Instant::now() + timeout).await
}

fn cleanup_crashed_worker_endpoints(worker_endpoint: &endpoint::Endpoint) {
    let Ok(LockAttempt::Acquired(lock)) = endpoint::try_reserve_stale(worker_endpoint) else {
        return;
    };
    let _ = endpoint::remove_stale(worker_endpoint, &lock);
}

async fn read_hello(
    stream: &mut endpoint::SupervisorSideStream,
    expected_session_id: Uuid,
) -> Result<wire::Hello> {
    let frame = tokio::time::timeout(
        CONNECT_TIMEOUT,
        wire::read_frame_limited(stream, |frame_type| {
            (frame_type == wire::T_HELLO).then_some(MAX_HELLO_FRAME_BYTES)
        }),
    )
    .await
    .map_err(|_| anyhow!("timed out waiting for worker Hello"))??;
    let Some((wire::T_HELLO, payload)) = frame else {
        bail!("worker did not send Hello first");
    };
    let hello: wire::Hello = wire::decode_json(&payload)?;
    if hello.session_id != expected_session_id {
        bail!("worker Hello identity validation failed");
    }
    if hello.version != wire::PROTO_VERSION {
        bail!(
            "worker protocol version {} != supported {}",
            hello.version,
            wire::PROTO_VERSION
        );
    }
    Ok(hello)
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use tokio::net::UnixStream;

    #[test]
    fn longest_socket_leaf_tracks_the_real_lifecycle_name() {
        // The length guard is only correct while it matches the actual longest
        // socket the worker binds. A nil UUID gives the canonical 36 chars.
        let socket = std::path::Path::new("/x").join(format!("{}.sock", Uuid::nil()));
        let leaf = socket.with_extension("lifecycle.sock");
        let leaf = leaf.file_name().unwrap().to_string_lossy();
        assert!(leaf.ends_with(".lifecycle.sock"));
        assert_eq!(leaf.len(), LONGEST_SOCKET_LEAF_LEN);
    }

    #[test]
    fn macos_config_fallback_overflows_sun_path_but_linux_holds() {
        // The real macOS runtime fallback base. This is the regression the fix
        // exists for: its lifecycle socket is 107 bytes, past macOS's 103.
        let base = std::path::Path::new("/Users/jeremy/Library/Application Support/spawn/workers");
        let len = base.as_os_str().as_encoded_bytes().len();
        assert_eq!(len + 1 + LONGEST_SOCKET_LEAF_LEN, 107);
        assert!(!path_fits(len, 103), "must be rejected on macOS");
        assert!(path_fits(len, 107), "the same path is fine on Linux");
    }

    #[test]
    fn choose_worker_dir_diverts_only_when_the_preferred_base_overflows() {
        // Preferred base overflows → take the short dir; config thunk still runs
        // (no runtime dir) but its result is discarded for being too long.
        let short = PathBuf::from("/tmp/spawn-1/workers");
        let picked = choose_worker_dir(
            None,
            "",
            || {
                Ok(PathBuf::from(
                    "/Users/who/Library/Application Support/spawn/workers",
                ))
            },
            |_| false,
            || Ok(short.clone()),
        )
        .unwrap();
        assert_eq!(picked, short);

        // Runtime dir present and fits → keep it; neither fallback is touched.
        let picked = choose_worker_dir(
            Some(PathBuf::from("/run/user/1000")),
            "",
            || unreachable!("config dir must not be consulted when runtime dir is present"),
            |_| true,
            || unreachable!("short dir must not be built when the preferred base fits"),
        )
        .unwrap();
        assert_eq!(picked, PathBuf::from("/run/user/1000/spawn/workers"));

        // A per-root tag namespaces the shared runtime dir so two instances
        // under one OS user don't collide (and adopt each other's workers).
        let alice = choose_worker_dir(
            Some(PathBuf::from("/run/user/1000")),
            "-aabbccdd",
            || unreachable!(),
            |_| true,
            || unreachable!(),
        )
        .unwrap();
        assert_eq!(
            alice,
            PathBuf::from("/run/user/1000/spawn-aabbccdd/workers")
        );
    }

    #[test]
    fn config_root_tag_isolates_distinct_roots_and_is_empty_by_default() {
        assert_eq!(endpoint::root_tag_for(None), "");
        let alice = endpoint::root_tag_for(Some(std::ffi::OsStr::new("/srv/spawn/alice")));
        let bob = endpoint::root_tag_for(Some(std::ffi::OsStr::new("/srv/spawn/bob")));
        assert_ne!(alice, bob);
        assert!(alice.starts_with('-') && alice.len() == 9); // '-' + 8 hex
    }

    #[tokio::test]
    async fn hello_session_identity_is_validated_before_instance_trust() {
        let expected = Uuid::new_v4();
        let received = Uuid::new_v4();
        let (mut client, mut peer) = UnixStream::pair().unwrap();
        let writer = tokio::spawn(async move {
            wire::write_json_frame(
                &mut peer,
                wire::T_HELLO,
                &wire::Hello {
                    version: wire::PROTO_VERSION,
                    session_id: received,
                    instance_id: Uuid::new_v4(),
                    state: "running".into(),
                    pid: Some(10),
                    cols: 80,
                    rows: 24,
                    cwd: Some("/".into()),
                    history: false,
                },
            )
            .await
            .unwrap();
        });
        let error = read_hello(&mut client, expected)
            .await
            .unwrap_err()
            .to_string();
        assert_eq!(error, "worker Hello identity validation failed");
        assert!(!error.contains(&received.to_string()));
        writer.await.unwrap();
    }

    #[tokio::test]
    async fn unreachable_endpoint_error_does_not_echo_its_path() {
        let dir = tempfile::tempdir().unwrap();
        let private_name = "private-endpoint-name.sock";
        let worker_endpoint = endpoint::endpoint_for(dir.path(), "", Uuid::new_v4()).unwrap();
        let error = connect_with_retry(&worker_endpoint, Duration::from_millis(1))
            .await
            .unwrap_err()
            .to_string();
        assert_eq!(error, "worker endpoint unreachable");
        assert!(!error.contains(private_name));
    }

    #[test]
    fn replay_wipes_after_successful_send_then_receiver_cancellation() {
        let observed = Arc::new(std::sync::Mutex::new(Vec::new()));
        let probe = {
            let observed = Arc::clone(&observed);
            Arc::new(move |bytes: &[u8]| observed.lock().unwrap().extend_from_slice(bytes))
        };
        let (waiter, receiver) = oneshot::channel();
        send_replay_result(
            waiter,
            Ok(pty::WorkerReplay::with_wipe_probe(
                7,
                b"decrypted replay bytes".to_vec(),
                probe,
            )),
        );
        drop(receiver);
        let observed = observed.lock().unwrap();
        assert_eq!(observed.len(), b"decrypted replay bytes".len());
        assert!(observed.iter().all(|byte| *byte == 0));
    }

    #[tokio::test]
    async fn stalled_worker_socket_caps_and_rejects_fast_input() {
        let session_id = Uuid::new_v4();
        let (daemon_stream, worker_stream) = UnixStream::pair().expect("unix pair");
        let (read_half, write_half) = daemon_stream.into_split();
        drop(read_half);
        let (cmd_tx, cmd_rx) = mpsc::channel(pty::WORKER_COMMAND_QUEUE_DEPTH);
        let capacity_probe = cmd_tx.clone();
        let (outbox_tx, _outbox_rx) = mpsc::channel(pty::WORKER_OUTPUT_QUEUE_DEPTH);
        let alive = Arc::new(AtomicBool::new(true));
        let writer = tokio::spawn(run_writer(
            write_half,
            cmd_rx,
            Default::default(),
            Arc::clone(&alive),
            session_id,
        ));
        let handle = SessionHandle::new_worker(WorkerHandleParts {
            session_id,
            cwd: "/".into(),
            cmd_tx,
            lifecycle: pty::SessionLifecycle::new(
                PathBuf::from("/nonexistent/spawn-test-lifecycle.sock"),
                Uuid::new_v4(),
            ),
            alive,
            cols: 80,
            rows: 24,
            outbox_tx,
            control: ForwarderControl::new(),
        });

        let input = vec![b'i'; pty::MAX_WORKER_INPUT_BYTES];
        let mut rejected = None;
        for _ in 0..10_000 {
            if let Err(error) = handle.write_stdin(&input) {
                rejected = Some(error);
                break;
            }
            tokio::task::yield_now().await;
        }
        let rejected = rejected.expect("stalled worker input never reached the bounded queue");
        assert!(rejected.to_string().contains("queue full"));
        assert_eq!(
            capacity_probe.max_capacity(),
            pty::WORKER_COMMAND_QUEUE_DEPTH
        );
        assert_eq!(capacity_probe.capacity(), 0);

        drop(handle);
        drop(capacity_probe);
        drop(worker_stream);
        tokio::time::timeout(Duration::from_secs(3), writer)
            .await
            .expect("stalled writer did not stop")
            .unwrap();
    }

    #[tokio::test]
    async fn worker_output_emits_content_free_activity_without_status_filtering() {
        let session_id = Uuid::new_v4();
        let (daemon_stream, mut worker_stream) = UnixStream::pair().expect("unix pair");
        let (read_half, _write_half) = daemon_stream.into_split();

        let control = ForwarderControl::new();
        let (sink_tx, mut sink_rx) = mpsc::channel(4);
        control.set_sink(sink_tx).await;
        let (outbox_tx, outbox_rx) = mpsc::channel(pty::WORKER_OUTPUT_QUEUE_DEPTH);
        let forwarder = tokio::spawn(pty::run_forwarder(session_id, outbox_rx, control.clone()));
        let (exit_tx, _exit_rx) = oneshot::channel();
        let reader = tokio::spawn(run_reader(
            read_half,
            outbox_tx,
            control,
            exit_tx,
            Default::default(),
            Arc::new(AtomicBool::new(true)),
            session_id,
        ));

        wire::write_frame(
            &mut worker_stream,
            wire::T_OUTPUT,
            &wire::encode_output(5, b"12:34"),
        )
        .await
        .expect("worker output");
        let activity = sink_rx.recv().await.unwrap();
        assert!(activity.as_str().contains("session.activity"));
        assert!(!activity.as_str().contains("12:34"));
        assert!(sink_rx.try_recv().is_err());

        drop(worker_stream);
        reader.await.unwrap();
        forwarder.await.unwrap();
    }

    /// Wait for `needle` on the direct sink.
    ///
    /// Callers must register the sink BEFORE taking the replay whose absence
    /// of `needle` justifies this wait: a direct sink's origin is the
    /// forwarder offset at registration, so a byte routed between a replay
    /// snapshot and a later registration reaches neither and the wait starves.
    /// Sink-then-replay closes that gap — origins only grow, so every byte is
    /// ≤ the watermark (in the replay) or > the origin (on the sink).
    async fn collect_direct_until(
        rx: &mut mpsc::Receiver<pty::DirectPayload>,
        needle: &[u8],
    ) -> Vec<u8> {
        let mut acc = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            assert!(
                !remaining.is_zero(),
                "timed out waiting for {:?}; got {:?}",
                String::from_utf8_lossy(needle),
                String::from_utf8_lossy(&acc)
            );
            match tokio::time::timeout(remaining, rx.recv()).await {
                Ok(Some(chunk)) => {
                    acc.extend_from_slice(&chunk);
                    if acc.windows(needle.len()).any(|w| w == needle) {
                        return acc;
                    }
                }
                // Distinguish the two failures: a closed sink is a real defect,
                // a timeout is the deadline above. Reporting both as "closed"
                // sends the next reader hunting the wrong bug.
                Ok(None) => panic!(
                    "direct sink closed while waiting for {:?}; got {:?}",
                    String::from_utf8_lossy(needle),
                    String::from_utf8_lossy(&acc)
                ),
                Err(_) => panic!(
                    "timed out waiting for {:?}; got {:?}",
                    String::from_utf8_lossy(needle),
                    String::from_utf8_lossy(&acc)
                ),
            }
        }
    }

    /// Point the worker overrides at a short private directory and the built
    /// worker for one test; restores both when dropped.
    struct WorkerEnv {
        old_dir: Option<std::ffi::OsString>,
        old_bin: Option<std::ffi::OsString>,
        dir: tempfile::TempDir,
    }

    impl WorkerEnv {
        fn install(with_bin: bool) -> Self {
            let old_dir = std::env::var_os("SPAWND_WORKER_DIR");
            let old_bin = std::env::var_os("SPAWND_WORKER_BIN");
            let dir = tempfile::Builder::new()
                .prefix("spawn-wb-")
                .tempdir_in("/tmp")
                .expect("short tempdir");
            std::env::set_var("SPAWND_WORKER_DIR", dir.path());
            if with_bin {
                std::env::set_var("SPAWND_WORKER_BIN", built_worker_bin());
            }
            Self {
                old_dir,
                old_bin,
                dir,
            }
        }
    }

    impl Drop for WorkerEnv {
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

    /// The reservation file of a session days old is deleted by the OS temp
    /// cleaner while its worker holds the lock. A daemon that then fails to
    /// connect to that worker once must not take a lock on a new file as
    /// proof it crashed: that removed a live session's sockets for good, and
    /// let a second worker start for it and wipe its scrollback.
    #[tokio::test]
    async fn a_live_worker_whose_reservation_file_was_deleted_keeps_its_session() {
        let _env_lock = WORKER_TEST_ENV_LOCK.lock().await;
        let env = WorkerEnv::install(true);
        let session_id = Uuid::new_v4();
        let argv: Vec<String> = ["/bin/sh", "-c", "printf 'kept-alive\\n'; exec cat"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let mut env_vars = std::collections::BTreeMap::new();
        env_vars.insert(
            "PATH".to_string(),
            std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into()),
        );
        let spec = || pty::LaunchSpec {
            session_id,
            cwd: "/",
            cols: 80,
            rows: 24,
            argv: &argv,
            env: &env_vars,
        };
        let launched = launch(spec()).await.expect("worker launch");
        let lifecycle = launched.handle.lifecycle();
        let worker_endpoint = session_endpoint(env.dir.path(), session_id).unwrap();
        let lock = env.dir.path().join(format!("{session_id}.lock"));
        let segment = env
            .dir
            .path()
            .join(format!("{session_id}.scrollback"))
            .join("seg-00000001.log");
        assert!(lock.exists() && segment.exists());

        std::fs::remove_file(&lock).unwrap();
        // What `adopt` does after a connection attempt fails.
        cleanup_crashed_worker_endpoints(&worker_endpoint);
        assert!(
            socket_exists(session_id),
            "a live worker's socket was removed as stale"
        );
        assert!(
            env.dir
                .path()
                .join(format!("{session_id}.lifecycle.sock"))
                .exists(),
            "a live worker's lifecycle socket was removed as stale"
        );
        assert!(
            !lock.exists(),
            "a reservation file was created for a live worker"
        );

        let second = launch(spec()).await;
        let refusal = match second {
            Ok(_) => panic!("a second worker started for a live session"),
            Err(error) => error,
        };
        assert_eq!(refusal.to_string(), "worker endpoint is already owned");
        assert!(segment.exists(), "the live session's scrollback was wiped");

        // The session is still the first worker's, and reachable.
        drop(launched);
        tokio::time::sleep(Duration::from_millis(150)).await;
        let Some(Adopted::Running(adopted)) = adopt(session_id).await.expect("adopt") else {
            panic!("the live worker was lost");
        };
        let (ws_tx, mut ws_rx) = mpsc::channel(1024);
        adopted.handle.control.set_sink(ws_tx).await;
        tokio::spawn(async move { while ws_rx.recv().await.is_some() {} });
        let replay = adopted
            .handle
            .replay(1 << 20)
            .expect("replay request")
            .await
            .expect("replay response")
            .expect("replay");
        assert!(String::from_utf8_lossy(replay.bytes()).contains("kept-alive"));
        drop(replay);

        lifecycle
            .shutdown(wire::LifecycleSignal::Kill)
            .await
            .expect("KILL delivery");
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        while socket_exists(session_id) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "worker never exited"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// A session whose process ends while no spawnd is attached is not lost
    /// for want of a listener: its worker stays to hand over how it ended,
    /// and the spawnd that comes back collects that exit, not a session to
    /// attach. Then the worker is gone.
    #[tokio::test]
    async fn a_worker_whose_session_ended_while_spawnd_was_away_hands_over_its_exit() {
        let _env_lock = WORKER_TEST_ENV_LOCK.lock().await;
        let _env = WorkerEnv::install(true);
        let session_id = Uuid::new_v4();
        let argv: Vec<String> = ["/bin/sh", "-c", "sleep 1; exit 7"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let mut env_vars = std::collections::BTreeMap::new();
        env_vars.insert(
            "PATH".to_string(),
            std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into()),
        );
        let launched = launch(pty::LaunchSpec {
            session_id,
            cwd: "/",
            cols: 80,
            rows: 24,
            argv: &argv,
            env: &env_vars,
        })
        .await
        .expect("worker launch");
        // spawnd goes away while the session still runs, and is back after
        // the session ended (well inside the worker's minute).
        drop(launched);
        tokio::time::sleep(Duration::from_secs(3)).await;

        let reason = match adopt(session_id).await.expect("adopt") {
            Some(Adopted::Exited(Some(reason))) => reason,
            Some(Adopted::Exited(None)) => panic!("the worker's exit could not be read"),
            Some(Adopted::Running(_)) => panic!("an ended session was attached as running"),
            None => panic!("the worker left without handing over its exit"),
        };
        assert_eq!(reason.exit_code, Some(7));
        assert_eq!(reason.signal, None);
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        while socket_exists(session_id) {
            assert!(tokio::time::Instant::now() < deadline, "worker never left");
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    fn set_age(path: &std::path::Path, age: Duration) {
        let then = std::time::SystemTime::now() - age;
        std::fs::File::options()
            .write(true)
            .open(path)
            .unwrap()
            .set_times(
                std::fs::FileTimes::new()
                    .set_accessed(then)
                    .set_modified(then),
            )
            .unwrap();
    }

    fn modified_within(path: &std::path::Path, window: Duration) -> bool {
        let modified = std::fs::symlink_metadata(path).unwrap().modified().unwrap();
        std::time::SystemTime::now()
            .duration_since(modified)
            .is_ok_and(|age| age < window)
    }

    /// The refresh keeps a live worker's reservation and segments young, and
    /// touches nothing else: not a session without a socket, not a file of
    /// another name, not a link or its target, not a FIFO — and it creates
    /// nothing, not even a reservation file that is missing.
    #[test]
    fn refresh_touches_only_live_workers_own_files_and_creates_none() {
        let _env_lock = WORKER_TEST_ENV_LOCK.blocking_lock();
        let env = WorkerEnv::install(false);
        let dir = env.dir.path().to_path_buf();
        endpoint::ensure_private_dir(&dir).unwrap();
        let days = Duration::from_secs(5 * 24 * 60 * 60);
        let fresh = Duration::from_secs(60);

        let live = Uuid::new_v4();
        let _live_socket =
            std::os::unix::net::UnixListener::bind(dir.join(format!("{live}.sock"))).unwrap();
        let lock = dir.join(format!("{live}.lock"));
        std::fs::write(&lock, b"").unwrap();
        let scrollback = dir.join(format!("{live}.scrollback"));
        std::fs::create_dir(&scrollback).unwrap();
        let segments = [
            scrollback.join("seg-00000001.log"),
            scrollback.join("seg-00000002.log"),
        ];
        for segment in &segments {
            std::fs::write(segment, b"ciphertext").unwrap();
        }
        let other = scrollback.join("notes.txt");
        std::fs::write(&other, b"").unwrap();
        let outside = env.dir.path().join("outside");
        std::fs::write(&outside, b"").unwrap();
        let link = scrollback.join("seg-00000003.log");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        let fifo = scrollback.join("seg-00000004.log");
        nix::unistd::mkfifo(&fifo, nix::sys::stat::Mode::S_IRWXU).unwrap();

        // A session whose reservation file the cleaner already took.
        let reaped = Uuid::new_v4();
        let _reaped_socket =
            std::os::unix::net::UnixListener::bind(dir.join(format!("{reaped}.sock"))).unwrap();
        // Leftovers of a session with no worker socket.
        let dead = Uuid::new_v4();
        let dead_lock = dir.join(format!("{dead}.lock"));
        std::fs::write(&dead_lock, b"").unwrap();

        for path in [
            &lock,
            &segments[0],
            &segments[1],
            &other,
            &outside,
            &dead_lock,
        ] {
            set_age(path, days);
        }
        let link_before = std::fs::symlink_metadata(&link)
            .unwrap()
            .modified()
            .unwrap();
        let fifo_before = std::fs::symlink_metadata(&fifo)
            .unwrap()
            .modified()
            .unwrap();
        let entries_before = std::fs::read_dir(&dir).unwrap().count();

        assert!(is_temporary_location(&dir));
        assert_eq!(refresh_worker_files(), 3);

        for path in [&lock, &segments[0], &segments[1]] {
            assert!(
                modified_within(path, fresh),
                "{} was not refreshed",
                path.display()
            );
            let accessed = std::fs::metadata(path).unwrap().accessed().unwrap();
            assert!(std::time::SystemTime::now()
                .duration_since(accessed)
                .is_ok_and(|age| age < fresh));
        }
        for path in [&other, &outside, &dead_lock] {
            assert!(
                !modified_within(path, fresh),
                "{} was touched",
                path.display()
            );
        }
        assert_eq!(
            std::fs::symlink_metadata(&link)
                .unwrap()
                .modified()
                .unwrap(),
            link_before
        );
        assert_eq!(
            std::fs::symlink_metadata(&fifo)
                .unwrap()
                .modified()
                .unwrap(),
            fifo_before
        );
        assert!(!dir.join(format!("{reaped}.lock")).exists());
        assert!(!dir.join(format!("{reaped}.scrollback")).exists());
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), entries_before);

        // Elsewhere, nothing is touched at all.
        assert!(!is_temporary_location(std::path::Path::new(
            "/nonexistent-spawn-config/spawn/workers"
        )));
    }

    /// Full supervisor-side round trip through the exact plumbing the
    /// DataChannel path uses: launch → forwarder → direct sink, stdin via the
    /// handle, replay, drop-handle-then-adopt, shutdown → exit_rx.
    #[tokio::test]
    async fn worker_launch_adopt_and_priority_shutdown_roundtrip() {
        let _env_lock = WORKER_TEST_ENV_LOCK.lock().await;
        let old_dir = std::env::var_os("SPAWND_WORKER_DIR");
        let old_bin = std::env::var_os("SPAWND_WORKER_BIN");
        // Keep the explicit override below the smallest Unix `sun_path`
        // limit; macOS's default TMPDIR is itself long enough to overflow the
        // lifecycle socket leaf before the test reaches the launch contract.
        let dir = tempfile::Builder::new()
            .prefix("spawn-wb-")
            .tempdir_in("/tmp")
            .expect("short tempdir");
        std::env::set_var("SPAWND_WORKER_DIR", dir.path());
        std::env::set_var("SPAWND_WORKER_BIN", built_worker_bin());

        let session_id = Uuid::new_v4();
        let argv: Vec<String> = ["/bin/sh", "-c", "trap '' TERM; printf 'wb-hello\\n'; cat"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let mut env = std::collections::BTreeMap::new();
        env.insert(
            "PATH".to_string(),
            std::env::var("PATH").unwrap_or_else(|_| "/usr/bin:/bin".into()),
        );
        env.insert("TERM".to_string(), "xterm-256color".to_string());

        let launched = launch(pty::LaunchSpec {
            session_id,
            cwd: "/",
            cols: 80,
            rows: 24,
            argv: &argv,
            env: &env,
        })
        .await
        .expect("worker launch");
        assert!(launched.pid > 0);

        let duplicate = launch(pty::LaunchSpec {
            session_id,
            cwd: "/",
            cols: 80,
            rows: 24,
            argv: &argv,
            env: &env,
        })
        .await;
        let duplicate_error = match duplicate {
            Ok(_) => panic!("duplicate same-session launch unexpectedly succeeded"),
            Err(error) => error,
        };
        assert_eq!(
            duplicate_error.to_string(),
            "worker endpoint is already owned"
        );

        // Keep the forwarder unblocked the way a live WS session would.
        let (ws_tx, mut ws_rx) = mpsc::channel(1024);
        launched.handle.control.set_sink(ws_tx).await;
        tokio::spawn(async move { while ws_rx.recv().await.is_some() {} });

        // Sink first, replay second (see collect_direct_until): the shell's
        // startup output races the attach, and this order guarantees it lands
        // in the replay, on the sink, or both — never in the gap between.
        let mut direct = launched
            .handle
            .control
            .add_direct_sink("test-dc".into())
            .await;

        // Establish the same replay barrier used before a real DataChannel is
        // registered. Historical worker watermarks may predate this spawnd.
        let initial_replay_rx = launched.handle.replay(1 << 20).expect("replay req");
        let initial_replay = initial_replay_rx
            .await
            .expect("replay resp")
            .expect("replay ok");
        let initial_watermark = initial_replay.watermark();
        launched
            .handle
            .control
            .wait_source_offset(initial_watermark)
            .await;
        let initial_replay_has_hello =
            String::from_utf8_lossy(initial_replay.bytes()).contains("wb-hello");
        drop(initial_replay);

        if !initial_replay_has_hello {
            collect_direct_until(&mut direct.receiver, b"wb-hello").await;
        }
        // stdin through the handle reaches the PTY (cat echoes).
        launched.handle.write_stdin(b"ping-1\n").expect("stdin");
        collect_direct_until(&mut direct.receiver, b"ping-1").await;

        // Replay covers everything so far.
        let replay_rx = launched.handle.replay(1 << 20).expect("replay req");
        let replay = replay_rx.await.expect("replay resp").expect("replay ok");
        assert!(replay.watermark() > 0);
        let text = String::from_utf8_lossy(replay.bytes());
        assert!(text.contains("wb-hello"), "replay missing output: {text:?}");
        assert!(
            text.contains("ping-1"),
            "replay missing stdin echo: {text:?}"
        );
        drop(replay);

        // Simulate a spawnd restart: drop the handle, adopt the live worker.
        drop(launched);
        tokio::time::sleep(Duration::from_millis(150)).await;
        let Some(Adopted::Running(adopted)) = adopt(session_id).await.expect("adopt ok") else {
            panic!("worker should still be alive");
        };
        assert!(adopted.pid > 0);

        let (ws_tx, mut ws_rx) = mpsc::channel(1024);
        adopted.handle.control.set_sink(ws_tx).await;
        tokio::spawn(async move { while ws_rx.recv().await.is_some() {} });
        let adopted_replay_rx = adopted.handle.replay(1 << 20).expect("adopt replay req");
        let adopted_replay = adopted_replay_rx
            .await
            .expect("adopt replay resp")
            .expect("adopt replay ok");
        let adopted_watermark = adopted_replay.watermark();
        adopted
            .handle
            .control
            .wait_source_offset(adopted_watermark)
            .await;
        assert!(String::from_utf8_lossy(adopted_replay.bytes()).contains("ping-1"));
        drop(adopted_replay);
        let mut direct = adopted
            .handle
            .control
            .add_direct_sink("test-dc-2".into())
            .await;

        adopted.handle.write_stdin(b"ping-2\n").expect("stdin");
        collect_direct_until(&mut direct.receiver, b"ping-2").await;

        // Model the exact saturated spawnd ordinary-command boundary while
        // retaining the real adopted worker's independent lifecycle
        // capability. No command receiver is polled during TERM/KILL.
        let (stalled_cmd_tx, _stalled_cmd_rx) = mpsc::channel(pty::WORKER_COMMAND_QUEUE_DEPTH);
        for _ in 0..pty::WORKER_COMMAND_QUEUE_DEPTH {
            stalled_cmd_tx
                .try_send(WorkerCmd::Input(pty::DirectPayload::new(vec![
                    b'i';
                    pty::MAX_WORKER_INPUT_BYTES
                ])))
                .expect("fill ordinary command queue");
        }
        assert_eq!(stalled_cmd_tx.capacity(), 0);
        let (priority_outbox, _priority_outbox_rx) = mpsc::channel(pty::WORKER_OUTPUT_QUEUE_DEPTH);
        let priority_handle = SessionHandle::new_worker(WorkerHandleParts {
            session_id,
            cwd: "/".into(),
            cmd_tx: stalled_cmd_tx,
            lifecycle: adopted.handle.lifecycle(),
            alive: Arc::new(AtomicBool::new(true)),
            cols: 80,
            rows: 24,
            outbox_tx: priority_outbox,
            control: ForwarderControl::new(),
        });

        // Restart shutdown must not probe by connecting: a probe would become
        // the worker's current supervisor generation and fence this TERM.
        // The child ignores TERM, so the independent lifecycle path must
        // remain usable for KILL escalation even if ordinary commands stall.
        let lifecycle = priority_handle.lifecycle();
        lifecycle
            .shutdown(wire::LifecycleSignal::Term)
            .await
            .expect("TERM delivery");
        let mut exit_rx = adopted.exit_rx;
        assert!(
            tokio::time::timeout(Duration::from_millis(300), &mut exit_rx)
                .await
                .is_err(),
            "TERM unexpectedly stopped the signal-ignoring test child"
        );
        assert!(socket_exists(session_id));
        lifecycle
            .shutdown(wire::LifecycleSignal::Kill)
            .await
            .expect("KILL delivery");
        let reason = tokio::time::timeout(Duration::from_secs(15), exit_rx)
            .await
            .expect("exit timed out")
            .expect("exit_rx dropped");
        assert!(
            reason.exit_code.is_some() || reason.signal.is_some(),
            "exit reason should carry a code or signal: {reason:?}"
        );
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        while socket_exists(session_id) {
            assert!(
                tokio::time::Instant::now() < deadline,
                "worker socket never went away"
            );
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if let Some(replay_after_exit) = adopted.handle.replay(1 << 20) {
            assert!(
                !matches!(replay_after_exit.await, Ok(Ok(_))),
                "replay unexpectedly remained available after worker exit"
            );
        }
        match old_dir {
            Some(value) => std::env::set_var("SPAWND_WORKER_DIR", value),
            None => std::env::remove_var("SPAWND_WORKER_DIR"),
        }
        match old_bin {
            Some(value) => std::env::set_var("SPAWND_WORKER_BIN", value),
            None => std::env::remove_var("SPAWND_WORKER_BIN"),
        }
    }
}

// Last in the file on every platform: `mod tests` above is Unix-only, and
// Clippy refuses items after a test module (`items_after_test_module`).
#[cfg(test)]
mod built_worker_tests {
    use super::built_beside;
    use std::ffi::OsStr;

    /// Both places Cargo has kept a test binary lead to the same worker, and
    /// a profile directory without one leads nowhere rather than to some
    /// other file.
    #[test]
    fn the_built_worker_is_found_from_either_cargo_test_layout() {
        let target = tempfile::tempdir().unwrap();
        let profile = target.path().join("debug");
        let through_1_99 = profile.join("deps");
        let from_1_100 = profile
            .join("build")
            .join("spawnd")
            .join("47a0d17e")
            .join("out");
        std::fs::create_dir_all(&through_1_99).unwrap();
        std::fs::create_dir_all(&from_1_100).unwrap();
        let old_test = through_1_99.join("spawnd-6d610854");
        let new_test = from_1_100.join("spawnd-47a0d17e");
        assert_eq!(built_beside(&old_test, OsStr::new("spawn-worker")), None);
        assert_eq!(built_beside(&new_test, OsStr::new("spawn-worker")), None);

        // The worker's own intermediate output is not beside anything the
        // test binary sits under, and is not what is found.
        let worker_unit = profile
            .join("build")
            .join("spawnd")
            .join("f2563374")
            .join("out");
        std::fs::create_dir_all(&worker_unit).unwrap();
        std::fs::write(worker_unit.join("spawn-worker"), b"").unwrap();
        assert_eq!(built_beside(&new_test, OsStr::new("spawn-worker")), None);

        let worker = profile.join("spawn-worker");
        std::fs::write(&worker, b"").unwrap();
        assert_eq!(
            built_beside(&old_test, OsStr::new("spawn-worker")),
            Some(worker.clone())
        );
        assert_eq!(
            built_beside(&new_test, OsStr::new("spawn-worker")),
            Some(worker)
        );
    }

    /// The search ends at Cargo's target directory: a `spawn-worker` above
    /// it (a home directory, `/usr/local`) is never taken for the build's.
    #[test]
    fn the_built_worker_is_never_found_above_the_target_directory() {
        let above = tempfile::tempdir().unwrap();
        std::fs::write(above.path().join("spawn-worker"), b"").unwrap();
        // The default `target/`, and a CARGO_TARGET_DIR of any name, which
        // Cargo marks with CACHEDIR.TAG.
        for (target, tag) in [("target", false), ("ci-build", true)] {
            let target = above.path().join(target);
            let test = target.join("debug").join("deps").join("spawnd-6d610854");
            std::fs::create_dir_all(test.parent().unwrap()).unwrap();
            if tag {
                std::fs::write(
                    target.join("CACHEDIR.TAG"),
                    b"Signature: 8a477f597d28d172789f06886806bc55",
                )
                .unwrap();
            }
            assert_eq!(
                built_beside(&test, OsStr::new("spawn-worker")),
                None,
                "{}",
                target.display()
            );
            std::fs::write(target.join("debug").join("spawn-worker"), b"").unwrap();
            assert_eq!(
                built_beside(&test, OsStr::new("spawn-worker")),
                Some(target.join("debug").join("spawn-worker"))
            );
        }
    }
}
