//! Session exits, reported over whichever control connection the daemon has
//! when one can go, and kept until the server has dealt with them.
//!
//! The server learns that a window's process ended only from `session.exit`.
//! Each report used to go out on the control connection that launched or
//! adopted the session's worker, captured when the worker was attached. That
//! connection ends at the next server restart, network drop or sleep, and
//! from then on the captured sender reached a socket nobody read: the exit of
//! every older session was lost, and its row said `running` for ever.
//!
//! Now a report goes out on the live connection once its registration is
//! acknowledged, and is kept until the server has dealt with it. The server
//! answers nothing to `session.exit` itself, but it handles a control
//! connection's frames one at a time, in the order they arrive, and answers a
//! `host.heartbeat` once it has handled it: a heartbeat answered on the
//! connection a report went out on, and counted after the report was queued,
//! proves the server is done with the report. A report its connection ended
//! before such an answer came back is sent again after the next acknowledged
//! registration, marked `late`, and so is one that could not go out on the
//! live connection the moment it was made (with the outgoing queue full, it
//! waits for the next heartbeat, at most 30 seconds). The server applies a
//! late report only to a row that still says `running`, so a repeat of one it
//! already handled, or an earlier run's report reaching a row restarted
//! since, changes nothing. A server says it does so with
//! `late_exit_reports: true` in `registered`. An older server applies a
//! repeat in full (a second alert, the seconds counted twice), so a report
//! that has gone out once is never sent to one again; one that never went
//! out still goes, once, unmarked, as the frame that server was built for.
//!
//! A new run of a session (`session.create`, `session.restart`) forgets what
//! is kept for the session, which can only be about an earlier run, and a
//! connection for another host or server forgets everything kept. What is
//! kept is bounded: at most `MAX_KEPT` reports, the oldest dropped first, and
//! none older than `MAX_AGE`, counted on the monotonic clock (on Linux and
//! macOS only time the machine is awake). It is kept in memory only: a
//! daemon that restarts while it holds a report loses that report.
//!
//! A session's launch failing is not reported here: it answers that launch
//! on the connection it came on (`run::send_spawn_failed_exit`).

use std::collections::VecDeque;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use tokio::sync::mpsc;
use uuid::Uuid;

use crate::proto::Outbound;
use crate::pty::WsOutbound;

/// The most reports kept at once; past it the oldest goes first.
pub const MAX_KEPT: usize = 256;
/// How long a report is kept at most, delivered or not.
pub const MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Default)]
pub struct ExitReports {
    state: Mutex<State>,
}

/// The host and the server a control connection is for: what is kept for one
/// is never sent to another.
pub type Owner = (Uuid, String);

#[derive(Default)]
struct State {
    live: Option<Connection>,
    kept: VecDeque<Kept>,
    /// Whose sessions the kept reports are about.
    owner: Option<Owner>,
    /// Numbers each control connection, so a report knows which one it went
    /// out on.
    connections: u64,
}

struct Connection {
    id: u64,
    sender: mpsc::Sender<WsOutbound>,
    registered: bool,
    /// The server applies a late report only to a running row
    /// (`registered.late_exit_reports`): a repeat is harmless there.
    takes_late: bool,
    /// Heartbeats counted before each was queued, and answers received. The
    /// server answers each heartbeat at most once, in order, so the n-th
    /// answer is for the n-th heartbeat or a later one.
    heartbeats_sent: u64,
    heartbeats_answered: u64,
}

struct Kept {
    session_id: Uuid,
    exit_code: Option<i32>,
    signal: Option<String>,
    at: Instant,
    sent: Option<Sent>,
}

#[derive(Clone, Copy)]
struct Sent {
    connection: u64,
    /// Heartbeats counted when the report was queued: an answer to any later
    /// one proves the server has handled the report.
    heartbeats_before: u64,
}

