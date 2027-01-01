// spawnd — the spawn daemon.
//
// `spawnd` is the small static binary that runs on a user's host. It dials WSS
// out to the central spawn-server, registers the host, and accepts session
// lifecycle frames. For each session it launches a purpose-built session worker
// that owns the PTY and multiplexes control through spawnd. Agent provider auth
// (e.g. `claude /login`) is handled by each CLI itself on the host — spawn does
// not manage agent-CLI credentials.
//
// Process model: one spawn-worker owns each session process and survives `spawnd`
// restarts. On reconnect the daemon adopts live workers and re-registers them.

mod activity;
mod cli;
mod codex_home;
mod codex_launch;
mod config;
mod cpu_scopes;
mod creds;
mod doctor;
mod exit_reports;
mod host_control;
mod host_conv;
mod host_desktop;
mod host_direct;
mod host_files;
mod host_metrics;
mod host_mime;
mod host_preview;
mod host_signal;
mod host_transcripts;
mod install;
mod lifecycle;
mod login;
mod platform;
mod possess;
mod proto;
mod pty;
mod release_key;
mod routes;
mod rtc;
mod run;
mod service;
mod session_ctl;
mod sessions;
mod state;
mod status;
mod support;
mod support_io;
mod support_log;
mod support_store;
mod tui;
mod update;
mod upload;
mod version;
mod worker_backend;
mod ws;

use clap::Parser;
use cli::{Cli, Command};

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    detach_background_console();
    if cli::print_top_help_if_requested() {
        return Ok(());
    }
    let cli = Cli::parse();
    let explicit_config = cli.config_dir.is_some()
        || std::env::var_os("SPAWN_CONFIG_DIR").is_some_and(|value| !value.is_empty());
    if let Some(dir) = cli.config_dir.as_deref() {
        // The whole daemon keys its per-host state off SPAWN_CONFIG_DIR. Set it
        // once here — single-threaded, before any config access or thread spawn
        // — so --config-dir and the env var are one mechanism.
        std::env::set_var("SPAWN_CONFIG_DIR", dir);
    }
    match &cli.command {
        Command::Run(args) if args.background_service => {
            service::prepare_background_log(&config::config_dir()?)?;
        }
        Command::Watchdog(args) => service::prepare_watchdog_log(&args.instance)?,
        Command::UpdateHandoff(_) => {
            service::prepare_background_log(&config::config_dir()?)?;
        }
        _ => {}
    }
    // The support log is the daemon's own record: `run`, and `login`, which
    // becomes `run`. Every other command is a person at a terminal.
    let support = match &cli.command {
        Command::Run(_) | Command::Login(_) => Some(
            config::config_dir().and_then(|dir| support_log::SupportLog::open_for_instance(&dir)),
        ),
        _ => None,
    };
    let (support, support_error) = match support {
        Some(Ok(log)) => (Some(log), None),
        Some(Err(error)) => (None, Some(error)),
        None => (None, None),
    };
    init_tracing(cli.verbose, support.as_ref());
    if let Some(error) = support_error {
        tracing::warn!(error = %format_args!("{error:#}"), "the support log is unavailable; running without it");
    }
    if let Some(log) = &support {
        log.install_panic_hook();
    }

    #[cfg(windows)]
    let background_role = match &cli.command {
        Command::Run(args) if args.background_service => Some("daemon"),
        Command::Watchdog(_) => Some("watchdog"),
        Command::UpdateHandoff(_) => Some("update_handoff"),
        _ => None,
    };
    #[cfg(windows)]
    if let Some(role) = background_role {
        tracing::info!(
            role,
            pid = std::process::id(),
            version = %version::build_version(),
            "SPAWN D background process started"
        );
    }
    // How a daemon was started decides what a session worker's job
    // membership means; see `service::supervisor_mode`.
    #[cfg(windows)]
    if let Command::Run(args) = &cli.command {
        if let Ok(config_dir) = config::config_dir() {
            service::note_daemon_start(&config_dir, args.background_service);
        }
    }

    let result = match cli.command {
        Command::Possess(args) => possess::possess(cli.server.clone(), args).await,
        Command::Exorcise(args) => possess::exorcise(cli.server.clone(), args).await,
        Command::Login(args) => {
            let no_run = args.no_run;
            login::run(cli.server.clone(), args)
                .await
                .map_err(|error| flush_login_error(error, support.as_ref()))?;
            if no_run {
                if let Some(log) = &support {
                    log.flush(std::time::Duration::from_millis(500));
                }
                return Ok(());
            }
            tracing::info!("login complete; transitioning to run");
            run::run(
                cli.server.clone(),
                cli::RunArgs {
                    background_service: false,
                },
            )
            .await
        }
        Command::Run(args) => run::run(cli.server.clone(), args).await,
        Command::BuildInfo => {
            println!("{}", serde_json::to_string(&version::BuildInfo::own())?);
            Ok(())
        }
        Command::Update => update::run_cli(cli.server.clone(), explicit_config).await,
        Command::Doctor(args) => doctor::run(cli.server.clone(), args, explicit_config).await,
        Command::Reconnect => lifecycle::reconnect(cli.server.clone(), explicit_config).await,
        Command::Disconnect => lifecycle::disconnect(explicit_config),
        Command::Logout(args) => lifecycle::logout(args, explicit_config).await,
        Command::Reset(args) => lifecycle::reset(args, explicit_config).await,
        Command::Status(args) => {
            status::run(cli.server.clone(), args, explicit_config, cli.verbose).await
        }
        Command::Watchdog(args) => service::run_watchdog(&args.instance).await,
        Command::UpdateHandoff(args) => update::relaunch_after_parent_exit(args.parent_pid),
        Command::PublishRelease(args) => install::publish_self(&args),
    };
    #[cfg(windows)]
    if let Some(role) = background_role {
        match &result {
            Ok(()) => tracing::info!(
                role,
                pid = std::process::id(),
                "SPAWN D background process returned successfully"
            ),
            Err(error) => tracing::error!(
                role,
                pid = std::process::id(),
                error = %format_args!("{error:#}"),
                "SPAWN D background process failed"
            ),
        }
    }
    if let Some(log) = &support {
        // What the daemon said last is what someone will want to read.
        log.flush(std::time::Duration::from_millis(500));
    }
    if result
        .as_ref()
        .err()
        .is_some_and(|error| error.downcast_ref::<login::LoginInterrupted>().is_some())
    {
        return Ok(());
    }
    if let Some(error) = result
        .as_ref()
        .err()
        .and_then(|error| error.downcast_ref::<login::UserFacingError>())
    {
        eprintln!("spawn: ✗ {error}");
        std::process::exit(1);
    }
    result
}

