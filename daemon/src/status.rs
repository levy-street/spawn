//! Human and JSON status across every local account instance.
//!
//! Every line here is about the *instance*: the daemon that is running for
//! it, the release it is pointed at, and whether the pair it runs matches.
//! The command producing the report is one more binary on the machine and
//! says so under `cli_version`; it never speaks for a daemon. On 2026-09-09 a
//! shared `spawnd status` reported its own version and "up to date" for an
//! instance whose daemon was a different build, refusing every new session.

use std::fmt::Write;
use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{Context, Result};
use serde::Serialize;

use crate::cli::StatusArgs;

#[derive(Debug, Serialize)]
struct StatusOutput {
    host: String,
    instances: Vec<InstanceStatus>,
}

#[derive(Debug, Serialize)]
struct InstanceStatus {
    account: String,
    config_dir: String,
    server: String,
    /// A stored daemon token exists; scripts test this instead of parsing the
    /// human layout (scripts/dev.sh, scripts/smoke-local-login.sh).
    signed_in: bool,
    connection: String,
    service: crate::service::ServiceStatus,
    sessions: usize,
    /// The RTC peer cap as the live daemon last reported it; absent without a
    /// live daemon, or from one that predates the gauge.
    #[serde(skip_serializing_if = "Option::is_none")]
    rtc_peers: Option<crate::state::RtcPeerGauge>,
    /// The age of the oldest live peer, and the retirements and refusals
    /// since the daemon started, by code, as the live daemon last reported
    /// them; absent without a live daemon, or from one that predates them.
    #[serde(skip_serializing_if = "Option::is_none")]
    rtc_outcomes: Option<crate::state::RtcPeerOutcomes>,
    /// The build this instance runs: its live daemon's, else the release it
    /// is pointed at, else — with neither — this command's own.
    version: String,
    update: String,
    host_key: Option<String>,
    browser_pins: usize,
    /// The build of the command printing this. Not the daemon's.
    cli_version: String,
    /// The daemon process alive for this instance, when there is one.
    running: Option<RunningBuild>,
    /// The release the instance is pointed at in the store, when it is.
    release: Option<SelectedRelease>,
    /// Where the instance launches from: `release store`, `legacy shared
    /// binary`, `custom path`, or `not running`.
    launch: String,
    /// Whether the running daemon's spawn-worker matches it.
    pair: String,
    /// The daemon's own support log (support_log.rs), which stays on this
    /// machine.
    #[serde(skip_serializing_if = "Option::is_none")]
    support_log: Option<String>,
    support_sharing: crate::support_store::SharingStatus,
}

#[derive(Debug, Serialize)]
struct RunningBuild {
    pid: u32,
    version: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    tree: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    exe: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    release: Option<String>,
    worker_mismatch: bool,
}

#[derive(Debug, Serialize)]
struct SelectedRelease {
    id: String,
    version: String,
    variant: String,
    dir: String,
}

pub async fn run(
    server_cli: Option<String>,
    args: StatusArgs,
    explicit_config: bool,
    verbose: u8,
) -> Result<()> {
    let host = hostname::get()
        .ok()
        .and_then(|value| value.into_string().ok())
        .unwrap_or_else(|| "unknown-host".into());
    let dirs = crate::lifecycle::selected_dirs(explicit_config)?;
    let mut instances = Vec::with_capacity(dirs.len());
    for dir in dirs {
        instances.push(inspect_instance(&dir, server_cli.clone()).await?);
    }
    let output = StatusOutput { host, instances };
    if args.json {
        println!("{}", serde_json::to_string_pretty(&output)?);
    } else {
        print!("{}", format_plain(&output, verbose));
    }
    Ok(())
}