impl ExitReports {
    fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// A control connection opened for `owner`. Nothing goes out on it
    /// before its registration is acknowledged, but its heartbeats count
    /// from now. Kept reports about another host's or server's sessions
    /// (the credentials changed) are forgotten: they are not this server's.
    pub fn connected(&self, sender: &mpsc::Sender<WsOutbound>, owner: Owner) {
        let mut state = self.state();
        if state.owner.as_ref().is_some_and(|known| *known != owner) {
            let forgotten = state.kept.len();
            state.kept.clear();
            if forgotten > 0 {
                tracing::debug!(
                    count = forgotten,
                    "forgot session exit reports kept for another host or server"
                );
            }
        }
        state.owner = Some(owner);
        state.connections += 1;
        state.live = Some(Connection {
            id: state.connections,
            sender: sender.clone(),
            registered: false,
            takes_late: false,
            heartbeats_sent: 0,
            heartbeats_answered: 0,
        });
    }

    /// The server acknowledged the registration of `sender`'s connection:
    /// everything kept that has not gone out on it goes now, marked late
    /// when the server `takes_late`. To a server that does not, a report
    /// that already went out once is dropped instead.
    pub fn registered(&self, sender: &mpsc::Sender<WsOutbound>, takes_late: bool) {
        self.registered_at(sender, takes_late, Instant::now());
    }

    fn registered_at(&self, sender: &mpsc::Sender<WsOutbound>, takes_late: bool, now: Instant) {
        let mut state = self.state();
        let Some(live) = state.live_for(sender) else {
            return;
        };
        live.registered = true;
        live.takes_late = takes_late;
        state.flush(now);
    }

    /// `sender`'s connection ended. What went out on it unconfirmed stays
    /// kept, for the next registration.
    pub fn disconnected(&self, sender: &mpsc::Sender<WsOutbound>) {
        let mut state = self.state();
        if state.live_for(sender).is_some() {
            state.live = None;
        }
    }

    /// A heartbeat is about to be queued on `sender`. Counted first, so a
    /// report queued after the count never takes this heartbeat's answer as
    /// its own.
    pub fn heartbeat_sending(&self, sender: &mpsc::Sender<WsOutbound>) {
        if let Some(live) = self.state().live_for(sender) {
            live.heartbeats_sent += 1;
        }
    }

    /// The server answered a heartbeat on `sender`'s connection: every
    /// report that went out on it before that heartbeat was counted has been
    /// dealt with, and is forgotten.
    pub fn heartbeat_answered(&self, sender: &mpsc::Sender<WsOutbound>) {
        self.heartbeat_answered_at(sender, Instant::now());
    }

    fn heartbeat_answered_at(&self, sender: &mpsc::Sender<WsOutbound>, now: Instant) {
        let mut state = self.state();
        let Some(live) = state.live_for(sender) else {
            return;
        };
        live.heartbeats_answered += 1;
        let (connection, answered) = (live.id, live.heartbeats_answered);
        state.kept.retain(|kept| {
            !kept.sent.is_some_and(|sent| {
                sent.connection == connection && answered > sent.heartbeats_before
            })
        });
        state.prune(now);
    }

    /// A session's process ended: tell the server on the live connection if
    /// there is one, and keep the report until the server has dealt with it.
    pub fn report(&self, session_id: Uuid, exit_code: Option<i32>, signal: Option<String>) {
        self.report_at(session_id, exit_code, signal, Instant::now());
    }

    fn report_at(
        &self,
        session_id: Uuid,
        exit_code: Option<i32>,
        signal: Option<String>,
        now: Instant,
    ) {
        let mut state = self.state();
        let mut kept = Kept {
            session_id,
            exit_code,
            signal,
            at: now,
            sent: None,
        };
        if let Some(live) = state.live.as_ref().filter(|live| live.registered) {
            if send(live, &kept, false) {
                kept.sent = Some(Sent {
                    connection: live.id,
                    heartbeats_before: live.heartbeats_sent,
                });
            }
        }
        state.kept.push_back(kept);
        state.prune(now);
    }

    /// Send what the live connection's channel had no room for. The
    /// heartbeat's backstop, as for deferred RTC statuses.
    pub fn retry(&self) {
        self.state().flush(Instant::now());
    }

    /// A new run of `session_id` was asked for. Anything kept for the
    /// session is about an earlier run, and must never reach the server:
    /// the row is the new run's now.
    pub fn forget(&self, session_id: Uuid) {
        self.state()
            .kept
            .retain(|kept| kept.session_id != session_id);
    }

