//! `macro-server host`: the resident host service, started by
//! `macro-server-host.service` with the listener of `macro-server-host.socket`.
//!
//! Nothing here has a default value. A missing socket, configuration or
//! installation stops the service with an explanation. Messages never contain a
//! path, an account or an identifier.
use macro_server::{
    connect::{producer::Clock, session::RelayOrigin},
    host::{Host, HostError, ReplacementVerifier, UbuntuSystem},
    identity::ServerSpaceId,
};
use serde::Deserialize;
use std::{
    env,
    ffi::{OsStr, OsString},
    fmt,
    fs::OpenOptions,
    future::poll_fn,
    io::{self, Read},
    num::NonZeroU16,
    os::{
        fd::{FromRawFd, RawFd},
        linux::net::SocketAddrExt,
        unix::{
            ffi::OsStrExt,
            fs::{MetadataExt, OpenOptionsExt},
            net::{SocketAddr, UnixDatagram, UnixListener},
        },
    },
    path::{Path, PathBuf},
    process::ExitCode,
    task::Poll,
    time::{SystemTime, UNIX_EPOCH},
};
use tokio::signal::unix::{signal, SignalKind};

/// `EX_USAGE` from sysexits.h.
const USAGE: u8 = 64;
/// Another host or an installation holds the state directory. It may end soon.
const LOCKED: u8 = 73;
/// `EX_IOERR` from sysexits.h. The cause may be temporary.
const FAILED: u8 = 74;
/// `EX_CONFIG` from sysexits.h, listed in the unit's `RestartPreventExitStatus`.
const INVALID: u8 = 78;

const HELP: &str = "usage: macro-server host --state <directory> --config <file>";

/// First descriptor given by systemd, see `sd_listen_fds(3)`.
const LISTEN_FD: RawFd = 3;
const MAX_CONFIG: u64 = 4096;
const DAY_MS: i64 = 24 * 60 * 60 * 1000;

/// Decisions of the administrator, without a default value.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Config {
    v: u8,
    relay_origin: String,
    replacement_public_key: Option<String>,
    /// How long the data of a withdrawn space is kept.
    retention_days: NonZeroU16,
}

/// Why the service did not start, or stopped.
#[derive(Debug)]
enum Failure {
    /// What the administrator must provide or repair.
    Invalid(&'static str),
    Host(HostError),
    Io(&'static str, io::Error),
}

impl From<HostError> for Failure {
    fn from(error: HostError) -> Self {
        Self::Host(error)
    }
}

impl Failure {
    fn exit_code(&self) -> u8 {
        match self {
            Self::Host(HostError::Locked) => LOCKED,
            Self::Host(HostError::System(_) | HostError::Database(_)) | Self::Io(..) => FAILED,
            Self::Host(_) | Self::Invalid(_) => INVALID,
        }
    }
}

impl fmt::Display for Failure {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Invalid(reason) => write!(f, "HOST_NOT_CONFIGURED: {reason}"),
            Self::Host(error) => write!(f, "{}: {error}", error.code()),
            Self::Io(step, error) => write!(f, "HOST_SYSTEM_FAILED: {step}: {}", error.kind()),
        }
    }
}

struct SystemClock;

impl Clock for SystemClock {
    fn now(&self) -> i64 {
        // A clock before 1970 makes every challenge invalid, and purges nothing.
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .ok()
            .and_then(|elapsed| elapsed.as_millis().try_into().ok())
            .unwrap_or(0)
    }
}

/// Require both options exactly once.
fn parse(mut args: impl Iterator<Item = OsString>) -> Option<(PathBuf, PathBuf)> {
    let (mut state, mut config) = (None, None);
    while let Some(option) = args.next() {
        let slot = match option.to_str()? {
            "--state" => &mut state,
            "--config" => &mut config,
            _ => return None,
        };
        if slot.replace(PathBuf::from(args.next()?)).is_some() {
            return None;
        }
    }
    Some((state?, config?))
}

/// Only the account of the service may have written this file.
fn read_config(path: &Path) -> Result<(RelayOrigin, i64, ReplacementVerifier), Failure> {
    let file = OpenOptions::new()
        .read(true)
        // `O_NONBLOCK` only matters if the path is a pipe.
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| Failure::Invalid("the configuration file is missing or cannot be read"))?;
    let step = "reading the configuration";
    let metadata = file.metadata().map_err(|error| Failure::Io(step, error))?;
    // SAFETY: this call has no precondition and cannot fail.
    let uid = unsafe { libc::geteuid() };
    if !metadata.is_file() || metadata.uid() != uid || metadata.mode() & 0o022 != 0 {
        return Err(Failure::Invalid(
            "the configuration must be a regular file that only root can change",
        ));
    }
    let mut contents = Vec::new();
    file.take(MAX_CONFIG + 1)
        .read_to_end(&mut contents)
        .map_err(|error| Failure::Io(step, error))?;
    let invalid = Failure::Invalid(
        "the configuration must only contain v (1), relayOrigin (https://host), retentionDays (1 to 65535) and optional replacementPublicKey (Ed25519)",
    );
    if contents.len() as u64 > MAX_CONFIG {
        return Err(invalid);
    }
    let Ok(Config {
        v: 1,
        relay_origin,
        replacement_public_key,
        retention_days,
    }) = serde_json::from_slice(&contents)
    else {
        return Err(invalid);
    };
    let origin = RelayOrigin::parse(&relay_origin).map_err(|_| invalid)?;
    Ok((
        origin,
        i64::from(retention_days.get()) * DAY_MS,
        ReplacementVerifier::new(replacement_public_key)?,
    ))
}

