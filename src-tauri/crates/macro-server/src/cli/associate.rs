//! `macro-server associate`: show the link of a new offer, wait for the owner to
//! confirm it, then have the host start the space. `macro-server-setup` runs it
//! under the account of the space, with the key that systemd unseals.
//!
//! The link is the only thing written to the standard output. It holds a secret, so
//! that output must be a terminal or a pipe, never a journal.
use super::{
    check_policy, forbid_tracing, runtime, space_key, Done, StartError, INVALID_SPACE,
    STORAGE_FAILED, TRY_AGAIN, UNAVAILABLE,
};
use macro_server::{
    connect::{
        association_store::AssociationError,
        host_client::{
            association::{associate, resume, AssociateError, EncryptionKeys, Event, Outcome},
            ActiveOwner,
        },
        hpke::Suite,
        sealed::SealedSuite,
        service::{self, Composition, SystemClock},
        Check,
    },
    error::SpaceError,
    identity::{ContextError, SpaceContext},
    policy::AdmissionError,
    recovery::resume_and_open,
};
use std::io::{self, Write};
use tokio::{
    signal::unix::{signal, SignalKind},
    sync::watch,
};

/// What an offer needs besides the composition of the service.
pub(super) struct Pairing {
    /// Name of the machine that the owner confirms, the one that the service gives.
    pub(super) label: fn() -> String,
    /// Creates the encryption pair of the space.
    pub(super) keys: fn() -> Check<EncryptionKeys>,
}

/// The offer and the resident service use the same label and HPKE suite.
pub(super) const PAIRING: Option<Pairing> = Some(Pairing {
    label: service::server_label,
    keys: || {
        let suite = Suite::generate()?;
        Ok((suite.public_key().to_owned(), suite.export()?))
    },
});

pub(super) fn run(
    context: SpaceContext,
    composition: &impl Composition,
    pairing: Pairing,
    restored: bool,
) -> Result<Done, StartError> {
    let space_id = context.space_id().clone();
    let runtime = runtime()?;
    // Unlike the other commands, nothing here may retain the lock.
    let space = match context.lock() {
        Ok(space) => space,
        // The service holds it, so an earlier run may have succeeded.
        Err(ContextError::Locked)
            if !restored && runtime.block_on(ActiveOwner::discover(&space_id)).is_ok() =>
        {
            eprintln!("macro-server: the space is already associated and running.");
            return Ok(Done::Associated);
        }
        Err(error) => return Err(error.into()),
    };
    check_policy(&space)?;
    forbid_tracing()?;
    let outcome = runtime.block_on(async {
        let stop = stop_signals().map_err(sqlx::Error::Io)?;
        let store = resume_and_open(space, space_key()?).await?;
        let label = (pairing.label)();
        let display = |event| show(event, &label);
        if restored {
            return resume(
                store,
                &label,
                &SystemClock,
                composition,
                pairing.keys,
                stop,
                display,
            )
            .await
            .map_err(StartError::Association);
        }
        associate(
            store,
            &label,
            &SystemClock,
            composition,
            pairing.keys,
            stop,
            display,
        )
        .await
        .map_err(StartError::Association)
    })?;
    eprintln!(
        "macro-server: {}",
        match outcome {
            Outcome::Associated => "the space is associated and running.",
            Outcome::Resumed => "the association was already recorded. The space is running.",
        }
    );
    Ok(Done::Associated)
}

fn show(event: Event, label: &str) {
    match event {
        Event::Link {
            url,
            expires_at,
            offer_sha256,
        } => {
            let mut output = io::stdout().lock();
            if writeln!(output, "{url}")
                .and_then(|()| output.flush())
                .is_err()
            {
                eprintln!("macro-server: the link cannot be shown. Stop this command.");
            }
            eprintln!(
                "macro-server: keep this terminal open. Anyone with this link can take the server. Do not share it.\n\
                 In Macro Desktop, go to Settings → Macro Connect → Associate a server.\n\
                 Sign in on the same relay and paste the private link above.\n\
                 Confirm before {expires_at} only if the machine and offer fingerprint match.\n\
                 Machine: {label}\nOffer SHA-256:\n{offer_sha256}"
            );
        }
        Event::Waiting(code) => eprintln!(
            "macro-server: {code}: confirmed, waiting for proof of withdrawal. Checking again in 10 seconds."
        ),
        Event::Relay(Ok(())) => eprintln!("macro-server: the relay answers again."),
        Event::Relay(Err(_)) => {
            eprintln!("macro-server: the relay does not answer, trying again.");
        }
        Event::Rejected(code) => {
            eprintln!("macro-server: a confirmation was refused: {code}. Paste the same link again while it is valid.");
        }
    }
}

pub(super) fn exit_code(error: &AssociateError) -> u8 {
    match error {
        AssociateError::Expired | AssociateError::Interrupted => TRY_AGAIN,
        AssociateError::Unbound(_)
        | AssociateError::Refused(AssociationError::Space(AdmissionError::Space(
            SpaceError::Database(_),
        ))) => STORAGE_FAILED,
        AssociateError::Refused(AssociationError::Refused(code)) => match code.as_str() {
            "capability_unavailable" | "unsupported_version" => UNAVAILABLE,
            _ if code.retryable() => STORAGE_FAILED,
            _ => INVALID_SPACE,
        },
        AssociateError::Refused(_) | AssociateError::Unsettled(_) => INVALID_SPACE,
    }
}

/// True once the command should stop. A closed terminal counts as a request.
fn stop_signals() -> io::Result<watch::Receiver<bool>> {
    let mut terminate = signal(SignalKind::terminate())?;
    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut hangup = signal(SignalKind::hangup())?;
    let (stop, receiver) = watch::channel(false);
    tokio::spawn(async move {
        tokio::select! {
            _ = terminate.recv() => {}
            _ = interrupt.recv() => {}
            _ = hangup.recv() => {}
        }
        eprintln!("macro-server: stopping.");
        stop.send_replace(true);
    });
    Ok(receiver)
}

#[cfg(test)]
mod tests {
    use super::*;
    use macro_server::connect::Code;

    #[test]
    fn the_exit_code_tells_what_to_do_next() {
        let refused = |code| AssociateError::Refused(Code(code).into());
        for (error, expected) in [
            (AssociateError::Expired, 75),
            (AssociateError::Interrupted, 75),
            (AssociateError::Unbound(Code("unavailable")), 74),
            (refused("unavailable"), 74),
            (refused("unsupported_version"), 69),
            (refused("already_associated"), 78),
            (AssociateError::Unsettled("unavailable"), 78),
        ] {
            assert_eq!(exit_code(&error), expected, "{error}");
        }
    }
}
