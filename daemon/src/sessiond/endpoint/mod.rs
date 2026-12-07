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

/// Where a Windows worker launched with job breakaway ended up, judged by the
/// restart-survival contract: a worker must not stay in the supervisor job,
/// the job `spawnd` itself runs in directly (Task Scheduler's, which it ends
/// to stop the daemon). Windows takes a breakaway child out of that job and
/// out of each job above it that allows breakaway, and stops at the first
/// that does not; a host that runs Explorer inside such a job keeps every
/// worker there.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(windows), allow(dead_code))]
pub enum WorkerJobVerdict {
    /// In no job: the only acceptance on a host whose processes run in none.
    Outside,
    /// Out of the supervisor job, still in an outer job it is nested in.
    /// Ending the supervisor job does not end the outer job's members.
    InOuterJob,
    /// Refused, and why; the caller terminates the worker.
    Refused(&'static str),
}

/// Decide a breakaway launch from three observations: whether the worker is
/// in any job, whether `spawnd` is, and — asked only when both are — whether
/// `spawnd`'s own job lists the worker. With `spawnd` in no job the answer is
/// the one this check always gave: a worker in any job is refused.
#[cfg_attr(not(windows), allow(dead_code))]
pub fn worker_job_verdict(
    worker_in_any_job: bool,
    supervisor_in_job: bool,
    worker_in_supervisor_job: bool,
) -> WorkerJobVerdict {
    if !worker_in_any_job {
        WorkerJobVerdict::Outside
    } else if !supervisor_in_job {
        WorkerJobVerdict::Refused("worker launch joined a job the supervisor is not in")
    } else if worker_in_supervisor_job {
        WorkerJobVerdict::Refused("worker launch remained inside the supervisor job")
    } else {
        WorkerJobVerdict::InOuterJob
    }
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
    fn a_worker_is_refused_only_while_it_is_in_the_supervisor_job() {
        use WorkerJobVerdict::{InOuterJob, Outside, Refused};
        // Explorer and everything it starts run inside a job that forbids
        // breakaway: the worker left spawnd's own job and stays in that one.
        assert_eq!(worker_job_verdict(true, true, false), InOuterJob);
        // Still in spawnd's own job: ending that job would end the session.
        assert_eq!(
            worker_job_verdict(true, true, true),
            Refused("worker launch remained inside the supervisor job")
        );
        // A clean breakaway, from inside a job or from none.
        assert_eq!(worker_job_verdict(false, true, false), Outside);
        assert_eq!(worker_job_verdict(false, false, false), Outside);
    }

    #[test]
    fn with_no_job_on_the_host_the_answer_is_the_old_any_job_rule() {
        for worker_in_any_job in [false, true] {
            for worker_in_supervisor_job in [false, true] {
                let verdict =
                    worker_job_verdict(worker_in_any_job, false, worker_in_supervisor_job);
                let accepted = !matches!(verdict, WorkerJobVerdict::Refused(_));
                assert_eq!(accepted, !worker_in_any_job, "{verdict:?}");
            }
        }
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
