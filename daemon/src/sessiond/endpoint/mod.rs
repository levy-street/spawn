//! Platform-local supervisor ↔ worker endpoints.
//!
//! Unix keeps the established filesystem socket and inherited `flock`
//! contract. Windows uses owner-only named pipes plus an inherited exclusive
//! reservation handle. The wire framing above either transport is identical.

use std::ffi::OsStr;
#[cfg(test)]
use std::ffi::OsString;
use std::path::{Path, PathBuf};

use anyhow::{bail, Result};
use sha2::{Digest, Sha256};
use tokio::time::Instant;
use uuid::Uuid;

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
use unix as imp;
#[cfg(windows)]
use windows as imp;

pub use imp::*;

#[derive(Clone, Debug)]
pub struct Endpoint {
    pub session_id: Uuid,
    inner: imp::EndpointInner,
}

impl Endpoint {
    pub fn main_arg(&self) -> &OsStr {
        self.inner.main_arg()
    }

    pub fn lifecycle_arg(&self) -> &OsStr {
        self.inner.lifecycle_arg()
    }

    pub fn metadata_dir(&self) -> &Path {
        self.inner.metadata_dir()
    }
}

#[derive(Debug)]
pub enum LockAttempt {
    Acquired(Reservation),
    Busy,
}

pub fn endpoint_for(dir: &Path, tag: &str, session_id: Uuid) -> Result<Endpoint> {
    validate_root_tag(tag)?;
    Ok(Endpoint {
        session_id,
        inner: imp::EndpointInner::new(dir, tag, session_id)?,
    })
}

/// Reconstruct an endpoint from worker argv, rejecting any name that is not
/// the deterministic endpoint for this user/config-root/session tuple.
pub fn endpoint_from_worker_arg(
    dir: &Path,
    tag: &str,
    session_id: Uuid,
    supplied: &OsStr,
) -> Result<Endpoint> {
    let endpoint = endpoint_for(dir, tag, session_id)?;
    if endpoint.main_arg() != supplied {
        bail!("worker endpoint argument validation failed");
    }
    Ok(endpoint)
}

pub fn try_reserve(endpoint: &Endpoint) -> Result<LockAttempt> {
    imp::try_reserve(endpoint)
}

/// Reserve the endpoint of a worker that could not be reached, to remove what
/// it left. `Acquired` is proof that no live worker owns the endpoint.
pub fn try_reserve_stale(endpoint: &Endpoint) -> Result<LockAttempt> {
    #[cfg(unix)]
    {
        imp::try_reserve_stale(endpoint)
    }
    // A Windows reservation is opened with share mode zero and cannot be
    // deleted while its worker holds it, so the plain reservation decides.
    #[cfg(windows)]
    {
        imp::try_reserve(endpoint)
    }
}

/// Adopt the exact reservation object inherited from the supervisor.
///
/// # Safety
/// `raw` must designate an owned reservation inherited by this process. Each
/// platform validates its identity before the endpoint is published.
pub unsafe fn adopt_reservation(raw: RawReservation, endpoint: &Endpoint) -> Result<Reservation> {
    // SAFETY: upheld by this function's caller and revalidated by the
    // platform implementation before it constructs the owned wrapper.
    unsafe { imp::adopt_reservation(raw, endpoint) }
}

pub fn remove_stale(endpoint: &Endpoint, held: &Reservation) -> Result<()> {
    imp::remove_stale(endpoint, held)
}

pub fn bind_worker(
    endpoint: &Endpoint,
    held: &Reservation,
    instance_id: Uuid,
) -> Result<BoundWorkerEndpoints> {
    imp::bind_worker(endpoint, held, instance_id)
}

pub async fn accept_main(listener: &mut MainListener) -> Result<WorkerSideStream> {
    imp::accept_main(listener).await
}

pub async fn connect_main(endpoint: &Endpoint, deadline: Instant) -> Result<SupervisorSideStream> {
    imp::connect_main(endpoint, deadline).await
}

