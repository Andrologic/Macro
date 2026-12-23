//! Boundary between the AgSDL launch shared by Macro's hosts and each host.
//!
//! This crate must never depend on Tauri, a WebView or Macro Desktop. The
//! launch itself still lives in Macro Desktop. See `docs/macro-server/engine.md`.
#![deny(missing_docs)]

mod host;
pub mod schedule;
mod space;

pub use host::{host_context, EngineHost, EventSink, HostEvent, PolicyCapture};
pub use space::{PrivateRoot, Space, SpaceError, SpaceId};
