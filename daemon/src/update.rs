//! Verified self-update for the `spawnd` supervisor and its session worker.
//!
//! The supervisor process may be replaced, but it never terminates workers:
//! they own the live sessions and the new process re-adopts them through the
//! existing discovery registry.
//!
//! An update publishes the signed pair as an immutable release in the store
//! (`install.rs`) and points this instance at it; nothing another instance
//! runs is ever written. The previous release stays on disk, and a daemon
//! that does not register within its probation window is pointed back at it.

use std::collections::HashMap;
use std::ffi::{OsStr, OsString};
use std::fmt;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use anyhow::{Context, Result};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use url::Url;

use crate::install::{self, Layout, Release};
use crate::proto::DaemonUpdateArtifact;

#[path = "update_io.rs"]
mod update_io;
use update_io::*;

const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const VERSION_TIMEOUT: Duration = Duration::from_secs(15);
const PROBATION_WINDOW: Duration = Duration::from_secs(5 * 60);
/// How long a touched `allow-downgrade` file authorizes a rollback for.
const DOWNGRADE_CONSENT_WINDOW: Duration = Duration::from_secs(30 * 60);
const DOWNGRADE_CONSENT_FILE: &str = "allow-downgrade";
const MAX_DOWNLOAD_BYTES: u64 = 256 * 1024 * 1024;
const MAX_MANIFEST_BYTES: usize = 64 * 1024;
/// Names the release variant this daemon follows; empty or unset means the
/// instance's own. Any other value than a known variant blocks self-update.
const RELEASE_VARIANT_ENV: &str = "SPAWND_RELEASE_VARIANT";
/// The marker the updater that ran before the release store left beside the
/// binary it replaced in place.
const LEGACY_MARKER: &str = "spawnd.updating";
static UPDATE_IN_FLIGHT: AtomicBool = AtomicBool::new(false);
static WORKER_MISMATCH: AtomicBool = AtomicBool::new(false);
static UNSIGNED_WARNING_LOGGED: AtomicBool = AtomicBool::new(false);
static PROBATION: OnceLock<Arc<Mutex<Option<ProbationRuntime>>>> = OnceLock::new();

#[derive(Debug, Clone)]
pub struct UpdateRequest {
    pub request_id: Option<String>,
    pub version: String,
    pub tree: String,
    pub target: String,
    pub spawnd: DaemonUpdateArtifact,
    pub spawn_worker: DaemonUpdateArtifact,
    pub allow_downgrade: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateStage {
    Download,
    Verify,
    Swap,
    Exec,
    Health,
    Precondition,
}

impl UpdateStage {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Download => "download",
            Self::Verify => "verify",
            Self::Swap => "swap",
            Self::Exec => "exec",
            Self::Health => "health",
            Self::Precondition => "precondition",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UpdateFailure {
    pub stage: UpdateStage,
    pub error: &'static str,
}

impl UpdateFailure {
    const fn new(stage: UpdateStage, error: &'static str) -> Self {
        Self { stage, error }
    }
}

impl UpdateFailure {
    /// Another update of this instance is under way; the host is fine.
    fn is_busy(&self) -> bool {
        self.stage == UpdateStage::Precondition && self.error == "busy"
    }
}

impl fmt::Display for UpdateFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(formatter, "{}: {}", self.stage.as_str(), self.error)
    }
}

impl std::error::Error for UpdateFailure {}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum BlockReason {
    Disabled,
    Unwritable,
    UnsupportedTarget,
    WorkerMissing,
    InvalidVariant,
    /// The daemon runs from the shared legacy pair and could not move into
    /// the store; only `spawnd possess` or `spawnd update` from a shell can
    /// re-register it, so it must not swap files it does not own.
    LegacyLaunch,
    IdentityUnknown,
    #[cfg_attr(not(windows), allow(dead_code))]
    TaskBreakawayUnconfirmed,
}

impl BlockReason {
    pub(crate) const fn as_str(self) -> &'static str {
        match self {
            Self::Disabled => "disabled",
            Self::Unwritable => "unwritable",
            Self::UnsupportedTarget => "unsupported_target",
            Self::WorkerMissing => "worker_missing",
            Self::InvalidVariant => "invalid_variant",
            Self::LegacyLaunch => "legacy_launch",
            Self::IdentityUnknown => "identity_unknown",
            Self::TaskBreakawayUnconfirmed => "task_breakaway_unconfirmed",
        }
    }
}

/// Which build of a release this daemon installs.
///
/// One signed manifest describes a release: the release pair for every
/// target under `targets`, and under `variants` the alternative builds cut
/// from the same tree at the same counter — today only `diagnostics`, the
/// build with symbols kept and debug logging on. An instance follows the
/// variant of the release it runs, so a host running diagnostics keeps
/// running diagnostics across updates with nothing to configure, and a
/// release host never picks up a variant by accident — whichever build the
/// command doing the update happens to be. `SPAWND_RELEASE_VARIANT` overrides
/// the default in either direction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReleaseVariant {
    Release,
    Diagnostics,
}

impl ReleaseVariant {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Release => "release",
            Self::Diagnostics => "diagnostics",
        }
    }

    pub fn from_name(name: &str) -> Option<Self> {
        match name {
            "release" => Some(Self::Release),
            "diagnostics" => Some(Self::Diagnostics),
            _ => None,
        }
    }

    /// The variant this binary was built as.
    pub const fn own() -> Self {
        if crate::version::DIAGNOSTICS_BUILD {
            Self::Diagnostics
        } else {
            Self::Release
        }
    }
}

fn configured_variant_from(
    override_value: Option<&OsStr>,
    own: ReleaseVariant,
) -> Result<ReleaseVariant, BlockReason> {
    let Some(value) = override_value else {
        return Ok(own);
    };
    // A value that is not even a string is a configuration error, not an
    // absence: it blocks like any other unknown name rather than quietly
    // selecting the build's own variant.
    let Some(name) = value.to_str().map(str::trim) else {
        return Err(BlockReason::InvalidVariant);
    };
    if name.is_empty() {
        return Ok(own);
    }
    ReleaseVariant::from_name(name).ok_or(BlockReason::InvalidVariant)
}

/// The install path a variant's binary is served from. The release pair keeps
/// the paths the server named; a variant's are derived, because the server's
/// `daemon.update` frame only ever describes the release pair.
fn variant_install_path(kind: &str, target: &str, variant: ReleaseVariant) -> String {
    crate::routes::variant_artifact(kind, target, variant.as_str())
}

impl From<BlockReason> for UpdateFailure {
    fn from(reason: BlockReason) -> Self {
        Self::new(UpdateStage::Precondition, reason.as_str())
    }
}

pub struct Capability {
    pub self_update: bool,
    pub blocked: Option<&'static str>,
}

/// Who is asking for the update. The daemon updates the instance it is; a
/// command from a shell updates an instance it may not be running as, and
/// must judge that instance by what the instance runs, not by itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    Daemon,
    Cli,
}

#[derive(Debug)]
struct Preconditions {
    mode: Mode,
    layout: Layout,
    config_dir: PathBuf,
    target: &'static str,
    variant: ReleaseVariant,
    /// The release the instance is pointed at, when it is in the store.
    current: Option<Release>,
    /// The daemon tree the instance runs, to judge a release against.
    tree: Option<String>,
    build_counter: Option<u64>,
}

/// What the signed manifest says to install, resolved for the variant this
/// daemon follows: the paths to download, the hashes the bytes must have,
/// and the version the new binary must report. Every field comes from the
/// verified manifest or from a request already proven to match it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct UpdatePlan {
    version: String,
    build_counter: u64,
    spawnd: DaemonUpdateArtifact,
    spawn_worker: DaemonUpdateArtifact,
}

/// The durable record of an update on trial. A store update names the
/// releases; a marker written by the in-place updater that preceded the
/// store names the worker whose `.prev` restores the pair.
#[derive(Debug, Clone, Serialize, Deserialize)]
struct ProbationMarker {
    attempts: u32,
    old_tree: String,
    deadline_unix_ms: u64,
    attempted_tree: String,
    version_before: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    request_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    worker_path: Option<PathBuf>,
    #[serde(default)]
    reverted: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    previous_release: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    attempted_release: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProbationDecision {
    Continue,
    Revert,
    ReportRevert,
}

/// Where an update on trial keeps its state and how it is undone.
#[derive(Debug)]
enum ProbationKind {
    /// `instances/<tag>/spawnd.updating`: undone by pointing the instance
    /// back at the previous release.
    Store { layout: Layout, config_dir: PathBuf },
    /// `<bin>/spawnd.updating` beside a pair swapped in place: undone by the
    /// `.prev` files beside it.
    Legacy { daemon_path: PathBuf },
}

#[derive(Debug)]
struct ProbationRuntime {
    marker_path: PathBuf,
    marker: ProbationMarker,
    kind: ProbationKind,
}

#[derive(Debug)]
pub(crate) struct UpdatePermit<'a> {
    flag: &'a AtomicBool,
}

impl Drop for UpdatePermit<'_> {
    fn drop(&mut self) {
        self.flag.store(false, Ordering::Release);
    }
}

#[derive(Debug)]
pub struct AppliedUpdate {
    /// What to run next: the new release's daemon on Unix, the instance's
    /// constant launch path on Windows.
    exec_target: PathBuf,
    #[cfg(windows)]
    config_dir: PathBuf,
    _permit: UpdatePermit<'static>,
}