pub fn split_worker(stream: WorkerSideStream) -> (WorkerReadHalf, WorkerWriteHalf) {
    imp::split_worker(stream)
}

pub fn split_supervisor(stream: SupervisorSideStream) -> (SupervisorReadHalf, SupervisorWriteHalf) {
    imp::split_supervisor(stream)
}

pub fn validate_worker_peer(stream: &WorkerSideStream) -> Result<()> {
    imp::validate_worker_peer(stream)
}

pub fn validate_supervisor_peer(stream: &SupervisorSideStream) -> Result<()> {
    imp::validate_supervisor_peer(stream)
}

pub fn endpoint_exists(endpoint: &Endpoint) -> bool {
    imp::endpoint_exists(endpoint)
}

pub fn discover_ids(dir: &Path, tag: &str) -> Vec<Uuid> {
    imp::discover_ids(dir, tag)
}

pub async fn receive_lifecycle(listener: &mut LifecycleListener) -> Result<LifecycleExchange> {
    imp::receive_lifecycle(listener).await
}

pub async fn acknowledge_lifecycle(
    listener: &mut LifecycleListener,
    exchange: LifecycleExchange,
    ack: u8,
) -> Result<()> {
    imp::acknowledge_lifecycle(listener, exchange, ack).await
}

pub async fn send_lifecycle(
    endpoint: &Endpoint,
    request: &[u8; super::wire::LIFECYCLE_REQUEST_LEN],
    deadline: Instant,
) -> Result<u8> {
    imp::send_lifecycle(endpoint, request, deadline).await
}

pub fn config_root_tag() -> String {
    root_tag_for(
        std::env::var_os("SPAWN_CONFIG_DIR")
            .filter(|value| !value.is_empty())
            .as_deref(),
    )
}

pub fn root_tag_for(root: Option<&OsStr>) -> String {
    match root {
        None => String::new(),
        Some(root) => {
            let canonical = std::fs::canonicalize(root).unwrap_or_else(|_| PathBuf::from(root));
            let digest = Sha256::digest(canonical.as_os_str().as_encoded_bytes());
            format!(
                "-{:02x}{:02x}{:02x}{:02x}",
                digest[0], digest[1], digest[2], digest[3]
            )
        }
    }
}

/// How `spawnd` was started, which decides what a Windows worker's job
/// membership means. Windows takes a breakaway child out of the job its
/// parent runs in directly and out of each job above that allows breakaway,
/// stopping at the first that does not, so on some hosts every worker stays in
/// a job whatever SPAWN D does.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub enum SupervisorMode {
    /// Task Scheduler, which ends the task's job (and every job nested in it)
    /// to stop the daemon; also any start that is not the Run watchdog's.
    Task,
    /// The Run watchdog, which stops the daemon by ending its process only;
    /// nothing of SPAWN D's ends a job the daemon is in.
    Run,
}

impl std::fmt::Display for SupervisorMode {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::Task => "Task mode",
            Self::Run => "Run mode",
        })
    }
}

/// What `spawnd` could read about the job it runs in directly, so a refusal
/// and an acceptance in a job both show a host's hierarchy in its log.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub enum SupervisorJobFacts {
    /// `spawnd` is in no job.
    NoJob,
    /// `spawnd`'s immediate job; each part is `None` when it could not be read.
    Job {
        limit_flags: Option<u32>,
        processes: Option<u32>,
        lists_worker: Option<bool>,
    },
    /// Whether `spawnd` is in a job could not be read.
    Unknown,
}

#[cfg_attr(not(windows), allow(dead_code))]
impl SupervisorJobFacts {
    /// Whether the immediate job may list the worker: unknown counts as
    /// listed, so a list that could not be read is never "not listed".
    pub fn may_list_worker(&self) -> bool {
        match self {
            Self::NoJob => false,
            Self::Job { lists_worker, .. } => lists_worker.unwrap_or(true),
            Self::Unknown => true,
        }
    }
}

