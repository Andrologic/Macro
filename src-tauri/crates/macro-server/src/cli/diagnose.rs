//! `diagnose`: what can be proven about a space without changing it.
//!
//! The command takes no lock, creates no file and contacts nobody, so it can run
//! beside the service. The library opens a space only to use it: it takes the
//! lock, migrates and repairs. These checks are therefore separate readers of
//! the same formats. **They grant no right and never replace those of a start.**
//!
//! A message never contains a path, an identifier, an account or a value.
use macro_server::{identity::SpaceContext, policy::ClosedReason};
use std::io::Write;

mod confinement;
mod database;
mod files;
mod policy;
mod vault;

use database::{Database, Snapshot};
use policy::Policy;
use vault::Vault;

/// At least one check found a defect.
const DEFECT: u8 = 1;
/// `EX_TEMPFAIL` from sysexits.h: no defect, but a check has to be repeated.
const INCONCLUSIVE: u8 = 75;
/// Duration of the rights of a space after their validation.
const RIGHTS_MS: i64 = macro_server::connect::MANDATE_MS;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Status {
    /// Proven by this run.
    Ok,
    /// Proven wrong by this run.
    Defect,
    /// Out of reach of this command, or not attempted. The message says why.
    Unverified,
    /// Attempted without a conclusion, for instance during a change.
    Unknown,
}

/// Result of one check. The text is chosen here, never copied from an error.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Finding(Status, String);

fn ok(text: impl Into<String>) -> Finding {
    Finding(Status::Ok, text.into())
}

fn defect(text: impl Into<String>) -> Finding {
    Finding(Status::Defect, text.into())
}

fn unverified(text: impl Into<String>) -> Finding {
    Finding(Status::Unverified, text.into())
}

fn unknown(text: impl Into<String>) -> Finding {
    Finding(Status::Unknown, text.into())
}

