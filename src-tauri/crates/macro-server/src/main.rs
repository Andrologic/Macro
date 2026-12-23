//! Reserved entry point for Macro Server. Mission C2 adds the actual host.
use macro_engine as _;
use std::process::ExitCode;

/// `EX_UNAVAILABLE` from sysexits.h.
const UNAVAILABLE: u8 = 69;

fn main() -> ExitCode {
    eprintln!("macro-server cannot run any system yet: the server host is not implemented.");
    ExitCode::from(UNAVAILABLE)
}
