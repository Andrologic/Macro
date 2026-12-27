use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

/// Capabilities an agent may need, as named by the contract.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentCapability {
    Models,
    RemoteMcp,
    PrivateFiles,
    CustomScripts,
    LocalNetwork,
    BrowserAutomation,
}

impl AgentCapability {
    /// Whether the user approves each use, on top of the plan.
    pub(crate) fn needs_approval(self) -> bool {
        matches!(self, Self::CustomScripts | Self::LocalNetwork)
    }
}

/// Agent capabilities the host qualified. The default is none.
pub type Qualified = BTreeSet<AgentCapability>;