#[derive(Default)]
struct Report(Vec<(&'static str, Finding)>);

impl Report {
    fn add(&mut self, check: &'static str, finding: Finding) {
        self.0.push((check, finding));
    }

    fn count(&self, status: Status) -> usize {
        self.0.iter().filter(|(_, found)| found.0 == status).count()
    }

    fn exit_code(&self) -> u8 {
        if self.count(Status::Defect) > 0 {
            DEFECT
        } else if self.count(Status::Unknown) > 0 {
            INCONCLUSIVE
        } else {
            0
        }
    }

    fn print(&self, output: &mut impl Write) -> std::io::Result<()> {
        for (check, Finding(status, text)) in &self.0 {
            let status = match status {
                Status::Ok => "ok",
                Status::Defect => "defect",
                Status::Unverified => "unverified",
                Status::Unknown => "unknown",
            };
            writeln!(output, "{status:<10}  {check:<20}  {text}")?;
        }
        writeln!(
            output,
            "{} ok, {} defects, {} unverified, {} unknown",
            self.count(Status::Ok),
            self.count(Status::Defect),
            self.count(Status::Unverified),
            self.count(Status::Unknown)
        )
    }
}

/// Print the report of a space whose identity and root were accepted.
pub(super) fn run(space: &SpaceContext) -> u8 {
    let report = diagnose(space);
    // A closed output changes nothing to the result.
    let _ = report.print(&mut std::io::stdout().lock());
    report.exit_code()
}

fn diagnose(space: &SpaceContext) -> Report {
    let mut report = Report::default();
    report.add("identity", ok("the account and the private root match"));
    // Before the key is in memory: one of these checks starts a program.
    let confinement = confinement::check(space);
    match policy::read(space) {
        Ok(policy) => {
            report.add("policy", describe(&policy));
            storage(space, &policy, &mut report);
        }
        // As at startup, a refused policy leaves the storage closed.
        Err(refusal) => {
            report.add("policy", defect(refusal.to_string()));
            for check in ["sqlite", "vault", "association", "models"] {
                report.add(check, unverified("not read, because the policy is refused"));
            }
        }
    }
    for (check, finding) in confinement {
        report.add(check, finding);
    }
    report
}

fn describe(policy: &Policy) -> Finding {
    ok(match policy.closed {
        None => "valid, departures are allowed by the host",
        Some(ClosedReason::AssociationRequired) => {
            "valid, departures are closed until the association"
        }
        Some(ClosedReason::Suspended) => "valid, departures are closed: the space is suspended",
        Some(ClosedReason::MachineAuthorizationWithdrawn) => {
            "valid, departures are closed: this machine may no longer receive guests"
        }
        Some(ClosedReason::Retired) => "valid, the space is retired",
    })
}

fn storage(space: &SpaceContext, policy: &Policy, report: &mut Report) {
    // SQLite needs a runtime.
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build();
    let Ok(runtime) = runtime else {
        for check in ["sqlite", "vault", "association", "models"] {
            report.add(
                check,
                unknown("the system refused the resources to read it"),
            );
        }
        return;
    };
    use macro_server::host::Kind;
    let kind = if policy.guest {
        Kind::Guest
    } else {
        Kind::Owner
    };
    let database = runtime.block_on(database::read(space, kind));
    // Read after the database: a secret is written before it is activated, and
    // removed only after its replacement or its revocation.
    let vault = Vault::read(space);
    let in_use = policy.account.is_some() || vault.entries().is_some_and(|count| count > 0);
    let snapshot = match &database {
        Database::Absent if in_use => {
            report.add(
                "sqlite",
                defect("the database of a space in use is missing or empty"),
            );
            None
        }
        Database::Absent => {
            report.add(
                "sqlite",
                unverified("no database yet, the first start creates it"),
            );
            None
        }
        Database::Refused(finding) => {
            report.add("sqlite", finding.clone());
            None
        }
        Database::Read {
            snapshot,
            history,
            integrity,
        } => {
            report.add("sqlite.identity", ok("the database belongs to this space"));
            report.add("sqlite.history", history.clone());
            report.add("sqlite.integrity", integrity.clone());
            snapshot.as_ref()
        }
    };
    for (check, finding) in vault.findings() {
        report.add(check, finding);
    }
    let Some(snapshot) = snapshot else {
        for check in ["association", "models"] {
            report.add(check, unverified("the database gives no usable state"));
        }
        return;
    };
    use macro_server::deployment::{available_bytes, RESERVED_BYTES};
    let disk = match available_bytes(&space.root().join("data")) {
        Ok(bytes) if bytes >= RESERVED_BYTES => ok(format!("{} MiB available", bytes / 1_048_576)),
        Ok(_) => defect("insufficient free space for new runs"),
        Err(_) => unknown("cannot measure free space"),
    };
    report.add("storage.free", disk);
    report.add(
        "runs.completed",
        ok(format!("{} completed runs", snapshot.completed_runs)),
    );
    report.add(
        "operations",
        match snapshot.uncertain_operations {
            0 => ok("no uncertain operations"),
            count => unverified(format!(
                "{count} uncertain operations require review before retrying"
            )),
        },
    );
    report.add("association", association(snapshot, policy, now_ms()));
    if snapshot.hold == "none" {
        report.add("association.key", instance_key(&vault));
    }
    report.add(
        "association.relay",
        unverified("the relay is not contacted"),
    );
    if policy.guest {
        report.add("models", macro_ai(snapshot));
    } else {
        let mut finding = connections(snapshot, &vault);
        if finding.0 == Status::Defect {
            // The two reads are not one: accept a contradiction only if the
            // connections are still the same after it.
            let again = runtime.block_on(database::read(space, kind));
            if !again.has_connections(snapshot) {
                finding = unknown("the connections changed during the check, repeat it");
            }
        }
        report.add("models", finding);
    }
    report.add("models.provider", unverified("no provider is contacted"));
}

fn association(snapshot: &Snapshot, policy: &Policy, now: i64) -> Finding {
    match snapshot.hold.as_str() {
        "none" => {}
        "restore" => return defect("the restored space waits for a new association"),
        _ if snapshot.account.is_some() => {
            return defect("Macro Connect withdrew this space: it stays closed for good")
        }
        _ => return defect("the space is not associated"),
    }
    match (&policy.account, &snapshot.account) {
        (None, _) => return defect("the host has not bound the account of this space"),
        (bound, account) if bound != account => {
            return defect("the host and the space name different accounts")
        }
        _ => {}
    }
    let Some(validated) = snapshot.rights_validated_at_ms else {
        return defect("the rights were never validated");
    };
    let now = now.max(snapshot.clock_floor_ms);
    if validated > now {
        return unknown("the rights were validated in the future, check the clock");
    }
    if now >= validated.saturating_add(RIGHTS_MS) {
        return defect("the rights expired, departures wait for Connect");
    }
    ok("recorded for the account of the host, with rights in force")
}

fn instance_key(vault: &Vault) -> Finding {
    match vault.has_instance_key() {
        None => unverified("the vault gives no usable state"),
        Some(false) => defect("the key of the instance is missing"),
        Some(true) => ok("the key of the instance is recorded in the vault"),
    }
}

/// A saved declaration must still name the same active provider destination.
fn connections(snapshot: &Snapshot, vault: &Vault) -> Finding {
    let settings = match &snapshot.settings {
        Ok(settings) => settings,
        Err(finding) => return finding.clone(),
    };
    if settings.default_model().is_none() {
        return unverified("no personal model is configured");
    }
    let mut kept = Vec::new();
    for (id, binding) in settings.bindings() {
        let Some(connection) = snapshot.connections.iter().find(|c| c.id == id) else {
            return defect("a configured model connection is missing");
        };
        if connection.binding != binding {
            return defect("a configured provider no longer matches its connection");
        }
        kept.push(connection);
    }
    let waiting = kept.iter().filter(|found| found.state != "active").count();
    if waiting > 0 {
        let total = kept.len();
        return defect(format!(
            "{waiting} of {total} model connections must be authorized again"
        ));
    }
    let Some(missing) = vault.missing_models(&kept) else {
        return unverified("the vault gives no usable state for the model connections");
    };
    if missing > 0 {
        return defect(format!("{missing} active model connections have no secret"));
    }
    ok(format!(
        "{} active model connections, each with its secret",
        kept.len()
    ))
}

/// A guest only uses Macro AI, under a limit recorded in its space.
fn macro_ai(snapshot: &Snapshot) -> Finding {
    match snapshot.macro_ai {
        None => unverified("the database is older than the limits of Macro AI"),
        Some((true, _)) => defect("the access of this guest to Macro AI was withdrawn"),
        Some((false, false)) => defect("no limit allows this guest to use Macro AI"),
        Some((false, true)) => ok("a limit of Macro AI is recorded for this guest"),
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_millis() as i64)
}

#[cfg(test)]
mod tests;