pub enum HttpUpdateOutcome {
    NoUpdate(&'static str),
    Applied(AppliedUpdate),
}

#[derive(Deserialize)]
struct ReleaseResponse {
    daemon: Option<ReleaseDaemon>,
}

#[derive(Deserialize)]
struct ReleaseDaemon {
    version: String,
    tree: String,
    targets: HashMap<String, ReleaseTarget>,
}

#[derive(Debug, Deserialize)]
struct ReleaseTarget {
    spawnd_sha256: String,
    spawn_worker_sha256: String,
}

#[derive(Debug, Deserialize)]
struct SignedReleaseManifest {
    tree: String,
    release_counter: u64,
    #[serde(default)]
    signing_key_id: Option<String>,
    targets: HashMap<String, ReleaseTarget>,
    /// Kept opaque on purpose: only the variant this daemon follows is ever
    /// decoded, so a release daemon is unaffected by whatever shape a future
    /// variant takes, and a daemon older than this field ignores it entirely.
    #[serde(default)]
    variants: serde_json::Value,
}

#[derive(Debug, Deserialize)]
struct ManifestVariant {
    version: String,
    targets: HashMap<String, ReleaseTarget>,
}

async fn fetch_bounded_metadata(
    client: &reqwest::Client,
    server_origin: &Url,
    path: &str,
    missing_error: &'static str,
) -> Result<Vec<u8>, UpdateFailure> {
    let url = join_install_url(server_origin, path)?;
    let mut response = client
        .get(url)
        .send()
        .await
        .map_err(|_| UpdateFailure::new(UpdateStage::Verify, missing_error))?;
    if !response.status().is_success() {
        return Err(UpdateFailure::new(UpdateStage::Verify, missing_error));
    }
    if response
        .content_length()
        .is_some_and(|size| size > MAX_MANIFEST_BYTES as u64)
    {
        return Err(UpdateFailure::new(UpdateStage::Verify, "manifest_mismatch"));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| UpdateFailure::new(UpdateStage::Verify, missing_error))?
    {
        if bytes.len().saturating_add(chunk.len()) > MAX_MANIFEST_BYTES {
            return Err(UpdateFailure::new(UpdateStage::Verify, "manifest_mismatch"));
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

fn allow_unsigned_update() -> bool {
    let allowed =
        std::env::var_os("SPAWND_ALLOW_UNSIGNED_UPDATE").is_some_and(|value| value == "1");
    if allowed && !UNSIGNED_WARNING_LOGGED.swap(true, Ordering::AcqRel) {
        tracing::warn!(
            "SPAWND_ALLOW_UNSIGNED_UPDATE=1: release signature and downgrade checks are disabled"
        );
    }
    allowed
}

async fn verify_release_manifest(
    client: &reqwest::Client,
    server_origin: &Url,
    request: &UpdateRequest,
    target: &str,
    variant: ReleaseVariant,
    build_counter: Option<u64>,
) -> Result<UpdatePlan, UpdateFailure> {
    let allow_unsigned = allow_unsigned_update();
    let manifest = fetch_bounded_metadata(
        client,
        server_origin,
        crate::routes::MANIFEST,
        "manifest_missing",
    )
    .await?;
    let signature = if allow_unsigned {
        None
    } else {
        Some(
            fetch_bounded_metadata(
                client,
                server_origin,
                crate::routes::MANIFEST_SIGNATURE,
                "manifest_unsigned",
            )
            .await?,
        )
    };
    let keys: Vec<&str> = crate::release_key::effective_release_signing_public_keys().collect();
    // docs/TRUST.md treats the control plane as hostile, so the server's
    // `allow_downgrade` only *asks*. Consent is proven here, on the host.
    let downgrade_authorized = request.allow_downgrade && local_downgrade_consent();
    verify_manifest_bytes(
        &manifest,
        signature.as_deref(),
        request,
        target,
        &VerifyPolicy {
            allow_unsigned,
            public_keys: &keys,
            build_counter,
            downgrade_authorized,
            variant,
        },
    )
}

/// A downgrade needs consent from someone with a shell on this machine.
///
/// The monotonic release counter exists to stop a rollback to a known-
/// vulnerable build. Letting a boolean in the server's `daemon.update` frame
/// switch it off degrades that guarantee from cryptographic to
/// server-permission: a compromised control plane could replay an older,
/// validly-signed manifest and roll the fleet back. The signature root of
/// trust still holds — nothing unsigned can be pushed — but rollback
/// protection is exactly the property the counter is for, so it is not the
/// server's to waive.
///
/// The operator arms a downgrade by touching a file in this instance's config
/// directory. It expires on its own so a forgotten arming does not become a
/// standing permission.
fn local_downgrade_consent() -> bool {
    let Ok(path) = crate::config::config_dir().map(|dir| dir.join(DOWNGRADE_CONSENT_FILE)) else {
        return false;
    };
    let armed = fs::metadata(&path)
        .and_then(|metadata| metadata.modified())
        .is_ok_and(|modified| {
            modified
                .elapsed()
                .is_ok_and(|age| age <= DOWNGRADE_CONSENT_WINDOW)
        });
    if !armed && path.exists() {
        tracing::warn!(
            stage = "precondition",
            path = %path.display(),
            "downgrade consent has expired; touch the file again to re-arm it"
        );
    }
    armed
}

/// What this daemon judges a manifest *against*, as opposed to the bytes being
/// judged. Grouped because they travel together and are all properties of the
/// running build and its local state, not of the release being offered.
struct VerifyPolicy<'a> {
    allow_unsigned: bool,
    public_keys: &'a [&'a str],
    build_counter: Option<u64>,
    /// The server asked for a downgrade *and* the host consented locally.
    downgrade_authorized: bool,
    /// The build this daemon follows; see `ReleaseVariant`.
    variant: ReleaseVariant,
}

/// Verify a manifest against the request and resolve what to install.
///
/// The request is the server's claim and the manifest is the proof: the
/// server's tree and release hashes must match the signed release for the
/// target whatever variant is wanted, because that is what stops a server
/// from steering a daemon to a tree the release key never signed. The
/// artifacts installed are then the release pair as requested, or the wanted
/// variant's pair read from the same signed bytes. A variant that the
/// manifest does not carry for this target is refused outright — never
/// quietly swapped for the release pair, which would turn a diagnostics host
/// back into a release host without anyone asking.
fn verify_manifest_bytes(
    manifest_bytes: &[u8],
    signature_bytes: Option<&[u8]>,
    request: &UpdateRequest,
    target: &str,
    policy: &VerifyPolicy<'_>,
) -> Result<UpdatePlan, UpdateFailure> {
    let VerifyPolicy {
        allow_unsigned,
        public_keys,
        build_counter,
        downgrade_authorized,
        variant,
    } = *policy;
    let manifest: SignedReleaseManifest = serde_json::from_slice(manifest_bytes)
        .map_err(|_| UpdateFailure::new(UpdateStage::Verify, "manifest_mismatch"))?;

    if !allow_unsigned {
        let Some(signing_key_id) = manifest.signing_key_id.as_deref() else {
            return Err(UpdateFailure::new(
                UpdateStage::Verify,
                "manifest_bad_signature",
            ));
        };
        let signature_bytes = signature_bytes
            .ok_or_else(|| UpdateFailure::new(UpdateStage::Verify, "manifest_unsigned"))?;
        let signature_wire = std::str::from_utf8(signature_bytes)
            .map(str::trim)
            .map_err(|_| UpdateFailure::new(UpdateStage::Verify, "manifest_bad_signature"))?;
        let signature_raw = URL_SAFE_NO_PAD
            .decode(signature_wire)
            .map_err(|_| UpdateFailure::new(UpdateStage::Verify, "manifest_bad_signature"))?;
        let signature_raw: [u8; 64] = signature_raw
            .try_into()
            .map_err(|_| UpdateFailure::new(UpdateStage::Verify, "manifest_bad_signature"))?;
        let signature = Signature::from_bytes(&signature_raw);
        let verified = public_keys.iter().any(|wire| {
            let Ok(raw) = URL_SAFE_NO_PAD.decode(wire) else {
                return false;
            };
            let Ok(raw) = <[u8; 32]>::try_from(raw) else {
                return false;
            };
            let key_id = &digest_hex(&Sha256::digest(raw))[..8];
            if signing_key_id != key_id {
                return false;
            }
            VerifyingKey::from_bytes(&raw)
                .is_ok_and(|key| key.verify(manifest_bytes, &signature).is_ok())
        });
        if !verified {
            return Err(UpdateFailure::new(
                UpdateStage::Verify,
                "manifest_bad_signature",
            ));
        }
    }

    let Some(artifacts) = manifest.targets.get(target) else {
        return Err(UpdateFailure::new(UpdateStage::Verify, "manifest_mismatch"));
    };
    if manifest.tree != request.tree
        || !artifacts
            .spawnd_sha256
            .eq_ignore_ascii_case(&request.spawnd.sha256)
        || !artifacts
            .spawn_worker_sha256
            .eq_ignore_ascii_case(&request.spawn_worker.sha256)
    {
        return Err(UpdateFailure::new(UpdateStage::Verify, "manifest_mismatch"));
    }
    if !allow_unsigned
        && !downgrade_authorized
        && build_counter.is_some_and(|counter| manifest.release_counter < counter)
    {
        return Err(UpdateFailure::new(UpdateStage::Precondition, "downgrade"));
    }
    match variant {
        ReleaseVariant::Release => Ok(UpdatePlan {
            version: request.version.clone(),
            build_counter: manifest.release_counter,
            spawnd: request.spawnd.clone(),
            spawn_worker: request.spawn_worker.clone(),
        }),
        ReleaseVariant::Diagnostics => variant_plan(&manifest, target, variant),
    }
}

fn variant_plan(
    manifest: &SignedReleaseManifest,
    target: &str,
    variant: ReleaseVariant,
) -> Result<UpdatePlan, UpdateFailure> {
    let Some(entry) = manifest.variants.get(variant.as_str()) else {
        return Err(UpdateFailure::new(
            UpdateStage::Verify,
            "variant_unavailable",
        ));
    };
    let entry: ManifestVariant = serde_json::from_value(entry.clone())
        .map_err(|_| UpdateFailure::new(UpdateStage::Verify, "manifest_mismatch"))?;
    let Some(artifacts) = entry.targets.get(target) else {
        return Err(UpdateFailure::new(
            UpdateStage::Verify,
            "variant_unavailable",
        ));
    };
    if entry.version.trim().is_empty()
        || !valid_sha256(&artifacts.spawnd_sha256)
        || !valid_sha256(&artifacts.spawn_worker_sha256)
    {
        return Err(UpdateFailure::new(UpdateStage::Verify, "manifest_mismatch"));
    }
    Ok(UpdatePlan {
        version: entry.version.clone(),
        build_counter: manifest.release_counter,
        spawnd: DaemonUpdateArtifact {
            path: variant_install_path("spawnd", target, variant),
            sha256: artifacts.spawnd_sha256.clone(),
        },
        spawn_worker: DaemonUpdateArtifact {
            path: variant_install_path("spawn-worker", target, variant),
            sha256: artifacts.spawn_worker_sha256.clone(),
        },
    })
}

/// Nothing to do when the release already describes this instance: the same
/// tree, a matching worker, and the variant the instance follows being the
/// one it runs. A variant switch on the same tree is an update, not a no-op.
fn release_is_current(
    release_tree: &str,
    own_tree: &str,
    worker_mismatch: bool,
    own_variant: ReleaseVariant,
    wanted_variant: ReleaseVariant,
) -> bool {
    release_tree == own_tree && !worker_mismatch && own_variant == wanted_variant
}

#[cfg(test)]
tokio::task_local! {
    pub(super) static FIXED_CAPABILITY: fn() -> Capability;
}

pub fn capability() -> Capability {
    #[cfg(test)]
    if let Ok(fixed) = FIXED_CAPABILITY.try_with(|fixed| fixed()) {
        return fixed;
    }
    match evaluate_preconditions(Mode::Daemon) {
        Ok(_) => Capability {
            self_update: true,
            blocked: None,
        },
        Err(reason) => Capability {
            self_update: false,
            blocked: Some(reason.as_str()),
        },
    }
}

/// Whether the daemon running as `daemon_exe` can update itself: the
/// daemon's own conditions, judged from a shell. `capability` is the daemon
/// speaking for itself; here the launch path, the worker and the environment
/// are that daemon's, never those of the command asking (#118). Settings in an
/// environment that could not be read are taken as unset.
pub(crate) fn instance_capability(
    daemon_exe: &Path,
    daemon_env: Option<&DaemonEnv>,
) -> Result<(), BlockReason> {
    evaluate_with(
        |name| daemon_env.and_then(|env| env.get(OsStr::new(name)).cloned()),
        Mode::Cli,
        install::provenance_of(daemon_exe).is_legacy(),
        daemon_exe.with_file_name(crate::platform::executable_name("spawn-worker")),
    )
    .map(drop)
}

pub(crate) type DaemonEnv = HashMap<OsString, OsString>;

/// The environment a running daemon was started with, where the system shows
/// it to the daemon's own user: on Linux.
pub(crate) fn daemon_env(pid: u32) -> Option<DaemonEnv> {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        // Empty while a process is between two programs: nothing was seen.
        let raw = fs::read(format!("/proc/{pid}/environ"))
            .ok()
            .filter(|raw| !raw.is_empty())?;
        Some(
            raw.split(|byte| *byte == 0)
                .filter_map(|entry| {
                    let at = entry.iter().position(|byte| *byte == b'=')?;
                    let text = |bytes| OsStr::from_bytes(bytes).to_owned();
                    Some((text(&entry[..at]), text(&entry[at + 1..])))
                })
                .collect(),
        )
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = pid;
        None
    }
}

/// The daemon release the server offers, as a shell command judges it.
pub(crate) struct Published {
    pub(crate) tree: String,
    /// Whether it has a build for this machine.
    pub(crate) for_this_machine: bool,
}

/// `Ok(None)` when the server answers but offers no daemon release.
pub(crate) async fn published(
    server: &Url,
    timeout: Duration,
) -> Result<Option<Published>, UpdateFailure> {
    let release = tokio::time::timeout(timeout, fetch_release(server))
        .await
        .map_err(|_| UpdateFailure::new(UpdateStage::Download, "release_unavailable"))??;
    Ok(release.daemon.map(|daemon| Published {
        for_this_machine: target_for(std::env::consts::OS, std::env::consts::ARCH)
            .is_some_and(|target| daemon.targets.contains_key(target)),
        tree: daemon.tree,
    }))
}

/// An update this instance has switched to and not finished trying.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum PendingUpdate {
    /// On trial: it ends by itself within the probation window.
    OnTrial,
    /// Past its deadline, rolled back, or unreadable: the daemon settles it
    /// when it next starts or registers.
    Unsettled,
}