/// What an instance runs and what it is pointed at, read from the machine
/// rather than assumed from the command. Shared with `doctor`.
pub(crate) struct InstanceBuild {
    config_dir: PathBuf,
    pub(crate) state: Option<crate::state::StateFile>,
    pub(crate) selected: Option<crate::install::Release>,
    /// The version to report for the instance.
    pub(crate) version: String,
    /// The daemon tree to judge the server's release against; `None` when
    /// the machine offers no way to know it.
    pub(crate) tree: Option<String>,
}

impl InstanceBuild {
    pub(crate) fn live(&self) -> Option<&crate::state::StateFile> {
        self.state
            .as_ref()
            .filter(|state| crate::state::daemon_state_is_live(&self.config_dir, state))
    }
}

pub(crate) fn instance_build(config_dir: &Path) -> InstanceBuild {
    let state = crate::state::read(config_dir).ok().flatten();
    let live = state
        .as_ref()
        .filter(|state| crate::state::daemon_state_is_live(config_dir, state));
    let selected = crate::install::layout_for_instance(config_dir)
        .ok()
        .and_then(|layout| crate::install::selected(&layout, config_dir).ok().flatten());
    let own_version = crate::version::build_version();
    let version = live
        .map(|state| state.version.clone())
        .or_else(|| {
            selected
                .as_ref()
                .map(|release| release.meta.version.clone())
        })
        .unwrap_or_else(|| own_version.clone());
    // A daemon that predates the heartbeat's `tree` field still has one thing
    // to go on: when it reports this command's commit — the variant segment
    // aside, a diagnostics build and its release share a tree — it is this
    // command's build. A dirty checkout's tree names nothing else's.
    let tree = live
        .and_then(|state| state.tree.clone())
        .or_else(|| {
            selected
                .as_ref()
                .map(|release| release.meta.tree.clone())
                .filter(|tree| !tree.is_empty())
        })
        .or_else(|| {
            (crate::install::base_version(&version) == crate::install::base_version(&own_version))
                .then(|| {
                    crate::version::daemon_tree()
                        .filter(|tree| !tree.ends_with("-dirty"))
                        .map(str::to_owned)
                })
                .flatten()
        });
    InstanceBuild {
        config_dir: config_dir.to_path_buf(),
        state,
        selected,
        version,
        tree,
    }
}

async fn inspect_instance(dir: &Path, server_cli: Option<String>) -> Result<InstanceStatus> {
    let _guard = crate::lifecycle::ConfigDirGuard::set(dir);
    let stored = crate::creds::load().context("loading stored credentials")?;
    let server = crate::config::server_url_for_instance(server_cli, stored.server_url.as_deref())?;
    let build = instance_build(dir);
    let heartbeat = build.state.as_ref();
    let connection = connection_text(dir, heartbeat);
    let sessions = heartbeat.map_or(0, |state| state.sessions);
    let rtc_peers = build.live().and_then(|state| state.rtc_peers);
    let rtc_outcomes = build.live().and_then(|state| state.rtc_outcomes.clone());
    let update = release_state(&server, build.tree.as_deref()).await;
    let host_key = crate::creds::host_identity(&stored)?.map(|identity| identity.fingerprint);
    let running = build.live().map(|state| RunningBuild {
        pid: state.pid,
        version: state.version.clone(),
        tree: state.tree.clone(),
        exe: state.exe.clone(),
        release: state.release.clone(),
        worker_mismatch: state.worker_mismatch,
    });
    let release = build.selected.as_ref().map(|release| SelectedRelease {
        id: release.meta.id.clone(),
        version: release.meta.version.clone(),
        variant: release.meta.variant.clone(),
        dir: release.dir.display().to_string(),
    });
    let launch = launch_text(build.live());
    let pair = pair_text(
        build.live().map(pair_verdict),
        &crate::service::restart_command(dir),
    );
    let support_log = crate::support_log::current_path(dir)
        .ok()
        .map(|path| path.display().to_string());
    let support_config = dir.to_owned();
    let support_trust = crate::support::Trust::from_record(&stored);
    // Sharing inspection only reads existing support files.
    let support_sharing = if let Some(worker) = crate::support_io::Worker::process() {
        worker
            .run(
                tokio::time::Instant::now() + crate::support_io::IO_DEADLINE,
                move || {
                    crate::support_log::support_dir(&support_config)
                        .ok()
                        .map(|path| {
                            let mut sharing = crate::support_store::status(
                                &support_config,
                                &support_trust,
                                &path,
                            );
                            sharing.runtime = crate::state::read(&support_config)
                                .ok()
                                .flatten()
                                .filter(|state| {
                                    crate::state::daemon_state_is_live(&support_config, state)
                                })
                                .and_then(|state| {
                                    state
                                        .support_runtime
                                        .map(crate::support::RuntimeStatus::today)
                                });
                            if sharing.runtime.is_none_or(|state| state.denied.is_some()) {
                                sharing.enabled = false;
                            }
                            sharing
                        })
                        .unwrap_or_default()
                },
            )
            .await
            .unwrap_or_default()
    } else {
        Default::default()
    };
    Ok(InstanceStatus {
        account: dir
            .file_name()
            .map(|name| name.to_string_lossy().into_owned())
            .unwrap_or_else(|| "default".into()),
        config_dir: dir.display().to_string(),
        server: server.to_string(),
        signed_in: stored.is_logged_in(),
        connection,
        service: crate::service::status(dir),
        sessions,
        rtc_peers,
        rtc_outcomes,
        version: build.version,
        update,
        host_key,
        browser_pins: stored.browser_pins().len(),
        cli_version: crate::version::build_version(),
        running,
        release,
        launch,
        pair,
        support_log,
        support_sharing,
    })
}