fn socket_option(option: libc::c_int) -> Option<libc::c_int> {
    let mut value: libc::c_int = 0;
    let mut length = size_of::<libc::c_int>() as libc::socklen_t;
    // SAFETY: the kernel writes at most `length` bytes to `value`. A descriptor
    // that is closed or not a socket is only an error.
    let result = unsafe {
        libc::getsockopt(
            LISTEN_FD,
            libc::SOL_SOCKET,
            option,
            (&raw mut value).cast(),
            &raw mut length,
        )
    };
    (result == 0).then_some(value)
}

/// Take the only listener that systemd passed to this process. Call it once.
fn take_listener(pid: Option<&OsStr>, count: Option<&OsStr>) -> Result<UnixListener, Failure> {
    let missing = Failure::Invalid(
        "no listening socket was received. Start macro-server-host.socket, never this program directly",
    );
    // The variables may be inherited from another service.
    if pid != Some(OsStr::new(&std::process::id().to_string())) || count != Some(OsStr::new("1")) {
        return Err(missing);
    }
    for (option, expected) in [
        (libc::SO_DOMAIN, libc::AF_UNIX),
        (libc::SO_TYPE, libc::SOCK_STREAM),
        (libc::SO_ACCEPTCONN, 1),
    ] {
        if socket_option(option) != Some(expected) {
            return Err(missing);
        }
    }
    // SAFETY: the descriptor was just checked, and systemd gives it to this
    // process alone. Nothing else in this program refers to it.
    let listener = unsafe { UnixListener::from_raw_fd(LISTEN_FD) };
    // systemd passes it without `FD_CLOEXEC`. The tools must not inherit it.
    // SAFETY: this call only changes a flag of an open descriptor.
    if unsafe { libc::fcntl(LISTEN_FD, libc::F_SETFD, libc::FD_CLOEXEC) } != 0 {
        return Err(Failure::Io(
            "preparing the socket",
            io::Error::last_os_error(),
        ));
    }
    listener
        .set_nonblocking(true)
        .map_err(|error| Failure::Io("preparing the socket", error))?;
    Ok(listener)
}

/// Tell systemd about a state. Without `NOTIFY_SOCKET`, nobody waits for it.
fn notify(state: &str) -> io::Result<()> {
    let Some(path) = env::var_os("NOTIFY_SOCKET") else {
        return Ok(());
    };
    let address = match path.as_bytes().strip_prefix(b"@") {
        Some(name) => SocketAddr::from_abstract_name(name)?,
        None => SocketAddr::from_pathname(&path)?,
    };
    UnixDatagram::unbound()?
        .send_to_addr(state.as_bytes(), &address)
        .map(drop)
}

async fn serve(
    state: PathBuf,
    origin: RelayOrigin,
    retention_ms: i64,
    verifier: ReplacementVerifier,
    listener: UnixListener,
) -> Result<(), Failure> {
    let clock = SystemClock;
    let listener = tokio::net::UnixListener::from_std(listener)
        .map_err(|error| Failure::Io("preparing the socket", error))?;
    let mut host = Host::open(
        state,
        UbuntuSystem::new(),
        verifier,
        retention_ms,
        clock.now(),
    )
    .await?;
    // Until here and during the recovery, `SIGTERM` stops the process at once.
    // The recorded transitions are finished by the next start.
    let attention = |space: Option<ServerSpaceId>, error: HostError| match space {
        // The identifier is opaque and also names the unit.
        Some(space) => eprintln!(
            "macro-server: space {} needs attention: {}: {error}",
            space.as_str(),
            error.code()
        ),
        None => eprintln!(
            "macro-server: nothing was purged: {}: {error}",
            error.code()
        ),
    };
    for (space, error) in host.resume(clock.now()).await? {
        attention(Some(space), error);
    }
    let step = "watching the stop signals";
    let mut terminate =
        signal(SignalKind::terminate()).map_err(|error| Failure::Io(step, error))?;
    let mut interrupt =
        signal(SignalKind::interrupt()).map_err(|error| Failure::Io(step, error))?;
    let stop = poll_fn(|cx| {
        if terminate.poll_recv(cx).is_ready() || interrupt.poll_recv(cx).is_ready() {
            Poll::Ready(())
        } else {
            Poll::Pending
        }
    });
    // systemd waits for this message, so a failure to send it is a failure.
    notify("READY=1").map_err(|error| Failure::Io("notifying systemd", error))?;
    let served = host
        .serve_requests(&listener, &origin, &clock, stop, attention)
        .await;
    let _ = notify("STOPPING=1");
    let closed = host.close().await;
    served.map_err(|error| Failure::Io("accepting a connection", error))?;
    Ok(closed?)
}

fn execute(state: PathBuf, config: &Path) -> Result<(), Failure> {
    let listener = take_listener(
        env::var_os("LISTEN_PID").as_deref(),
        env::var_os("LISTEN_FDS").as_deref(),
    )?;
    let (origin, retention_ms, verifier) = read_config(config)?;
    // Keep the machine key out of core dumps.
    // SAFETY: this option takes one integer and touches no memory.
    if unsafe { libc::prctl(libc::PR_SET_DUMPABLE, 0, 0, 0, 0) } != 0 {
        return Err(Failure::Io(
            "protecting the memory",
            io::Error::last_os_error(),
        ));
    }
    tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(|error| Failure::Io("starting", error))?
        .block_on(serve(state, origin, retention_ms, verifier, listener))
}

pub fn run(args: impl Iterator<Item = OsString>) -> ExitCode {
    let Some((state, config)) = parse(args) else {
        eprintln!("{HELP}");
        return ExitCode::from(USAGE);
    };
    match execute(state, &config) {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("macro-server: {error}");
            ExitCode::from(error.exit_code())
        }
    }
}