pub(crate) fn pending_update(config_dir: &Path) -> Option<PendingUpdate> {
    let layout = install::layout_for_instance(config_dir).ok()?;
    let marker = install::probation_marker_path(&layout, config_dir);
    if !marker.exists() {
        return None;
    }
    Some(match read_marker(&marker) {
        Ok(marker) if !marker.reverted && unix_millis() < marker.deadline_unix_ms => {
            PendingUpdate::OnTrial
        }
        _ => PendingUpdate::Unsettled,
    })
}

pub async fn apply(
    server_origin: &Url,
    request: UpdateRequest,
) -> Result<AppliedUpdate, UpdateFailure> {
    log_stage(UpdateStage::Precondition);
    let permit = acquire_update()?;
    let preconditions = evaluate_preconditions(Mode::Daemon).map_err(UpdateFailure::from)?;
    apply_guarded(server_origin, &request, preconditions, permit).await
}

pub async fn apply_from_release(
    server: &Url,
    mode: Mode,
) -> Result<HttpUpdateOutcome, UpdateFailure> {
    log_stage(UpdateStage::Precondition);
    let permit = acquire_update()?;
    let preconditions = evaluate_preconditions(mode).map_err(UpdateFailure::from)?;
    log_stage(UpdateStage::Download);
    let release = fetch_release(server).await?;
    let Some(own_tree) = preconditions
        .tree
        .as_deref()
        .filter(|tree| clean_tree(tree))
    else {
        return Ok(HttpUpdateOutcome::NoUpdate("identity_unknown"));
    };
    let Some(daemon) = release.daemon.filter(|daemon| clean_tree(&daemon.tree)) else {
        return Ok(HttpUpdateOutcome::NoUpdate("release_unavailable"));
    };
    let own_variant = instance_variant(&preconditions);
    let mismatch = match mode {
        Mode::Daemon => worker_mismatch(),
        Mode::Cli => crate::state::read(&preconditions.config_dir)
            .ok()
            .flatten()
            .filter(|state| crate::state::daemon_state_is_live(&preconditions.config_dir, state))
            .is_some_and(|state| state.worker_mismatch),
    };
    if release_is_current(
        &daemon.tree,
        own_tree,
        mismatch,
        own_variant,
        preconditions.variant,
    ) {
        return Ok(HttpUpdateOutcome::NoUpdate("current"));
    }
    if !daemon.targets.contains_key(preconditions.target) {
        return Ok(HttpUpdateOutcome::NoUpdate("target_unavailable"));
    }
    let request = request_for_release(daemon, preconditions.target)?;
    apply_guarded(server, &request, preconditions, permit)
        .await
        .map(HttpUpdateOutcome::Applied)
}

async fn fetch_release(server: &Url) -> Result<ReleaseResponse, UpdateFailure> {
    let release_url = crate::config::api_url(server, crate::routes::RELEASE)
        .map_err(|_| UpdateFailure::new(UpdateStage::Download, "release_unavailable"))?;
    let client = http_client()?;
    let response = client
        .get(release_url)
        .send()
        .await
        .map_err(|_| UpdateFailure::new(UpdateStage::Download, "release_unavailable"))?;
    if !response.status().is_success() {
        return Err(UpdateFailure::new(
            UpdateStage::Download,
            "release_unavailable",
        ));
    }
    let release: ReleaseResponse = response
        .json()
        .await
        .map_err(|_| UpdateFailure::new(UpdateStage::Download, "release_invalid"))?;
    Ok(release)
}

fn request_for_release(
    daemon: ReleaseDaemon,
    target_name: &str,
) -> Result<UpdateRequest, UpdateFailure> {
    let target = daemon
        .targets
        .get(target_name)
        .ok_or_else(|| UpdateFailure::new(UpdateStage::Precondition, "target_unavailable"))?;
    Ok(UpdateRequest {
        request_id: None,
        version: daemon.version,
        tree: daemon.tree,
        target: target_name.to_owned(),
        spawnd: DaemonUpdateArtifact {
            path: crate::routes::artifact("spawnd", target_name),
            sha256: target.spawnd_sha256.clone(),
        },
        spawn_worker: DaemonUpdateArtifact {
            path: crate::routes::artifact("spawn-worker", target_name),
            sha256: target.spawn_worker_sha256.clone(),
        },
        allow_downgrade: false,
    })
}

