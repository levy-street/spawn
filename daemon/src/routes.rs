//! Every server route this daemon calls, in one place.
//!
//! `doctor` once asked two addresses the server never had and told healthy
//! machines to sign in again (#118). So no other file may spell a route: a
//! test below fails on a literal anywhere else. `proto/daemon-routes.json`
//! lists the same routes, and both sides are held to it — the test below, and
//! `server/tests/test_daemon_routes.py` against the real app — so a route the
//! server drops or renames fails there before a daemon asks for it.

use anyhow::Result;
use url::Url;

/// The control websocket: where the daemon registers and is signed in.
pub const DAEMON_WS: &str = "/ws/daemon";
pub const HEALTH: &str = "/healthz";
pub const RELEASE: &str = "/api/release";
pub const DEVICE_START: &str = "/api/auth/device/start";
pub const DEVICE_POSSESSION: &str = "/api/auth/device/possession";
pub const DEVICE_POLL: &str = "/api/auth/device/poll";
/// This host, as its own token names it. The server only answers DELETE.
pub const HOST_SELF: &str = "/api/hosts/self";
/// Where every signed artifact lives; `update_io` refuses any other path.
pub const INSTALL_PREFIX: &str = "/api/install/";
pub const MANIFEST: &str = "/api/install/manifest.json";
pub const MANIFEST_SIGNATURE: &str = "/api/install/manifest.json.sig";
#[cfg(any(not(windows), test))]
pub const INSTALL_SH: &str = "/install.sh";
#[cfg(any(windows, test))]
pub const INSTALL_PS1: &str = "/install.ps1";

pub fn artifact(kind: &str, target: &str) -> String {
    format!("{INSTALL_PREFIX}{kind}/{target}")
}

pub fn variant_artifact(kind: &str, target: &str, variant: &str) -> String {
    format!("{INSTALL_PREFIX}{kind}/{target}/{variant}")
}

pub fn support_upload(request_id: impl std::fmt::Display) -> String {
    format!("/api/support-log/uploads/{request_id}")
}

/// Build the websocket URL for `/ws/daemon` from the server URL.
pub fn ws_url(server: &Url) -> Result<Url> {
    let mut ws = server.clone();
    let scheme = match server.scheme() {
        "https" => "wss",
        "http" => "ws",
        other => anyhow::bail!("unsupported server scheme {other:?}"),
    };
    ws.set_scheme(scheme)
        .map_err(|_| anyhow::anyhow!("could not set ws scheme"))?;
    // Append /ws/daemon to whatever base path the server URL has.
    let mut path = ws.path().trim_end_matches('/').to_string();
    path.push_str(DAEMON_WS);
    ws.set_path(&path);
    Ok(ws)
}

/// Why a request got no HTTP answer at all.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transport {
    Dns,
    Tls,
    Silent,
}

/// Read the cause out of the whole error chain: reqwest's own text only says
/// that sending the request failed.
pub fn transport_failure(error: &reqwest::Error) -> Transport {
    let mut text = String::new();
    let mut cause: Option<&dyn std::error::Error> = std::error::Error::source(error);
    while let Some(current) = cause {
        text.push_str(&current.to_string().to_ascii_lowercase());
        text.push('\n');
        cause = current.source();
    }
    if text.contains("dns error") || text.contains("failed to lookup address") {
        Transport::Dns
    } else if text.contains("certificate")
        || text.contains("tls")
        || text.contains("corrupt message")
    {
        Transport::Tls
    } else {
        Transport::Silent
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;
    use std::path::{Path, PathBuf};

    #[test]
    fn the_shared_list_names_exactly_these_routes() {
        #[derive(serde::Deserialize)]
        struct Route {
            method: String,
            path: String,
        }
        let shared: Vec<Route> =
            serde_json::from_str(include_str!("../../proto/daemon-routes.json")).unwrap();
        let shared: BTreeSet<_> = shared
            .into_iter()
            .map(|route| (route.method, route.path))
            .collect();
        let called: BTreeSet<_> = [
            ("WEBSOCKET", DAEMON_WS.to_owned()),
            ("GET", HEALTH.to_owned()),
            ("GET", RELEASE.to_owned()),
            ("POST", DEVICE_START.to_owned()),
            ("POST", DEVICE_POSSESSION.to_owned()),
            ("POST", DEVICE_POLL.to_owned()),
            ("DELETE", HOST_SELF.to_owned()),
            ("GET", MANIFEST.to_owned()),
            ("GET", MANIFEST_SIGNATURE.to_owned()),
            ("GET", INSTALL_SH.to_owned()),
            ("GET", INSTALL_PS1.to_owned()),
            ("GET", artifact("spawnd", "{target}")),
            ("GET", artifact("spawn-worker", "{target}")),
            ("GET", variant_artifact("spawnd", "{target}", "{variant}")),
            (
                "GET",
                variant_artifact("spawn-worker", "{target}", "{variant}"),
            ),
            ("POST", support_upload("{request_id}")),
        ]
        .into_iter()
        .map(|(method, path)| (method.to_owned(), path))
        .collect();
        assert_eq!(shared, called);
    }

    fn sources(dir: &Path, found: &mut Vec<PathBuf>) {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            if path.is_dir() {
                sources(&path, found);
            } else if path.extension().is_some_and(|extension| extension == "rs") {
                found.push(path);
            }
        }
    }

    #[test]
    fn no_other_file_spells_a_route() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("src");
        let mut files = Vec::new();
        sources(&root, &mut files);
        assert!(files.len() > 30, "the scan found the daemon's sources");
        let mut stray = Vec::new();
        for file in files {
            let name = file.file_name().unwrap().to_string_lossy().into_owned();
            if name == "routes.rs" || name.ends_with("_tests.rs") {
                continue;
            }
            let text = std::fs::read_to_string(&file)
                .unwrap()
                .replace("\r\n", "\n");
            let mut in_tests = false;
            let mut previous = "";
            for (number, line) in text.lines().enumerate() {
                if previous == "#[cfg(test)]" && line.starts_with("mod ") && line.ends_with('{') {
                    in_tests = true;
                }
                previous = line;
                if in_tests {
                    in_tests = line != "}";
                    continue;
                }
                if !line.trim_start().starts_with("//")
                    && ["\"/api/", "\"/ws/", "\"/healthz", "\"/install."]
                        .iter()
                        .any(|literal| line.contains(literal))
                {
                    stray.push(format!("{name}:{}: {}", number + 1, line.trim()));
                }
            }
        }
        assert!(
            stray.is_empty(),
            "routes belong in routes.rs:\n{}",
            stray.join("\n")
        );
    }
}