// Login errors must return through main's Result, before the shared handlers:
// cancellation is a failure and Rust prints the original error's Debug text.
fn flush_login_error(
    error: anyhow::Error,
    support: Option<&support_log::SupportLog>,
) -> anyhow::Error {
    if let Some(log) = support {
        log.flush(std::time::Duration::from_millis(500));
    }
    error
}

#[test]
fn login_errors_keep_the_original_failure_status_and_stderr_text() {
    use std::process::{ExitCode, Termination};

    for error in [
        anyhow::Error::from(login::LoginInterrupted),
        login::user_error("approval refused"),
        anyhow::anyhow!("connection failed").context("login failed"),
    ] {
        let original_text = format!("{error:?}");
        let result: anyhow::Result<()> = Err(flush_login_error(error, None));
        assert_eq!(format!("{:?}", result.as_ref().unwrap_err()), original_text);
        assert_eq!(result.report(), ExitCode::FAILURE);
    }
}

#[cfg(windows)]
fn detach_background_console() {
    use std::ffi::OsStr;
    use windows_sys::Win32::System::Console::FreeConsole;

    let args: Vec<_> = std::env::args_os().skip(1).collect();
    let internal_background = args
        .iter()
        .any(|arg| arg == OsStr::new("__watchdog") || arg == OsStr::new("__update-handoff"));
    let background_run = args.iter().any(|arg| arg == OsStr::new("run"))
        && args
            .iter()
            .any(|arg| arg == OsStr::new("--background-service"));
    if internal_background || background_run {
        // Run-key and interactive-token Task Scheduler launches may allocate a
        // console before Rust starts. Detach immediately; prepare_background_log
        // then observes that there is no console and redirects diagnostics to
        // the protected per-instance log.
        // SAFETY: FreeConsole takes no pointers. Failure only means this process
        // was already detached, which is the desired state.
        unsafe {
            FreeConsole();
        }
    }
}

#[cfg(not(windows))]
fn detach_background_console() {}

fn init_tracing(verbose: u8, support: Option<&support_log::SupportLog>) {
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::{fmt, EnvFilter, Layer};

    // -v => debug for spawnd, info elsewhere
    // -vv => trace for spawnd, debug elsewhere
    // The diagnostics variant starts at -v: its whole point is that the log
    // already holds the answer when something goes wrong.
    let verbose = if crate::version::DIAGNOSTICS_BUILD {
        verbose.max(1)
    } else {
        verbose
    };
    let default = match verbose {
        0 => "info,webrtc=warn,webrtc_sctp=warn,webrtc_ice=warn",
        1 => "info,spawnd=debug,webrtc=warn,webrtc_sctp=warn,webrtc_ice=warn",
        _ => "debug,spawnd=trace,webrtc=warn,webrtc_sctp=warn,webrtc_ice=warn",
    };
    let filter = EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new(default));

    // `RUST_LOG` and `-v` configure stderr and nothing else: the filter is
    // this layer's own. Formatted exactly as `fmt().with_env_filter(..)
    // .finish()` formatted it (that builder turned internal-error logging
    // on), because people and the desktop app read this output. Only what a
    // terminal is sent differs: see `tui::LogStderr`.
    let stderr = fmt::layer()
        .with_target(false)
        .with_writer(|| tui::LogStderr)
        .log_internal_errors(true)
        .with_filter(filter);
    // The support log carries its own fixed filter (support_log.rs).
    let support = support.map(support_log::SupportLog::layer);
    let subscriber = tracing_subscriber::registry().with(stderr).with(support);
    // Install the subscriber before LogTracer: tracing-subscriber's `.init()`
    // also installs a tracer, so calling both initialization helpers would
    // make the second one fail. webrtc-rs uses the `log` facade; this explicit
    // bridge carries its transport warnings into the filtered subscriber.
    tracing::subscriber::set_global_default(subscriber)
        .expect("failed to set global tracing subscriber");
    tracing_log::LogTracer::init().expect("failed to install log-to-tracing bridge");
}