/// An installer activates a store-aware build, never the pre-store daemon
/// that happens to be alive. Fetch the signed sibling variant when this
/// standard installer is resuming a diagnostics instance.
pub async fn prepare_possession(config_dir: &Path, server: &Url) -> Result<bool> {
    if matches!(install::provenance(), install::Provenance::Unmanaged) {
        return Ok(false);
    }
    let layout = install::layout_for_instance(config_dir)?;
    let _selection_lock = install::lock_instance(&layout, config_dir)?;
    if install::probation_marker_path(&layout, config_dir).exists() {
        anyhow::bail!("this instance has an update in probation; wait for it before reinstalling");
    }
    let current = install::selected(&layout, config_dir)?;
    let own_variant = install::instance_variant(&layout, config_dir)
        .as_deref()
        .and_then(ReleaseVariant::from_name)
        .unwrap_or(ReleaseVariant::own());
    let variant = configured_variant_from(
        std::env::var_os(RELEASE_VARIANT_ENV).as_deref(),
        own_variant,
    )
    .map_err(UpdateFailure::from)?;
    let floor = current
        .as_ref()
        .and_then(|release| release.meta.build_counter)
        .into_iter()
        .chain(crate::version::build_counter())
        .max();
    if current.as_ref().is_some_and(|release| {
        release.meta.release_store == 1
            && release.meta.variant == variant.as_str()
            && release.meta.build_counter > crate::version::build_counter()
    }) {
        return Ok(false);
    }
    let candidate = if variant == ReleaseVariant::own() {
        install::adopt_running_pair(&layout)?
    } else {
        let daemon = fetch_release(server)
            .await?
            .daemon
            .filter(|daemon| clean_tree(&daemon.tree))
            .context("the server has no release for this instance's variant")?;
        let target = target_for(std::env::consts::OS, std::env::consts::ARCH)
            .context("no published release for this platform")?;
        let request = request_for_release(daemon, target)?;
        let client = http_client()?;
        let plan =
            verify_release_manifest(&client, server, &request, target, variant, floor).await?;
        let preconditions = Preconditions {
            mode: Mode::Cli,
            layout: layout.clone(),
            config_dir: config_dir.to_path_buf(),
            target,
            variant,
            current: current.clone(),
            tree: None,
            build_counter: floor,
        };
        obtain_release(&client, server, &request, &plan, &preconditions).await?
    };
    if current
        .as_ref()
        .is_some_and(|release| release.id() == candidate.id())
    {
        return Ok(false);
    }
    install::select(&layout, config_dir, &candidate)?;
    Ok(true)
}

/// The variant the instance runs today: its selected release's, else what
/// its live heartbeat says, else this build's.
fn instance_variant(preconditions: &Preconditions) -> ReleaseVariant {
    preconditions
        .current
        .as_ref()
        .and_then(|release| ReleaseVariant::from_name(&release.meta.variant))
        .or_else(|| {
            crate::state::read(&preconditions.config_dir)
                .ok()
                .flatten()
                .filter(|state| {
                    crate::state::daemon_state_is_live(&preconditions.config_dir, state)
                })
                .and_then(|state| {
                    ReleaseVariant::from_name(install::variant_of_version(&state.version))
                })
        })
        .unwrap_or(ReleaseVariant::own())
}

async fn apply_guarded(
    server_origin: &Url,
    request: &UpdateRequest,
    preconditions: Preconditions,
    permit: UpdatePermit<'static>,
) -> Result<AppliedUpdate, UpdateFailure> {
    if request.target != preconditions.target {
        return Err(BlockReason::UnsupportedTarget.into());
    }
    join_install_url(server_origin, &request.spawnd.path)?;
    join_install_url(server_origin, &request.spawn_worker.path)?;
    if !valid_sha256(&request.spawnd.sha256) || !valid_sha256(&request.spawn_worker.sha256) {
        return Err(UpdateFailure::new(UpdateStage::Verify, "invalid_sha256"));
    }

    let client = http_client()?;
    let plan = verify_release_manifest(
        &client,
        server_origin,
        request,
        preconditions.target,
        preconditions.variant,
        preconditions.build_counter,
    )
    .await?;
    tracing::info!(
        stage = UpdateStage::Verify.as_str(),
        variant = preconditions.variant.as_str(),
        version = %plan.version,
        "SPAWN D daemon self-update follows this release variant"
    );

    let release = obtain_release(&client, server_origin, request, &plan, &preconditions).await?;

    let _selection_lock = install::lock_instance(&preconditions.layout, &preconditions.config_dir)
        .map_err(|error| lock_failure(&error))?;
    if install::probation_marker_path(&preconditions.layout, &preconditions.config_dir).exists() {
        return Err(UpdateFailure::new(UpdateStage::Precondition, "busy"));
    }

    // Re-evaluate every filesystem and platform condition immediately before
    // the instance is repointed. A changed resolution fails closed rather
    // than selecting into a layout other than the one we prepared for.
    let current = evaluate_preconditions(preconditions.mode).map_err(UpdateFailure::from)?;
    if current.layout != preconditions.layout
        || current.config_dir != preconditions.config_dir
        || current.target != preconditions.target
        || current.variant != preconditions.variant
        || current.current != preconditions.current
        || current.build_counter != preconditions.build_counter
    {
        return Err(UpdateFailure::new(
            UpdateStage::Precondition,
            "preconditions_changed",
        ));
    }

    log_stage(UpdateStage::Swap);
    // The revert target must exist before the pointer moves. An instance
    // already in the store has one; anything else brings its running pair
    // in first, so a failed probation has somewhere to go back to.
    let previous = match preconditions.current.clone() {
        Some(previous) => previous,
        None => install::adopt_running_pair(&preconditions.layout)
            .map_err(|_| UpdateFailure::new(UpdateStage::Swap, "adopt_failed"))?,
    };
    let marker_path =
        install::probation_marker_path(&preconditions.layout, &preconditions.config_dir);
    let marker = ProbationMarker {
        attempts: 0,
        old_tree: preconditions.tree.clone().unwrap_or_default(),
        deadline_unix_ms: unix_millis().saturating_add(PROBATION_WINDOW.as_millis() as u64),
        attempted_tree: request.tree.clone(),
        version_before: previous.meta.version.clone(),
        request_id: request.request_id.clone(),
        worker_path: None,
        reverted: false,
        previous_release: Some(previous.id().to_owned()),
        attempted_release: Some(release.id().to_owned()),
    };
    if let Some(parent) = marker_path.parent() {
        let _ = fs::create_dir_all(parent);
    }
    write_marker(&marker_path, &marker)
        .map_err(|_| UpdateFailure::new(UpdateStage::Swap, "marker_write_failed"))?;
    if let Err(error) = install::select(&preconditions.layout, &preconditions.config_dir, &release)
    {
        tracing::error!(stage = "swap", %error, "could not point this instance at the new release");
        let _ = fs::remove_file(&marker_path);
        return Err(UpdateFailure::new(UpdateStage::Swap, "swap_failed"));
    }
    // The service definition follows the pointer, which is constant, so this
    // is a no-op for an instance already in the store and the one-time move
    // for one that was not.
    if let Err(error) =
        crate::service::rewrite_launch_path(&preconditions.config_dir, &preconditions.layout)
    {
        tracing::warn!(stage = "swap", %error, "could not point the background service at the release store");
    }
    Ok(AppliedUpdate {
        exec_target: exec_target(&preconditions.layout, &preconditions.config_dir, &release),
        #[cfg(windows)]
        config_dir: preconditions.config_dir,
        _permit: permit,
    })
}

fn exec_target(layout: &Layout, config_dir: &Path, release: &Release) -> PathBuf {
    #[cfg(windows)]
    {
        let _ = release;
        install::launch_path(layout, config_dir)
    }
    #[cfg(not(windows))]
    {
        let _ = (layout, config_dir);
        release.spawnd()
    }
}

