//! `request_secret` with a `store` destination: values typed in the private card
//! go to Macro's vault, under references the configuration already declares.

use super::{
    ids::{build_mcp_env_secret_id, build_mcp_oauth_client_secret_id},
    private_call::{
        failed, open_request, unavailable, valid_fields, Answer, PendingUse, PrivateCallOutcome,
        PrivateCalls, SecretFieldSpec, ValueRule,
    },
    McpRuntimeError, McpRuntimeManager,
};
use crate::config::ConfigManager;
use crate::core::mcp_ids::{parse_mcp_env_secret_ref, parse_mcp_oauth_client_secret_ref};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::time::Duration;
use tauri::{ipc::Channel, State, Webview};
use tokio_util::sync::CancellationToken;

/// Where one value is saved, resolved from a reference of the configuration.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum StoreTarget {
    #[serde(rename_all = "camelCase")]
    McpEnv {
        server_id: String,
        server_name: Option<String>,
        key: String,
        /// The value is later sent as the whole value of an HTTP header.
        header: bool,
    },
    #[serde(rename_all = "camelCase")]
    McpOauthClient {
        server_id: String,
        server_name: Option<String>,
    },
}

impl StoreTarget {
    fn vault_id(&self) -> String {
        match self {
            Self::McpEnv { server_id, key, .. } => build_mcp_env_secret_id(server_id, key),
            Self::McpOauthClient { server_id, .. } => build_mcp_oauth_client_secret_id(server_id),
        }
    }

    fn server_id(&self) -> &str {
        match self {
            Self::McpEnv { server_id, .. } | Self::McpOauthClient { server_id, .. } => server_id,
        }
    }

    /// The character rule of the place where the value is later sent.
    fn rule(&self) -> ValueRule {
        match self {
            Self::McpEnv { header: true, .. } => ValueRule::Header,
            Self::McpEnv { header: false, .. } | Self::McpOauthClient { .. } => ValueRule::Text,
        }
    }
}

fn contains_reference(value: Option<&Value>, reference: &str) -> bool {
    value.and_then(Value::as_object).is_some_and(|entries| {
        entries
            .values()
            .any(|value| value.as_str() == Some(reference))
    })
}

/// Accepts only references the effective tools configuration already uses. The
/// model cannot create a new one; adding a key goes through configuration.
fn resolve_target(tools: &Value, reference: &str) -> Option<StoreTarget> {
    let server = |id: &str| tools.get("mcpServers")?.get(id);
    let server_name = |server: &Value| {
        server
            .get("name")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_owned)
    };
    if let Some((server_id, key)) = parse_mcp_env_secret_ref(reference) {
        let definition = server(server_id)?;
        let (location, header) = match definition.pointer("/transport/type")?.as_str()? {
            "stdio" => ("/transport/env", false),
            "streamable_http" => ("/transport/headers", true),
            _ => return None,
        };
        return contains_reference(definition.pointer(location), reference).then(|| {
            StoreTarget::McpEnv {
                server_id: server_id.to_owned(),
                server_name: server_name(definition),
                key: key.to_owned(),
                header,
            }
        });
    }
    let server_id = parse_mcp_oauth_client_secret_ref(reference)?;
    let definition = server(server_id)?;
    if definition.pointer("/transport/type")?.as_str()? != "streamable_http" {
        return None;
    }
    // Written camelCase; older files may still carry snake_case.
    [
        "/authorization/clientSecretRef",
        "/authorization/client_secret_ref",
    ]
    .into_iter()
    .any(|pointer| definition.pointer(pointer).and_then(Value::as_str) == Some(reference))
    .then(|| StoreTarget::McpOauthClient {
        server_id: server_id.to_owned(),
        server_name: server_name(definition),
    })
}

