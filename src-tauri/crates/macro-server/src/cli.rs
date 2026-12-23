//! Command line of the server. Nothing is read from the environment.
use crate::UNAVAILABLE;
use macro_server::{
    identity::{effective_uid, ContextError, ServerSpaceId, SpaceContext},
    lock::LockedSpace,
};
use std::{ffi::OsString, path::PathBuf, process::ExitCode};

/// `EX_USAGE` from sysexits.h.
const USAGE: u8 = 64;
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

fn open_space(args: SpaceArgs) -> Result<LockedSpace, ContextError> {
    let space_id = args
        .space_id
        .to_str()
        .ok_or(ContextError::InvalidId)
        .and_then(ServerSpaceId::parse)?;
    let space = SpaceContext::open(space_id, args.root, effective_uid())?.lock()?;
    space.engine_space()?;
    Ok(space)
}

/// Run the command. No outcome is a success until a space can really be served.
pub fn run(args: impl Iterator<Item = OsString>) -> ExitCode {
    let Some(args) = parse(args) else {
        eprintln!("{HELP}");
        return ExitCode::from(USAGE);
    };
    match open_space(args) {
        Ok(space) => {
            eprintln!(
                "macro-server: the context of space {} is valid, but the engine launch is not implemented.",
                space.context().space_id().as_str()
            );
            ExitCode::from(UNAVAILABLE)
        }
        Err(error) => {
            eprintln!("macro-server: {}: {error}", error.code());
            ExitCode::from(match error {
                ContextError::Locked => LOCKED_SPACE,
                _ => INVALID_SPACE,
            })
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