/// Where the live daemon was launched from, as the machine reports it: the
/// process's own executable on Linux, the path it recorded elsewhere.
fn launch_text(live: Option<&crate::state::StateFile>) -> String {
    let Some(state) = live else {
        return "not running".into();
    };
    let exe = crate::install::live_exe(state.pid)
        .map(|(exe, _)| exe)
        .or_else(|| state.exe.as_deref().map(PathBuf::from));
    match exe {
        Some(exe) => match crate::install::provenance_of(&exe) {
            crate::install::Provenance::Store { .. } => "release store".into(),
            crate::install::Provenance::Legacy { .. }
                if crate::install::is_shared_legacy_pair(&exe) =>
            {
                "legacy shared binary".into()
            }
            crate::install::Provenance::Legacy { .. } => "hand-placed pair".into(),
            crate::install::Provenance::Unmanaged => "custom path".into(),
        },
        None => "unknown".into(),
    }
}

/// Whether a running daemon's worker is its own. `status` and `doctor` both
/// say this one verdict.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum PairVerdict {
    Matches,
    /// The daemon says so itself and refuses new sessions.
    Refusing,
    /// The executable was replaced on disk under the running process.
    Replaced,
    /// The pair beside the daemon is another build's.
    OtherBuild {
        found: String,
        running: String,
    },
    /// No usable worker beside the daemon.
    NoWorker(String),
    /// A daemon too old to record any of this, where the kernel cannot say.
    Unknown,
}

/// The daemon's own verdict first, then — where the machine can say which
/// executable the process runs — whether that file was replaced under it and
/// whether the worker beside it is the same build.
pub(crate) fn pair_verdict(state: &crate::state::StateFile) -> PairVerdict {
    if state.worker_mismatch {
        return PairVerdict::Refusing;
    }
    let exe = match crate::install::live_exe(state.pid) {
        Some((_, true)) => return PairVerdict::Replaced,
        Some((exe, false)) => Some(exe),
        None => state.exe.as_deref().map(PathBuf::from),
    };
    let Some(exe) = exe else {
        return PairVerdict::Unknown;
    };
    let worker = exe.with_file_name(crate::platform::executable_name("spawn-worker"));
    match crate::install::probe_pair(&exe, &worker) {
        Ok(identity) if identity.version == state.version => PairVerdict::Matches,
        Ok(identity) => PairVerdict::OtherBuild {
            found: identity.version,
            running: state.version.clone(),
        },
        Err(error) => PairVerdict::NoWorker(format!("{error:#}")),
    }
}