/// The release the plan names: already in the store and intact, or
/// downloaded, verified against the signed hashes and its own identity, and
/// published.
async fn obtain_release(
    client: &reqwest::Client,
    server_origin: &Url,
    request: &UpdateRequest,
    plan: &UpdatePlan,
    preconditions: &Preconditions,
) -> Result<Release, UpdateFailure> {
    let id = install::release_id(
        &plan.version,
        &plan.spawnd.sha256,
        &plan.spawn_worker.sha256,
    );
    if let Ok(Some(existing)) = install::release_by_id(&preconditions.layout, &id) {
        if existing.meta.release_store == 1
            && existing.meta.build_counter == Some(plan.build_counter)
            && existing.meta.version == plan.version
            && existing.meta.tree == request.tree
            && existing.meta.variant == preconditions.variant.as_str()
            && install::verify_release(&existing).is_ok()
        {
            tracing::info!(
                stage = UpdateStage::Download.as_str(),
                release = existing.id(),
                "release is already in the store"
            );
            return Ok(existing);
        }
    }

    // The release pair keeps the URLs already checked above; a variant's are
    // derived from the target, so they are joined and checked here.
    let daemon_url = join_install_url(server_origin, &plan.spawnd.path)?;
    let worker_url = join_install_url(server_origin, &plan.spawn_worker.path)?;
    let staging = StagingDir::new(&preconditions.layout)?;
    log_stage(UpdateStage::Download);
    let downloads = async {
        let daemon_hash = download_to(client, daemon_url, &staging.daemon).await?;
        let worker_hash = download_to(client, worker_url, &staging.worker).await?;
        Ok::<_, UpdateFailure>((daemon_hash, worker_hash))
    };
    let (daemon_hash, worker_hash) = tokio::time::timeout(DOWNLOAD_TIMEOUT, downloads)
        .await
        .map_err(|_| UpdateFailure::new(UpdateStage::Download, "timeout"))??;

    log_stage(UpdateStage::Verify);
    if !daemon_hash.eq_ignore_ascii_case(&plan.spawnd.sha256)
        || !worker_hash.eq_ignore_ascii_case(&plan.spawn_worker.sha256)
    {
        return Err(UpdateFailure::new(UpdateStage::Verify, "sha256_mismatch"));
    }
    chmod_executable(&staging.daemon)?;
    chmod_executable(&staging.worker)?;
    verify_version(&staging.daemon, &plan.version).await?;
    verify_worker_identity(&staging.worker, &plan.version, &request.tree).await?;
    let identity = install::probe_build_info(&staging.daemon)
        .map_err(|_| UpdateFailure::new(UpdateStage::Verify, "legacy_release"))?;
    if identity.release_store != 1
        || identity.version != plan.version
        || identity.tree != request.tree
        || identity.build_counter != Some(plan.build_counter)
    {
        return Err(UpdateFailure::new(
            UpdateStage::Verify,
            "build_identity_mismatch",
        ));
    }

    let meta = install::ReleaseMeta {
        id,
        version: plan.version.clone(),
        tree: request.tree.clone(),
        variant: preconditions.variant.as_str().to_owned(),
        spawnd_sha256: daemon_hash,
        spawn_worker_sha256: worker_hash,
        installed_at_unix_ms: unix_millis(),
        source: "update".to_owned(),
        build_counter: Some(plan.build_counter),
        release_store: 1,
    };
    install::publish_with_meta(
        &preconditions.layout,
        install::PublishSource {
            spawnd: &staging.daemon,
            spawn_worker: &staging.worker,
            source: "update",
        },
        meta,
    )
    .map_err(|error| {
        tracing::error!(stage = "verify", %error, "could not publish the downloaded pair");
        UpdateFailure::new(UpdateStage::Swap, "publish_failed")
    })
}

pub fn exec(applied: AppliedUpdate) -> UpdateFailure {
    log_stage(UpdateStage::Exec);
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        let AppliedUpdate {
            exec_target,
            _permit: permit,
        } = applied;
        let mut argv = std::env::args_os();
        let argv0 = argv.next();
        let mut command = std::process::Command::new(exec_target);
        if let Some(argv0) = argv0 {
            command.arg0(argv0);
        }
        command.args(argv);
        // The current environment is inherited. exec replaces only spawnd;
        // spawn-worker processes keep owning their sessions and are re-adopted.
        crate::support_log::flush_before_exit();
        let _exec_error = command.exec();
        drop(permit);
        UpdateFailure::new(UpdateStage::Exec, "exec_failed")
    }
    #[cfg(not(unix))]
    {
        #[cfg(windows)]
        {
            let AppliedUpdate {
                exec_target,
                config_dir,
                _permit: permit,
            } = applied;
            let result = spawn_update_handoff(&exec_target, &config_dir);
            drop(permit);
            if result.is_ok() {
                crate::support_log::flush_before_exit();
                std::process::exit(0);
            }
            UpdateFailure::new(UpdateStage::Exec, "exec_failed")
        }
        #[cfg(not(windows))]
        {
            drop(applied);
            UpdateFailure::new(UpdateStage::Exec, "unsupported_target")
        }
    }
}

#[cfg(windows)]
fn spawn_update_handoff(path: &Path, config_dir: &Path) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::System::Threading::{CREATE_BREAKAWAY_FROM_JOB, CREATE_NO_WINDOW};

    if crate::service::preferred_mode(config_dir) == crate::service::ServiceMode::Task
        && !task_breakaway_confirmed(config_dir)
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::PermissionDenied,
            "Task Scheduler worker breakaway is not confirmed",
        ));
    }
    let mut command = std::process::Command::new(path);
    command
        .arg("--config-dir")
        .arg(config_dir)
        .args(["__update-handoff", "--parent-pid"])
        .arg(std::process::id().to_string())
        .creation_flags(CREATE_BREAKAWAY_FROM_JOB | CREATE_NO_WINDOW);
    let child = command.spawn()?;
    drop(child);
    Ok(())
}

#[cfg(windows)]
pub fn relaunch_after_parent_exit(parent_pid: u32) -> Result<()> {
    use windows_sys::Win32::Foundation::{
        CloseHandle, ERROR_INVALID_PARAMETER, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT,
    };
    use windows_sys::Win32::Storage::FileSystem::SYNCHRONIZE;
    use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject};

    // SAFETY: no handle inheritance is requested; the PID is used only for a
    // bounded wait before the service manager starts the replacement daemon.
    let parent = unsafe { OpenProcess(SYNCHRONIZE, 0, parent_pid) };
    if parent.is_null() {
        let error = std::io::Error::last_os_error();
        if error.raw_os_error() != Some(ERROR_INVALID_PARAMETER as i32) {
            return Err(error).context("opening the old spawnd process");
        }
    } else {
        // SAFETY: parent is a live owned process handle until CloseHandle.
        let wait = unsafe { WaitForSingleObject(parent, 120_000) };
        // SAFETY: parent was returned by OpenProcess and is closed exactly once.
        unsafe { CloseHandle(parent) };
        match wait {
            WAIT_OBJECT_0 => {}
            WAIT_TIMEOUT => anyhow::bail!("timed out waiting for the old spawnd process"),
            WAIT_FAILED => {
                return Err(std::io::Error::last_os_error())
                    .context("waiting for the old spawnd process")
            }
            other => anyhow::bail!("unexpected old-process wait result {other}"),
        }
    }
    let config_dir = crate::config::config_dir()?;
    crate::service::relaunch_after_update(&config_dir)
}

#[cfg(not(windows))]
pub fn relaunch_after_parent_exit(_parent_pid: u32) -> Result<()> {
    anyhow::bail!("the update handoff is only available on Windows")
}

fn log_stage(stage: UpdateStage) {
    tracing::info!(stage = stage.as_str(), "SPAWN D daemon self-update stage");
}

/// `spawnd update`: every instance this command can see, each judged by the
/// release it runs. One instance's failure does not stop the others, and the
/// store is collected once at the end.
pub async fn run_cli(server_cli: Option<String>, explicit_config: bool) -> Result<()> {
    let dirs = crate::lifecycle::selected_dirs(explicit_config)?;
    let mut failures = Vec::new();
    let mut busy = false;
    let mut layouts = Vec::new();
    for dir in &dirs {
        let _guard = crate::lifecycle::ConfigDirGuard::set(dir);
        let name = crate::lifecycle::instance_name(dir);
        let stored = crate::creds::load()
            .with_context(|| format!("loading stored credentials for {name}"))?;
        let server = crate::config::server_url_for_instance(
            server_cli.clone(),
            stored.server_url.as_deref(),
        )?;
        let spinner = crate::tui::Spinner::start(&format!("checking {name} for an update"));
        match apply_from_release(&server, Mode::Cli).await {
            Ok(HttpUpdateOutcome::NoUpdate(reason)) => {
                spinner.finish(true, "update check complete");
                println!("{}", cli_no_update_line(&name, reason));
            }
            Ok(HttpUpdateOutcome::Applied(applied)) => {
                spinner.finish(true, "update verified; restarting");
                if let Err(error) = finish_cli_update(applied, &server, &name) {
                    failures.push(format!("{name}: {error:#}"));
                }
            }
            Err(failure) if failure.is_busy() => {
                spinner.finish(true, "update check complete");
                println!(
                    "{}",
                    cli_busy_line(
                        &name,
                        pending_update(dir),
                        &crate::service::restart_command(dir)
                    )
                );
                busy = true;
            }
            Err(failure) => {
                spinner.finish(false, "update not applied");
                failures.push(format!("{name}: {failure}"));
            }
        }
        if let Ok(layout) = install::layout_for_instance(dir) {
            if !layouts.contains(&layout) {
                layouts.push(layout);
            }
        }
    }
    let known = install::known_config_dirs();
    for layout in layouts {
        let report = install::collect_garbage(&layout, &known);
        for removed in report.removed {
            println!("spawn: removed unused release {removed}");
        }
    }
    if !failures.is_empty() {
        anyhow::bail!("SPAWN D daemon update failed: {}", failures.join("; "));
    }
    if busy {
        // Nothing is wrong with the host, but this command updated nothing,
        // so scripts keep the non-zero status they have always had.
        std::process::exit(1);
    }
    Ok(())
}

/// Hand the selected release to whatever is actually running the instance.
///
/// `exec` is right when the *service* applies its own update: the running
/// process is the daemon, so replacing its image in place keeps the same PID
/// and its manager none the wiser. It is wrong here. `spawnd update` is a
/// short-lived CLI, and exec'ing its own argv just re-runs `spawnd update` on
/// the new binary, which reports "current" and exits — while the service goes
/// on running the old code, refusing new sessions as `worker_mismatch` and
/// reverting the update when its probation expires. Windows already avoids
/// this by handing off to the service manager; this is the Unix equivalent.
#[cfg(unix)]
fn finish_cli_update(applied: AppliedUpdate, server: &Url, name: &str) -> Result<()> {
    // The pointer is already moved; the permit only guards concurrent updates.
    drop(applied);
    let config_dir = crate::config::config_dir().context("resolving the SPAWN D config dir")?;
    let status = crate::service::status(&config_dir);
    if !status.installed {
        println!(
            "SPAWN D daemon updated for {name}. Restart the daemon to run it — an update that \
             never registers is rolled back after five minutes."
        );
        return Ok(());
    }
    crate::service::reconnect(&config_dir, server.as_str())
        .context("restarting the SPAWN D daemon service onto the updated build")?;
    println!(
        "SPAWN D daemon updated for {name}; {} is restarting.",
        status.name
    );
    Ok(())
}

