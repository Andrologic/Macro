//! The ordinary service validates its locked storage. It then exits, because this
//! build has no qualified composition to serve the space.
//! `host` is the resident service of the machine.
#[cfg(target_os = "linux")]
mod cli;
#[cfg(target_os = "linux")]
mod host_cli;
// The HPKE binding of the tests names the library as its own crate.
#[cfg(all(test, target_os = "linux"))]
use macro_server::connect;

#[cfg(all(target_os = "linux", feature = "reference"))]
mod reference;

use std::process::ExitCode;

/// `EX_UNAVAILABLE` from sysexits.h.
const UNAVAILABLE: u8 = 69;

#[cfg(target_os = "linux")]
fn main() -> ExitCode {
    // Argentic starts this executable again to read confined archive content.
    match argentic_runtime::content_io::file_helper::initialize() {
        Ok(Some(code)) => std::process::exit(code),
        Ok(None) => {}
        Err(_) => {
            eprintln!("macro-server: cannot initialize the archive reader.");
            return ExitCode::FAILURE;
        }
    }
    #[cfg(feature = "reference")]
    if std::env::args_os().skip(1).eq(["reference"]) {
        return reference::run();
    }
    if std::env::args_os()
        .nth(1)
        .is_some_and(|name| name == "host")
    {
        return host_cli::run(std::env::args_os().skip(2));
    }
    cli::run(std::env::args_os().skip(1))
}

#[cfg(not(target_os = "linux"))]
fn main() -> ExitCode {
    eprintln!("macro-server: only Linux is supported.");
    ExitCode::from(UNAVAILABLE)
}