fn pair_text(verdict: Option<PairVerdict>, restart: &str) -> String {
    match verdict {
        None => "not running".into(),
        Some(PairVerdict::Matches) => "matches".into(),
        Some(PairVerdict::Refusing) => {
            format!("MISMATCH — new sessions are refused; restart: {restart}")
        }
        Some(PairVerdict::Replaced) => {
            format!("daemon binary was replaced on disk; restart: {restart}")
        }
        Some(PairVerdict::OtherBuild { found, running }) => format!(
            "MISMATCH — the pair beside the daemon is {found} but the daemon is {running}; restart: {restart}"
        ),
        Some(PairVerdict::NoWorker(_)) => {
            format!("MISMATCH — no matching spawn-worker beside the daemon; restart: {restart}")
        }
        Some(PairVerdict::Unknown) => "unknown (this daemon predates the pair report)".into(),
    }
}

fn connection_text(config_dir: &Path, state: Option<&crate::state::StateFile>) -> String {
    let Some(state) = state.filter(|state| crate::state::daemon_state_is_live(config_dir, state))
    else {
        return "not running — start with: spawnd reconnect".into();
    };
    live_connection_text(state)
}

fn live_connection_text(state: &crate::state::StateFile) -> String {
    if state.connected {
        let age = state
            .connected_at
            .as_deref()
            .and_then(crate::state::parse_rfc3339_seconds)
            .map(format_age)
            .unwrap_or_else(|| "duration unknown".into());
        return format!("connected · {age} · last error: none");
    }
    match state.last_error.as_ref() {
        Some(error) if error.kind == "auth" && error.detail == "token_revoked" => {
            let mut message = String::from(
                "The server no longer accepts this machine's login. To renew it, run spawnd login --no-run with the same --config-dir and --server options this SPAWN D instance runs with. If this machine was removed from your account, pair it again.",
            );
            if let Some(next) = &error.next_attempt_at {
                let _ = write!(message, " Next attempt at {next}.");
            }
            message
        }
        Some(error) if error.kind == "auth" => {
            "rejected by server (signed out) — fix with: spawnd login".into()
        }
        Some(error) => format!(
            "retrying ({}: {}) — see: spawnd doctor",
            error.kind, error.detail
        ),
        None => "retrying — see: spawnd doctor".into(),
    }
}

fn format_age(connected_at: i64) -> String {
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs() as i64;
    format_seconds(now.saturating_sub(connected_at).max(0) as u64)
}

fn format_seconds(seconds: u64) -> String {
    if seconds < 60 {
        "under 1 min".into()
    } else if seconds < 3_600 {
        format!("{} min", seconds / 60)
    } else if seconds < 86_400 {
        format!("{} h", seconds / 3_600)
    } else {
        format!("{} d", seconds / 86_400)
    }
}

/// Compare the server's release with the tree *this instance* runs.
async fn release_state(server: &url::Url, instance_tree: Option<&str>) -> String {
    let Some(instance_tree) = instance_tree else {
        return "unknown (this daemon does not report its build)".into();
    };
    match crate::update::published(server, Duration::from_secs(3)).await {
        Ok(Some(release)) if release.tree == instance_tree => "up to date".into(),
        Ok(Some(_)) => "update available".into(),
        Ok(None) | Err(_) => "unknown".into(),
    }
}