#[cfg(not(unix))]
fn finish_cli_update(applied: AppliedUpdate, server: &Url, name: &str) -> Result<()> {
    // Windows re-registers the manager on the instance's constant launch
    // path, then restarts it onto the linked pair.
    drop(applied);
    let config_dir = crate::config::config_dir().context("resolving the SPAWN D config dir")?;
    let status = crate::service::status(&config_dir);
    if !status.installed {
        println!(
            "SPAWN D daemon updated for {name}. Restart the daemon to run it — an update that \
             never registers is rolled back after five minutes."
        );
        return Ok(());
    }
    crate::service::install(&config_dir, server.as_str())
        .context("re-registering the SPAWN D daemon onto the updated build")?;
    println!(
        "SPAWN D daemon updated for {name}; {} is restarting.",
        status.name
    );
    Ok(())
}

/// Another process holds this instance's update. The code stays in the line:
/// it is what the server stores and scripts have matched.
fn cli_busy_line(name: &str, pending: Option<PendingUpdate>, restart: &str) -> String {
    match pending {
        Some(PendingUpdate::OnTrial) => format!(
            "An update is already running for {name} (precondition: busy): the daemon is starting the new build. Nothing else is needed; it takes up to five minutes. To follow it: spawnd status"
        ),
        None => format!(
            "An update is already running for {name} (precondition: busy): another SPAWN D process is installing it. Nothing else is needed. To follow it: spawnd status"
        ),
        Some(PendingUpdate::Unsettled) => format!(
            "An earlier update of {name} has not finished (precondition: busy). The daemon finishes or undoes it when it restarts: {restart}"
        ),
    }
}

fn cli_no_update_line(name: &str, reason: &str) -> String {
    format!("SPAWN D daemon update not applied for {name} ({reason}).")
}

/// Re-check the co-installed worker identity and publish the result through
/// the existing self-update capability fields on the next register, and
/// through the heartbeat for `status` and `doctor`.
pub async fn refresh_worker_pair_status() -> bool {
    let (matches, mismatch) = match resolve_program(crate::worker_backend::worker_bin()) {
        Some(worker) => {
            let matches = worker_pair_matches(&worker).await;
            (matches, !matches)
        }
        None => (false, false),
    };
    WORKER_MISMATCH.store(mismatch, Ordering::Release);
    crate::state::active_worker_mismatch(mismatch);
    if mismatch {
        tracing::error!(
            "spawn-worker identity does not match spawnd; refusing new sessions until the installed pair is repaired"
        );
    }
    matches
}

pub fn worker_mismatch() -> bool {
    WORKER_MISMATCH.load(Ordering::Acquire)
}

pub async fn ensure_worker_pair() -> Result<()> {
    if refresh_worker_pair_status().await {
        Ok(())
    } else {
        anyhow::bail!("installed spawn-worker does not match this spawnd build")
    }
}

async fn worker_pair_matches(worker: &Path) -> bool {
    let mut command = tokio::process::Command::new(worker);
    command.arg("--version").kill_on_drop(true);
    let Ok(Ok(output)) = tokio::time::timeout(VERSION_TIMEOUT, command.output()).await else {
        return false;
    };
    output.status.success()
        && std::str::from_utf8(&output.stdout)
            .is_ok_and(|stdout| stdout.trim_end() == crate::version::worker_identity_line())
}

/// A downloaded worker must be the worker of the daemon it is paired with,
/// before either is published: the same version, and the tree the request
/// named.
async fn verify_worker_identity(
    worker: &Path,
    version: &str,
    tree: &str,
) -> Result<(), UpdateFailure> {
    let mut command = tokio::process::Command::new(worker);
    command.arg("--version").kill_on_drop(true);
    let output = tokio::time::timeout(VERSION_TIMEOUT, command.output())
        .await
        .map_err(|_| UpdateFailure::new(UpdateStage::Verify, "version_timeout"))?
        .map_err(|_| UpdateFailure::new(UpdateStage::Verify, "version_check_failed"))?;
    let stdout = std::str::from_utf8(&output.stdout)
        .map_err(|_| UpdateFailure::new(UpdateStage::Verify, "version_check_failed"))?;
    let expected = format!("spawn-worker {version} tree={tree}");
    if !output.status.success() || stdout.trim_end() != expected {
        return Err(UpdateFailure::new(UpdateStage::Verify, "worker_mismatch"));
    }
    Ok(())
}

fn legacy_marker_path(daemon_path: &Path) -> PathBuf {
    daemon_path.with_file_name(LEGACY_MARKER)
}

fn unix_millis() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .try_into()
        .unwrap_or(u64::MAX)
}

fn probation_decision(marker: &ProbationMarker, now_unix_ms: u64) -> ProbationDecision {
    if marker.reverted {
        ProbationDecision::ReportRevert
    } else if now_unix_ms >= marker.deadline_unix_ms || marker.attempts.saturating_add(1) >= 2 {
        ProbationDecision::Revert
    } else {
        ProbationDecision::Continue
    }
}