impl std::fmt::Display for SupervisorJobFacts {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (limit_flags, processes, lists_worker) = match *self {
            Self::NoJob => return formatter.write_str("SPAWN D is in no job"),
            Self::Unknown => {
                return formatter.write_str("whether SPAWN D is in a job could not be read")
            }
            Self::Job {
                limit_flags,
                processes,
                lists_worker,
            } => (limit_flags, processes, lists_worker),
        };
        formatter.write_str("SPAWN D's own job: limit flags ")?;
        match limit_flags {
            Some(flags) => write!(formatter, "{flags:#010x}")?,
            None => formatter.write_str("unknown")?,
        }
        match processes {
            Some(count) => write!(formatter, ", {count} processes")?,
            None => formatter.write_str(", process count unknown")?,
        }
        formatter.write_str(match lists_worker {
            Some(true) => ", lists the worker",
            Some(false) => ", does not list the worker",
            None => ", whether it lists the worker unknown",
        })
    }
}

/// What a breakaway launch's job membership means for the worker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub enum WorkerJobVerdict {
    /// In no job.
    Outside,
    /// In a job, kept: in Run mode nothing of SPAWN D's ends it.
    KeptInJob,
    /// Refused; the caller terminates the worker.
    Refused,
}

/// Decide a breakaway launch. Task mode keeps the rule SPAWN D always had: a
/// worker in any job is refused, since Task Scheduler ends its job and every
/// job nested in it with the task. Run mode never refuses a worker for its
/// jobs. `worker_listed_in_supervisor_job` is whether `spawnd`'s own job lists
/// the worker (unknown counts as listed); listed but in no job cannot happen,
/// and gets each mode's own answer.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn worker_job_verdict(
    mode: SupervisorMode,
    worker_in_any_job: bool,
    worker_listed_in_supervisor_job: bool,
) -> WorkerJobVerdict {
    let in_a_job = worker_in_any_job || worker_listed_in_supervisor_job;
    match (mode, in_a_job) {
        (_, false) => WorkerJobVerdict::Outside,
        (SupervisorMode::Task, true) => WorkerJobVerdict::Refused,
        (SupervisorMode::Run, true) => WorkerJobVerdict::KeptInJob,
    }
}

/// The error a refused worker launch carries: the words it always began with,
/// then how `spawnd` was started and what its own job looked like.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn worker_job_refusal(mode: SupervisorMode, facts: SupervisorJobFacts) -> String {
    format!("worker launch remained inside the supervisor job ({mode}; {facts})")
}

/// What a person reads beside "worker breakaway launch was denied" when
/// Windows answers a breakaway launch with access denied. Only a job can
/// refuse breakaway, so the job is named only when `spawnd` is in one.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn breakaway_denial_explanation(supervisor_in_job: Option<bool>) -> Option<&'static str> {
    (supervisor_in_job == Some(true)).then_some(
        "the job SPAWN D runs in does not allow breakaway, which a session worker needs to outlive a daemon restart",
    )
}

