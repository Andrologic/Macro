//! Compiler receipt and correlation checks shared with linked Desktop starts.
use argentic_core::durable_json as exact_json;
use argentic_runtime::{
    harness::HarnessRegistry030,
    persistence::{dto::*, failure, Result},
};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Inputs and receipt of a single compilation. The host owns the catalogue format.
pub struct CompilationCapture<C> {
    /// Revision bound to the compiler input.
    pub source: EngineSourceRevision,
    /// Exact authored document.
    pub authored_source: String,
    /// Registry including launch inputs.
    pub native_registry_json: String,
    /// Presentation cards retained with the source.
    pub display_cards_json: String,
    /// Observed model catalogue.
    pub native_catalogue: C,
    /// Compiler report.
    pub result: Value,
    /// Resident compiler generation.
    pub generation: String,
    /// Captured tool permissions.
    pub call_permissions_json: String,
    /// Captured workspace and source scope.
    pub call_scope_json: String,
    /// Whether to display a read-only notice.
    pub permission_notice030: bool,
    /// Adapters used for compilation.
    pub harnesses: HarnessRegistry030,
    /// Host ceiling for archive qualification.
    pub archive_host_permissions: Option<argentic_runtime::permissions::RequestedPermissions>,
}

/// Correlated compiler output for the native Start. No field is a grant.
pub struct StartCaptureMaterial030 {
    /// Revision bound to the compiler input.
    pub source: EngineSourceRevision,
    /// Validated plan versions.
    pub versions: EngineVersions,
    /// Exact authored document.
    pub authored_source: String,
    /// Exact compiled plan.
    pub compiled_plan_json: String,
    /// Captured registry without transient inputs.
    pub registry_json: String,
    /// Serialized model catalogue.
    pub native_catalogue_json: String,
    /// Captured tool permissions.
    pub call_permissions_json: String,
    /// Captured workspace and source scope.
    pub call_scope_json: String,
    /// Presentation cards retained with the source.
    pub display_cards_json: String,
    /// Entry checks deferred to runtime.
    pub entry_unassessed: Vec<String>,
    /// Resident compiler generation.
    pub generation: String,
}