fn write_marker(path: &Path, marker: &ProbationMarker) -> std::io::Result<()> {
    use std::io::Write;

    let bytes = serde_json::to_vec(marker).map_err(std::io::Error::other)?;
    let temporary = path.with_file_name(format!(
        "{}.tmp.{}",
        path.file_name().unwrap_or_default().to_string_lossy(),
        std::process::id()
    ));
    let result = (|| {
        let mut file = fs::OpenOptions::new()
            .create_new(true)
            .write(true)
            .open(&temporary)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        crate::platform::durable_replace(&temporary, path)?;
        // The marker must reach stable storage before the pointer it guards
        // moves, or a power loss between the two persists a new release with
        // nothing to revert it.
        crate::platform::sync_parent_dir(path)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(temporary);
    }
    result
}

fn read_marker(path: &Path) -> Result<ProbationMarker> {
    let bytes = fs::read(path).context("reading self-update probation marker")?;
    if bytes.len() > 16 * 1024 {
        anyhow::bail!("self-update probation marker is oversized");
    }
    serde_json::from_slice(&bytes).context("decoding self-update probation marker")
}

/// Enter update probation before a daemon control connection is attempted.
/// A second startup or an expired deadline restores the previous release.
///
/// The marker is looked for where this build writes it, in the instance's
/// directory under the store, and then beside the executable, where the
/// in-place updater that preceded the store wrote it — a daemon that build
/// installed keeps its promise to revert.
pub fn prepare_probation() -> Result<()> {
    let state = PROBATION.get_or_init(|| Arc::new(Mutex::new(None)));
    let config_dir = crate::config::config_dir()?;
    let layout = install::layout_for_instance(&config_dir)?;
    let store_marker = install::probation_marker_path(&layout, &config_dir);
    if store_marker.exists() {
        return prepare_probation_at(
            state,
            store_marker,
            ProbationKind::Store { layout, config_dir },
        );
    }
    if !matches!(install::provenance(), install::Provenance::Store { .. }) {
        if let Some(daemon_path) = install::running_exe() {
            let legacy_marker = legacy_marker_path(daemon_path);
            if legacy_marker.exists() {
                return prepare_probation_at(
                    state,
                    legacy_marker,
                    ProbationKind::Legacy {
                        daemon_path: daemon_path.to_path_buf(),
                    },
                );
            }
        }
    }
    Ok(())
}

fn prepare_probation_at(
    state: &Arc<Mutex<Option<ProbationRuntime>>>,
    marker_path: PathBuf,
    kind: ProbationKind,
) -> Result<()> {
    let mut marker = match read_marker(&marker_path) {
        Ok(marker) => marker,
        Err(error) => {
            tracing::warn!(stage = "health", %error, "self-update probation marker is unreadable");
            // Only the in-place layout can recover a lost marker from its
            // `.prev` files; a store marker with no readable previous release
            // has nothing to go back to.
            if let ProbationKind::Legacy { daemon_path } = &kind {
                if let Some(worker_path) = previous_worker_path_for_recovery(daemon_path) {
                    let recovered = ProbationMarker {
                        attempts: 2,
                        old_tree: String::new(),
                        deadline_unix_ms: unix_millis(),
                        attempted_tree: crate::version::daemon_tree()
                            .unwrap_or_default()
                            .to_string(),
                        version_before: crate::version::build_version(),
                        request_id: None,
                        worker_path: Some(worker_path),
                        reverted: false,
                        previous_release: None,
                        attempted_release: None,
                    };
                    if let Err(error) = revert_and_exec(ProbationRuntime {
                        marker_path,
                        marker: recovered,
                        kind,
                    }) {
                        tracing::error!(stage = "health", %error, "SPAWN D daemon health revert failed");
                    }
                    return Ok(());
                }
            }
            if let Err(remove_error) = fs::remove_file(&marker_path) {
                if remove_error.kind() != std::io::ErrorKind::NotFound {
                    tracing::warn!(
                        stage = "health",
                        "could not delete unreadable probation marker"
                    );
                }
            }
            return Ok(());
        }
    };
    match probation_decision(&marker, unix_millis()) {
        ProbationDecision::Continue => {
            marker.attempts = marker.attempts.saturating_add(1);
            write_marker(&marker_path, &marker)
                .context("updating self-update probation attempt")?;
            *state.lock().expect("probation state lock") = Some(ProbationRuntime {
                marker_path,
                marker,
                kind,
            });
            Ok(())
        }
        ProbationDecision::ReportRevert => {
            *state.lock().expect("probation state lock") = Some(ProbationRuntime {
                marker_path,
                marker,
                kind,
            });
            Ok(())
        }
        ProbationDecision::Revert => {
            // A revert that fails is reported, not fatal: propagating here
            // exits the daemon on every start, which is a crash loop rather
            // than a recovery. Every revert step rolls back its own partial
            // work, so the tree on disk stays coherent either way.
            if let Err(error) = revert_and_exec(ProbationRuntime {
                marker_path,
                marker,
                kind,
            }) {
                tracing::error!(stage = "health", %error, "SPAWN D daemon health revert failed");
            }
            Ok(())
        }
    }
}

fn complete_previous_pair(daemon_path: &Path, worker_path: &Path) -> bool {
    install::previous_path(daemon_path).is_file() && install::previous_path(worker_path).is_file()
}

fn previous_worker_path_for_recovery(daemon_path: &Path) -> Option<PathBuf> {
    let configured = crate::worker_backend::worker_bin();
    let mut candidates = Vec::new();
    if let Some(parent) = daemon_path.parent() {
        candidates.push(parent.join(crate::platform::executable_name("spawn-worker")));
    }
    if configured.is_absolute() {
        candidates.push(configured.clone());
    } else if let Some(parent) = daemon_path.parent() {
        candidates.push(parent.join(&configured));
    }
    if let Some(resolved) = resolve_program(configured) {
        candidates.push(resolved);
    }
    candidates
        .into_iter()
        .find(|worker| complete_previous_pair(daemon_path, worker))
}

/// Arm the five-minute health deadline. Registration removes this task's
/// shared state before it wakes, making success and revert mutually exclusive.
pub fn arm_probation_deadline() {
    let Some(state) = PROBATION.get().cloned() else {
        return;
    };
    tokio::spawn(async move {
        let deadline = {
            let guard = state.lock().expect("probation state lock");
            guard.as_ref().and_then(|runtime| {
                (!runtime.marker.reverted).then_some(runtime.marker.deadline_unix_ms)
            })
        };
        let Some(deadline) = deadline else { return };
        tokio::time::sleep(Duration::from_millis(
            deadline.saturating_sub(unix_millis()),
        ))
        .await;
        let runtime = state.lock().expect("probation state lock").take();
        if let Some(runtime) = runtime {
            if let Err(error) = revert_and_exec(runtime) {
                tracing::error!(stage = "health", %error, "SPAWN D daemon health revert failed");
            }
        }
    });
}

/// Put the previous build back and run it. Nothing to revert to is reported
/// and survived, never fatal: failing here would exit the daemon, the
/// service manager would restart it, and it would reach the same conclusion
/// three seconds later — a crash loop that takes the host offline until a
/// human deletes the marker by hand, and that still does not restore the
/// previous build. Clear the marker, stay loud, and keep running.
fn revert_and_exec(mut runtime: ProbationRuntime) -> Result<()> {
    let next = match &runtime.kind {
        ProbationKind::Store { layout, config_dir } => {
            let previous = runtime
                .marker
                .previous_release
                .as_deref()
                .and_then(|id| install::release_by_id(layout, id).ok().flatten());
            match previous {
                Some(previous) => {
                    restore_release(layout, config_dir, &previous)
                        .context("pointing this instance back at the previous release")?;
                    exec_target(layout, config_dir, &previous)
                }
                None => {
                    tracing::error!(
                        stage = "health",
                        "self-update probation wanted to revert, but the previous release is \
                         gone; continuing on the current build"
                    );
                    clear_marker(&runtime.marker_path);
                    return Ok(());
                }
            }
        }
        ProbationKind::Legacy { daemon_path } => {
            let Some(worker_path) = runtime.marker.worker_path.clone() else {
                clear_marker(&runtime.marker_path);
                return Ok(());
            };
            if !complete_previous_pair(daemon_path, &worker_path) {
                tracing::error!(
                    stage = "health",
                    "self-update probation wanted to revert, but the previous daemon pair is \
                     incomplete; continuing on the current build"
                );
                clear_marker(&runtime.marker_path);
                return Ok(());
            }
            install::revert_pair(daemon_path, &worker_path)
                .context("restoring previous daemon binaries")?;
            daemon_path.clone()
        }
    };
    runtime.marker.reverted = true;
    write_marker(&runtime.marker_path, &runtime.marker)
        .context("recording completed daemon health revert")?;
    tracing::error!(
        stage = "health",
        "updated daemon did not register; reverting"
    );
    exec_path(&next)
}

fn restore_release(layout: &Layout, config_dir: &Path, previous: &Release) -> Result<()> {
    #[cfg(windows)]
    {
        if install::previous_pair_complete(layout, config_dir) {
            return install::select_previous_pair(layout, config_dir, previous);
        }
    }
    install::select(layout, config_dir, previous)
}

fn clear_marker(path: &Path) {
    if let Err(error) = fs::remove_file(path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(stage = "health", %error, "could not clear the probation marker");
        }
    }
}

#[cfg(unix)]
fn exec_path(path: &Path) -> Result<()> {
    use std::os::unix::process::CommandExt;
    let mut argv = std::env::args_os();
    let argv0 = argv.next();
    let mut command = std::process::Command::new(path);
    if let Some(argv0) = argv0 {
        command.arg0(argv0);
    }
    command.args(argv);
    crate::support_log::flush_before_exit();
    let error = command.exec();
    Err(error).context("execing reverted spawnd")
}

#[cfg(windows)]
fn exec_path(path: &Path) -> Result<()> {
    let config_dir = crate::config::config_dir()?;
    spawn_update_handoff(path, &config_dir).context("handing reverted spawnd to its manager")?;
    crate::support_log::flush_before_exit();
    std::process::exit(0)
}

#[cfg(not(any(unix, windows)))]
fn exec_path(_path: &Path) -> Result<()> {
    anyhow::bail!("health revert exec is unsupported on this target")
}

/// Commit a healthy update after registration, or report a completed revert
/// before deleting its durable marker. Then collect what no instance runs.
pub async fn registered(out_tx: &tokio::sync::mpsc::Sender<crate::pty::WsOutbound>) {
    let Some(state) = PROBATION.get() else {
        cleanup_healthy_selection();
        return;
    };
    let Some(runtime) = state.lock().expect("probation state lock").take() else {
        cleanup_healthy_selection();
        return;
    };
    if runtime.marker.reverted {
        let result = health_failure_result(&runtime.marker);
        let Ok(frame) = serde_json::to_string(&result) else {
            return;
        };
        let delivered = tokio::time::timeout(Duration::from_secs(2), async {
            let (frame, flushed) = crate::pty::WsOutbound::tracked_json(frame);
            out_tx.send(frame).await.map_err(|_| ())?;
            flushed.notified().await;
            Ok::<(), ()>(())
        })
        .await;
        if !matches!(delivered, Ok(Ok(()))) {
            *state.lock().expect("probation state lock") = Some(runtime);
            return;
        }
    }

    if let Err(error) = fs::remove_file(&runtime.marker_path) {
        if error.kind() != std::io::ErrorKind::NotFound {
            tracing::warn!(
                stage = "health",
                "could not remove self-update probation marker"
            );
            *state.lock().expect("probation state lock") = Some(runtime);
            return;
        }
    }
    match &runtime.kind {
        ProbationKind::Store { layout, config_dir } => {
            #[cfg(windows)]
            install::cleanup_pair_backups(layout, config_dir);
            #[cfg(not(windows))]
            let _ = config_dir;
            let report = install::collect_garbage(layout, &install::known_config_dirs());
            for removed in report.removed {
                tracing::info!(stage = "cleanup", release = %removed, "removed unused release");
            }
        }
        ProbationKind::Legacy { daemon_path } => {
            if let Some(worker_path) = &runtime.marker.worker_path {
                cleanup_previous_paths(daemon_path, worker_path);
                cleanup_failed_paths(daemon_path, worker_path);
            }
        }
    }
    tracing::info!(
        stage = "health",
        "daemon update passed post-register health gate"
    );
}

/// A normal possession also switches the Windows pair. Clear its backups
/// only once the selected daemon registers, never from a previous process
/// reconnecting while a newer selection is still in probation.
fn cleanup_healthy_selection() {
    let Ok(config_dir) = crate::config::config_dir() else {
        return;
    };
    let Ok(layout) = install::layout_for_instance(&config_dir) else {
        return;
    };
    if install::probation_marker_path(&layout, &config_dir).exists() {
        return;
    }
    let Ok(Some(release)) = install::selected(&layout, &config_dir) else {
        return;
    };
    if install::provenance().release_id() != Some(release.id()) {
        return;
    }
    #[cfg(windows)]
    install::cleanup_pair_backups(&layout, &config_dir);
    let _ = install::collect_garbage(&layout, &install::known_config_dirs());
}

fn health_failure_result(marker: &ProbationMarker) -> crate::proto::Outbound {
    crate::proto::Outbound::DaemonUpdateResult {
        request_id: marker
            .request_id
            .clone()
            .unwrap_or_else(|| format!("health-{}", marker.attempted_tree)),
        ok: false,
        tree: marker.attempted_tree.clone(),
        version_before: marker.version_before.clone(),
        stage: Some(UpdateStage::Health.as_str().to_string()),
        error: Some("registration_failed".to_string()),
    }
}

