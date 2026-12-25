//! Boundary with the relay. Nothing here opens a connection.
//!
//! The routes are a **proposal to validate with the relay**: no deployed relay
//! is known to serve them. They are separate from the v2 routes, whose
//! enumerations stay unchanged.
use super::{
    canonical::typed,
    ensure,
    rights::Device,
    session::{is_opaque_id, RelayOrigin, Secret, ServiceSession},
    Check, Code, CONTRACT,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::future::Future;

/// Prefix of every route.
pub const PREFIX: &str = "/pilot/v2/macro-server";
/// Largest accepted body: one sealed envelope and its delivery fields.
pub const BODY_BYTES: usize = 270_336;
/// Longest wait of a poll, as in the existing transport.
pub const POLL_MS: i64 = 25_000;
/// Pause between two reads of the revocations while Connect is reachable.
pub const REVOCATION_POLL_MS: i64 = 30_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Method {
    Get,
    Post,
}

/// What a route requires from its caller.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Access {
    /// Neither account nor instance yet.
    Open,
    /// Signature over a challenge, in the body.
    Proof,
    /// `Authorization: Bearer` with the service session of this instance.
    Session,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route<'a> {
    /// Contracts the relay supports.
    Support,
    OfferChallenge,
    OfferRegister,
    ReplacementOffer {
        instance: &'a str,
    },
    Replacement {
        instance: &'a str,
    },
    OfferPoll {
        association: &'a str,
    },
    OfferDecision {
        association: &'a str,
    },
    SessionChallenge {
        instance: &'a str,
    },
    SessionOpen {
        instance: &'a str,
    },
    RevocationChallenge {
        instance: &'a str,
    },
    Revocation {
        instance: &'a str,
    },
    Recovery {
        instance: &'a str,
    },
    /// Proof of the rights of a space that has no mandate to renew.
    SpaceRights {
        instance: &'a str,
    },
    /// `rights.publish`, `mandate.sync` and `mandate.validate`.
    Message {
        instance: &'a str,
    },
    Poll {
        instance: &'a str,
    },
    Authorize {
        instance: &'a str,
        delivery: &'a str,
    },
    Result {
        instance: &'a str,
        delivery: &'a str,
    },
}

impl Route<'_> {
    pub fn method(self) -> Method {
        match self {
            Self::Support => Method::Get,
            _ => Method::Post,
        }
    }

    pub fn access(self) -> Access {
        match self {
            Self::RevocationChallenge { .. }
            | Self::Support
            | Self::OfferChallenge
            | Self::SessionChallenge { .. } => Access::Open,
            Self::Revocation { .. }
            | Self::ReplacementOffer { .. }
            | Self::OfferRegister
            | Self::SessionOpen { .. } => Access::Proof,
            _ => Access::Session,
        }
    }

    /// Path relative to the configured origin. Identifiers are checked first.
    pub fn path(self) -> Check<String> {
        let segment = |id: &str| ensure(is_opaque_id(id), "validation_failed");
        let instance_path = |instance: &str, tail: &str| {
            segment(instance)?;
            Ok(format!("{PREFIX}/instances/{instance}/{tail}"))
        };
        match self {
            Self::Support => Ok(PREFIX.to_owned()),
            Self::OfferChallenge => Ok(format!("{PREFIX}/offers/challenges")),
            Self::ReplacementOffer { instance } => instance_path(instance, "offers"),
            Self::Replacement { instance } => instance_path(instance, "replacement"),
            Self::OfferRegister => Ok(format!("{PREFIX}/offers")),
            Self::OfferPoll { association } | Self::OfferDecision { association } => {
                segment(association)?;
                let action = if matches!(self, Self::OfferPoll { .. }) {
                    "poll"
                } else {
                    "decision"
                };
                Ok(format!("{PREFIX}/offers/{association}/{action}"))
            }
            Self::SessionChallenge { instance } => instance_path(instance, "sessions/challenges"),
            Self::SessionOpen { instance } => instance_path(instance, "sessions"),
            Self::RevocationChallenge { instance } => {
                instance_path(instance, "revocation/challenges")
            }
            Self::Revocation { instance } => instance_path(instance, "revocation"),
            Self::Recovery { instance } => instance_path(instance, "recovery"),
            Self::SpaceRights { instance } => instance_path(instance, "space-rights"),
            Self::Message { instance } => instance_path(instance, "messages"),
            Self::Poll { instance } => instance_path(instance, "deliveries/poll"),
            Self::Authorize { instance, delivery } => {
                segment(delivery)?;
                instance_path(instance, &format!("deliveries/{delivery}/authorize"))
            }
            Self::Result { instance, delivery } => {
                segment(delivery)?;
                instance_path(instance, &format!("deliveries/{delivery}/result"))
            }
        }
    }
}