fn validate_root_tag(tag: &str) -> Result<()> {
    let valid = tag.is_empty()
        || (tag.len() == 9
            && tag.starts_with('-')
            && tag[1..].bytes().all(|byte| byte.is_ascii_hexdigit()));
    if !valid || tag.bytes().any(|byte| byte.is_ascii_uppercase()) {
        bail!("worker endpoint config tag validation failed");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn config_root_tags_are_stable_and_isolate_roots() {
        assert_eq!(root_tag_for(None), "");
        let alice = root_tag_for(Some(OsStr::new("/srv/spawn/alice")));
        let bob = root_tag_for(Some(OsStr::new("/srv/spawn/bob")));
        assert_ne!(alice, bob);
        assert!(alice.starts_with('-') && alice.len() == 9);
    }

    #[test]
    fn endpoint_rejects_untrusted_tags() {
        let dir = Path::new("/tmp");
        assert!(endpoint_for(dir, "-ABCDEF12", Uuid::nil()).is_err());
        assert!(endpoint_for(dir, "-../bad!", Uuid::nil()).is_err());
    }

    #[test]
    fn every_mode_and_membership_has_one_verdict() {
        use SupervisorMode::{Run, Task};
        use WorkerJobVerdict::{KeptInJob, Outside, Refused};
        // (mode, in any job, listed in spawnd's own job) -> verdict
        let table = [
            // Task mode is SPAWN D's original rule: any job is refused.
            (Task, false, false, Outside),
            (Task, true, false, Refused),
            (Task, true, true, Refused),
            // Listed but in no job cannot happen: refuse, Task's safe answer.
            (Task, false, true, Refused),
            // Run mode: nothing of SPAWN D's ends a job, so none is refused,
            // whether the worker is left in an outer job or still listed.
            (Run, false, false, Outside),
            (Run, true, false, KeptInJob),
            (Run, true, true, KeptInJob),
            // The impossible case keeps Run's answer too.
            (Run, false, true, KeptInJob),
        ];
        for (mode, in_any_job, listed, verdict) in table {
            assert_eq!(
                worker_job_verdict(mode, in_any_job, listed),
                verdict,
                "{mode} in_any_job={in_any_job} listed={listed}"
            );
        }
    }

    #[test]
    fn a_refusal_keeps_its_first_words_and_carries_the_hierarchy() {
        let facts = SupervisorJobFacts::Job {
            limit_flags: Some(0x2800),
            processes: Some(145),
            lists_worker: Some(true),
        };
        assert_eq!(
            worker_job_refusal(SupervisorMode::Task, facts),
            "worker launch remained inside the supervisor job (Task mode; SPAWN D's own job: limit flags 0x00002800, 145 processes, lists the worker)"
        );
        let unread = SupervisorJobFacts::Job {
            limit_flags: None,
            processes: None,
            lists_worker: None,
        };
        assert_eq!(
            unread.to_string(),
            "SPAWN D's own job: limit flags unknown, process count unknown, whether it lists the worker unknown"
        );
        assert_eq!(
            SupervisorJobFacts::NoJob.to_string(),
            "SPAWN D is in no job"
        );
        assert!(
            worker_job_refusal(SupervisorMode::Run, SupervisorJobFacts::Unknown)
                .starts_with("worker launch remained inside the supervisor job (Run mode; whether")
        );
    }

    #[test]
    fn a_list_that_could_not_be_read_counts_as_listing_the_worker() {
        let job = |lists_worker| SupervisorJobFacts::Job {
            limit_flags: None,
            processes: None,
            lists_worker,
        };
        assert!(job(Some(true)).may_list_worker());
        assert!(!job(Some(false)).may_list_worker());
        assert!(job(None).may_list_worker());
        assert!(SupervisorJobFacts::Unknown.may_list_worker());
        assert!(!SupervisorJobFacts::NoJob.may_list_worker());
    }

    #[test]
    fn a_denied_breakaway_names_the_job_only_when_spawnd_is_in_one() {
        assert!(breakaway_denial_explanation(Some(true))
            .is_some_and(|text| text.contains("does not allow breakaway")));
        assert_eq!(breakaway_denial_explanation(Some(false)), None);
        assert_eq!(breakaway_denial_explanation(None), None);
    }

    #[test]
    fn endpoint_main_argument_must_be_deterministic() {
        let dir = Path::new("/tmp");
        let endpoint = endpoint_for(dir, "", Uuid::nil()).unwrap();
        assert!(endpoint_from_worker_arg(dir, "", Uuid::nil(), endpoint.main_arg()).is_ok());
        assert!(endpoint_from_worker_arg(dir, "", Uuid::nil(), &OsString::from("wrong")).is_err());
    }
}
