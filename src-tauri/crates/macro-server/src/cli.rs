//! Command line of the server. The environment only locates the credentials that
//! systemd delivers. The identity and the root are always given explicitly.
use crate::UNAVAILABLE;
use macro_server::{
    connect::host_client::{association::AssociateError, reassociation},
    connect::local_access::Others,
    connect::service::{self, Composition, Event, Outlook, ServiceError, SystemClock},
    connect::Code,
    error::SpaceError,
    identity::{effective_uid, ContextError, ServerSpaceId, SpaceContext},
    lock::LockedSpace,
    policy::{AdmissionError, PolicyGate},
    recovery::{back_up, delete_run, restore, resume_and_open, RecoveryError},
    vault::SpaceKey,
};
use std::{
    ffi::{OsStr, OsString},
    fmt,
    path::PathBuf,
    process::ExitCode,
};
use tokio::runtime::Runtime;

mod access;
mod associate;
mod diagnose;
#[cfg(test)]
mod recipe;

/// `EX_USAGE` from sysexits.h.
const USAGE: u8 = 64;
/// `EX_IOERR` from sysexits.h. The cause may be temporary, so systemd may restart.
const STORAGE_FAILED: u8 = 74;
/// `EX_TEMPFAIL` from sysexits.h. Nothing is broken: run the command again.
const TRY_AGAIN: u8 = 75;
/// Another process owns the root. Like `INVALID_SPACE`, listed in the unit's
/// `RestartPreventExitStatus`.
const LOCKED_SPACE: u8 = 73;
/// `EX_CONFIG` from sysexits.h, listed in the unit's `RestartPreventExitStatus`.
const INVALID_SPACE: u8 = 78;

const HELP: &str = "usage: macro-server space --space-id <id> --root <path>
       macro-server associate --space-id <id> --root <path>
       macro-server check-device --space-id <id> --root <path>
       macro-server authorize-device --space-id <id> --root <path> [--revoke-others]
       macro-server withdraw --space-id <id> --root <path>
       macro-server resume --space-id <id> --root <path>
       macro-server diagnose --space-id <id> --root <path>
       macro-server archive-run --space-id <id> --root <path> --run-id <id> --to <directory>
       macro-server delete-run --space-id <id> --root <path> --run-id <id>
       macro-server backup --space-id <id> --root <path> --to <directory>
       macro-server restore --space-id <id> --root <path> --from <directory>
       macro-server host --state <directory> --config <file>";

#[derive(Debug, PartialEq, Eq)]
enum Action {
    /// Reads only, beside a running service. It never takes the lock.
    Diagnose,
    /// Shows the link, then gives the lock back before the host starts the space.
    Associate,
    Resume,
    /// Reads the code of a device, beside a running service.
    CheckDevice,
    Locked(LockedAction),
}

/// What needs the space for itself.
#[derive(Debug, PartialEq, Eq)]
enum LockedAction {
    Space,
    Withdraw,
    AuthorizeDevice(Others),
    ArchiveRun(String, PathBuf),
    DeleteRun(String),
    Backup(PathBuf),
    Restore(PathBuf),
}

/// Unchecked arguments of a command.
#[derive(Debug, PartialEq, Eq)]
struct SpaceArgs {
    action: Action,
    space_id: OsString,
    root: PathBuf,
}