fn format_plain(output: &StatusOutput, verbose: u8) -> String {
    let mut text = String::new();
    for (index, instance) in output.instances.iter().enumerate() {
        if index > 0 {
            text.push('\n');
        }
        let _ = writeln!(text, "SPAWN D on {}", output.host);
        let _ = writeln!(text, "  account      {}", instance.account);
        let _ = writeln!(text, "  server       {}", instance.server);
        let _ = writeln!(text, "  connection   {}", instance.connection);
        let service = if instance.service.running {
            format!("running ({})", instance.service.name)
        } else if instance.service.installed {
            format!("stopped ({})", instance.service.name)
        } else {
            "not installed".into()
        };
        let _ = writeln!(text, "  service      {service}");
        let _ = writeln!(text, "  sessions     {} running", instance.sessions);
        if let Some(peers) = instance.rtc_peers {
            let _ = writeln!(
                text,
                "  peers        {} of {} in use · {} closing · {} host closing",
                peers.in_use, peers.cap, peers.closing, peers.host_closing
            );
        }
        if let Some(outcomes) = &instance.rtc_outcomes {
            let oldest = outcomes
                .oldest_secs
                .map_or_else(|| "none live".into(), format_seconds);
            let _ = writeln!(text, "               oldest peer {oldest}");
            let _ = writeln!(
                text,
                "               retired since start: {}",
                counts_text(&outcomes.retired)
            );
            let _ = writeln!(
                text,
                "               refused since start: {}",
                counts_text(&outcomes.refused)
            );
        }
        let _ = writeln!(
            text,
            "  version      {} · {}",
            instance.version, instance.update
        );
        match &instance.release {
            Some(release) => {
                let _ = writeln!(
                    text,
                    "  release      {} ({}) · {}",
                    release.id, release.variant, release.dir
                );
            }
            None => {
                let _ = writeln!(
                    text,
                    "  release      none selected · launch: {}",
                    instance.launch
                );
            }
        }
        let _ = writeln!(text, "  pair         {}", instance.pair);
        let fingerprint = instance.host_key.as_deref().unwrap_or("(none)");
        let shown = if verbose > 0 {
            fingerprint.to_string()
        } else {
            abbreviate(fingerprint)
        };
        let _ = writeln!(text, "  host key     {shown}");
        let _ = writeln!(text, "  browser pins {}", instance.browser_pins);
        let sharing = &instance.support_sharing;
        let _ = writeln!(
            text,
            "  sharing      {}",
            if sharing.enabled { "on" } else { "off" }
        );
        if let (Some(device), Some(at)) = (sharing.signer_device_id, sharing.issued_at_ms) {
            let _ = writeln!(
                text,
                "               approved by device {device} at {at} ms since Unix epoch"
            );
        }
        if sharing.account_unproven {
            let _ = writeln!(
                text,
                "               unavailable until a device approval proves the account"
            );
        }
        if let Some(runtime) = sharing
            .runtime
            .filter(|r| r.denied.is_some() || r.dropped_requests > 0)
        {
            if let Some(reason) = runtime.denied {
                let _ = writeln!(
                    text,
                    "               {}; restarting SPAWN D on this machine clears it",
                    reason.reason()
                );
            }
            let _ = writeln!(
                text,
                "               {} collection requests dropped today",
                runtime.dropped_requests
            );
        }
        if sharing.server_off {
            let _ = writeln!(text, "               the server switched sharing off");
        }
        for receipt in &sharing.recent {
            let outcome = serde_json::to_value(receipt.outcome).unwrap_or_default();
            let _ = writeln!(
                text,
                "  collection   {} · {} · {} · {} bytes · {} lines · {} seconds",
                receipt.time,
                receipt.request_id,
                outcome.as_str().unwrap_or("failed"),
                receipt.bytes,
                receipt.lines,
                receipt.window
            );
        }
        if let Some(path) = &instance.support_log {
            let _ = writeln!(text, "  support log  {path} · kept on this machine");
        }
    }
    let others = output.instances.len().saturating_sub(1);
    if others == 0 {
        text.push_str("\nOther instances on this machine: none\n");
    } else {
        let _ = writeln!(text, "\nOther instances on this machine: {others}");
    }
    let _ = writeln!(
        text,
        "This command: spawnd {}",
        crate::version::build_version()
    );
    text
}