fn cleanup_previous_paths(daemon_path: &Path, worker_path: &Path) {
    for previous in [
        install::previous_path(daemon_path),
        install::previous_path(worker_path),
    ] {
        match fs::remove_file(previous) {
            Ok(()) => tracing::info!(stage = "cleanup", "removed self-update backup"),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(_) => tracing::warn!(stage = "cleanup", "could not remove self-update backup"),
        }
    }
}

fn cleanup_failed_paths(daemon_path: &Path, worker_path: &Path) {
    #[cfg(windows)]
    for live in [daemon_path, worker_path] {
        let Some(parent) = live.parent() else {
            continue;
        };
        let Some(name) = live.file_stem().and_then(|name| name.to_str()) else {
            continue;
        };
        let prefix = format!("{name}.failed.");
        let Ok(entries) = fs::read_dir(parent) else {
            continue;
        };
        for entry in entries.flatten() {
            let entry_name = entry.file_name();
            let entry_name = entry_name.to_string_lossy();
            if entry_name.starts_with(&prefix)
                && entry_name.ends_with(std::env::consts::EXE_SUFFIX)
                && entry_name[prefix.len()..entry_name.len() - std::env::consts::EXE_SUFFIX.len()]
                    .bytes()
                    .all(|byte| byte.is_ascii_digit())
            {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
    #[cfg(not(windows))]
    let _ = (daemon_path, worker_path);
}

pub fn reinstall_command(server: &Url) -> String {
    #[cfg(windows)]
    let install_path = crate::routes::INSTALL_PS1;
    #[cfg(not(windows))]
    let install_path = crate::routes::INSTALL_SH;
    let install = crate::config::api_url(server, install_path)
        .map(|url| url.to_string())
        .unwrap_or_else(|_| server.to_string());
    #[cfg(windows)]
    return format!("irm '{install}' | iex");
    #[cfg(not(windows))]
    format!("curl -fsSL {install} | sh")
}

pub(crate) fn acquire_update() -> Result<UpdatePermit<'static>, UpdateFailure> {
    acquire_from(&UPDATE_IN_FLIGHT)
}

fn acquire_from(flag: &AtomicBool) -> Result<UpdatePermit<'_>, UpdateFailure> {
    flag.compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .map(|_| UpdatePermit { flag })
        .map_err(|_| UpdateFailure::new(UpdateStage::Precondition, "busy"))
}

/// Only a lock another process holds is an update under way; anything else is
/// wrong with this host, and its cause is logged beside the stable code.
fn lock_failure(error: &anyhow::Error) -> UpdateFailure {
    if error.is::<install::LockHeld>() {
        return UpdateFailure::new(UpdateStage::Precondition, "busy");
    }
    tracing::warn!(stage = "precondition", error = %format!("{error:#}"), "could not lock this instance's release");
    UpdateFailure::new(UpdateStage::Precondition, "lock_failed")
}

/// Everything an update needs to be true of this instance and this host.
fn evaluate_preconditions(mode: Mode) -> Result<Preconditions, BlockReason> {
    // A daemon still launching from the shared pair could not move into the
    // store at startup; a shell command re-registers it, the daemon must not.
    let legacy_launch = mode == Mode::Daemon && install::provenance().is_legacy();
    evaluate_with(
        |name| std::env::var_os(name),
        mode,
        legacy_launch,
        crate::worker_backend::worker_bin(),
    )
}

fn evaluate_with(
    env: impl Fn(&str) -> Option<OsString>,
    mode: Mode,
    legacy_launch: bool,
    worker: PathBuf,
) -> Result<Preconditions, BlockReason> {
    let disabled = env("SPAWND_NO_SELF_UPDATE").is_some_and(|value| !value.is_empty());
    let config_dir = crate::config::config_dir().map_err(|_| BlockReason::Unwritable)?;
    let layout = install::layout_for_instance(&config_dir).map_err(|_| BlockReason::Unwritable)?;
    let current = install::selected(&layout, &config_dir).ok().flatten();
    let own_variant = current
        .as_ref()
        .and_then(|release| ReleaseVariant::from_name(&release.meta.variant))
        .or_else(|| {
            crate::state::read(&config_dir)
                .ok()
                .flatten()
                .filter(|state| crate::state::daemon_state_is_live(&config_dir, state))
                .and_then(|state| {
                    ReleaseVariant::from_name(install::variant_of_version(&state.version))
                })
        })
        .unwrap_or(ReleaseVariant::own());
    let variant = configured_variant_from(env(RELEASE_VARIANT_ENV).as_deref(), own_variant);
    classify_preconditions(
        disabled,
        store_writable(&layout),
        resolve_program(worker).is_some(),
        legacy_launch,
        target_for(std::env::consts::OS, std::env::consts::ARCH),
        variant,
    )?;
    #[cfg(windows)]
    {
        if crate::service::preferred_mode(&config_dir) == crate::service::ServiceMode::Task
            && !task_breakaway_confirmed(&config_dir)
        {
            return Err(BlockReason::TaskBreakawayUnconfirmed);
        }
    }
    let tree = instance_tree(mode, &config_dir, current.as_ref());
    let build_counter = instance_build_counter(mode, &config_dir, current.as_ref());
    if build_counter.is_none() && !allow_unsigned_update() {
        return Err(BlockReason::IdentityUnknown);
    }
    Ok(Preconditions {
        mode,
        layout,
        config_dir,
        target: target_for(std::env::consts::OS, std::env::consts::ARCH)
            .ok_or(BlockReason::UnsupportedTarget)?,
        variant: variant?,
        current,
        tree,
        build_counter,
    })
}

/// A shell command cannot lend its older counter to a newer instance. Keep
/// the higher floor when an update has selected a build not yet running.
fn instance_build_counter(mode: Mode, config_dir: &Path, current: Option<&Release>) -> Option<u64> {
    let selected_counter = current.and_then(|release| {
        release.meta.build_counter.or_else(|| {
            install::probe_build_info(&release.spawnd())
                .ok()
                .filter(|info| {
                    info.version == release.meta.version && info.tree == release.meta.tree
                })
                .and_then(|info| info.build_counter)
        })
    });
    if mode == Mode::Daemon {
        // Possession can select a newer build before the service restarts.
        // The old process must not lower that selection in the meantime.
        if current.is_some() && selected_counter.is_none() {
            return None;
        }
        return selected_counter
            .into_iter()
            .chain(crate::version::build_counter())
            .max();
    }
    let live = crate::state::read(config_dir)
        .ok()
        .flatten()
        .filter(|state| crate::state::daemon_state_is_live(config_dir, state));
    let running_counter = live.as_ref().and_then(|state| {
        state.build_counter.or_else(|| {
            let exe = install::live_daemon_exe(config_dir)?;
            install::probe_build_info(&exe)
                .ok()
                .filter(|info| info.version == state.version)
                .and_then(|info| info.build_counter)
        })
    });
    // Missing identity for either known target fails closed. The installer
    // migrates pre-store daemons; the updater does not guess their counter.
    if (current.is_some() && selected_counter.is_none())
        || (live.is_some() && running_counter.is_none())
    {
        return None;
    }
    selected_counter
        .into_iter()
        .chain(running_counter)
        .max()
        .or_else(|| {
            (current.is_none() && live.is_none())
                .then(crate::version::build_counter)
                .flatten()
        })
}

/// The daemon tree an update is judged against. The daemon is its own
/// instance; a command from a shell reads the instance's selected release,
/// then its live heartbeat, and only then assumes the instance runs this
/// command's own build.
fn instance_tree(mode: Mode, config_dir: &Path, current: Option<&Release>) -> Option<String> {
    let own = crate::version::daemon_tree().map(str::to_string);
    if mode == Mode::Daemon {
        return own;
    }
    current
        .map(|release| release.meta.tree.clone())
        .filter(|tree| !tree.is_empty())
        .or_else(|| {
            crate::state::read(config_dir)
                .ok()
                .flatten()
                .filter(|state| crate::state::daemon_state_is_live(config_dir, state))
                .and_then(|state| state.tree)
        })
        .or(own)
}

fn store_writable(layout: &Layout) -> bool {
    [layout.releases_dir(), layout.instances_dir()]
        .iter()
        .all(|dir| fs::create_dir_all(dir).is_ok() && probe_writable(dir))
}

#[cfg(windows)]
fn task_breakaway_confirmed(config_dir: &Path) -> bool {
    crate::state::heartbeat_is_fresh(config_dir, Duration::from_secs(90))
        && crate::state::read(config_dir)
            .ok()
            .flatten()
            .is_some_and(|state| state.task_breakaway_denied == Some(false))
}

fn classify_preconditions(
    disabled: bool,
    store_writable: bool,
    worker_present: bool,
    legacy_launch: bool,
    target: Option<&'static str>,
    variant: Result<ReleaseVariant, BlockReason>,
) -> Result<(), BlockReason> {
    if disabled {
        return Err(BlockReason::Disabled);
    }
    if !store_writable {
        return Err(BlockReason::Unwritable);
    }
    if !worker_present {
        return Err(BlockReason::WorkerMissing);
    }
    if legacy_launch {
        return Err(BlockReason::LegacyLaunch);
    }
    target.ok_or(BlockReason::UnsupportedTarget)?;
    variant?;
    Ok(())
}

#[cfg(test)]
#[path = "update_tests.rs"]
mod tests;
