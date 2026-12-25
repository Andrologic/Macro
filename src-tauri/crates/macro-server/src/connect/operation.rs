//! Operations, permissions and capabilities named by the contract.
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Who can read a message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Plane {
    /// Readable by the relay.
    Connect,
    /// Sealed end to end between the device and the instance.
    Instance,
}

/// Who may send a request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Principal {
    Session,
    Instance,
}

/// Remote functions of an instance.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Capability {
    #[serde(rename = "macro-server-rights-1")]
    Rights,
    #[serde(rename = "macro-server-publication-1")]
    Publication,
    #[serde(rename = "macro-server-mandates-1")]
    Mandates,
    #[serde(rename = "macro-server-receipts-1")]
    Receipts,
    /// Never served by a guest space.
    #[serde(rename = "macro-server-schedules-1")]
    Schedules,
    /// Never served by a guest space.
    #[serde(rename = "macro-server-lifecycle-1")]
    Lifecycle,
    /// Never served by a guest space.
    #[serde(rename = "macro-server-launch-1")]
    Launch,
    /// Never served by a guest space.
    #[serde(rename = "macro-server-connections-1")]
    Connections,
    /// Never served by a guest space.
    #[serde(rename = "macro-server-inventory-1")]
    Inventory,
    /// Never served by a guest space.
    #[serde(rename = "macro-server-details-1")]
    Details,
    /// Never served by a guest space.
    #[serde(rename = "macro-server-stop-1")]
    Stop,
    /// Never served by a guest space.
    #[serde(rename = "macro-server-decisions-1")]
    Decisions,
    /// Never served by a guest space.
    #[serde(rename = "macro-server-providers-1")]
    Providers,
}

impl Capability {
    /// Functions that only a personal space may announce or serve.
    pub(super) const PERSONAL: [Self; 9] = [
        Self::Schedules,
        Self::Lifecycle,
        Self::Launch,
        Self::Connections,
        Self::Inventory,
        Self::Details,
        Self::Stop,
        Self::Decisions,
        Self::Providers,
    ];
}

/// Rights of a device on one instance. None implies another.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Permission {
    #[serde(rename = "server.read")]
    ServerRead,
    #[serde(rename = "deployments.read")]
    DeploymentsRead,
    #[serde(rename = "deployments.publish")]
    DeploymentsPublish,
    #[serde(rename = "deployments.activate")]
    DeploymentsActivate,
    #[serde(rename = "mandates.revoke")]
    MandatesRevoke,
    #[serde(rename = "runs.read")]
    RunsRead,
    #[serde(rename = "runs.launch")]
    RunsLaunch,
    #[serde(rename = "runs.stop")]
    RunsStop,
    #[serde(rename = "decisions.respond")]
    DecisionsRespond,
    #[serde(rename = "tools.approve")]
    ToolsApprove,
    #[serde(rename = "schedules.manage")]
    SchedulesManage,
    #[serde(rename = "connections.manage")]
    ConnectionsManage,
    #[serde(rename = "providers.manage")]
    ProvidersManage,
    #[serde(rename = "devices.manage")]
    DevicesManage,
    #[serde(rename = "invitations.manage")]
    InvitationsManage,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub enum Operation {
    #[serde(rename = "association.read")]
    AssociationRead,
    #[serde(rename = "association.confirm")]
    AssociationConfirm,
    #[serde(rename = "capabilities.read")]
    CapabilitiesRead,
    #[serde(rename = "rights.read")]
    RightsRead,
    #[serde(rename = "rights.set")]
    RightsSet,
    #[serde(rename = "rights.publish")]
    RightsPublish,
    #[serde(rename = "publication.begin")]
    PublicationBegin,
    #[serde(rename = "publication.chunk")]
    PublicationChunk,
    #[serde(rename = "publication.status")]
    PublicationStatus,
    #[serde(rename = "publication.prepare")]
    PublicationPrepare,
    #[serde(rename = "publication.confirm")]
    PublicationConfirm,
    #[serde(rename = "publication.abort")]
    PublicationAbort,
    #[serde(rename = "mandate.read")]
    MandateRead,
    #[serde(rename = "mandate.revoke")]
    MandateRevoke,
    #[serde(rename = "mandate.sync")]
    MandateSync,
    #[serde(rename = "mandate.validate")]
    MandateValidate,
    #[serde(rename = "connections.read")]
    ConnectionsRead,
    #[serde(rename = "connections.add")]
    ConnectionsAdd,
    #[serde(rename = "connections.authorize")]
    ConnectionsAuthorize,
    #[serde(rename = "connections.renew")]
    ConnectionsRenew,
    #[serde(rename = "connections.revoke")]
    ConnectionsRevoke,
    #[serde(rename = "schedule.create")]
    ScheduleCreate,
    #[serde(rename = "deployment.suspend")]
    DeploymentSuspend,
    #[serde(rename = "deployment.resume")]
    DeploymentResume,
    #[serde(rename = "schedule.clear")]
    ScheduleClear,
    #[serde(rename = "run.launch")]
    RunLaunch,
    #[serde(rename = "run.stop")]
    RunStop,
    #[serde(rename = "question.answer")]
    QuestionAnswer,
    #[serde(rename = "approval.resolve")]
    ApprovalResolve,
    #[serde(rename = "inventory.read")]
    InventoryRead,
    #[serde(rename = "run.read")]
    RunRead,
    #[serde(rename = "providers.read")]
    ProvidersRead,
    #[serde(rename = "providers.configure")]
    ProvidersConfigure,
    #[serde(rename = "providers.renew")]
    ProvidersRenew,
    #[serde(rename = "providers.revoke")]
    ProvidersRevoke,
    #[serde(rename = "operation.read")]
    OperationRead,
}