/// Counts by code, most first: `superseded 12 · disconnected 3`, or `none`.
fn counts_text(counts: &std::collections::BTreeMap<String, u64>) -> String {
    let mut sorted: Vec<_> = counts.iter().filter(|(_, count)| **count > 0).collect();
    if sorted.is_empty() {
        return "none".into();
    }
    sorted.sort_by(|a, b| b.1.cmp(a.1).then_with(|| a.0.cmp(b.0)));
    sorted
        .iter()
        .map(|(code, count)| format!("{code} {count}"))
        .collect::<Vec<_>>()
        .join(" · ")
}

fn abbreviate(value: &str) -> String {
    if value.chars().count() <= 16 {
        return value.to_owned();
    }
    format!("{}…", value.chars().take(16).collect::<String>())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn state(version: &str, exe: Option<&str>, worker_mismatch: bool) -> crate::state::StateFile {
        crate::state::StateFile {
            support_runtime: None,
            pid: std::process::id(),
            process_started_100ns: None,
            task_breakaway_denied: None,
            version: version.into(),
            connected: false,
            connected_at: None,
            server: "https://spawnd.dev".into(),
            last_error: Some(crate::state::LastError {
                kind: "auth".into(),
                detail: "token_revoked".into(),
                at: "2026-08-25T00:00:00Z".into(),
                next_attempt_at: None,
            }),
            sessions: 1,
            tree: None,
            build_counter: None,
            exe: exe.map(str::to_owned),
            release: None,
            worker_mismatch,
            rtc_peers: Some(crate::state::RtcPeerGauge {
                in_use: 3,
                closing: 1,
                host_closing: 0,
                cap: 128,
            }),
            rtc_outcomes: None,
        }
    }

    #[test]
    fn auth_heartbeat_has_the_exact_status_remedy() {
        let remedy = "The server no longer accepts this machine's login. To renew it, run spawnd login --no-run with the same --config-dir and --server options this SPAWN D instance runs with. If this machine was removed from your account, pair it again.";
        let mut heartbeat = state("0.1.0", None, false);
        assert_eq!(live_connection_text(&heartbeat), remedy);
        heartbeat.last_error.as_mut().unwrap().next_attempt_at =
            Some("2026-08-25T00:05:00Z".into());
        assert_eq!(
            live_connection_text(&heartbeat),
            format!("{remedy} Next attempt at 2026-08-25T00:05:00Z.")
        );
        heartbeat.last_error.as_mut().unwrap().detail = "token_expired".into();
        assert_eq!(
            live_connection_text(&heartbeat),
            "rejected by server (signed out) — fix with: spawnd login"
        );
    }

    /// The incident line: a running daemon whose worker no longer matches is
    /// named as such, with the remedy, whatever build this command is.
    #[test]
    fn the_pair_verdict_comes_from_the_daemon_not_the_command() {
        let pair_text = |live: Option<&crate::state::StateFile>| {
            super::pair_text(live.map(pair_verdict), "RESTART")
        };
        assert_eq!(pair_text(None), "not running");
        assert_eq!(
            pair_text(Some(&state(
                "0.1.0+gx.diagnostics",
                Some("/x/spawnd"),
                true
            ))),
            "MISMATCH — new sessions are refused; restart: RESTART"
        );
        // A live process with no recorded executable: Linux asks the kernel,
        // and this test process has no spawn-worker beside it.
        let verdict = pair_text(Some(&state("0.1.0", None, false)));
        assert!(
            verdict.starts_with("unknown") || verdict.starts_with("MISMATCH"),
            "{verdict}"
        );
    }

    #[test]
    fn plain_status_format_is_stable() {
        let output = StatusOutput {
            host: "mac-studio".into(),
            instances: vec![InstanceStatus {
                account: "9f1c2d3e".into(),
                config_dir: "/tmp/spawn/9f1c2d3e".into(),
                server: "https://spawnd.dev/".into(),
                signed_in: true,
                connection: "connected · 42 min · last error: none".into(),
                service: crate::service::ServiceStatus {
                    installed: true,
                    running: true,
                    name: "launchd app.spawn.spawnd.3f9ac3e1".into(),
                    manager: None,
                    stdout_log: None,
                    stderr_log: None,
                },
                sessions: 2,
                rtc_peers: Some(crate::state::RtcPeerGauge {
                    in_use: 5,
                    closing: 1,
                    host_closing: 2,
                    cap: 128,
                }),
                rtc_outcomes: Some(crate::state::RtcPeerOutcomes {
                    oldest_secs: Some(3 * 3_600 + 5),
                    retired: [("disconnected", 3), ("superseded", 12), ("ice_failed", 3)]
                        .into_iter()
                        .map(|(code, count)| (code.to_owned(), count))
                        .collect(),
                    refused: Default::default(),
                }),
                version: "0.4.2+gabc.diagnostics".into(),
                update: "up to date".into(),
                host_key: Some("SHA256:Yr0kQmVd12345678".into()),
                browser_pins: 3,
                cli_version: "0.4.2+gabc".into(),
                running: Some(RunningBuild {
                    pid: 42,
                    version: "0.4.2+gabc.diagnostics".into(),
                    tree: Some("t".repeat(40)),
                    exe: Some(
                        "/Users/x/.local/lib/spawn/releases/0.4.2+gabc.diagnostics-1234abcd/spawnd"
                            .into(),
                    ),
                    release: Some("0.4.2+gabc.diagnostics-1234abcd".into()),
                    worker_mismatch: false,
                }),
                release: Some(SelectedRelease {
                    id: "0.4.2+gabc.diagnostics-1234abcd".into(),
                    version: "0.4.2+gabc.diagnostics".into(),
                    variant: "diagnostics".into(),
                    dir: "/Users/x/.local/lib/spawn/releases/0.4.2+gabc.diagnostics-1234abcd"
                        .into(),
                }),
                launch: "release store".into(),
                pair: "matches".into(),
                support_sharing: Default::default(),
                support_log: Some(
                    "/Users/x/.local/state/spawn/logs/3f9ac3e1/support/support.jsonl".into(),
                ),
            }],
        };
        let plain = format_plain(&output, 0);
        assert!(plain.starts_with("SPAWN D on mac-studio\n"));
        assert!(plain.contains("  connection   connected · 42 min · last error: none\n"));
        assert!(plain.contains("  service      running (launchd app.spawn.spawnd.3f9ac3e1)\n"));
        // The version line is the instance's daemon, and the release line
        // names what it is pointed at; the command's own build is one line
        // at the end, never mistaken for either.
        assert!(plain.contains("  sessions     2 running\n"));
        assert!(plain.contains(
            "  peers        5 of 128 in use · 1 closing · 2 host closing\n               oldest peer 3 h\n               retired since start: superseded 12 · disconnected 3 · ice_failed 3\n               refused since start: none\n  version"
        ));
        assert!(plain.contains("  version      0.4.2+gabc.diagnostics · up to date\n"));
        assert!(plain.contains(
            "  release      0.4.2+gabc.diagnostics-1234abcd (diagnostics) · /Users/x/.local/lib/spawn/releases/0.4.2+gabc.diagnostics-1234abcd\n"
        ));
        assert!(plain.contains("  pair         matches\n"));
        assert!(plain.contains(
            "  support log  /Users/x/.local/state/spawn/logs/3f9ac3e1/support/support.jsonl · kept on this machine\n"
        ));
        assert!(plain.contains("Other instances on this machine: none\n"));
        assert!(plain.ends_with(&format!(
            "This command: spawnd {}\n",
            crate::version::build_version()
        )));

        let json = serde_json::to_value(&output).unwrap();
        assert_eq!(json["host"], "mac-studio");
        assert_eq!(json["instances"][0]["sessions"], 2);
        assert_eq!(json["instances"][0]["rtc_peers"]["in_use"], 5);
        assert_eq!(json["instances"][0]["rtc_peers"]["closing"], 1);
        assert_eq!(json["instances"][0]["rtc_peers"]["host_closing"], 2);
        assert_eq!(json["instances"][0]["rtc_peers"]["cap"], 128);
        assert_eq!(json["instances"][0]["rtc_outcomes"]["oldest_secs"], 10_805);
        assert_eq!(
            json["instances"][0]["rtc_outcomes"]["retired"]["superseded"],
            12
        );
        assert_eq!(
            json["instances"][0]["rtc_outcomes"]["refused"],
            serde_json::json!({})
        );
        assert_eq!(json["instances"][0]["service"]["running"], true);
        assert_eq!(json["instances"][0]["browser_pins"], 3);
        assert_eq!(json["instances"][0]["version"], "0.4.2+gabc.diagnostics");
        assert_eq!(json["instances"][0]["cli_version"], "0.4.2+gabc");
        assert_eq!(json["instances"][0]["running"]["worker_mismatch"], false);
        assert_eq!(json["instances"][0]["release"]["variant"], "diagnostics");
        assert_eq!(json["instances"][0]["launch"], "release store");
        assert_eq!(
            json["instances"][0]["support_log"],
            "/Users/x/.local/state/spawn/logs/3f9ac3e1/support/support.jsonl"
        );
    }

    #[test]
    fn unproven_account_explains_unavailable_sharing_without_a_signer() {
        let tmp = crate::support_log::capture::private_tempdir();
        let (mut trust, _) = crate::support::tests::fixture();
        trust.account = None;
        let sharing = crate::support_store::status(tmp.path(), &trust, &tmp.path().join("support"));
        assert!(sharing.account_unproven);
        assert!(sharing.signer_device_id.is_none());
        let output = StatusOutput {
            host: "host".into(),
            instances: vec![InstanceStatus {
                account: "account".into(),
                config_dir: tmp.path().display().to_string(),
                server: "https://spawnd.dev/".into(),
                signed_in: true,
                connection: "connected".into(),
                service: crate::service::ServiceStatus {
                    installed: false,
                    running: false,
                    name: String::new(),
                    manager: None,
                    stdout_log: None,
                    stderr_log: None,
                },
                sessions: 0,
                rtc_peers: None,
                rtc_outcomes: None,
                version: "0.1.0".into(),
                update: String::new(),
                host_key: None,
                browser_pins: 1,
                cli_version: "0.1.0".into(),
                running: None,
                release: None,
                launch: String::new(),
                pair: String::new(),
                support_sharing: sharing,
                support_log: None,
            }],
        };
        let plain = format_plain(&output, 0);
        assert!(plain.contains(
            "  sharing      off\n               unavailable until a device approval proves the account\n"
        ));
        // A daemon that reports no outcomes adds no line for them.
        assert!(!plain.contains("oldest peer"));
        assert!(!plain.contains("since start"));
        assert!(!plain.contains("approved by device"));
    }

    #[test]
    fn windows_service_diagnostics_keep_exact_manager_name_and_log_fields() {
        let service = crate::service::ServiceStatus {
            installed: true,
            running: true,
            name: "SPAWN D spawnd-deadbeef".into(),
            manager: Some("task-scheduler".into()),
            stdout_log: Some(r"C:\Users\alice\AppData\Local\spawn\logs\deadbeef\spawnd.log".into()),
            stderr_log: Some(r"C:\Users\alice\AppData\Local\spawn\logs\deadbeef\spawnd.log".into()),
        };

        let json = serde_json::to_value(service).unwrap();
        assert_eq!(json["manager"], "task-scheduler");
        assert_eq!(json["name"], "SPAWN D spawnd-deadbeef");
        assert_eq!(json["stdout_log"], json["stderr_log"]);
    }
}