impl<C: Serialize> CompilationCapture<C> {
    /// Check the locked version, policy, entry and plan against the compiler receipt.
    pub fn start_material030_checked(
        &self,
        locked_revision: &EngineSourceRevision,
        locked_source: &str,
        locked_cards: &str,
        request: &EngineStartRequest,
        generation: &str,
    ) -> Result<StartCaptureMaterial030> {
        let refuse = || {
            failure(
                "CORRELATION",
                "capture",
                "Start 0.3 capture is not correlated",
            )
        };
        if generation.is_empty()
            || self.generation != generation
            || request.profile != "macro-agsdl-030-v1"
            || request.source != self.source
            || locked_revision != &self.source
            || locked_source != self.authored_source
            || locked_cards != self.display_cards_json
            || format!("{:x}", Sha256::digest(self.authored_source.as_bytes()))
                != self.source.source_sha256
            || self
                .result
                .pointer("/static/valid")
                .and_then(Value::as_bool)
                != Some(true)
            || self
                .result
                .pointer("/runtime/supported")
                .and_then(Value::as_bool)
                != Some(true)
            || self
                .result
                .pointer("/runtime/profile")
                .and_then(Value::as_str)
                != Some("macro-agsdl-030-v1")
            || self.result.pointer("/runtime/source") != Some(&serde_json::to_value(&self.source)?)
        {
            return Err(refuse());
        }
        let mut ticket = exact_json::value(&self.native_registry_json)?;
        let expected_entry = serde_json::to_value(&request.entry)?;
        if ticket.get("startEntry") != Some(&expected_entry)
            || self.result.pointer("/entryValidation/messageJson")
                != Some(expected_entry.get("messageJson").unwrap_or(&Value::Null))
            || self
                .result
                .pointer("/entryValidation/shapeValid")
                .and_then(Value::as_bool)
                != Some(true)
        {
            return Err(refuse());
        }
        for (field, captured) in [
            ("callPermissions", &self.call_permissions_json),
            ("callScope", &self.call_scope_json),
        ] {
            let observed = ticket.get(field).ok_or_else(refuse)?.to_string();
            if !exact_json::document_tokens_equal(&observed, captured)? {
                return Err(refuse());
            }
        }
        let unassessed = self
            .result
            .pointer("/entryValidation/unassessed")
            .and_then(Value::as_array)
            .ok_or_else(refuse)?
            .iter()
            .map(|item| item.as_str().map(str::to_owned).ok_or_else(refuse))
            .collect::<Result<Vec<_>>>()?;
        let entry_valid = self
            .result
            .pointer("/entryValidation/valid")
            .and_then(Value::as_bool)
            .ok_or_else(refuse)?;
        if entry_valid != unassessed.is_empty()
            || unassessed.iter().any(|item| item.trim().is_empty())
        {
            return Err(refuse());
        }
        for field in [
            "startEntry",
            "deliveryInput",
            "callInput",
            "toolPolicyInput",
            "callPermissions",
            "callScope",
        ] {
            ticket.as_object_mut().ok_or_else(refuse)?.remove(field);
        }
        let registry_json = self
            .result
            .get("capturedRegistryJson")
            .and_then(Value::as_str)
            .ok_or_else(refuse)?;
        if !exact_json::document_tokens_equal(registry_json, &ticket.to_string())? {
            return Err(refuse());
        }
        let registry = exact_json::value(registry_json)?;
        let plan_json = self
            .result
            .get("compiledPlanJson")
            .and_then(Value::as_str)
            .ok_or_else(refuse)?;
        let plan = exact_json::value(plan_json)?;
        let versions: EngineVersions =
            serde_json::from_value(plan.get("versions").cloned().ok_or_else(refuse)?)?;
        let document = plan
            .get("documentJson")
            .and_then(Value::as_str)
            .ok_or_else(refuse)?;
        let authored = exact_json::value(&self.authored_source)?;
        if registry.get("format").and_then(Value::as_str) != Some("macro-agsdl-registry/030")
            || registry.get("version").and_then(Value::as_str) != Some(versions.registry.as_str())
            || self
                .result
                .pointer("/runtime/registryVersion")
                .and_then(Value::as_str)
                != Some(versions.registry.as_str())
            || plan.get("format").and_then(Value::as_str) != Some("macro-agsdl-compiled-plan/2")
            || versions.snapshot != "2"
            || !argentic_core::supports_contract(&versions.contract)
            || versions.profile != request.profile
            || authored.get("contract").and_then(Value::as_str) != Some(versions.contract.as_str())
            || plan
                .get("entry")
                .is_none_or(|entry| entry.is_null() != request.entry.is_none())
            || plan.get("source") != Some(&serde_json::to_value(&self.source)?)
            || !exact_json::document_tokens_equal(document, &self.authored_source)?
        {
            return Err(refuse());
        }
        let qualification = argentic_runtime::api::qualify_product_with_harnesses(
            &authored,
            Some(plan_json),
            self.archive_host_permissions.as_ref(),
            &self.harnesses,
        )?;
        if let Some(diagnostic) = qualification.blocking_diagnostic() {
            return Err(failure(
                &diagnostic.code,
                &diagnostic.pointer,
                &diagnostic.message,
            ));
        }
        Ok(StartCaptureMaterial030 {
            source: self.source.clone(),
            versions,
            authored_source: self.authored_source.clone(),
            compiled_plan_json: plan_json.to_owned(),
            registry_json: registry_json.to_owned(),
            native_catalogue_json: serde_json::to_string(&self.native_catalogue)?,
            call_permissions_json: self.call_permissions_json.clone(),
            call_scope_json: self.call_scope_json.clone(),
            display_cards_json: self.display_cards_json.clone(),
            entry_unassessed: unassessed,
            generation: self.generation.clone(),
        })
    }
}
