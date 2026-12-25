//! `macro-server check-device` and `authorize-device`: give the owner access again
//! from the machine. `macro-server-setup recover-access` runs both under the account
//! of the space. The code of the device comes from the standard input.
use super::{open_owner, StartError};
use macro_server::{
    connect::{
        local_access::{grant_access, DeviceCode, Others, MAX_CODE},
        service, Code,
    },
    host::Account,
    identity::SpaceContext,
    policy::PolicyGate,
    store::SpaceStore,
};
use std::io::{self, Read, Write};

/// Read a code that belongs to this account.
pub(super) fn read(account: &Account) -> Result<DeviceCode, StartError> {
    let mut text = String::new();
    // Room for the line breaks that a messaging application added.
    io::stdin()
        .take(2 * MAX_CODE as u64)
        .read_to_string(&mut text)
        .map_err(|_| StartError::Access(Code("validation_failed")))?;
    let device = DeviceCode::parse(&text).map_err(StartError::Access)?;
    if !device.belongs_to(account) {
        return Err(StartError::Access(Code("not_found")));
    }
    Ok(device)
}

/// Show what the code names, before the service has to stop. Nothing is changed.
pub(super) fn check(context: &SpaceContext) -> Result<(), StartError> {
    let policy = PolicyGate::inspect(context).map_err(StartError::Policy)?;
    let device = read(open_owner(&policy)?)?;
    show(&format!("{}\n{}", device.label(), device.check()))
}

pub(super) async fn authorize(
    store: &SpaceStore,
    account: &Account,
    device: &DeviceCode,
    others: Others,
) -> Result<(), StartError> {
    let label = service::server_label();
    let granted = grant_access(store, account, device, others, &label)
        .await
        .map_err(StartError::Access)?;
    show(&granted.code)?;
    eprintln!(
        "macro-server: access recorded for this device, {} other devices revoked. Check of this server: {}",
        granted.revoked, granted.check
    );
    Ok(())
}

fn show(text: &str) -> Result<(), StartError> {
    let mut output = io::stdout().lock();
    // Repeating the command gives the same text.
    writeln!(output, "{text}")
        .and_then(|()| output.flush())
        .map_err(|_| StartError::Access(Code("unavailable")))
}

pub(super) fn reason(code: Code) -> &'static str {
    match code.as_str() {
        "validation_failed" => "this is not a complete device code of Macro Desktop",
        "not_found" => "this device uses another account or another relay than this server",
        "session_revoked" => {
            "this session of the device was revoked. Sign out of Macro Connect in Macro Desktop, sign in again, then use its new code"
        }
        "admission_closed" => "the space is on hold, suspended or withdrawn",
        "key_reused" => "the key of this device belongs to this server",
        "identity_mismatch" => "the association of this space does not match its account",
        _ => "the access could not be recorded, try again",
    }
}
