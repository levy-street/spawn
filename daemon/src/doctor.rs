//! `spawnd doctor`: ordered, actionable local health checks.
//!
//! Two halves, so that neither can drift on its own. `Facts::gather` looks:
//! it repairs nothing and changes no setting, credential or daemon, though the
//! shared code it runs leaves the traces it always does — loading credentials
//! creates `.credentials.lock` and removes stale temporary files, and asking
//! whether updates can be installed creates the release store's directories and
//! writes and deletes a probe file in them. It asks the code the daemon itself
//! runs on — its routes (`routes.rs`), its sign-in handshake
//! (`ws::ask_sign_in`), its instance discovery, provenance, service state and
//! update conditions — never a copy. The judges below turn those facts into
//! verdicts and do nothing else, so every verdict is a unit test. The list in
//! `checks!` is the whole report: a check added there without a failing case
//! does not compile under test, and `scripts/test-doctor.sh` holds the whole
//! command to a healthy daemon and real server, where nothing may fail or
//! warn.
//!
//! A failure or a warning always carries the fix, and a fix is only ever the
//! remedy for what was measured. What cannot be told is a skip that says so.

use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime};

use serde::Serialize;
use sha2::Digest;

use crate::cli::DoctorArgs;
use crate::install::Provenance;
use crate::routes::Transport;
use crate::status::PairVerdict;
use crate::update::{BlockReason, PendingUpdate};
use crate::ws::{AuthRefusal, SignInAnswer};

#[derive(Debug, Clone, Copy, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum CheckStatus {
    Ok,
    Warn,
    Fail,
    Skip,
}

#[derive(Debug, Serialize)]
pub struct Check {
    id: u8,
    name: &'static str,
    status: CheckStatus,
    detail: String,
    fix: Option<String>,
    /// Which instance a check is about, when the report covers several.
    #[serde(skip_serializing_if = "Option::is_none")]
    instance: Option<String>,
}

/// An instance the report covers, and where it keeps its state.
#[derive(Debug, Serialize)]
struct Instance {
    instance: String,
    config_dir: String,
}

#[derive(Debug, Serialize)]
pub struct DoctorOutput {
    host: String,
    version: String,
    instances: Vec<Instance>,
    checks: Vec<Check>,
    problems: usize,
}

pub async fn run(
    server_cli: Option<String>,
    args: DoctorArgs,
    explicit_config: bool,
) -> anyhow::Result<()> {
    if !args.json {
        crate::tui::print_logo();
    }
    let spinner = crate::tui::Spinner::start("running health checks");
    let output = inspect_all(server_cli, explicit_config).await?;
    spinner.finish(output.problems == 0, "health checks complete");
    if args.json {
        println!("{}", serde_json::to_string_pretty(&output)?);
    } else {
        println!("{}", crate::tui::console_text(&plain(&output)));
    }
    if output.problems > 0 {
        std::process::exit(1);
    }
    Ok(())
}

/// Every instance a shell can see, each checked on its own; one report. The
/// JSON shape `{host, version, checks, problems}` is unchanged — a check
/// gains an `instance` field when the report covers more than one — and
/// `instances` names each one with its directory.
async fn inspect_all(
    server_cli: Option<String>,
    explicit_config: bool,
) -> anyhow::Result<DoctorOutput> {
    let host = hostname::get()
        .ok()
        .and_then(|value| value.into_string().ok())
        .unwrap_or_else(|| "unknown-host".into());
    let dirs = crate::lifecycle::selected_paths(explicit_config)?;
    let several = dirs.len() > 1;
    let mut instances = Vec::new();
    let mut checks = Vec::new();
    for dir in &dirs {
        let _guard = crate::lifecycle::ConfigDirGuard::set(dir);
        let facts = Facts::gather(dir, server_cli.clone(), explicit_config || several).await;
        let name = crate::lifecycle::instance_name(dir);
        instances.push(Instance {
            instance: name.clone(),
            config_dir: dir.display().to_string(),
        });
        checks.extend(CheckId::ALL.iter().filter_map(|id| {
            let verdict = id.judge(&facts)?;
            Some(Check {
                id: id.number(),
                name: id.name(),
                status: verdict.status,
                detail: verdict.detail,
                fix: verdict.fix,
                instance: several.then(|| name.clone()),
            })
        }));
    }
    let problems = checks
        .iter()
        .filter(|check| check.status == CheckStatus::Fail)
        .count();
    Ok(DoctorOutput {
        host,
        version: crate::version::build_version(),
        instances,
        checks,
        problems,
    })
}

// ---------------------------------------------------------------------------
// The checks
// ---------------------------------------------------------------------------

/// What a judge concludes. Only `fail` and `warn` take a fix, and both must.
struct Verdict {
    status: CheckStatus,
    detail: String,
    fix: Option<String>,
}

fn ok(detail: impl Into<String>) -> Verdict {
    Verdict {
        status: CheckStatus::Ok,
        detail: detail.into(),
        fix: None,
    }
}

/// Not judged: it does not apply here, or this command cannot tell.
fn skip(detail: impl Into<String>) -> Verdict {
    Verdict {
        status: CheckStatus::Skip,
        detail: detail.into(),
        fix: None,
    }
}

fn warn(detail: impl Into<String>, fix: impl Into<String>) -> Verdict {
    Verdict {
        status: CheckStatus::Warn,
        detail: detail.into(),
        fix: Some(fix.into()),
    }
}

fn fail(detail: impl Into<String>, fix: impl Into<String>) -> Verdict {
    Verdict {
        status: CheckStatus::Fail,
        detail: detail.into(),
        fix: Some(fix.into()),
    }
}

/// The report, in its fixed order. Numbers and names are what `--json`
/// readers know: append, never renumber. A judge that returns `None` leaves
/// the check out of the report.
macro_rules! checks {
    ($($id:ident = $number:literal, $name:literal, $judge:expr;)+) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        enum CheckId { $($id = $number),+ }

        impl CheckId {
            const ALL: &'static [Self] = &[$(Self::$id),+];

            fn number(self) -> u8 {
                self as u8
            }

            fn name(self) -> &'static str {
                match self { $(Self::$id => $name),+ }
            }

            fn judge(self, facts: &Facts) -> Option<Verdict> {
                match self { $(Self::$id => $judge(facts)),+ }
            }
        }
    };
}

checks! {
    Credentials = 1, "credentials", |f| Some(credentials(f));
    SignedIn = 2, "signed in", |f| Some(signed_in(f));
    ServerReachable = 3, "server reachable", |f| Some(server_reachable(f));
    ServerIsSpawnD = 4, "server is SPAWN D", |f| Some(server_is_spawn_d(f));
    SignInAccepted = 5, "sign-in accepted", |f| Some(sign_in_accepted(f));
    LiveConnection = 6, "live connection", |f| Some(live_connection(f));
    BackgroundService = 7, "background service", |f| Some(background_service(f));
    DaemonHeartbeat = 8, "daemon heartbeat", |f| Some(daemon_heartbeat(f));
    Clock = 9, "clock", |f| Some(clock(f));
    WorkerBinary = 10, "worker binary", |f| Some(worker_binary(f));
    SelfUpdate = 11, "self-update ready", |f| Some(self_update(f));
    Version = 12, "version", |f| Some(version(f));
    FilePermissions = 13, "file permissions", |f| Some(file_permissions(f));
    MediaPath = 14, "media path", |f| Some(media_path(f));
    InstallLayout = 15, "install layout", |f| Some(install_layout(f));
    AgentShell = 16, "agent shell", agent_shell;
}

// ---------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------

struct Facts {
    dir: PathBuf,
    /// Advice names the instance with `--config-dir`.
    named: bool,
    credentials: Credentials,
    server: Option<url::Url>,
    web: Web,
    sign_in: SignIn,
    heartbeat: Heartbeat,
    update_pending: Option<PendingUpdate>,
    service: Service,
    pair: Pair,
    /// Judged for the running daemon; `None` without one.
    self_update: Option<Result<(), BlockReason>>,
    /// Its environment could be read, so a setting there would have shown.
    daemon_env_seen: bool,
    release: ReleaseState,
    /// The daemon's own rules for the credential directory and file;
    /// `None` when there is no file.
    storage: Option<Result<(), String>>,
    media: Media,
    layout: Layout,
    /// Windows only.
    agent_shell: Option<AgentShellFacts>,
}