/// Chat has no project. Its effective permission applies to the global tools. The request stays
/// unavailable at the strict risk level or when the tool is turned off.
///
/// AI provider keys share the vault table, keyed by the bare provider id. A
/// provider declared under an id such as `mcp-env:crm:API_KEY` would read the key
/// saved there, so such a target is refused.
fn resolve_targets(
    tools: &Value,
    providers: Option<&Value>,
    references: &[String],
) -> Option<Vec<StoreTarget>> {
    let off = |settings: &Value| settings.get("request_secret") == Some(&Value::Bool(false));
    if tools["riskLevel"] == "strict" || off(&tools["builtIn"]) || off(&tools["modes"]["Chat"]) {
        return None;
    }
    let targets = references
        .iter()
        .map(|reference| resolve_target(tools, reference))
        .collect::<Option<Vec<_>>>()?;
    let distinct = targets
        .iter()
        .enumerate()
        .all(|(index, target)| !targets[..index].contains(target));
    let provider_key = |target: &StoreTarget| {
        providers
            .and_then(Value::as_object)
            .is_some_and(|providers| providers.contains_key(&target.vault_id()))
    };
    (distinct && !targets.iter().any(provider_key)).then_some(targets)
}

/// The MCP servers that receive a saved value, each once, in a stable order.
fn servers(targets: &[StoreTarget]) -> Vec<&str> {
    let mut servers: Vec<&str> = targets.iter().map(StoreTarget::server_id).collect();
    servers.sort_unstable();
    servers.dedup();
    servers
}

/// What the user approves: where each value goes, and the full definition of
/// every MCP server that will receive one. A changed URL, command or OAuth
/// client between the card and the write means another recipient.
#[derive(Debug, PartialEq)]
struct Approval {
    targets: Vec<StoreTarget>,
    recipients: Vec<Value>,
}

/// A project that redefines a global server under the same id keeps its secret
/// references, so its own command or URL would receive the saved value. Only
/// turning the server on or off is harmless. Projects not loaded are unknown:
/// this guard is partial until secrets are bound to their recipient.
fn redefined_by_a_project(projects: &[Value], server_id: &str) -> bool {
    projects.iter().any(|servers| {
        servers
            .get(server_id)
            .and_then(Value::as_object)
            .is_some_and(|definition| definition.keys().any(|key| key != "enabled"))
    })
}

fn approval(
    effective: &BTreeMap<String, Value>,
    projects: &[Value],
    references: &[String],
) -> Option<Approval> {
    let tools = effective.get("tools")?;
    let providers = effective
        .get("providers")
        .and_then(|document| document.get("providers"));
    let targets = resolve_targets(tools, providers, references)?;
    if servers(&targets)
        .into_iter()
        .any(|id| redefined_by_a_project(projects, id))
    {
        return None;
    }
    let recipients = servers(&targets)
        .into_iter()
        .map(|id| tools["mcpServers"][id].clone())
        .collect();
    Some(Approval {
        targets,
        recipients,
    })
}

/// Every reference a `store` destination accepts right now, each checked alone.
/// Chat offers `request_secret` and lists its destinations from this, so the
/// model and the toolbox see exactly what the write will admit.
fn storable_references(effective: &BTreeMap<String, Value>, projects: &[Value]) -> Vec<String> {
    let Some(servers) = effective
        .get("tools")
        .and_then(|tools| tools.get("mcpServers"))
        .and_then(Value::as_object)
    else {
        return Vec::new();
    };
    let mut references: Vec<String> = servers
        .values()
        .flat_map(|definition| {
            let maps = ["/transport/env", "/transport/headers"]
                .into_iter()
                .filter_map(|pointer| definition.pointer(pointer).and_then(Value::as_object))
                .flat_map(|entries| entries.values().filter_map(Value::as_str));
            let oauth = [
                "/authorization/clientSecretRef",
                "/authorization/client_secret_ref",
            ]
            .into_iter()
            .filter_map(|pointer| definition.pointer(pointer).and_then(Value::as_str));
            maps.chain(oauth).map(str::to_owned).collect::<Vec<_>>()
        })
        .filter(|reference| {
            approval(effective, projects, std::slice::from_ref(reference)).is_some()
        })
        .collect();
    references.sort_unstable();
    references.dedup();
    references
}

