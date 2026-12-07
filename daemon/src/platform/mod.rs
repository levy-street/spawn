//! Operating-system leaf operations.
//!
//! Filesystem security, atomic publication, terminal modes, browser launch,
//! process polling, and executable naming live here so feature modules do not
//! grow their own subtly different platform branches.

#![allow(dead_code)] // The shared surface is consumed incrementally by both binaries.

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
pub use unix::*;
#[cfg(windows)]
pub use windows::*;

/// What [`raise_open_file_limit`] found and left behind: the soft limit on
/// open files before and after, the hard ceiling it may not exceed (`None`
/// when the platform reports no ceiling), and whether the platform refused
/// the ask — a kernel maximum below the target, which is not the hard
/// limit — so the caller can say why `after` is short of what it wanted.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct OpenFileLimit {
    pub before: u64,
    pub after: u64,
    pub maximum: Option<u64>,
    pub refused: bool,
}

/// A Windows path as the shell and people read it. `std::fs::canonicalize`
/// returns the verbatim form (`\\?\C:\…`, `\\?\UNC\server\share\…`), which
/// Win32 file APIs accept and Explorer does not: it never starts a Run entry
/// that names one. A drive or UNC path loses the prefix. Anything else is
/// returned as given: a plain path, a verbatim path with no plain spelling
/// (`\\?\Volume{…}\…`), and one whose plain form would be MAX_PATH (260
/// UTF-16 units with its NUL) or longer, where only the verbatim form opens.
/// Pure string work, so every platform tests it.
pub fn plain_windows_path(path: &str) -> std::borrow::Cow<'_, str> {
    const MAX_PATH: usize = 260;
    let plain = if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = path.strip_prefix(r"\\?\") {
        let drive = rest.as_bytes();
        if drive.len() < 3
            || !drive[0].is_ascii_alphabetic()
            || drive[1] != b':'
            || drive[2] != b'\\'
        {
            return path.into();
        }
        rest.to_owned()
    } else {
        return path.into();
    };
    if plain.encode_utf16().count() >= MAX_PATH {
        return path.into();
    }
    plain.into()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn verbatim_paths_become_the_form_the_shell_starts() {
        let drive = r"\\?\C:\Users\someone\AppData\Local\spawn\instances\0a1b2c3d\spawnd.exe";
        assert_eq!(
            plain_windows_path(drive),
            r"C:\Users\someone\AppData\Local\spawn\instances\0a1b2c3d\spawnd.exe"
        );
        assert_eq!(
            plain_windows_path(r"\\?\UNC\fileserver\share\spawn\spawnd.exe"),
            r"\\fileserver\share\spawn\spawnd.exe"
        );
        assert_eq!(plain_windows_path(r"\\?\D:\"), r"D:\");
    }

    #[test]
    fn plain_and_unspellable_paths_are_left_as_given() {
        for path in [
            r"C:\spawn\spawnd.exe",
            r"\\fileserver\share\spawnd.exe",
            r"\\.\pipe\spawn-test",
            r"\\?\Volume{00000000-0000-0000-0000-000000000000}\spawnd.exe",
            r"\\?\GLOBALROOT\Device\HarddiskVolume1\spawnd.exe",
            r"\\?\C:",
            r"\\?\C:relative",
            "/home/someone/.local/bin/spawnd",
            "",
        ] {
            assert_eq!(plain_windows_path(path), path);
            assert!(matches!(
                plain_windows_path(path),
                std::borrow::Cow::Borrowed(_)
            ));
        }
    }

    #[test]
    fn a_path_too_long_for_the_plain_form_stays_verbatim() {
        let deep = format!(r"C:\{}\spawnd.exe", "d".repeat(250));
        assert!(deep.len() >= 260);
        let verbatim = format!(r"\\?\{deep}");
        assert_eq!(plain_windows_path(&verbatim), verbatim);
        // One unit under MAX_PATH still fits with its NUL.
        let fits = format!(r"C:\{}", "f".repeat(259 - 3));
        assert_eq!(fits.len(), 259);
        assert_eq!(plain_windows_path(&format!(r"\\?\{fits}")), fits);
    }

    #[cfg(unix)]
    #[test]
    fn the_open_file_limit_rises_to_the_target_and_never_falls() {
        use rustix::process::{getrlimit, setrlimit, Resource, Rlimit};
        let current = getrlimit(Resource::Nofile);
        let soft = current.current.unwrap_or(u64::MAX);
        let hard = current.maximum.unwrap_or(u64::MAX);
        // Asking for less than we already have changes nothing.
        let unchanged = super::raise_open_file_limit(soft.saturating_sub(1)).unwrap();
        assert_eq!((unchanged.before, unchanged.after), (soft, soft));
        // Lower our own soft limit a little, then prove the raise brings it
        // back: this way the setrlimit path runs on every host, including
        // one whose soft limit already equals its hard limit. The margin is
        // small enough that the other tests in this process never notice.
        let lowered = soft.saturating_sub(64);
        setrlimit(
            Resource::Nofile,
            Rlimit {
                current: Some(lowered),
                maximum: current.maximum,
            },
        )
        .unwrap();
        let raised = super::raise_open_file_limit(soft.min(hard)).unwrap();
        assert_eq!((raised.before, raised.after), (lowered, soft), "{raised:?}");
        assert!(!raised.refused, "{raised:?}");
        assert_eq!(
            getrlimit(Resource::Nofile).current.unwrap_or(u64::MAX),
            soft
        );
        // Asking for more than a finite hard limit allows raises to the hard
        // limit and reports it as the ceiling, not as a refusal. An unlimited
        // hard limit (every Mac by default) has no such ceiling to hit: a
        // request above RLIM_INFINITY is EINVAL there, so the probe is skipped.
        if let Some(finite_hard) = current.maximum {
            let capped = super::raise_open_file_limit(finite_hard + 1).unwrap();
            assert_eq!(capped.after, finite_hard, "{capped:?}");
            assert!(!capped.refused, "{capped:?}");
        }
        // Leave the process as it was found; the other tests share it.
        setrlimit(
            Resource::Nofile,
            Rlimit {
                current: Some(soft),
                maximum: current.maximum,
            },
        )
        .unwrap();
    }

    use std::path::Path;

    #[test]
    fn executable_names_use_the_target_suffix() {
        assert_eq!(
            executable_name("spawnd"),
            std::ffi::OsString::from(format!("spawnd{}", std::env::consts::EXE_SUFFIX))
        );
        assert_eq!(
            executable_name("spawn-worker"),
            std::ffi::OsString::from(format!("spawn-worker{}", std::env::consts::EXE_SUFFIX))
        );
    }

    #[test]
    fn executable_variant_inserts_tag_before_suffix() {
        let live = Path::new(if cfg!(windows) {
            "C:\\spawn\\spawnd.exe"
        } else {
            "/opt/spawn/spawnd"
        });
        let expected = if cfg!(windows) {
            Path::new("C:\\spawn\\spawnd.prev.exe")
        } else {
            Path::new("/opt/spawn/spawnd.prev")
        };
        assert_eq!(executable_variant(live, "prev").unwrap(), expected);
    }

    #[cfg(unix)]
    #[test]
    fn directory_sync_accepts_a_capability_directory_handle() {
        let temporary = tempfile::tempdir().unwrap();
        create_private_dir_all(temporary.path()).unwrap();
        let directory = open_private_dir(temporary.path()).unwrap();

        fsync_dir(&directory).unwrap();
    }
}
