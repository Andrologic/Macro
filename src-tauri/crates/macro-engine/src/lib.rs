//! Boundary between the AgSDL launch shared by Macro's hosts and each host.
//!
//! No Tauri or Desktop dependencies. Hosts supply policy and transactional admission.
#![deny(missing_docs)]

mod archive;
mod capture;
mod deletion;
mod host;
pub mod inspection;
pub mod requirements;
pub mod review;
pub mod schedule;
pub mod settings;
mod snapshot;
mod space;
mod start;
pub use archive::{
    encode_run_input, observe_argentic, reachable, scope_for, uses_argentic, RegistryInputs,
    VersionInput,
};
pub use capture::{CompilationCapture, StartCaptureMaterial030};
pub use deletion::{delete_run_journal, FINISHED_RUN_SQL};
pub use host::{host_context, EngineHost, EventSink, HostEvent, PolicyCapture};
pub use snapshot::{seal_snapshot, seal_snapshot_tree};
pub use space::{PrivateRoot, Space, SpaceError, SpaceId};
pub use start::{Admission, ArchiveStart};

#[cfg(any(test, feature = "reference"))]
pub mod reference;