/// The offer credential must never be sent to a service route or vice versa.
#[derive(Clone, Copy)]
pub enum Credential<'a> {
    Offer(&'a Secret),
    Instance(&'a ServiceSession),
}

impl Credential<'_> {
    pub(super) fn token(&self, route: Route<'_>) -> Check<&Secret> {
        match (self, route) {
            (Self::Offer(token), Route::OfferPoll { .. } | Route::OfferDecision { .. }) => {
                Ok(token)
            }
            (_, Route::OfferPoll { .. } | Route::OfferDecision { .. }) => Err(Code("unauthorized")),
            (Self::Instance(session), _) if route.access() == Access::Session => {
                Ok(session.token())
            }
            _ => Err(Code("unauthorized")),
        }
    }
}

/// Request for the transport. `session` is present exactly when the route
/// requires one.
#[derive(Clone, Copy)]
pub struct RelayRequest<'a> {
    pub origin: &'a RelayOrigin,
    pub route: Route<'a>,
    pub session: Option<Credential<'a>>,
    pub body: &'a [u8],
}

pub struct RelayReply {
    pub status: u16,
    pub body: Vec<u8>,
}

/// The two failures have different consequences for a mutation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TransportError {
    /// The request was certainly not sent.
    Offline,
    /// The answer was lost. The relay may have handled the request.
    Interrupted,
}

/// HTTPS client of the relay. An implementation must check the certificate,
/// refuse redirects and proxies, never retry by itself, stop reading at
/// [`BODY_BYTES`] and keep bodies and tokens out of its logs.
pub trait RelayTransport {
    fn send(
        &self,
        request: RelayRequest<'_>,
    ) -> impl Future<Output = Result<RelayReply, TransportError>> + Send;
}

/// Contracts announced by the relay. Unknown fields are ignored so that a later
/// relay can add some.
#[derive(Deserialize)]
struct Support {
    contracts: Vec<String>,
    #[serde(default)]
    extensions: Vec<String>,
}

/// Require this exact contract. An older relay answers 404 or another list.
pub fn negotiate(reply: &RelayReply) -> Check {
    extensions(reply).map(|_| ())
}

/// Optional proofs of the rights of the space that this relay can give.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub(super) struct Extensions {
    /// With the renewal of a mandate.
    pub space_rights: bool,
    /// Alone, on [`Route::SpaceRights`].
    pub space_renewal: bool,
}

pub(super) fn extensions(reply: &RelayReply) -> Check<Extensions> {
    ensure(reply.status != 503 && reply.status != 429, "unavailable")?;
    ensure(reply.status == 200, "unsupported_version")?;
    let support: Support =
        serde_json::from_slice(&reply.body).map_err(|_| Code("unsupported_version"))?;
    ensure(
        support.contracts.iter().any(|name| name == CONTRACT),
        "unsupported_version",
    )?;
    let announces = |wanted: &str| support.extensions.iter().any(|name| name == wanted);
    Ok(Extensions {
        space_rights: announces("macro-server-space-rights-1"),
        space_renewal: announces("macro-server-space-renewal-1"),
    })
}

/// Decode a successful answer, or map its status to a contract code.
pub fn decode<T: serde::de::DeserializeOwned>(reply: &RelayReply) -> Check<T> {
    match reply.status {
        200 | 201 => {}
        401 => return Err(Code("unauthorized")),
        403 => return Err(Code("forbidden")),
        404 => return Err(Code("not_found")),
        429 | 500..=599 => return Err(Code("unavailable")),
        _ => return Err(Code("validation_failed")),
    }
    ensure(reply.body.len() <= BODY_BYTES, "message_too_large")?;
    let value: Value =
        serde_json::from_slice(&reply.body).map_err(|_| Code("validation_failed"))?;
    typed(&value).map_err(|_| Code("validation_failed"))
}

/// One request waiting for this instance. The relay derives `actor` from the
/// device session, never from the client's body.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Delivery {
    pub contract: String,
    pub delivery_id: String,
    pub actor: Device,
    pub message: Value,
}

/// Final check of the relay, valid for a few seconds.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Authorization {
    pub contract: String,
    pub execute_before: String,
}

/// Answer to a delivery.
#[derive(Serialize)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub enum DeliveryAnswer<'a> {
    /// Sealed answer, which may itself be a refusal.
    Answered {
        contract: &'a str,
        message: &'a Value,
    },
    /// The envelope could not be trusted, so nothing can be sealed for its
    /// sender. The client must not read this code as an authenticated answer.
    Refused { contract: &'a str, code: &'a str },
}
