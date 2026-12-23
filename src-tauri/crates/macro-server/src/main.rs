//! Macro Server entry point. `space` checks its identity and private root, then
//! stops: the storage lock (C3) and the shared launch (C1) are not connected.
#[cfg(target_os = "linux")]
mod cli;
#[cfg(target_os = "linux")]
mod identity;

use std::process::ExitCode;

/// `EX_UNAVAILABLE` from sysexits.h.
const UNAVAILABLE: u8 = 69;

#[cfg(target_os = "linux")]
fn main() -> ExitCode {
    cli::run(std::env::args_os().skip(1))
}

#[cfg(not(target_os = "linux"))]
fn main() -> ExitCode {
    eprintln!("macro-server: only Linux is supported.");
    ExitCode::from(UNAVAILABLE)
}