    #[cfg(test)]
    pub(crate) fn kept_sessions(&self) -> Vec<Uuid> {
        self.state()
            .kept
            .iter()
            .map(|kept| kept.session_id)
            .collect()
    }
}

impl State {
    fn live_for(&mut self, sender: &mpsc::Sender<WsOutbound>) -> Option<&mut Connection> {
        self.live
            .as_mut()
            .filter(|live| live.sender.same_channel(sender))
    }

    /// Send, oldest first, everything kept that has not gone out on the live
    /// connection, once it is registered: marked late to a server that
    /// takes late reports, and to one that does not only what never went
    /// out, unmarked, the rest dropped. Stops at the first report its channel
    /// has no room for.
    fn flush(&mut self, now: Instant) {
        self.prune(now);
        let Some(live) = self.live.as_ref().filter(|live| live.registered) else {
            return;
        };
        if !live.takes_late {
            let before = self.kept.len();
            self.kept
                .retain(|kept| kept.sent.is_none_or(|sent| sent.connection == live.id));
            let dropped = before - self.kept.len();
            if dropped > 0 {
                tracing::debug!(
                    count = dropped,
                    "not sending exit reports again to a server that would apply them twice"
                );
            }
        }
        for kept in self.kept.iter_mut() {
            if kept.sent.is_some_and(|sent| sent.connection == live.id) {
                continue;
            }
            if !send(live, kept, live.takes_late) {
                break;
            }
            kept.sent = Some(Sent {
                connection: live.id,
                heartbeats_before: live.heartbeats_sent,
            });
        }
    }

    fn prune(&mut self, now: Instant) {
        let before = self.kept.len();
        self.kept
            .retain(|kept| now.saturating_duration_since(kept.at) < MAX_AGE);
        while self.kept.len() > MAX_KEPT {
            self.kept.pop_front();
        }
        let dropped = before.saturating_sub(self.kept.len());
        if dropped > 0 {
            tracing::warn!(
                count = dropped,
                "dropped session exit reports the server never confirmed"
            );
        }
    }
}