/// Require each option exactly once, so that no value is ever guessed. The
/// arguments are never echoed.
fn parse(mut args: impl Iterator<Item = OsString>) -> Option<SpaceArgs> {
    let command = args.next()?;
    let mut run = None;
    let (mut space_id, mut root, mut directory) = (None, None, None);
    let mut others = Others::Keep;
    while let Some(option) = args.next() {
        if command == "authorize-device" && option == "--revoke-others" {
            if others == Others::Revoke {
                return None;
            }
            others = Others::Revoke;
            continue;
        }
        let slot = match option.to_str()? {
            "--space-id" => &mut space_id,
            "--root" => &mut root,
            "--run-id" if command == "archive-run" || command == "delete-run" => &mut run,
            "--to" if command == "backup" || command == "archive-run" => &mut directory,
            "--from" if command == "restore" => &mut directory,
            _ => return None,
        };
        if slot.replace(args.next()?).is_some() {
            return None;
        }
    }
    let directory = directory
        .map(PathBuf::from)
        .filter(|path| path.is_absolute());
    let run = run
        .and_then(|id| id.into_string().ok())
        .filter(|id| !id.is_empty());
    let action = match command.to_str()? {
        "space" => Action::Locked(LockedAction::Space),
        "diagnose" => Action::Diagnose,
        "associate" => Action::Associate,
        "resume" => Action::Resume,
        "withdraw" => Action::Locked(LockedAction::Withdraw),
        "check-device" => Action::CheckDevice,
        "authorize-device" => Action::Locked(LockedAction::AuthorizeDevice(others)),
        "archive-run" => Action::Locked(LockedAction::ArchiveRun(run?, directory?)),
        "delete-run" => Action::Locked(LockedAction::DeleteRun(run?)),
        "backup" => Action::Locked(LockedAction::Backup(directory?)),
        "restore" => Action::Locked(LockedAction::Restore(directory?)),
        _ => return None,
    };
    Some(SpaceArgs {
        action,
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
    /// The space was opened, then its service refused or ended.
    Service(Box<ServiceError>),
    Association(AssociateError),
    /// The access of a device was refused.
    Access(Code),
}

impl<E: Into<RecoveryError>> From<E> for StartError {
    fn from(error: E) -> Self {
        Self::Space(error.into())
    }
}

impl StartError {
    fn code(&self) -> &str {
        match self {
            Self::Policy(error) => error.code(),
            Self::Space(error) => error.code(),
            Self::Service(error) => error.code(),
            Self::Association(error) => error.code(),
            Self::Access(code) => code.as_str(),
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
            Self::Service(error) => match error.outlook() {
                Outlook::Unsupported => UNAVAILABLE,
                Outlook::Temporary => STORAGE_FAILED,
                Outlook::Permanent => INVALID_SPACE,
            },
            Self::Association(error) => associate::exit_code(error),
            Self::Access(code) if code.retryable() => STORAGE_FAILED,
            Self::Access(_) => INVALID_SPACE,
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
            Self::Service(error) => error.fmt(f),
            Self::Association(error) => error.fmt(f),
            Self::Access(code) => f.write_str(access::reason(*code)),
        }
    }
}

enum Done {
    /// Exit code of the report.
    Diagnosed(u8),
    Offline,
    /// Stopped by a signal, after its current work.
    Served,
    Opened(ServerSpaceId),
    Associated,
    /// This version could not serve the space that it would associate.
    Unsupported,
}

fn runtime() -> Result<Runtime, StartError> {
    Ok(tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(sqlx::Error::Io)?)
}

/// Before the key and the storage. It admits no departure.
fn check_policy(space: &LockedSpace) -> Result<macro_server::policy::Policy, StartError> {
    PolicyGate::new(space)
        .and_then(|gate| gate.storage())
        .map_err(StartError::Policy)
}

/// Account of an open personal space, the only one whose runs these commands handle.
fn open_owner(
    policy: &macro_server::policy::Policy,
) -> Result<&macro_server::host::Account, RecoveryError> {
    if policy.kind() != macro_server::host::Kind::Owner || policy.closed().is_some() {
        return Err(RecoveryError::AdmissionClosed);
    }
    policy.account().ok_or(RecoveryError::AccountMismatch)
}

/// Key that systemd delivers to this process.
fn space_key() -> Result<SpaceKey, SpaceError> {
    let credentials =
        std::env::var_os("CREDENTIALS_DIRECTORY").ok_or(SpaceError::VaultUnavailable)?;
    SpaceKey::from_credentials(credentials.as_ref())
}

/// Check the identity given to the process, before anything below the root.
fn open_context(space_id: &OsStr, root: PathBuf) -> Result<SpaceContext, ContextError> {
    let space_id = space_id
        .to_str()
        .ok_or(ContextError::InvalidId)
        .and_then(ServerSpaceId::parse)?;
    SpaceContext::open(space_id, root, effective_uid())
}

/// Open and close the storage before stopping the runtime. Without a composition,
/// `space` only validates its storage.
fn execute(
    action: LockedAction,
    context: SpaceContext,
    composition: Option<impl Composition>,
) -> Result<Done, StartError> {
    let space_id = context.space_id().clone();
    let space = context.lock()?;
    // Keep only a lock guard through runtime shutdown and the final diagnostic.
    std::mem::forget(space.retain_lock());
    let policy = check_policy(&space)?;
    forbid_tracing()?;
    runtime()?.block_on(async {
            match action {
                LockedAction::Space => {
                    let store = resume_and_open(space, space_key()?).await?;
                    let Some(composition) = composition else {
                        store.close().await;
                        return Ok(Done::Opened(space_id));
                    };
                    service::serve(store, SystemClock, composition, report)
                        .await
                        .map_err(|error| StartError::Service(Box::new(error)))?;
                    Ok(Done::Served)
                }
                LockedAction::Withdraw => {
                    let store = resume_and_open(space, space_key()?).await?;
                    let result = reassociation::withdraw(&store).await;
                    store.close().await;
                    result.map_err(|error| StartError::Association(AssociateError::Refused(error)))?;
                    eprintln!("macro-server: withdrawal acknowledged.");
                    Ok(Done::Offline)
                }
                LockedAction::AuthorizeDevice(others) => {
                    let account = open_owner(&policy)?;
                    // Read before the storage is opened, so that a refusal changes nothing.
                    let device = access::read(account)?;
                    let store = resume_and_open(space, space_key()?).await?;
                    let result = access::authorize(&store, account, &device, others).await;
                    store.close().await;
                    result?;
                    Ok(Done::Offline)
                }
                LockedAction::ArchiveRun(run, destination) => {
                    let account = open_owner(&policy)?;
                    macro_server::recovery::archive_run(space, account, &run, &destination).await?;
                    eprintln!("macro-server: the completed run folder was moved, its history was kept.");
                    Ok(Done::Offline)
                }
                LockedAction::DeleteRun(run) => {
                    delete_run(space, open_owner(&policy)?, &run).await?;
                    eprintln!("macro-server: the completed run was deleted, its receipts were kept.");
                    Ok(Done::Offline)
                }
                LockedAction::Backup(destination) => {
                    let report = back_up(space, &destination).await?;
                    eprintln!("macro-server: backup complete, {} files, {} bytes, {} omitted",
                        report.files, report.bytes, report.omitted.len());
                    Ok(Done::Offline)
                }
                LockedAction::Restore(source) => {
                    let report = restore(space, &source).await?;
                    eprintln!("macro-server: restored on hold, {} former instances, {} interrupted runs, {} uncertain operations, previous state read: {}",
                        report.former_instances.len(), report.interrupted_runs.len(),
                        report.uncertain_operations.len(), report.previous_state_read);
                    Ok(Done::Offline)
                }
            }
        })
}

/// Lines of the journal. Identifiers of runs and operations stay in the database.
fn report(event: Event) {
    match event {
        Event::HostUnavailable => {
            eprintln!("macro-server: the host does not answer yet, trying again");
        }
        Event::Resumed(report) => eprintln!(
            "macro-server: space resumed, {} interrupted runs, {} uncertain operations",
            report.interrupted_runs.len(),
            report.uncertain_operations.len()
        ),
        Event::Relay(Ok(())) => eprintln!("macro-server: connected to the relay"),
        Event::Relay(Err(code)) => {
            eprintln!("macro-server: the relay exchange failed, trying again: {code}");
        }
        Event::Withdrawn => eprintln!(
            "macro-server: access withdrawn: departures, mandates and connections are closed for good"
        ),
        Event::Acknowledged => eprintln!("macro-server: withdrawal acknowledged"),
        Event::AccountDeleted => eprintln!(
            "macro-server: account deleted: the host will remove the data of the space at the end of the retention"
        ),
        Event::NotRenewed(code) => eprintln!("macro-server: a mandate or the rights of the space were not renewed: {code}"),
        Event::Departures(tick) => eprintln!(
            "macro-server: departures: {} schedules refused, {} failures, clock behind: {}",
            tick.refused.len(),
            tick.failures.len(),
            tick.clock_untrusted
        ),
    }
}

/// Keep the key out of core dumps and away from other processes of this user.
fn forbid_tracing() -> Result<(), SpaceError> {
    // SAFETY: this option takes one integer and touches no memory.
    let result = unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) };
    (result == 0)
        .then_some(())
        .ok_or(SpaceError::VaultUnavailable)
}