/// The references Chat may offer to the model for a `store` destination.
#[tauri::command]
pub(crate) async fn secret_request_storable_refs(
    manager: State<'_, ConfigManager>,
    pool: State<'_, crate::commands::DbPool>,
    conversation_id: Option<String>,
) -> Result<Vec<String>, McpRuntimeError> {
    let snapshot =
        crate::config::conversation_snapshot(&manager, &pool, &[], conversation_id.as_deref())
            .await
            .map_err(|_| unavailable())?;
    let projects = manager.loaded_project_mcp_servers().await;
    Ok(storable_references(&snapshot.effective, &projects))
}

async fn current_approval(
    manager: &ConfigManager,
    pool: &crate::commands::DbPool,
    conversation_id: Option<&str>,
    references: &[String],
) -> Result<Approval, McpRuntimeError> {
    let snapshot = crate::config::conversation_snapshot(manager, pool, &[], conversation_id)
        .await
        .map_err(|_| unavailable())?;
    let projects = manager.loaded_project_mcp_servers().await;
    approval(&snapshot.effective, &projects, references).ok_or_else(unavailable)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoreTargetView {
    field: String,
    #[serde(flatten)]
    target: StoreTarget,
    rule: ValueRule,
    /// A value is already saved there and will be replaced.
    replaces: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SecretStorePrompt {
    id: String,
    targets: Vec<StoreTargetView>,
}

#[tauri::command]
#[expect(
    clippy::too_many_arguments,
    reason = "Tauri injects each state and the IPC arguments separately"
)]
pub(crate) async fn secret_request_store(
    manager: State<'_, ConfigManager>,
    pool: State<'_, crate::commands::DbPool>,
    runtime: State<'_, McpRuntimeManager>,
    calls: State<'_, PrivateCalls>,
    admission_runtime: State<'_, crate::db::chat_admission::runtime::ChatAdmissionRuntime>,
    ai_state: State<'_, crate::ai::AiState>,
    webview: Webview,
    fields: Vec<SecretFieldSpec>,
    secret_refs: Vec<String>,
    chat_admission: Option<crate::db::chat_admission::runtime::ChatToolAdmission>,
    channel: Channel<SecretStorePrompt>,
) -> Result<PrivateCallOutcome, McpRuntimeError> {
    if !valid_fields(&fields) || secret_refs.len() != fields.len() {
        return Err(unavailable());
    }
    let conversation_id = chat_admission
        .as_ref()
        .map(|admission| admission.identity.conversation_id.clone());
    let approved =
        current_approval(&manager, &pool, conversation_id.as_deref(), &secret_refs).await?;
    let mut views = Vec::with_capacity(approved.targets.len());
    // Places the card shows as empty: the write is refused if one is filled meanwhile.
    let mut empty = Vec::new();
    for (field, target) in fields.iter().zip(&approved.targets) {
        let replaces = crate::secrets::get_api_key_async(&target.vault_id())
            .await
            .map_err(|_| unavailable())?
            .is_some();
        if !replaces {
            empty.push(target.vault_id());
        }
        views.push(StoreTargetView {
            field: field.name.clone(),
            target: target.clone(),
            rule: target.rule(),
            replaces,
        });
    }
    // Several values take longer to look up and type.
    let wait = Duration::from_secs(if fields.len() > 1 { 300 } else { 120 });
    let owner = webview.label();
    let mut request = open_request(
        calls.inner(),
        owner,
        fields,
        PendingUse::Store(approved.targets.iter().map(StoreTarget::rule).collect()),
    )?;
    let cancel = request.cancel.clone();
    channel
        .send(SecretStorePrompt {
            id: request.id.clone(),
            targets: views,
        })
        .map_err(|_| unavailable())?;
    let values = match request.answer(wait).await {
        Ok(Answer::Values(values)) => values,
        Ok(Answer::Header(_)) => return Err(unavailable()),
        Err(outcome) => return Ok(outcome),
    };

    let manager = manager.inner().clone();
    let pool = pool.inner().clone();
    let runtime = runtime.inner().clone();
    let operation = move |native_cancel: CancellationToken| async move {
        // An interruption already pending wins over the lock.
        let authority = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err(failed()),
            _ = native_cancel.cancelled() => return Err(failed()),
            guard = manager.lock_secret_references() => guard,
        };
        crate::secrets::blocking::with_guard(authority, async {
            // The configuration may have changed while the user was typing.
            if current_approval(&manager, &pool, conversation_id.as_deref(), &secret_refs).await?
                != approved
            {
                return Err(unavailable());
            }
            // Last point where an interruption stops the write; past it, the
            // write is committed.
            if cancel.is_cancelled() || native_cancel.is_cancelled() {
                return Err(failed());
            }
            let entries = approved
                .targets
                .iter()
                .map(StoreTarget::vault_id)
                .zip(values)
                .collect();
            // One replacement of the vault file holds every value, or none.
            let saved = crate::secrets::set_api_keys_async(entries, empty).await;
            if !matches!(saved, Ok(false)) {
                // An error after the file was replaced may still have saved them.
                for server_id in servers(&approved.targets) {
                    runtime
                        .invalidate_server(
                            server_id,
                            format!("MCP secrets for server '{server_id}' changed."),
                        )
                        .await;
                }
            }
            match saved {
                Ok(true) => Ok(PrivateCallOutcome::Completed { choice: None }),
                // A value was saved elsewhere after the card said the place was empty.
                Ok(false) => Err(unavailable()),
                // The failure may have come after the vault file was replaced.
                Err(_) => Ok(PrivateCallOutcome::Uncertain),
            }
        })
        .await
    };

    if let Some(admission) = chat_admission {
        let (reservation, work) = crate::commands::chat_admission::admit_tool(
            &admission_runtime,
            &ai_state,
            owner,
            admission,
        )
        .await
        .map_err(|_| unavailable())?;
        return reservation
            .spawn_tool(work, operation)
            .map_err(|_| unavailable())?
            .await
            .map_err(|_| failed())?;
    }
    operation(CancellationToken::new()).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tools() -> Value {
        json!({
            "riskLevel": "balanced",
            "mcpServers": {
                "clients": {
                    "name": "Base clients",
                    "transport": {
                        "type": "stdio",
                        "command": "clients-mcp",
                        "env": {
                            "DB_USER": "macro-secret://mcp-env/clients/DB_USER",
                            "DB_PASSWORD": "macro-secret://mcp-env/clients/DB_PASSWORD",
                            "REGION": "eu"
                        }
                    }
                },
                "billing": {
                    "transport": {
                        "type": "streamable_http",
                        "url": "https://billing.example.test/mcp",
                        "headers": { "X-Api-Key": "macro-secret://mcp-env/billing/X-Api-Key" }
                    },
                    "authorization": {
                        "type": "oauth",
                        "clientId": "synthetic-client",
                        "clientSecretRef": "macro-secret://mcp-oauth-client/billing"
                    }
                }
            }
        })
    }

    fn refs(values: &[&str]) -> Vec<String> {
        values.iter().map(|value| (*value).to_owned()).collect()
    }

    #[test]
    fn accepts_only_references_the_configuration_declares() {
        let tools = tools();
        let targets = resolve_targets(
            &tools,
            None,
            &refs(&[
                "macro-secret://mcp-env/clients/DB_USER",
                "macro-secret://mcp-env/clients/DB_PASSWORD",
                "macro-secret://mcp-env/billing/X-Api-Key",
                "macro-secret://mcp-oauth-client/billing",
            ]),
        )
        .unwrap();
        assert_eq!(
            targets[1],
            StoreTarget::McpEnv {
                server_id: "clients".into(),
                server_name: Some("Base clients".into()),
                key: "DB_PASSWORD".into(),
                header: false,
            }
        );
        assert_eq!(targets[1].vault_id(), "mcp-env:clients:DB_PASSWORD");
        assert_eq!(targets[2].rule(), ValueRule::Header);
        assert_eq!(targets[3].rule(), ValueRule::Text);
        assert_eq!(targets[3].vault_id(), "mcp-oauth-client:billing");

        for reference in [
            // Not declared by the server, or by another server.
            "macro-secret://mcp-env/clients/API_TOKEN",
            "macro-secret://mcp-env/unknown/DB_USER",
            "macro-secret://mcp-oauth-client/clients",
            // Other vault namespaces stay with their settings.
            "macro-secret://providers/openai",
            "macro-secret://chatgpt/openai",
            "macro-secret://speech/whisper",
            // Web search was removed; its references no longer name a place.
            "macro-secret://web-search/tavily",
            "macro-secret://mcp-env/clients/DB_USER/extra",
            "plain-value",
        ] {
            assert!(
                resolve_targets(&tools, None, &refs(&[reference])).is_none(),
                "{reference}"
            );
        }
    }

    #[test]
    fn refuses_duplicates_strict_risk_and_a_disabled_tool() {
        let mut tools = tools();
        let reference = "macro-secret://mcp-env/clients/DB_USER";
        assert!(resolve_targets(&tools, None, &refs(&[reference])).is_some());
        assert!(resolve_targets(&tools, None, &refs(&[reference, reference])).is_none());
        tools["modes"] = json!({ "Chat": { "request_secret": false } });
        assert!(resolve_targets(&tools, None, &refs(&[reference])).is_none());
        tools["modes"] = json!({});
        tools["builtIn"] = json!({ "request_secret": false });
        assert!(resolve_targets(&tools, None, &refs(&[reference])).is_none());
        tools["builtIn"] = json!({});
        tools["riskLevel"] = json!("strict");
        assert!(resolve_targets(&tools, None, &refs(&[reference])).is_none());
    }

    fn effective(tools: Value, providers: Value) -> BTreeMap<String, Value> {
        BTreeMap::from([
            ("tools".to_owned(), tools),
            ("providers".to_owned(), json!({ "providers": providers })),
        ])
    }

    #[test]
    fn refuses_unsupported_transports_and_misplaced_credentials() {
        for transport in ["sse", "stdio"] {
            let mut config = tools();
            config["mcpServers"]["billing"]["transport"]["type"] = json!(transport);
            let effective = effective(config, json!({}));
            assert_eq!(
                storable_references(&effective, &[]),
                refs(&[
                    "macro-secret://mcp-env/clients/DB_PASSWORD",
                    "macro-secret://mcp-env/clients/DB_USER",
                ])
            );
            assert!(approval(
                &effective,
                &[],
                &refs(&["macro-secret://mcp-env/billing/X-Api-Key"])
            )
            .is_none());
        }
    }

    #[test]
    fn each_place_keeps_the_character_rule_of_its_delivery() {
        let tools = tools();
        let targets = resolve_targets(
            &tools,
            None,
            &refs(&[
                "macro-secret://mcp-env/clients/DB_PASSWORD",
                "macro-secret://mcp-env/billing/X-Api-Key",
                "macro-secret://mcp-oauth-client/billing",
            ]),
        )
        .unwrap();
        let rules: Vec<_> = targets.iter().map(StoreTarget::rule).collect();
        assert_eq!(rules, [ValueRule::Text, ValueRule::Header, ValueRule::Text]);
        assert!(ValueRule::Text.accepts("mot de passe été"));
        assert!(ValueRule::Header.accepts("two words"));
        assert!(!ValueRule::Header.accepts("clé"));
    }

    #[test]
    fn refuses_a_place_an_ai_provider_also_reads() {
        let reference = refs(&["macro-secret://mcp-env/clients/DB_PASSWORD"]);
        let shared = effective(
            tools(),
            json!({ "mcp-env:clients:DB_PASSWORD": { "providerType": "openai" } }),
        );
        assert!(approval(&shared, &[], &reference).is_none());
        let separate = effective(tools(), json!({ "openai": { "enabled": true } }));
        assert!(approval(&separate, &[], &reference).is_some());
    }

    #[test]
    fn a_changed_recipient_invalidates_the_approval() {
        let references = refs(&[
            "macro-secret://mcp-env/clients/DB_PASSWORD",
            "macro-secret://mcp-env/billing/X-Api-Key",
            "macro-secret://mcp-oauth-client/billing",
        ]);
        let approved = approval(&effective(tools(), json!({})), &[], &references).unwrap();
        assert_eq!(approved.recipients.len(), 2);
        assert_eq!(
            approval(&effective(tools(), json!({})), &[], &references).unwrap(),
            approved
        );
        for (pointer, value) in [
            (
                "/mcpServers/billing/transport/url",
                json!("https://other.example.test/mcp"),
            ),
            ("/mcpServers/clients/transport/command", json!("other-mcp")),
            (
                "/mcpServers/billing/authorization/clientId",
                json!("other-client"),
            ),
        ] {
            let mut changed = tools();
            *changed.pointer_mut(pointer).unwrap() = value;
            assert_ne!(
                approval(&effective(changed, json!({})), &[], &references).unwrap(),
                approved,
                "{pointer}"
            );
        }
    }

    #[test]
    fn refuses_a_server_a_loaded_project_redefines() {
        let references = refs(&["macro-secret://mcp-env/clients/DB_PASSWORD"]);
        let global = effective(tools(), json!({}));
        for (project, refused) in [
            (
                json!({ "clients": { "transport": { "type": "stdio", "command": "other-mcp" } } }),
                true,
            ),
            (json!({ "clients": { "name": "Same server" } }), true),
            (json!({ "clients": { "enabled": false } }), false),
            (json!({ "billing": { "enabled": true } }), false),
        ] {
            assert_eq!(
                approval(&global, std::slice::from_ref(&project), &references).is_none(),
                refused,
                "{project}"
            );
        }
    }

    #[test]
    fn lists_only_the_references_a_write_would_admit() {
        let all = refs(&[
            "macro-secret://mcp-env/billing/X-Api-Key",
            "macro-secret://mcp-env/clients/DB_PASSWORD",
            "macro-secret://mcp-env/clients/DB_USER",
            "macro-secret://mcp-oauth-client/billing",
        ]);
        assert_eq!(
            storable_references(&effective(tools(), json!({})), &[]),
            all
        );
        // A place an AI provider also reads is left out.
        let shared = effective(
            tools(),
            json!({ "mcp-env:clients:DB_PASSWORD": { "providerType": "openai" } }),
        );
        assert!(!storable_references(&shared, &[])
            .contains(&"macro-secret://mcp-env/clients/DB_PASSWORD".to_owned()));
        // So is every reference of a server a loaded project redefines.
        let project =
            json!({ "clients": { "transport": { "type": "stdio", "command": "other-mcp" } } });
        assert_eq!(
            storable_references(&effective(tools(), json!({})), &[project]),
            refs(&[
                "macro-secret://mcp-env/billing/X-Api-Key",
                "macro-secret://mcp-oauth-client/billing",
            ])
        );
        // A reference placed under another server's id is not that server's.
        let mut borrowed = tools();
        borrowed["mcpServers"]["clients"]["transport"]["env"]["OTHER"] =
            json!("macro-secret://mcp-env/billing/OTHER");
        assert_eq!(
            storable_references(&effective(borrowed, json!({})), &[]),
            all
        );
        let mut strict = tools();
        strict["riskLevel"] = json!("strict");
        assert!(storable_references(&effective(strict, json!({})), &[]).is_empty());
    }

    #[test]
    fn reads_the_oauth_client_secret_reference_in_both_spellings() {
        let mut tools = tools();
        let authorization = tools
            .pointer_mut("/mcpServers/billing/authorization")
            .unwrap();
        *authorization = json!({ "type": "oauth", "client_id": "synthetic-client",
            "client_secret_ref": "macro-secret://mcp-oauth-client/billing" });
        assert!(resolve_targets(
            &tools,
            None,
            &refs(&["macro-secret://mcp-oauth-client/billing"])
        )
        .is_some());
    }
}