/// Conditions attached to an operation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Policy {
    pub plane: Plane,
    pub permission: Option<Permission>,
    pub capability: Option<Capability>,
    pub principal: Principal,
}

impl Operation {
    /// Operation of a message whose shape is already checked.
    pub(super) fn of(value: &Value) -> Option<Self> {
        Self::deserialize(value).ok()
    }

    pub fn is_association(self) -> bool {
        matches!(self, Self::AssociationRead | Self::AssociationConfirm)
    }

    /// Operations on the personal providers. A request may hold a clear key once
    /// it is opened.
    pub fn is_provider(self) -> bool {
        matches!(
            self,
            Self::ProvidersRead
                | Self::ProvidersConfigure
                | Self::ProvidersRenew
                | Self::ProvidersRevoke
        )
    }

    /// Policy of the operation itself. For `operation.read`, use `policy_of`.
    pub fn policy(self) -> Policy {
        use Capability as C;
        use Permission as P;
        use Plane::{Connect, Instance};
        let (plane, permission, capability) = match self {
            Self::AssociationRead | Self::AssociationConfirm => (Connect, None, None),
            Self::CapabilitiesRead => (Instance, Some(P::ServerRead), None),
            Self::RightsRead => (Instance, None, Some(C::Rights)),
            Self::RightsSet => (Instance, Some(P::DevicesManage), Some(C::Rights)),
            Self::RightsPublish => (Connect, None, Some(C::Rights)),
            Self::PublicationBegin
            | Self::PublicationChunk
            | Self::PublicationStatus
            | Self::PublicationPrepare
            | Self::PublicationAbort => {
                (Instance, Some(P::DeploymentsPublish), Some(C::Publication))
            }
            Self::PublicationConfirm => {
                (Instance, Some(P::DeploymentsActivate), Some(C::Publication))
            }
            Self::MandateRead => (Instance, Some(P::DeploymentsRead), Some(C::Mandates)),
            Self::MandateRevoke => (Connect, Some(P::MandatesRevoke), Some(C::Mandates)),
            Self::MandateSync | Self::MandateValidate => (Connect, None, Some(C::Mandates)),
            Self::ConnectionsRead
            | Self::ConnectionsAdd
            | Self::ConnectionsAuthorize
            | Self::ConnectionsRenew
            | Self::ConnectionsRevoke => {
                (Instance, Some(P::ConnectionsManage), Some(C::Connections))
            }
            Self::ScheduleCreate => (Instance, Some(P::SchedulesManage), Some(C::Schedules)),
            Self::DeploymentSuspend | Self::DeploymentResume => {
                (Instance, Some(P::DeploymentsActivate), Some(C::Lifecycle))
            }
            Self::ScheduleClear => (Instance, Some(P::SchedulesManage), Some(C::Lifecycle)),
            Self::RunLaunch => (Instance, Some(P::RunsLaunch), Some(C::Launch)),
            Self::RunStop => (Instance, Some(P::RunsStop), Some(C::Stop)),
            Self::QuestionAnswer => (Instance, Some(P::DecisionsRespond), Some(C::Decisions)),
            Self::ApprovalResolve => (Instance, Some(P::ToolsApprove), Some(C::Decisions)),
            Self::InventoryRead => (Instance, Some(P::ServerRead), Some(C::Inventory)),
            Self::RunRead => (Instance, Some(P::RunsRead), Some(C::Details)),
            Self::ProvidersRead
            | Self::ProvidersConfigure
            | Self::ProvidersRenew
            | Self::ProvidersRevoke => (Instance, Some(P::ProvidersManage), Some(C::Providers)),
            Self::OperationRead => (Instance, None, Some(C::Receipts)),
        };
        let principal = match self {
            Self::RightsPublish | Self::MandateSync | Self::MandateValidate => Principal::Instance,
            _ => Principal::Session,
        };
        Policy {
            plane,
            permission,
            capability,
            principal,
        }
    }
}

/// Policy of a checked request. Reading a receipt follows the plane and the
/// permission of the operation that created it.
pub(super) fn policy_of(request: &Value) -> Option<Policy> {
    let operation = Operation::of(&request["operation"])?;
    let own = operation.policy();
    if operation != Operation::OperationRead {
        return Some(own);
    }
    let target = Operation::of(&request["body"]["operation"])?.policy();
    Some(Policy {
        plane: target.plane,
        permission: target.permission,
        ..own
    })
}
