//! Command line of the server. The environment only locates the credentials that
//! systemd delivers. The identity and the root are always given explicitly.
use crate::UNAVAILABLE;
use macro_server::{
    error::SpaceError,
    identity::{effective_uid, ContextError, ServerSpaceId, SpaceContext},
    policy::{AdmissionError, PolicyGate},
    recovery::{resume_and_open, RecoveryError},
    vault::SpaceKey,
};
use std::{ffi::OsString, fmt, path::PathBuf, process::ExitCode};

/// `EX_USAGE` from sysexits.h.
const USAGE: u8 = 64;
/// `EX_IOERR` from sysexits.h. The cause may be temporary, so systemd may restart.
const STORAGE_FAILED: u8 = 74;
/// Another process owns the root. Like `INVALID_SPACE`, listed in the unit's
/// `RestartPreventExitStatus`.
const LOCKED_SPACE: u8 = 73;
/// `EX_CONFIG` from sysexits.h, listed in the unit's `RestartPreventExitStatus`.
const INVALID_SPACE: u8 = 78;

const HELP: &str = "usage: macro-server space --space-id <id> --root <path>";

/// Unchecked arguments of `space`.
#[derive(Debug, PartialEq, Eq)]
struct SpaceArgs {
    space_id: OsString,
    root: PathBuf,
}

/// Require each option exactly once, so that no value is ever guessed. The
/// arguments are never echoed.
fn parse(mut args: impl Iterator<Item = OsString>) -> Option<SpaceArgs> {
    if args.next()? != "space" {
        return None;
    }
    let (mut space_id, mut root) = (None, None);
    while let Some(option) = args.next() {
        let slot = match option.to_str()? {
            "--space-id" => &mut space_id,
            "--root" => &mut root,
            _ => return None,
        };
        if slot.replace(args.next()?).is_some() {
            return None;
        }
    }
    Some(SpaceArgs {
        space_id: space_id?,
        root: root?.into(),
    })
}

/// Why the space did not start.
#[derive(Debug)]
enum StartError {
    /// The policy of the host does not let this space open its storage.
    Policy(AdmissionError),
    Space(RecoveryError),
}

impl<E: Into<RecoveryError>> From<E> for StartError {
    fn from(error: E) -> Self {
        Self::Space(error.into())
    }
}

impl StartError {
    fn code(&self) -> &'static str {
        match self {
            Self::Policy(error) => error.code(),
            Self::Space(error) => error.code(),
        }
    }

    fn exit_code(&self) -> u8 {
        match self {
            Self::Space(RecoveryError::Space(SpaceError::Context(ContextError::Locked))) => {
                LOCKED_SPACE
            }
            Self::Space(RecoveryError::Space(SpaceError::Database(_)) | RecoveryError::Io(_)) => {
                STORAGE_FAILED
            }
            // Only the host can lift a refusal of its policy.
            Self::Policy(_) | Self::Space(_) => INVALID_SPACE,
        }
    }
}

impl fmt::Display for StartError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Policy(error) => error.fmt(f),
            Self::Space(error) => error.fmt(f),
        }
    }
}

/// Open and close the storage before stopping the runtime.
fn check_space(args: SpaceArgs) -> Result<ServerSpaceId, StartError> {
    let space_id = args
        .space_id
        .to_str()
        .ok_or(ContextError::InvalidId)
        .and_then(ServerSpaceId::parse)?;
    let space = SpaceContext::open(space_id.clone(), args.root, effective_uid())?.lock()?;
    // Keep only a lock guard through runtime shutdown and the final diagnostic.
    std::mem::forget(space.retain_lock());
    // Before the key and the storage. It admits no departure.
    PolicyGate::new(&space)
        .and_then(|gate| gate.storage())
        .map_err(StartError::Policy)?;
    let credentials =
        std::env::var_os("CREDENTIALS_DIRECTORY").ok_or(SpaceError::VaultUnavailable)?;
    forbid_tracing()?;
    let key = SpaceKey::from_credentials(credentials.as_ref())?;
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(sqlx::Error::Io)?
        .block_on(async {
            resume_and_open(space, key).await?.close().await;
            Ok(space_id)
        })
}

/// Keep the key out of core dumps and away from other processes of this user.
fn forbid_tracing() -> Result<(), SpaceError> {
    // SAFETY: this option takes one integer and touches no memory.
    let result = unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) };
    (result == 0)
        .then_some(())
        .ok_or(SpaceError::VaultUnavailable)
}

/// Run the command. No outcome is a success until a space can really be served.
pub fn run(args: impl Iterator<Item = OsString>) -> ExitCode {
    let Some(args) = parse(args) else {
        eprintln!("{HELP}");
        return ExitCode::from(USAGE);
    };
    match check_space(args) {
        Ok(space_id) => {
            eprintln!(
                "macro-server: the storage of space {} is valid, but the engine launch is not implemented.",
                space_id.as_str()
            );
            ExitCode::from(UNAVAILABLE)
        }
        Err(error) => {
            eprintln!("macro-server: {}: {error}", error.code());
            ExitCode::from(error.exit_code())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_words(words: &[&str]) -> Option<SpaceArgs> {
        parse(words.iter().map(OsString::from))
    }

    #[test]
    fn both_options_are_required_once_in_any_order() {
        let expected = SpaceArgs {
            space_id: "id".into(),
            root: "/root".into(),
        };
        for words in [
            ["space", "--space-id", "id", "--root", "/root"],
            ["space", "--root", "/root", "--space-id", "id"],
        ] {
            assert_eq!(parse_words(&words).as_ref(), Some(&expected));
        }
    }

    #[test]
    fn incomplete_repeated_or_unknown_arguments_are_refused() {
        for words in [
            &[][..],
            &["host"],
            &["--version"],
            &["space"],
            &["space", "--space-id", "id"],
            &["space", "--root", "/root"],
            &["space", "--space-id", "id", "--root"],
            &["space", "--space-id=id", "--root=/root"],
            &["space", "--space-id", "id", "--root", "/a", "--root", "/b"],
            &["space", "--space-id", "id", "--root", "/root", "extra"],
        ] {
            assert_eq!(parse_words(words), None, "{words:?}");
        }
    }
}
