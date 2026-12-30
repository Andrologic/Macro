//! What Macro Server expects from Macro AI. The real protocol is not decided, so
//! the only implementation here is the one that refuses everything.
use crate::vault::SecretValue;
use std::future::Future;
use zeroize::Zeroizing;

/// Instance that asks for its own access. Macro AI must check by itself that the
/// operator still authorizes this server to receive guests.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ServiceInstance {
    pub space_id: String,
    pub relay_origin: String,
    pub account_id: String,
    pub instance_id: String,
}

/// Access of one instance, erased when dropped. It has no `Debug`.
pub struct ServiceCredential(Zeroizing<Vec<u8>>);

impl ServiceCredential {
    pub fn new(value: Vec<u8>) -> Self {
        Self(Zeroizing::new(value))
    }

    pub(super) fn expose(&self) -> &[u8] {
        &self.0
    }
}

/// Content of one call. It is never stored and never logged.
#[derive(Clone, Copy)]
pub struct ServiceCall<'a> {
    /// Unique in the space. The service may use it to recognize a call.
    pub call_id: &'a str,
    /// The only run that this content belongs to.
    pub system_id: &'a str,
    /// Maximum already reserved in this exact unit. Enforce it at the service.
    pub maximum_units: u64,
    pub unit: &'a str,
    pub body: &'a [u8],
}

pub struct ServiceAnswer {
    pub body: Vec<u8>,
    /// Consumption in the unit of the limit. `None` if the service gave none.
    pub units: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ServiceFailure {
    /// Certain: the request was not processed and consumed nothing.
    Unavailable,
    /// Certain: the access was refused, and nothing was consumed.
    AccessRejected,
    /// The request may have been processed. Use it for every doubt.
    Interrupted { units: Option<u64> },
}

/// Adapter to Macro AI, the only one that receives the access of an instance.
/// It never calls another provider and never retries a call by itself.
pub trait MacroAiService: Send + Sync + 'static {
    /// Address of the service. An access obtained for one is never sent to another.
    fn destination(&self) -> &str;

    /// Open the access of an instance, or replace it. The same `operation_id`
    /// may be sent again after a lost answer.
    fn open_access(
        &self,
        operation_id: &str,
        instance: &ServiceInstance,
    ) -> impl Future<Output = Result<ServiceCredential, ServiceFailure>> + Send;

    /// Close every access of an instance. Closing it again succeeds.
    fn close_access(
        &self,
        instance: &ServiceInstance,
    ) -> impl Future<Output = Result<(), ServiceFailure>> + Send;

    fn call(
        &self,
        access: &SecretValue,
        call: ServiceCall<'_>,
    ) -> impl Future<Output = Result<ServiceAnswer, ServiceFailure>> + Send;
}

/// Service of a server that has none.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoMacroAi;

impl MacroAiService for NoMacroAi {
    fn destination(&self) -> &str {
        ""
    }

    async fn open_access(
        &self,
        _: &str,
        _: &ServiceInstance,
    ) -> Result<ServiceCredential, ServiceFailure> {
        Err(ServiceFailure::Unavailable)
    }

    async fn close_access(&self, _: &ServiceInstance) -> Result<(), ServiceFailure> {
        Err(ServiceFailure::Unavailable)
    }

    async fn call(
        &self,
        _: &SecretValue,
        _: ServiceCall<'_>,
    ) -> Result<ServiceAnswer, ServiceFailure> {
        Err(ServiceFailure::Unavailable)
    }
}