/// Offline operations can finish even when the ordinary service is unavailable.
pub fn run(args: impl Iterator<Item = OsString>) -> ExitCode {
    ExitCode::from(status(args, service::qualified(), associate::PAIRING))
}

/// Exit code of the command. Only the system recipe, compiled with the tests,
/// gives another composition than the qualified one.
fn status(
    args: impl Iterator<Item = OsString>,
    composition: Option<impl Composition>,
    pairing: Option<associate::Pairing>,
) -> u8 {
    let Some(args) = parse(args) else {
        eprintln!("{HELP}");
        return USAGE;
    };
    let result = open_context(&args.space_id, args.root)
        .map_err(StartError::from)
        .and_then(|context| match args.action {
            Action::Diagnose => Ok(Done::Diagnosed(diagnose::run(&context))),
            Action::CheckDevice => access::check(&context).map(|()| Done::Offline),
            action @ (Action::Associate | Action::Resume) => match (composition, pairing) {
                (Some(composition), Some(pairing)) => {
                    associate::run(context, &composition, pairing, action == Action::Resume)
                }
                _ => Ok(Done::Unsupported),
            },
            Action::Locked(action) => execute(action, context, composition),
        });
    match result {
        Ok(Done::Diagnosed(code)) => code,
        Ok(Done::Offline | Done::Served | Done::Associated) => 0,
        Ok(Done::Unsupported) => {
            eprintln!(
                "macro-server: this version cannot associate a space yet. No link was created."
            );
            UNAVAILABLE
        }
        Ok(Done::Opened(space_id)) => {
            eprintln!(
                "macro-server: the storage of space {} is valid, but the engine launch is not implemented.",
                space_id.as_str()
            );
            UNAVAILABLE
        }
        Err(error) => {
            eprintln!("macro-server: {}: {error}", error.code());
            error.exit_code()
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
            action: Action::Locked(LockedAction::Space),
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
    fn association_and_transfer_commands_only_take_space_options() {
        for (command, action) in [
            ("associate", Action::Associate),
            ("withdraw", Action::Locked(LockedAction::Withdraw)),
            ("resume", Action::Resume),
        ] {
            let words = [command, "--space-id", "id", "--root", "/root"];
            assert_eq!(parse_words(&words).unwrap().action, action);
            for option in ["--to", "--from", "--label", "--proof", "--relay"] {
                let mut more = words.to_vec();
                more.extend([option, "/value"]);
                assert_eq!(parse_words(&more), None);
            }
        }
    }

    #[test]
    fn a_device_code_never_travels_in_the_arguments() {
        let words = ["authorize-device", "--space-id", "id", "--root", "/root"];
        let action = |words: &[&str]| parse_words(words).map(|args| args.action);
        let authorize = |others| Some(Action::Locked(LockedAction::AuthorizeDevice(others)));
        assert_eq!(action(&words), authorize(Others::Keep));
        let mut more = words.to_vec();
        more.push("--revoke-others");
        assert_eq!(action(&more), authorize(Others::Revoke));
        more.push("--revoke-others");
        assert_eq!(action(&more), None);
        for option in ["--code", "--account", "--revoke-others"] {
            let check = [
                "check-device",
                "--space-id",
                "id",
                "--root",
                "/root",
                option,
            ];
            assert_eq!(action(&check), None);
        }
        assert_eq!(
            action(&["check-device", "--space-id", "id", "--root", "/root"]),
            Some(Action::CheckDevice)
        );
    }

    #[test]
    fn moving_a_folder_needs_a_run_and_an_absolute_destination() {
        let mut args = vec![
            "archive-run",
            "--space-id",
            "id",
            "--root",
            "/root",
            "--to",
            "/private/archive",
        ];
        assert!(parse_words(&args).is_none());
        args.extend(["--run-id", "run-id"]);
        assert_eq!(
            parse_words(&args).unwrap().action,
            Action::Locked(LockedAction::ArchiveRun(
                "run-id".into(),
                "/private/archive".into()
            ))
        );
        args[6] = "relative";
        assert!(parse_words(&args).is_none());
    }

    #[test]
    fn deleting_a_run_needs_exactly_its_identifier() {
        let mut args = vec!["delete-run", "--space-id", "id", "--root", "/root"];
        assert!(parse_words(&args).is_none());
        args.extend(["--run-id", "run-id"]);
        assert_eq!(
            parse_words(&args).unwrap().action,
            Action::Locked(LockedAction::DeleteRun("run-id".into()))
        );
        args.extend(["--to", "/private/archive"]);
        assert!(parse_words(&args).is_none());
        let empty = [
            "delete-run",
            "--space-id",
            "id",
            "--root",
            "/root",
            "--run-id",
            "",
        ];
        assert!(parse_words(&empty).is_none());
    }

    #[test]
    fn incomplete_repeated_or_unknown_arguments_are_refused() {
        for words in [
            &[][..],
            &["host"],
            &["backup", "--space-id", "id", "--root", "/root"],
            &[
                "restore",
                "--space-id",
                "id",
                "--root",
                "/root",
                "--to",
                "/backup",
            ],
            &[
                "restore",
                "--space-id",
                "id",
                "--root",
                "/root",
                "--from",
                "relative",
            ],
            &[
                "space",
                "--space-id",
                "id",
                "--root",
                "/root",
                "--from",
                "/backup",
            ],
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