enum Credentials {
    /// No SPAWN D account has been set up here.
    Absent,
    Unreadable(String),
    SignedOut,
    Stored,
}

enum Web {
    NoServer,
    Unreachable(Transport),
    Answered {
        status: u16,
        is_spawn_d: bool,
        millis: u128,
        skew_seconds: Option<i64>,
    },
}

enum SignIn {
    /// Nobody was asked, and why.
    NotAsked(&'static str),
    Answered(SignInAnswer),
    /// The control websocket did not open: the daemon's own failure class,
    /// and the HTTP status when something answered with one.
    NoSocket(&'static str, Option<u16>),
}

enum Heartbeat {
    Missing,
    Unreadable(String),
    /// Written by a process that is gone.
    Dead,
    /// The process is alive and stopped writing.
    Stale(u32),
    Fresh {
        pid: u32,
        connected: bool,
        last_error: Option<String>,
    },
}

struct Service {
    installed: bool,
    running: bool,
    name: String,
    /// This shell can ask the service manager.
    answers: bool,
    /// The registration is not the one SPAWN D writes.
    drift: Option<String>,
    /// Task Scheduler denied what sessions need; `possess` switches mode.
    needs_fallback: bool,
    linger: Option<bool>,
    restart: String,
    start: Option<String>,
}

enum Pair {
    Live(PairVerdict),
    /// No daemon runs: the pair it would start from, and whether it holds up.
    Idle {
        what: String,
        result: Result<(), String>,
    },
    Nothing,
}

enum ReleaseState {
    NoServer,
    UnknownBuild,
    Unavailable,
    Current,
    /// The newest release is selected; the running daemon is older.
    SelectedNotRunning,
    Available,
    NotForThisMachine,
}

enum Media {
    Reply,
    NoAnswer,
    NoLookup,
}

enum Layout {
    Store {
        release: String,
    },
    ServiceElsewhere {
        binary: PathBuf,
        release: String,
        drop_ins: Vec<String>,
    },
    DaemonElsewhere {
        exe: PathBuf,
        release: String,
    },
    /// Launched from a pair outside the store that the next start adopts.
    Legacy {
        exe: PathBuf,
        shared: bool,
    },
    Unmanaged(PathBuf),
    Unselected(String),
    Idle(Option<PathBuf>),
}

#[derive(Clone, Copy)]
struct AgentShellFacts {
    claude: bool,
    powershell: bool,
    comspec: bool,
    git_bash: bool,
}

impl Facts {
    async fn gather(dir: &Path, server_cli: Option<String>, named: bool) -> Self {
        let (credentials, stored) = read_credentials(dir);
        let registered = stored
            .as_ref()
            .and_then(|stored| stored.server_url.as_deref());
        let asked_elsewhere = server_cli.as_deref().is_some_and(|asked| {
            registered.is_some_and(|own| {
                crate::creds::canonical_server_origin(asked).ok()
                    != crate::creds::canonical_server_origin(own).ok()
            })
        });
        // Without an account or `--server` there is no address to judge; the
        // development default is nobody's server.
        let server = (registered.is_some() || server_cli.is_some())
            .then(|| crate::config::server_url_for_instance(server_cli, registered).ok())
            .flatten();
        let web = match &server {
            Some(server) => probe_web(server).await,
            None => Web::NoServer,
        };
        let token = stored
            .as_ref()
            .and_then(|stored| stored.access_token.as_deref())
            .filter(|token| !token.is_empty());
        let sign_in = match (&server, token, &web) {
            (Some(_), Some(_), _) if asked_elsewhere => SignIn::NotAsked(
                "--server names another server than the one this machine signed in to",
            ),
            (Some(_), Some(_), Web::Unreachable(_)) => SignIn::NotAsked("server unreachable"),
            (Some(server), Some(token), _) => probe_sign_in(server, token).await,
            _ => SignIn::NotAsked("no usable sign-in"),
        };

        let build = crate::status::instance_build(dir);
        let live = build.live();
        let heartbeat = match crate::state::read(dir) {
            Err(error) => Heartbeat::Unreadable(format!("{error:#}")),
            Ok(None) => Heartbeat::Missing,
            Ok(Some(_)) => match live {
                None => Heartbeat::Dead,
                Some(state) if !crate::state::heartbeat_is_fresh(dir, Duration::from_secs(90)) => {
                    Heartbeat::Stale(state.pid)
                }
                Some(state) => Heartbeat::Fresh {
                    pid: state.pid,
                    connected: state.connected,
                    last_error: state
                        .last_error
                        .as_ref()
                        .map(|error| format!("{}: {}", error.kind, error.detail)),
                },
            },
        };
        let status = crate::service::status(dir);
        let launch = crate::service::launch_report(dir);
        let live_exe = live.and_then(|state| {
            crate::install::live_exe(state.pid)
                .map(|(exe, _)| exe)
                .or_else(|| state.exe.as_deref().map(PathBuf::from))
        });
        let pair = match (live, &build.selected, &launch.binary) {
            (Some(state), _, _) => Pair::Live(crate::status::pair_verdict(state)),
            (None, Some(release), _) => Pair::Idle {
                what: format!("release {}", release.id()),
                result: probe_idle_pair(&release.spawnd(), Some(&release.meta.version)),
            },
            (None, None, Some(binary)) => Pair::Idle {
                what: binary.display().to_string(),
                result: probe_idle_pair(binary, None),
            },
            (None, None, None) => Pair::Nothing,
        };
        let daemon_env = live.and_then(|state| crate::update::daemon_env(state.pid));
        Self {
            named,
            credentials,
            web,
            sign_in,
            heartbeat,
            update_pending: crate::update::pending_update(dir),
            service: Service {
                answers: status.running || crate::service::manager_answers(),
                drift: crate::service::diagnostic(dir),
                needs_fallback: crate::service::needs_fallback_offer(dir),
                linger: crate::service::user_linger_enabled(),
                restart: crate::service::restart_command(dir),
                start: crate::service::start_command(dir, status.installed),
                installed: status.installed,
                running: status.running,
                name: status.name,
            },
            pair,
            self_update: live_exe
                .as_deref()
                .map(|exe| crate::update::instance_capability(exe, daemon_env.as_ref())),
            daemon_env_seen: daemon_env.is_some(),
            release: match &server {
                None => ReleaseState::NoServer,
                Some(server) => probe_release(server, &build).await,
            },
            storage: has_credentials_file(dir)
                .then(|| crate::creds::check_storage(dir).map_err(|error| format!("{error:#}"))),
            media: probe_media().await,
            layout: probe_layout(dir, &build, live_exe, launch),
            agent_shell: probe_agent_shell(),
            server,
            dir: dir.to_path_buf(),
        }
    }

    /// A `spawnd` command that acts on this instance.
    fn command(&self, rest: &str) -> String {
        if self.named {
            format!("spawnd --config-dir \"{}\" {rest}", self.dir.display())
        } else {
            format!("spawnd {rest}")
        }
    }

    fn login(&self) -> String {
        match &self.server {
            Some(server) => crate::possess::login_command(server, &self.dir),
            None => self.command("login --no-run"),
        }
    }

    fn start(&self) -> String {
        let start = self
            .service
            .start
            .clone()
            .unwrap_or_else(|| self.command("reconnect"));
        if matches!(self.credentials, Credentials::SignedOut) {
            return format!("sign in first (check 2), then: {start}");
        }
        start
    }

    fn restart(&self) -> String {
        if self.service.installed {
            self.service.restart.clone()
        } else {
            "stop the daemon that was started by hand, then start it again".into()
        }
    }

    /// Task Scheduler denied what sessions need; a restart asks it again and
    /// is denied again.
    fn switch_manager(&self) -> String {
        format!(
            "{} (it offers the Run watchdog instead)",
            self.command("possess")
        )
    }

    fn reinstall(&self) -> String {
        match &self.server {
            Some(server) => format!("reinstall: {}", crate::update::reinstall_command(server)),
            None => "run the install command from the SPAWN D web app again".into(),
        }
    }

    fn server_name(&self) -> String {
        self.server.as_ref().map_or_else(
            || "the server".into(),
            |url| url.origin().ascii_serialization(),
        )
    }
}

// ---------------------------------------------------------------------------
// Judges
// ---------------------------------------------------------------------------

const NOT_SET_UP: &str = "no SPAWN D account is set up here";
const TROUBLE: &str = "the server is having trouble; nothing needs changing on this machine. Run spawnd doctor again in a few minutes";

fn credentials(facts: &Facts) -> Verdict {
    match &facts.credentials {
        Credentials::Stored | Credentials::SignedOut => ok("readable"),
        Credentials::Absent => fail(
            format!("{NOT_SET_UP} (looked in {})", facts.dir.display()),
            facts.command("possess"),
        ),
        // Never `reset` or a fresh start: the identity in that directory may
        // be intact behind a permission or a disk error (#84).
        Credentials::Unreadable(error) => fail(
            format!("unreadable: {error}"),
            format!(
                "correct the cause named above, as the user who owns {}. Keep the directory: it holds this machine's identity",
                facts.dir.display()
            ),
        ),
    }
}

fn signed_in(facts: &Facts) -> Verdict {
    match facts.credentials {
        Credentials::Stored => ok("token present"),
        Credentials::SignedOut => fail("this machine is signed out", facts.login()),
        Credentials::Absent => skip(NOT_SET_UP),
        Credentials::Unreadable(_) => skip("credentials unavailable"),
    }
}

fn server_reachable(facts: &Facts) -> Verdict {
    let server = facts.server_name();
    match &facts.web {
        Web::NoServer => skip("no server address on this machine"),
        Web::Unreachable(Transport::Dns) => fail(
            format!("can't find {server}"),
            "check this machine's network and DNS, then the address (spawnd status shows it)",
        ),
        Web::Unreachable(Transport::Tls) => fail(
            format!("the secure connection to {server} failed"),
            "check this machine's date and time, then whether a proxy or antivirus replaces the server's certificate",
        ),
        Web::Unreachable(Transport::Silent) => fail(
            format!("{server} did not answer"),
            "check this machine's network, and whether a firewall or VPN blocks the server. If both are fine, the server is down",
        ),
        Web::Answered { status, .. } if *status == 429 || *status >= 500 => {
            fail(format!("{server} answered HTTP {status}"), TROUBLE)
        }
        Web::Answered { millis, .. } => ok(format!("{server} ({millis} ms)")),
    }
}

fn server_is_spawn_d(facts: &Facts) -> Verdict {
    match &facts.web {
        Web::NoServer => skip("no server address on this machine"),
        Web::Unreachable(_) => skip("server unreachable"),
        Web::Answered { status, .. } if *status == 429 || *status >= 500 => {
            skip(format!("the server answered HTTP {status}"))
        }
        Web::Answered {
            is_spawn_d: true, ..
        } => ok("api healthy"),
        Web::Answered { status, .. } => fail(
            format!(
                "{} answered HTTP {status}, but not as a SPAWN D server",
                facts.server_name()
            ),
            "look for a network sign-in page or proxy in between; otherwise the address is wrong (spawnd status shows it)",
        ),
    }
}

fn sign_in_accepted(facts: &Facts) -> Verdict {
    match &facts.sign_in {
        SignIn::NotAsked(reason) => skip(*reason),
        SignIn::NoSocket(..) => skip("the server could not be asked; see live connection"),
        SignIn::Answered(SignInAnswer::Accepted) => ok("server accepted this machine"),
        SignIn::Answered(SignInAnswer::Silent) => {
            skip("the server neither accepted nor refused this machine in time")
        }
        SignIn::Answered(SignInAnswer::Refused(refusal)) => fail(
            match refusal {
                AuthRefusal::Revoked => {
                    "the server no longer knows this machine: it was removed from the account"
                }
                AuthRefusal::Expired => "this machine's sign-in has expired",
                AuthRefusal::Invalid => "the server does not recognise this machine's sign-in",
            },
            facts.login(),
        ),
    }
}

fn live_connection(facts: &Facts) -> Verdict {
    match &facts.sign_in {
        SignIn::NotAsked(reason) => skip(*reason),
        SignIn::Answered(SignInAnswer::Refused(_)) => skip("the sign-in was refused"),
        SignIn::Answered(SignInAnswer::Accepted | SignInAnswer::Silent) => match &facts.heartbeat {
            Heartbeat::Fresh {
                connected: false,
                last_error,
                ..
            } => warn(
                format!(
                    "the server answers, but the daemon is not connected ({})",
                    last_error.as_deref().unwrap_or("still connecting")
                ),
                format!(
                    "the daemon retries by itself; to retry now: {}",
                    facts.command("reconnect")
                ),
            ),
            Heartbeat::Fresh { .. } => ok("the daemon is connected"),
            _ => ok("WebSocket handshake ok"),
        },
        SignIn::NoSocket(_, Some(status)) if *status == 429 || *status >= 500 => fail(
            format!("the WebSocket was answered with HTTP {status}"),
            TROUBLE,
        ),
        SignIn::NoSocket("protocol_required", _) => fail(
            "the server needs a newer spawnd than this command",
            facts.command("update"),
        ),
        SignIn::NoSocket("tls", _) => fail(
            "the secure WebSocket connection failed",
            "check this machine's date and time, then whether a proxy or antivirus replaces the server's certificate",
        ),
        SignIn::NoSocket(class, status) => fail(
            match (*class, status) {
                ("unauthorized", _) => {
                    "the WebSocket was refused before it reached SPAWN D (HTTP 401 or 403)".into()
                }
                (_, Some(status)) => format!("the WebSocket was answered with HTTP {status}"),
                (class, None) => format!("WebSocket handshake failed ({class})"),
            },
            "the server answers ordinary requests, so look for a proxy or firewall that blocks WebSockets",
        ),
    }
}

fn background_service(facts: &Facts) -> Verdict {
    let service = &facts.service;
    let pid = match facts.heartbeat {
        Heartbeat::Fresh { pid, .. } | Heartbeat::Stale(pid) => Some(pid),
        _ => None,
    };
    if matches!(facts.credentials, Credentials::Absent) && !service.installed {
        return skip(NOT_SET_UP);
    }
    if service.needs_fallback && (service.running || pid.is_some()) {
        return fail(
            service
                .drift
                .as_deref()
                .unwrap_or("Task Scheduler cannot keep sessions alive"),
            facts.switch_manager(),
        );
    }
    if service.running {
        if let Some(drift) = &service.drift {
            return fail(drift, &service.restart);
        }
        if service.linger == Some(false) {
            return warn(
                "the daemon stops when you log out and starts again at login, not at boot",
                "loginctl enable-linger",
            );
        }
        return ok(format!("running ({})", service.name));
    }
    if facts.update_pending == Some(PendingUpdate::OnTrial) {
        return skip("an update is being installed and restarts the daemon; run spawnd doctor again in five minutes");
    }
    if !service.answers {
        return skip("the service manager can't be asked from this shell");
    }
    match (pid, service.installed) {
        (Some(pid), true) => warn(
            format!(
                "the daemon is alive (pid {pid}), but {} does not report it as running",
                service.name
            ),
            format!(
                "run spawnd doctor again in a minute; if this stays, stop the daemon if you started it by hand, then: {}",
                facts.start()
            ),
        ),
        (Some(pid), false) => skip(format!(
            "none installed: the daemon (pid {pid}) was started by hand and will not start by itself"
        )),
        (None, true) => fail("installed but not running", facts.start()),
        (None, false) => fail("not installed", facts.start()),
    }
}

fn daemon_heartbeat(facts: &Facts) -> Verdict {
    let detail = match &facts.heartbeat {
        Heartbeat::Fresh { pid, .. } => return ok(format!("fresh (pid {pid})")),
        Heartbeat::Stale(pid) => {
            return fail(
                format!("the daemon (pid {pid}) is alive but stopped reporting"),
                format!(
                "if this machine just woke up, run spawnd doctor again in a minute; otherwise: {}",
                facts.restart()
            ),
            )
        }
        Heartbeat::Unreadable(error) => format!("state.json is unreadable: {error}"),
        Heartbeat::Missing => "the daemon has never reported".into(),
        Heartbeat::Dead => "the daemon that last reported is gone".into(),
    };
    if matches!(
        background_service(facts).status,
        CheckStatus::Fail | CheckStatus::Warn
    ) && !facts.service.running
    {
        return skip("no daemon is running; see background service");
    }
    if matches!(facts.credentials, Credentials::Absent) {
        return skip(NOT_SET_UP);
    }
    if facts.update_pending == Some(PendingUpdate::OnTrial) {
        return skip("an update is restarting the daemon");
    }
    if facts.service.running {
        return fail(
            detail,
            format!(
                "if the daemon just started, run spawnd doctor again in a minute; otherwise: {}",
                facts.restart()
            ),
        );
    }
    fail(detail, facts.start())
}

fn clock(facts: &Facts) -> Verdict {
    const FIX: &str = "turn on automatic date and time on this machine; sign-in and secure connections break on a wrong clock";
    let skew = match &facts.web {
        Web::NoServer => return skip("no server to compare with"),
        Web::Unreachable(_) => return skip("server unreachable"),
        Web::Answered {
            skew_seconds: None, ..
        } => return skip("the server sent no time to compare with"),
        Web::Answered {
            skew_seconds: Some(skew),
            ..
        } => skew.abs(),
    };
    let detail = format!(
        "this machine's clock and the server's are {} min apart",
        (skew + 59) / 60
    );
    match skew {
        ..=120 => ok(format!("within {skew} s of the server")),
        121..=300 => warn(detail, FIX),
        _ => fail(detail, FIX),
    }
}

fn worker_binary(facts: &Facts) -> Verdict {
    match &facts.pair {
        Pair::Nothing => skip("no daemon is installed for this instance"),
        Pair::Idle {
            what,
            result: Ok(()),
        } => ok(format!("{what} is a matching pair")),
        Pair::Idle {
            what,
            result: Err(error),
        } => fail(format!("{what} is damaged: {error}"), facts.reinstall()),
        Pair::Live(PairVerdict::Matches) => ok("spawn-worker matches the running spawnd"),
        Pair::Live(PairVerdict::Unknown) => {
            skip("the running daemon is too old to say which worker it uses")
        }
        Pair::Live(PairVerdict::Refusing) => fail(
            "the running daemon refuses new sessions: its spawn-worker does not match it",
            format!("{}\nIf that does not clear it: {}", facts.restart(), facts.command("update")),
        ),
        Pair::Live(PairVerdict::Replaced) => fail(
            "the running daemon's binary was replaced on disk; the worker beside it is another build's",
            facts.restart(),
        ),
        Pair::Live(PairVerdict::OtherBuild { found, running }) => fail(
            format!("the pair beside the running daemon is {found} but the daemon is {running}"),
            facts.restart(),
        ),
        Pair::Live(PairVerdict::NoWorker(error)) => fail(
            format!("the worker beside the running daemon is missing or damaged: {error}"),
            facts.reinstall(),
        ),
    }
}

fn self_update(facts: &Facts) -> Verdict {
    let reason = match &facts.self_update {
        None => return skip("no daemon is running to judge"),
        Some(Ok(())) if !facts.daemon_env_seen => {
            return ok("nothing found that stops the running daemon from updating itself; whether SPAWND_NO_SELF_UPDATE is set for it can't be seen from here")
        }
        Some(Ok(())) => return ok("the running daemon can update itself"),
        Some(Err(reason)) => *reason,
    };
    let code = reason.as_str();
    match reason {
        BlockReason::Disabled => skip("turned off by SPAWND_NO_SELF_UPDATE in the daemon's environment"),
        BlockReason::UnsupportedTarget => skip("SPAWN D publishes no builds for this platform"),
        BlockReason::Unwritable => warn(
            format!("the install directory isn't writable ({code}); updates are skipped"),
            "make the install directory writable for this user",
        ),
        BlockReason::WorkerMissing => fail(
            format!("the running daemon has no spawn-worker beside it ({code})"),
            facts.reinstall(),
        ),
        BlockReason::InvalidVariant => fail(
            format!("SPAWND_RELEASE_VARIANT names no build SPAWN D has ({code})"),
            "unset SPAWND_RELEASE_VARIANT, or set it to release or diagnostics",
        ),
        BlockReason::LegacyLaunch => warn(
            format!("the daemon still starts from the old shared location ({code}); updates are skipped"),
            facts.restart(),
        ),
        BlockReason::IdentityUnknown => warn(
            format!("the running daemon doesn't say which release it is ({code}); updates are skipped"),
            facts.command("possess"),
        ),
        BlockReason::TaskBreakawayUnconfirmed if facts.service.needs_fallback => warn(
            format!("Task Scheduler denied what sessions need to survive a restart ({code}); updates are skipped"),
            facts.switch_manager(),
        ),
        BlockReason::TaskBreakawayUnconfirmed if matches!(facts.heartbeat, Heartbeat::Stale(_)) => {
            skip("the daemon has stopped reporting; see daemon heartbeat")
        }
        BlockReason::TaskBreakawayUnconfirmed => warn(
            format!("Task Scheduler hasn't confirmed that sessions survive a restart ({code}); updates are skipped"),
            facts.restart(),
        ),
    }
}

fn version(facts: &Facts) -> Verdict {
    match facts.release {
        ReleaseState::NoServer => skip("no server to compare with"),
        ReleaseState::UnknownBuild => skip("this daemon is not a published build"),
        ReleaseState::Unavailable => skip("the server did not say what it offers"),
        ReleaseState::NotForThisMachine => {
            skip("the server has a newer release, but no build for this platform")
        }
        ReleaseState::Current => ok("up to date"),
        ReleaseState::SelectedNotRunning | ReleaseState::Available
            if facts.update_pending == Some(PendingUpdate::OnTrial) =>
        {
            skip("an update is being installed")
        }
        ReleaseState::SelectedNotRunning => warn(
            "the new release is installed, but the daemon still runs the old one",
            facts.restart(),
        ),
        ReleaseState::Available => warn("update available", facts.command("update")),
    }
}

fn file_permissions(facts: &Facts) -> Verdict {
    match &facts.storage {
        None => skip("no credentials file"),
        Some(Ok(())) => ok("credentials are open to this user only"),
        Some(Err(error)) => fail(
            error,
            if cfg!(windows) {
                format!(
                    "give only your own Windows account access to {} (Properties, Security). Keep the folder: it holds this machine's identity",
                    facts.dir.display()
                )
            } else {
                format!(
                    "as the user who owns it: chmod 700 \"{0}\" && chmod 600 \"{0}/credentials.json\"",
                    facts.dir.display()
                )
            },
        ),
    }
}

fn media_path(facts: &Facts) -> Verdict {
    match facts.media {
        Media::Reply => ok("UDP works: a public STUN server replied"),
        Media::NoLookup => skip("could not look up the public STUN server"),
        Media::NoAnswer => warn(
            "no reply from a public STUN server; terminals may not connect from outside this network",
            "allow outgoing UDP in this network's firewall or VPN",
        ),
    }
}

fn install_layout(facts: &Facts) -> Verdict {
    match &facts.layout {
        Layout::Store { release } => ok(format!("release store: {release}")),
        Layout::Unmanaged(exe) => ok(format!("unmanaged build at {}", exe.display())),
        // Background service says whether that is a problem.
        Layout::Idle(Some(binary)) => skip(format!(
            "no daemon is running; the service starts {}",
            binary.display()
        )),
        Layout::Idle(None) => skip("no daemon is running and no service is installed"),
        // The daemon redirects itself to the selected release at every start,
        // so this is a detour, not an outage — but the detour starts a stale
        // binary and hides the store.
        Layout::ServiceElsewhere {
            binary,
            release,
            drop_ins,
        } => warn(
            format!(
                "the service starts {} instead of the selected release {release}",
                binary.display()
            ),
            if drop_ins.is_empty() {
                facts.restart()
            } else {
                format!(
                    "a drop-in overrides ExecStart ({}); remove it, then: systemctl --user daemon-reload && {}",
                    drop_ins.join(", "),
                    facts.restart()
                )
            },
        ),
        Layout::DaemonElsewhere { exe, release } => warn(
            format!(
                "the daemon runs from {} while the instance is pointed at release {release}",
                exe.display()
            ),
            facts.restart(),
        ),
        Layout::Legacy { exe, shared } => warn(
            if *shared {
                format!(
                    "shared binary at {}; every instance installed the old way shares it",
                    exe.display()
                )
            } else {
                format!("a pair placed by hand at {}", exe.display())
            },
            format!(
                "a restart moves it into the release store: {}",
                facts.restart()
            ),
        ),
        Layout::Unselected(release) => warn(
            format!("running release {release} without a selection"),
            format!("a restart records the selection: {}", facts.restart()),
        ),
    }
}

fn agent_shell(facts: &Facts) -> Option<Verdict> {
    let AgentShellFacts {
        claude,
        powershell,
        comspec,
        git_bash,
    } = facts.agent_shell?;
    Some(if claude && !powershell && !git_bash {
        fail(
            "Claude Code has neither PowerShell nor Git Bash",
            "install PowerShell or Git for Windows",
        )
    } else if !powershell && !comspec {
        fail(
            "no PowerShell or COMSPEC shell is available",
            "repair Windows PowerShell or install PowerShell 7",
        )
    } else if claude && !git_bash {
        // Optional, and only the usual places are searched: not a warning.
        ok("Claude Code can use PowerShell; Git for Windows would add its Bash tool")
    } else if claude {
        ok("Claude Code shell dependencies available")
    } else if powershell {
        ok("PowerShell available")
    } else {
        ok("COMSPEC fallback available")
    })
}

// ---------------------------------------------------------------------------
// Probes
// ---------------------------------------------------------------------------

fn has_credentials_file(dir: &Path) -> bool {
    dir.join("credentials.json").try_exists().unwrap_or(true)
}

/// The daemon's own loader, except that an instance that is not there is not
/// created by looking. On Windows the base directory also holds the installed
/// programs and need not be private, so without the file it is not judged.
fn read_credentials(dir: &Path) -> (Credentials, Option<crate::creds::StoredCreds>) {
    let exists = has_credentials_file(dir);
    if !exists && (cfg!(windows) || !dir.is_dir()) {
        return (Credentials::Absent, None);
    }
    match crate::creds::load() {
        Err(error) => (Credentials::Unreadable(format!("{error:#}")), None),
        Ok(stored) if stored.is_logged_in() => (Credentials::Stored, Some(stored)),
        Ok(stored) if !exists && stored.server_url.is_none() => (Credentials::Absent, None),
        Ok(stored) => (Credentials::SignedOut, Some(stored)),
    }
}

async fn probe_web(server: &url::Url) -> Web {
    let Ok(url) = crate::config::api_url(server, crate::routes::HEALTH) else {
        return Web::Unreachable(Transport::Silent);
    };
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(10))
        .build()
    else {
        return Web::Unreachable(Transport::Silent);
    };
    let started = std::time::Instant::now();
    let response = match client
        .get(url)
        .header(reqwest::header::CACHE_CONTROL, "no-cache")
        .send()
        .await
    {
        Ok(response) => response,
        Err(error) => return Web::Unreachable(crate::routes::transport_failure(&error)),
    };
    let millis = started.elapsed().as_millis();
    let skew_seconds = response
        .headers()
        .get(reqwest::header::DATE)
        .and_then(parse_http_date)
        .map(|server_time| {
            let local_time = SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap_or_default()
                .as_secs() as i64;
            server_time.saturating_sub(local_time)
        });
    let status = response.status();
    let body = response.json::<serde_json::Value>().await.ok();
    Web::Answered {
        status: status.as_u16(),
        is_spawn_d: status.is_success()
            && body.is_some_and(|body| body.get("status").is_some_and(|value| value == "ok")),
        millis,
        skew_seconds,
    }
}

async fn probe_sign_in(server: &url::Url, token: &str) -> SignIn {
    let Ok(url) = crate::routes::ws_url(server) else {
        return SignIn::NotAsked("invalid server address");
    };
    match crate::ws::ask_sign_in(&url, token).await {
        Ok(answer) => SignIn::Answered(answer),
        Err(error) => SignIn::NoSocket(
            crate::ws::failure_class(&error),
            crate::ws::handshake_status(&error),
        ),
    }
}

fn probe_idle_pair(spawnd: &Path, version: Option<&str>) -> Result<(), String> {
    let worker = spawnd.with_file_name(crate::platform::executable_name("spawn-worker"));
    match crate::install::probe_pair(spawnd, &worker) {
        Ok(identity) if version.is_none_or(|version| version == identity.version) => Ok(()),
        Ok(identity) => Err(format!("it holds {}", identity.version)),
        Err(error) => Err(format!("{error:#}")),
    }
}

async fn probe_release(server: &url::Url, build: &crate::status::InstanceBuild) -> ReleaseState {
    let Some(tree) = build.tree.as_deref() else {
        return ReleaseState::UnknownBuild;
    };
    match crate::update::published(server, Duration::from_secs(10)).await {
        Err(_) | Ok(None) => ReleaseState::Unavailable,
        Ok(Some(release)) if release.tree == tree => ReleaseState::Current,
        Ok(Some(_)) if tree.ends_with("-dirty") => ReleaseState::UnknownBuild,
        Ok(Some(release)) if !release.for_this_machine => ReleaseState::NotForThisMachine,
        Ok(Some(release))
            if build
                .selected
                .as_ref()
                .is_some_and(|selected| selected.meta.tree == release.tree) =>
        {
            ReleaseState::SelectedNotRunning
        }
        Ok(Some(_)) => ReleaseState::Available,
    }
}

/// Where the instance launches from, and whether its service agrees.
fn probe_layout(
    dir: &Path,
    build: &crate::status::InstanceBuild,
    live_exe: Option<PathBuf>,
    launch: crate::service::LaunchReport,
) -> Layout {
    let running = live_exe.map(|exe| (crate::install::provenance_of(&exe), exe));
    if let Some(release) = &build.selected {
        let id = format!("{} ({})", release.id(), release.meta.variant);
        let expected = crate::install::layout_for_instance(dir)
            .map(|layout| crate::install::launch_path(&layout, dir));
        if let (Some(binary), Ok(expected)) = (&launch.binary, expected) {
            if !same_path(binary, &expected) {
                return Layout::ServiceElsewhere {
                    binary: binary.clone(),
                    release: id,
                    drop_ins: launch.drop_ins,
                };
            }
        }
        return match running {
            Some((provenance, exe)) if !matches!(provenance, Provenance::Store { .. }) => {
                Layout::DaemonElsewhere { exe, release: id }
            }
            _ => Layout::Store { release: id },
        };
    }
    match running {
        Some((Provenance::Legacy { .. }, exe)) => Layout::Legacy {
            shared: crate::install::is_shared_legacy_pair(&exe),
            exe,
        },
        Some((Provenance::Unmanaged, exe)) => Layout::Unmanaged(exe),
        Some((Provenance::Store { release_id, .. }, _)) => Layout::Unselected(release_id),
        None => Layout::Idle(launch.binary),
    }
}

fn same_path(left: &Path, right: &Path) -> bool {
    let canonical =
        |path: &Path| std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    canonical(left) == canonical(right)
}

#[cfg(not(windows))]
fn probe_agent_shell() -> Option<AgentShellFacts> {
    None
}

#[cfg(windows)]
fn probe_agent_shell() -> Option<AgentShellFacts> {
    let claude = crate::platform::resolve_program(Path::new("claude")).is_some()
        || std::env::var_os("APPDATA").is_some_and(|base| {
            Path::new(&base).join("npm/claude.cmd").is_file()
                || Path::new(&base).join("npm/claude.exe").is_file()
        })
        || dirs::home_dir().is_some_and(|home| {
            home.join(".local/bin/claude.exe").is_file()
                || home.join(".local/bin/claude.cmd").is_file()
        });
    let powershell = ["pwsh.exe", "powershell.exe"]
        .into_iter()
        .any(|program| crate::platform::resolve_program(Path::new(program)).is_some())
        || std::env::var_os("SystemRoot").is_some_and(|root| {
            Path::new(&root)
                .join("System32/WindowsPowerShell/v1.0/powershell.exe")
                .is_file()
        });
    let comspec = std::env::var_os("COMSPEC")
        .filter(|path| !path.is_empty())
        .is_some_and(|path| Path::new(&path).is_file());
    let git_bash = std::env::var_os("CLAUDE_CODE_GIT_BASH_PATH")
        .filter(|path| !path.is_empty())
        .is_some_and(|path| Path::new(&path).is_file())
        || ["LOCALAPPDATA", "ProgramFiles"]
            .into_iter()
            .filter_map(std::env::var_os)
            .any(|base| Path::new(&base).join("Git/bin/bash.exe").is_file());
    Some(AgentShellFacts {
        claude,
        powershell,
        comspec,
        git_bash,
    })
}

fn parse_http_date(value: &reqwest::header::HeaderValue) -> Option<i64> {
    let parts = value.to_str().ok()?.split_whitespace().collect::<Vec<_>>();
    if parts.len() != 6 || parts[5] != "GMT" {
        return None;
    }
    let day = parts[1].parse().ok()?;
    let month = match parts[2] {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let year = parts[3].parse().ok()?;
    let time = parts[4].split(':').collect::<Vec<_>>();
    if time.len() != 3 {
        return None;
    }
    crate::state::utc_fields_to_unix_seconds(
        year,
        month,
        day,
        time[0].parse().ok()?,
        time[1].parse().ok()?,
        time[2].parse().ok()?,
    )
}

/// Whether UDP leaves this network, asked of the server's default STUN
/// endpoint: the server names its own only inside a session. Every address is
/// tried, because a machine without IPv6 still resolves it, and more than
/// once, because one lost datagram is not a blocked network.
async fn probe_media() -> Media {
    let lookup = tokio::net::lookup_host(("stun.l.google.com", 19_302));
    let Ok(Ok(addresses)) = tokio::time::timeout(Duration::from_secs(5), lookup).await else {
        return Media::NoLookup;
    };
    let addresses: Vec<_> = addresses.collect();
    for _ in 0..3 {
        let attempts = addresses.iter().map(|address| {
            tokio::time::timeout(Duration::from_secs(1), stun_binding_probe(*address))
        });
        if futures_util::future::join_all(attempts)
            .await
            .iter()
            .any(|attempt| matches!(attempt, Ok(Ok(()))))
        {
            return Media::Reply;
        }
    }
    Media::NoAnswer
}

/// A real binding exchange, not merely a local socket bind.
async fn stun_binding_probe(address: std::net::SocketAddr) -> anyhow::Result<()> {
    let bind = if address.is_ipv6() {
        "[::]:0"
    } else {
        "0.0.0.0:0"
    };
    let socket = tokio::net::UdpSocket::bind(bind).await?;
    socket.connect(address).await?;
    let mut request = [0_u8; 20];
    request[0..2].copy_from_slice(&1_u16.to_be_bytes());
    request[4..8].copy_from_slice(&0x2112_A442_u32.to_be_bytes());
    let nonce = sha2::Sha256::digest(format!(
        "{}:{}",
        std::process::id(),
        SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos()
    ));
    request[8..20].copy_from_slice(&nonce[..12]);
    socket.send(&request).await?;
    let mut response = [0_u8; 1024];
    let size = socket.recv(&mut response).await?;
    if size < 20
        || response[0..2] != 0x0101_u16.to_be_bytes()
        || response[4..8] != 0x2112_A442_u32.to_be_bytes()
        || response[8..20] != request[8..20]
    {
        anyhow::bail!("invalid STUN binding response")
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// The human report
// ---------------------------------------------------------------------------

fn plain(output: &DoctorOutput) -> String {
    use std::fmt::Write;

    let marks = crate::tui::styled_stdout() && crate::tui::utf8_locale();
    let mut text = format!(
        "SPAWN D doctor — {}, this command is spawnd {}\n",
        output.host, output.version
    );
    let per_instance = output.checks.len() / output.instances.len().max(1);
    for (instance, checks) in output
        .instances
        .iter()
        .zip(output.checks.chunks(per_instance.max(1)))
    {
        let _ = writeln!(
            text,
            "\ninstance {} ({})",
            instance.instance, instance.config_dir
        );
        for check in checks {
            let marker = match (check.status, marks) {
                (CheckStatus::Ok, true) => "✓",
                (CheckStatus::Ok, false) => "ok",
                (CheckStatus::Warn, true) => "!",
                (CheckStatus::Warn, false) => "warn",
                (CheckStatus::Fail, true) => "✗",
                (CheckStatus::Fail, false) => "fail",
                (CheckStatus::Skip, true) => "–",
                (CheckStatus::Skip, false) => "skip",
            };
            let _ = writeln!(text, "  {marker:<4} {:<20} {}", check.name, check.detail);
            if let Some(fix) = &check.fix {
                let fix = fix.replace('\n', "\n              ");
                let _ = writeln!(text, "       ↳ fix: {fix}");
            }
        }
    }
    let warnings = output
        .checks
        .iter()
        .filter(|check| check.status == CheckStatus::Warn)
        .count();
    text.push_str(&match (output.problems, warnings) {
        (0, 0) => "Everything checks out.".into(),
        (0, 1) => "No problems found, 1 warning. Its fix is listed above.".into(),
        (0, warnings) => {
            format!("No problems found, {warnings} warnings. Their fixes are listed above.")
        }
        (1, _) => "1 problem found. Fixes are listed above; run spawnd doctor again after.".into(),
        (problems, _) => format!(
            "{problems} problems found. Fixes are listed above; run spawnd doctor again after."
        ),
    });
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A machine with nothing wrong, as the probes would find it.
    fn healthy() -> Facts {
        Facts {
            dir: PathBuf::from("/c/account"),
            named: false,
            credentials: Credentials::Stored,
            server: Some("https://spawnd.example".parse().unwrap()),
            web: Web::Answered {
                status: 200,
                is_spawn_d: true,
                millis: 20,
                skew_seconds: Some(120),
            },
            sign_in: SignIn::Answered(SignInAnswer::Accepted),
            heartbeat: Heartbeat::Fresh {
                pid: 7,
                connected: true,
                last_error: None,
            },
            update_pending: None,
            service: Service {
                installed: true,
                running: true,
                name: "systemd spawn-x.service".into(),
                answers: true,
                drift: None,
                needs_fallback: false,
                linger: Some(true),
                restart: "RESTART".into(),
                start: None,
            },
            pair: Pair::Live(PairVerdict::Matches),
            self_update: Some(Ok(())),
            daemon_env_seen: true,
            release: ReleaseState::Current,
            storage: Some(Ok(())),
            media: Media::Reply,
            layout: Layout::Store {
                release: "0.1.0-x (release)".into(),
            },
            agent_shell: Some(AgentShellFacts {
                claude: true,
                powershell: true,
                comspec: true,
                git_bash: true,
            }),
        }
    }

    type Case = (fn(&mut Facts), CheckStatus, &'static str);

    fn answered(status: u16) -> Web {
        Web::Answered {
            status,
            is_spawn_d: false,
            millis: 20,
            skew_seconds: Some(0),
        }
    }

    fn stopped(facts: &mut Facts) {
        facts.service.running = false;
        facts.heartbeat = Heartbeat::Dead;
    }

    /// What each check must object to: how the machine is broken, the status,
    /// and a part of the fix. The match has no default on purpose — a new
    /// check does not compile here until it says how it fails.
    fn broken(id: CheckId) -> Vec<Case> {
        use CheckStatus::{Fail, Warn};
        match id {
            CheckId::Credentials => vec![
                (|f| f.credentials = Credentials::Absent, Fail, "spawnd possess"),
                (
                    |f| f.credentials = Credentials::Unreadable("denied".into()),
                    Fail,
                    "Keep the directory",
                ),
            ],
            CheckId::SignedIn => vec![(
                |f| f.credentials = Credentials::SignedOut,
                Fail,
                "spawnd login --no-run --server \"https://spawnd.example/\" --config-dir \"/c/account\"",
            )],
            CheckId::ServerReachable => vec![
                (|f| f.web = Web::Unreachable(Transport::Dns), Fail, "DNS"),
                (|f| f.web = Web::Unreachable(Transport::Tls), Fail, "date and time"),
                (|f| f.web = Web::Unreachable(Transport::Silent), Fail, "firewall"),
                (|f| f.web = answered(503), Fail, "server is having trouble"),
            ],
            CheckId::ServerIsSpawnD => vec![
                (|f| f.web = answered(404), Fail, "address is wrong"),
                (|f| f.web = answered(200), Fail, "sign-in page"),
            ],
            CheckId::SignInAccepted => vec![(
                |f| f.sign_in = SignIn::Answered(SignInAnswer::Refused(AuthRefusal::Revoked)),
                Fail,
                "spawnd login --no-run",
            )],
            CheckId::LiveConnection => vec![
                (|f| f.sign_in = SignIn::NoSocket("handshake", None), Fail, "WebSockets"),
                (|f| f.sign_in = SignIn::NoSocket("handshake", Some(404)), Fail, "proxy"),
                (|f| f.sign_in = SignIn::NoSocket("unauthorized", None), Fail, "proxy"),
                (|f| f.sign_in = SignIn::NoSocket("handshake", Some(502)), Fail, "trouble"),
                (|f| f.sign_in = SignIn::NoSocket("tls", None), Fail, "date and time"),
                (|f| f.sign_in = SignIn::NoSocket("protocol_required", None), Fail, "spawnd update"),
                (
                    |f| {
                        f.heartbeat = Heartbeat::Fresh {
                            pid: 7,
                            connected: false,
                            last_error: Some("tcp: timeout".into()),
                        }
                    },
                    Warn,
                    "spawnd reconnect",
                ),
            ],
            CheckId::BackgroundService => vec![
                (stopped, Fail, "spawnd reconnect"),
                (
                    |f| {
                        stopped(f);
                        f.service.start = Some("schtasks /Run".into());
                    },
                    Fail,
                    "schtasks /Run",
                ),
                (
                    |f| {
                        stopped(f);
                        f.service.installed = false;
                    },
                    Fail,
                    "spawnd reconnect",
                ),
                (|f| f.service.running = false, Warn, "again in a minute"),
                (|f| f.service.drift = Some("drift".into()), Fail, "RESTART"),
                (
                    |f| {
                        f.service.drift = Some("denied".into());
                        f.service.needs_fallback = true;
                    },
                    Fail,
                    "spawnd possess",
                ),
                (
                    |f| {
                        f.service.running = false;
                        f.service.needs_fallback = true;
                        f.heartbeat = Heartbeat::Stale(7);
                    },
                    Fail,
                    "spawnd possess",
                ),
                (|f| f.service.linger = Some(false), Warn, "loginctl enable-linger"),
            ],
            CheckId::DaemonHeartbeat => vec![
                (|f| f.heartbeat = Heartbeat::Stale(7), Fail, "RESTART"),
                (|f| f.heartbeat = Heartbeat::Dead, Fail, "RESTART"),
                (|f| f.heartbeat = Heartbeat::Missing, Fail, "again in a minute"),
                (|f| f.heartbeat = Heartbeat::Unreadable("bad".into()), Fail, "RESTART"),
                (
                    |f| {
                        stopped(f);
                        f.service.answers = false;
                    },
                    Fail,
                    "spawnd reconnect",
                ),
            ],
            CheckId::Clock => vec![
                (
                    |f| {
                        f.web = Web::Answered {
                            status: 200,
                            is_spawn_d: true,
                            millis: 20,
                            skew_seconds: Some(-121),
                        }
                    },
                    Warn,
                    "automatic date and time",
                ),
                (
                    |f| {
                        f.web = Web::Answered {
                            status: 200,
                            is_spawn_d: true,
                            millis: 20,
                            skew_seconds: Some(301),
                        }
                    },
                    Fail,
                    "automatic date and time",
                ),
            ],
            CheckId::WorkerBinary => vec![
                (|f| f.pair = Pair::Live(PairVerdict::Refusing), Fail, "RESTART"),
                (|f| f.pair = Pair::Live(PairVerdict::Replaced), Fail, "RESTART"),
                (
                    |f| {
                        f.pair = Pair::Live(PairVerdict::OtherBuild {
                            found: "a".into(),
                            running: "b".into(),
                        })
                    },
                    Fail,
                    "RESTART",
                ),
                (
                    |f| f.pair = Pair::Live(PairVerdict::NoWorker("gone".into())),
                    Fail,
                    "https://spawnd.example/install.",
                ),
                (
                    |f| {
                        f.pair = Pair::Idle {
                            what: "release x".into(),
                            result: Err("gone".into()),
                        }
                    },
                    Fail,
                    "https://spawnd.example/install.",
                ),
            ],
            CheckId::SelfUpdate => vec![
                (|f| f.self_update = Some(Err(BlockReason::Unwritable)), Warn, "writable"),
                (|f| f.self_update = Some(Err(BlockReason::WorkerMissing)), Fail, "reinstall"),
                (|f| f.self_update = Some(Err(BlockReason::InvalidVariant)), Fail, "unset"),
                (|f| f.self_update = Some(Err(BlockReason::LegacyLaunch)), Warn, "RESTART"),
                (|f| f.self_update = Some(Err(BlockReason::IdentityUnknown)), Warn, "spawnd possess"),
                (
                    |f| f.self_update = Some(Err(BlockReason::TaskBreakawayUnconfirmed)),
                    Warn,
                    "RESTART",
                ),
                (
                    |f| {
                        f.self_update = Some(Err(BlockReason::TaskBreakawayUnconfirmed));
                        f.service.needs_fallback = true;
                    },
                    Warn,
                    "spawnd possess",
                ),
            ],
            CheckId::Version => vec![
                (|f| f.release = ReleaseState::Available, Warn, "spawnd update"),
                (|f| f.release = ReleaseState::SelectedNotRunning, Warn, "RESTART"),
            ],
            CheckId::FilePermissions => vec![(
                |f| f.storage = Some(Err("open to others".into())),
                Fail,
                if cfg!(windows) { "Keep the folder" } else { "chmod 600" },
            )],
            CheckId::MediaPath => vec![(|f| f.media = Media::NoAnswer, Warn, "UDP")],
            CheckId::InstallLayout => vec![
                (
                    |f| {
                        f.layout = Layout::ServiceElsewhere {
                            binary: "/old/spawnd".into(),
                            release: "x".into(),
                            drop_ins: vec!["/d/override.conf".into()],
                        }
                    },
                    Warn,
                    "daemon-reload && RESTART",
                ),
                (
                    |f| {
                        f.layout = Layout::DaemonElsewhere {
                            exe: "/old/spawnd".into(),
                            release: "x".into(),
                        }
                    },
                    Warn,
                    "RESTART",
                ),
                (
                    |f| {
                        f.layout = Layout::Legacy {
                            exe: "/bin/spawnd".into(),
                            shared: true,
                        }
                    },
                    Warn,
                    "RESTART",
                ),
                (|f| f.layout = Layout::Unselected("x".into()), Warn, "RESTART"),
            ],
            CheckId::AgentShell => vec![
                (
                    |f| {
                        let shell = f.agent_shell.as_mut().unwrap();
                        shell.powershell = false;
                        shell.git_bash = false;
                    },
                    Fail,
                    "install PowerShell",
                ),
                (
                    |f| {
                        let shell = f.agent_shell.as_mut().unwrap();
                        shell.claude = false;
                        shell.powershell = false;
                        shell.comspec = false;
                    },
                    Fail,
                    "repair Windows PowerShell",
                ),
            ],
        }
    }

    #[test]
    fn every_check_passes_a_healthy_machine() {
        for id in CheckId::ALL {
            let verdict = id.judge(&healthy()).unwrap();
            assert_eq!(
                verdict.status,
                CheckStatus::Ok,
                "{id:?}: {}",
                verdict.detail
            );
            assert_eq!(verdict.fix, None, "{id:?}");
        }
    }

    #[test]
    fn every_check_objects_to_what_it_is_for() {
        for id in CheckId::ALL {
            let cases = broken(*id);
            assert!(!cases.is_empty(), "{id:?} has no failing case");
            for (index, (breaks, status, remedy)) in cases.into_iter().enumerate() {
                let mut facts = healthy();
                breaks(&mut facts);
                let verdict = id.judge(&facts).unwrap();
                assert_eq!(verdict.status, status, "{id:?}/{index}: {}", verdict.detail);
                let fix = verdict.fix.unwrap();
                assert!(fix.contains(remedy), "{id:?}/{index}: {fix}");
                assert!(!fix.contains("reset"), "{id:?}/{index}: {fix}");
            }
        }
    }

    /// The checks a broken machine fails or warns on, by name.
    fn objections(breaks: impl Fn(&mut Facts)) -> Vec<(&'static str, String)> {
        let mut facts = healthy();
        breaks(&mut facts);
        CheckId::ALL
            .iter()
            .filter_map(|id| {
                let verdict = id.judge(&facts)?;
                verdict.fix.map(|fix| (id.name(), fix))
            })
            .collect()
    }

    /// After sleep the process is alive and its heartbeat old, and a Windows
    /// control pipe may not answer yet.
    #[test]
    fn a_daemon_that_stopped_reporting_is_not_called_stopped() {
        let mut facts = healthy();
        facts.heartbeat = Heartbeat::Stale(7);
        facts.service.running = false;
        facts.self_update = Some(Err(BlockReason::TaskBreakawayUnconfirmed));
        let service = background_service(&facts);
        assert_eq!(service.status, CheckStatus::Warn, "{}", service.detail);
        assert!(
            service.detail.contains("alive (pid 7)"),
            "{}",
            service.detail
        );
        assert_eq!(daemon_heartbeat(&facts).status, CheckStatus::Fail);
        assert_eq!(self_update(&facts).status, CheckStatus::Skip);
    }

    #[test]
    fn an_environment_that_cannot_be_read_is_not_vouched_for() {
        let mut facts = healthy();
        facts.daemon_env_seen = false;
        let verdict = self_update(&facts);
        assert_eq!(verdict.status, CheckStatus::Ok);
        assert!(
            verdict.detail.contains("can't be seen"),
            "{}",
            verdict.detail
        );
        facts.self_update = Some(Err(BlockReason::Disabled));
        assert_eq!(self_update(&facts).status, CheckStatus::Skip);
    }

    /// One cause, one objection: a server that is down, missing a page or in
    /// trouble never says anything about the sign-in.
    #[test]
    fn server_trouble_is_not_a_sign_in_problem() {
        for web in [
            || Web::Unreachable(Transport::Silent),
            || answered(503),
            || answered(404),
        ] {
            let found = objections(|facts| {
                facts.web = web();
                facts.sign_in = SignIn::NotAsked("server unreachable");
            });
            assert_eq!(found.len(), 1, "{found:?}");
            assert!(!found[0].1.contains("spawnd login"), "{found:?}");
        }
        let refused = objections(|facts| {
            facts.sign_in = SignIn::Answered(SignInAnswer::Refused(AuthRefusal::Revoked))
        });
        assert_eq!(refused.len(), 1, "{refused:?}");
        assert_eq!(refused[0].0, "sign-in accepted");
        // A server that does not answer the question is a skip.
        assert!(
            objections(|facts| { facts.sign_in = SignIn::Answered(SignInAnswer::Silent) })
                .is_empty()
        );
    }

    #[test]
    fn a_stopped_daemon_is_one_problem_and_a_hand_started_one_is_none() {
        let found = objections(stopped);
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].0, "background service");
        assert!(objections(|facts| {
            facts.service.installed = false;
            facts.service.running = false;
        })
        .is_empty());
        // `systemctl --user` without a session bus says nothing.
        assert!(objections(|facts| {
            facts.service.running = false;
            facts.service.answers = false;
        })
        .is_empty());
    }

    #[test]
    fn an_update_restarting_the_daemon_is_not_a_problem() {
        assert!(objections(|facts| {
            stopped(facts);
            facts.update_pending = Some(PendingUpdate::OnTrial);
            facts.release = ReleaseState::SelectedNotRunning;
        })
        .is_empty());
    }

    #[test]
    fn a_machine_without_an_account_is_told_to_set_up_and_nothing_else() {
        let found = objections(|facts| {
            stopped(facts);
            facts.credentials = Credentials::Absent;
            facts.server = None;
            facts.web = Web::NoServer;
            facts.sign_in = SignIn::NotAsked("no usable sign-in");
            facts.service.installed = false;
            facts.heartbeat = Heartbeat::Missing;
            facts.pair = Pair::Nothing;
            facts.self_update = None;
            facts.release = ReleaseState::NoServer;
            facts.storage = None;
            facts.layout = Layout::Idle(None);
        });
        assert_eq!(found, [("credentials", "spawnd possess".to_owned())]);
    }

    #[test]
    fn advice_names_the_instance_when_there_is_a_choice() {
        let found = objections(|facts| {
            stopped(facts);
            facts.named = true;
        });
        assert_eq!(found[0].1, "spawnd --config-dir \"/c/account\" reconnect");
    }

    #[test]
    fn claude_without_git_bash_is_not_a_warning() {
        assert!(
            objections(|facts| facts.agent_shell.as_mut().unwrap().git_bash = false).is_empty()
        );
    }

    #[test]
    fn doctor_json_shape_is_stable() {
        let output = DoctorOutput {
            host: "host".into(),
            version: "0.1.0".into(),
            instances: vec![Instance {
                instance: "account".into(),
                config_dir: "/c/account".into(),
            }],
            checks: vec![Check {
                id: 1,
                name: "credentials",
                status: CheckStatus::Ok,
                detail: "readable".into(),
                fix: None,
                instance: None,
            }],
            problems: 0,
        };
        assert!(plain(&output).contains("instance account (/c/account)"));
        let value = serde_json::to_value(output).unwrap();
        assert_eq!(value["host"], "host");
        assert_eq!(value["version"], "0.1.0");
        assert_eq!(value["checks"][0]["status"], "ok");
        assert_eq!(value["checks"][0]["fix"], serde_json::Value::Null);
        // One instance: no `instance` field, the shape scripts already parse.
        assert!(value["checks"][0].get("instance").is_none());
        assert_eq!(value["problems"], 0);
        assert_eq!(value["instances"][0]["config_dir"], "/c/account");
    }

    #[test]
    fn check_numbers_and_names_are_what_readers_know() {
        let names: Vec<_> = CheckId::ALL.iter().map(|id| id.name()).collect();
        assert_eq!(
            names,
            [
                "credentials",
                "signed in",
                "server reachable",
                "server is SPAWN D",
                "sign-in accepted",
                "live connection",
                "background service",
                "daemon heartbeat",
                "clock",
                "worker binary",
                "self-update ready",
                "version",
                "file permissions",
                "media path",
                "install layout",
                "agent shell",
            ]
        );
        for (index, id) in CheckId::ALL.iter().enumerate() {
            assert_eq!(usize::from(id.number()), index + 1);
        }
    }

    #[test]
    fn http_dates_parse() {
        let header = reqwest::header::HeaderValue::from_static("Thu, 01 Jan 1970 00:00:00 GMT");
        assert_eq!(parse_http_date(&header), Some(0));
    }

    #[test]
    fn looking_at_a_missing_instance_creates_nothing() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().join("absent");
        assert!(matches!(
            read_credentials(&dir),
            (Credentials::Absent, None)
        ));
        assert!(!dir.exists());
    }
}