fn send(live: &Connection, kept: &Kept, late: bool) -> bool {
    let frame = Outbound::SessionExit {
        session_id: kept.session_id,
        exit_code: kept.exit_code,
        signal: kept.signal.clone(),
        late,
    };
    let Ok(text) = serde_json::to_string(&frame) else {
        return false;
    };
    live.sender.try_send(WsOutbound::json(text)).is_ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frames(rx: &mut mpsc::Receiver<WsOutbound>) -> Vec<serde_json::Value> {
        let mut out = Vec::new();
        while let Ok(frame) = rx.try_recv() {
            out.push(serde_json::from_str(frame.as_str()).unwrap());
        }
        out
    }

    fn owner() -> Owner {
        (Uuid::from_u128(99), "https://spawn.example".into())
    }

    /// A connection to a current server, registered.
    fn live(
        reports: &ExitReports,
        depth: usize,
    ) -> (mpsc::Sender<WsOutbound>, mpsc::Receiver<WsOutbound>) {
        let (tx, rx) = mpsc::channel(depth);
        reports.connected(&tx, owner());
        reports.registered(&tx, true);
        (tx, rx)
    }

    #[test]
    fn a_report_on_a_registered_connection_goes_out_at_once_unmarked_and_stays_until_answered() {
        let reports = ExitReports::default();
        let (tx, mut rx) = live(&reports, 8);
        let id = Uuid::from_u128(1);
        reports.report(id, Some(0), None);
        let sent = frames(&mut rx);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["type"], "session.exit");
        assert_eq!(sent[0]["session_id"], id.to_string());
        assert_eq!(sent[0]["exit_code"], 0);
        assert!(
            sent[0].get("late").is_none(),
            "the frame is the one it always was"
        );
        assert_eq!(reports.kept_sessions(), vec![id]);

        // An answer to a heartbeat counted before the report proves nothing.
        reports.heartbeat_sending(&tx);
        let other = Uuid::from_u128(2);
        reports.report(other, Some(1), None);
        reports.heartbeat_answered(&tx);
        assert_eq!(
            reports.kept_sessions(),
            vec![other],
            "the first answer covers only what went out before its heartbeat"
        );
        reports.heartbeat_sending(&tx);
        reports.heartbeat_answered(&tx);
        assert!(
            reports.kept_sessions().is_empty(),
            "the server has dealt with both"
        );
        assert_eq!(frames(&mut rx).len(), 1, "the second report went out once");
    }

    #[test]
    fn a_report_made_while_disconnected_goes_out_late_after_the_next_registration() {
        let reports = ExitReports::default();
        let (first, mut first_rx) = live(&reports, 8);
        reports.disconnected(&first);
        let id = Uuid::from_u128(3);
        reports.report(id, None, Some("TERM".into()));
        assert!(frames(&mut first_rx).is_empty());

        // Connected but not yet registered: still nothing.
        let (second, mut second_rx) = mpsc::channel(8);
        reports.connected(&second, owner());
        reports.report(Uuid::from_u128(4), Some(2), None);
        assert!(frames(&mut second_rx).is_empty());

        reports.registered(&second, true);
        let sent = frames(&mut second_rx);
        assert_eq!(sent.len(), 2);
        assert_eq!(sent[0]["session_id"], id.to_string());
        assert_eq!(sent[0]["signal"], "TERM");
        assert_eq!(sent[0]["late"], true);
        assert_eq!(sent[1]["late"], true);

        reports.heartbeat_sending(&second);
        reports.heartbeat_answered(&second);
        assert!(reports.kept_sessions().is_empty());
        // A third connection has nothing to send: exactly once.
        let (_third, mut third_rx) = live(&reports, 8);
        assert!(frames(&mut third_rx).is_empty());
        drop(first);
    }

    #[test]
    fn a_connection_that_ends_before_the_answer_sends_the_report_again_late() {
        let reports = ExitReports::default();
        let (first, mut first_rx) = live(&reports, 8);
        let id = Uuid::from_u128(5);
        reports.report(id, Some(0), None);
        assert_eq!(frames(&mut first_rx).len(), 1);
        reports.heartbeat_sending(&first);
        reports.disconnected(&first);
        // An answer arriving after the connection was let go counts for nothing.
        reports.heartbeat_answered(&first);
        assert_eq!(reports.kept_sessions(), vec![id]);

        let (second, mut second_rx) = mpsc::channel(8);
        reports.connected(&second, owner());
        // A heartbeat queued before the registration was acknowledged.
        reports.heartbeat_sending(&second);
        reports.registered(&second, true);
        let sent = frames(&mut second_rx);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["late"], true);
        // Its answer does not cover the resend, queued after it; the next
        // heartbeat's does.
        reports.heartbeat_answered(&second);
        assert_eq!(reports.kept_sessions(), vec![id]);
        reports.heartbeat_sending(&second);
        reports.heartbeat_answered(&second);
        assert!(reports.kept_sessions().is_empty());
    }

    #[test]
    fn a_new_run_forgets_what_is_kept_for_the_session() {
        let reports = ExitReports::default();
        let (first, _first_rx) = live(&reports, 8);
        let restarted = Uuid::from_u128(6);
        let untouched = Uuid::from_u128(7);
        reports.report(restarted, Some(0), None);
        reports.report(untouched, Some(0), None);
        reports.forget(restarted);
        reports.disconnected(&first);
        let (_second, mut second_rx) = live(&reports, 8);
        let sent = frames(&mut second_rx);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["session_id"], untouched.to_string());
    }

    #[test]
    fn a_full_channel_keeps_the_report_for_the_retry() {
        let reports = ExitReports::default();
        let (tx, mut rx) = live(&reports, 1);
        tx.try_send(WsOutbound::json("{}".into())).unwrap();
        let id = Uuid::from_u128(8);
        reports.report(id, Some(0), None);
        assert_eq!(frames(&mut rx).len(), 1, "only the filler went out");
        reports.retry();
        let sent = frames(&mut rx);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["session_id"], id.to_string());
        assert_eq!(sent[0]["late"], true);
        reports.heartbeat_sending(&tx);
        reports.heartbeat_answered(&tx);
        assert!(reports.kept_sessions().is_empty());
    }

    #[test]
    fn what_is_kept_is_bounded_in_number_and_age_and_empties() {
        let reports = ExitReports::default();
        let start = Instant::now();
        for n in 0..(MAX_KEPT as u128 + 44) {
            reports.report_at(Uuid::from_u128(1_000 + n), Some(0), None, start);
        }
        let kept = reports.kept_sessions();
        assert_eq!(kept.len(), MAX_KEPT);
        assert_eq!(kept[0], Uuid::from_u128(1_044), "the oldest went first");

        // A day on, everything held since the start is dropped by the next touch.
        let fresh = Uuid::from_u128(9);
        reports.report_at(fresh, Some(0), None, start + MAX_AGE);
        assert_eq!(reports.kept_sessions(), vec![fresh]);

        let (tx, mut rx) = mpsc::channel(8);
        reports.connected(&tx, owner());
        reports.registered_at(&tx, true, start + MAX_AGE);
        assert_eq!(frames(&mut rx).len(), 1);
        reports.heartbeat_sending(&tx);
        reports.heartbeat_answered_at(&tx, start + MAX_AGE);
        assert!(reports.kept_sessions().is_empty());
    }

    /// An older server applies a repeat in full. A report that never went out
    /// reaches it once, as the frame it was built for; none goes to it twice.
    #[test]
    fn an_older_server_gets_a_report_that_never_went_out_once_and_nothing_twice() {
        let reports = ExitReports::default();
        let id = Uuid::from_u128(11);
        reports.report(id, Some(4), None);

        let (first, mut first_rx) = mpsc::channel(8);
        reports.connected(&first, owner());
        reports.registered(&first, false);
        let sent = frames(&mut first_rx);
        assert_eq!(sent.len(), 1);
        assert_eq!(sent[0]["session_id"], id.to_string());
        assert_eq!(sent[0]["exit_code"], 4);
        assert!(sent[0].get("late").is_none(), "unmarked to an older server");

        // Its connection ends before any heartbeat answer.
        reports.disconnected(&first);
        let (second, mut second_rx) = mpsc::channel(8);
        reports.connected(&second, owner());
        reports.registered(&second, false);
        assert!(frames(&mut second_rx).is_empty(), "never twice");
        assert!(reports.kept_sessions().is_empty());
    }

    #[test]
    fn a_report_already_sent_is_not_repeated_to_an_older_server() {
        let reports = ExitReports::default();
        let (first, mut first_rx) = live(&reports, 8);
        let id = Uuid::from_u128(12);
        reports.report(id, Some(0), None);
        assert_eq!(frames(&mut first_rx).len(), 1);
        reports.disconnected(&first);

        let (older, mut older_rx) = mpsc::channel(8);
        reports.connected(&older, owner());
        reports.registered(&older, false);
        assert!(frames(&mut older_rx).is_empty());
        assert!(
            reports.kept_sessions().is_empty(),
            "dropped, not kept for later"
        );
        reports.disconnected(&older);
        let (_current, mut current_rx) = live(&reports, 8);
        assert!(frames(&mut current_rx).is_empty());
    }

    /// The credentials changed to another host or server inside one daemon
    /// process: what was kept is about the other's sessions, and goes to no
    /// one. The same host and server keep it.
    #[test]
    fn a_connection_for_another_host_or_server_forgets_what_is_kept() {
        let reports = ExitReports::default();
        let id = Uuid::from_u128(13);
        let (same, _same_rx) = mpsc::channel(8);
        reports.connected(&same, owner());
        reports.report(id, Some(0), None);
        reports.disconnected(&same);
        let (again, _again_rx) = mpsc::channel(8);
        reports.connected(&again, owner());
        assert_eq!(reports.kept_sessions(), vec![id]);
        reports.disconnected(&again);

        for other in [
            (Uuid::from_u128(100), owner().1),
            (owner().0, "https://other.example".to_string()),
        ] {
            reports.report(id, Some(0), None);
            let (tx, mut rx) = mpsc::channel(8);
            reports.connected(&tx, other);
            assert!(reports.kept_sessions().is_empty());
            reports.registered(&tx, true);
            assert!(frames(&mut rx).is_empty());
            reports.disconnected(&tx);
        }
    }
}
