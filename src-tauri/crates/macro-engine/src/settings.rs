//! Macro version settings and launch preparation shared by both hosts.
use argentic_runtime::persistence::{failure, Result as EngineResult};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

mod deployment;
pub use deployment::{DeploymentInput, DeploymentSettings, MAX_SETTINGS_BYTES};

const MAX_FIELDS: usize = 16;
const MAX_TEXT_BYTES: usize = 4096;

/// A versioned declaration of the fields supplied to the entry agent.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LaunchFields {
    version: String,
    fields: Vec<LaunchField>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct LaunchField {
    key: String,
    label: String,
    #[serde(rename = "type")]
    kind: FieldType,
    required: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
enum FieldType {
    Text,
    Number,
    Boolean,
}

impl LaunchFields {
    /// Earlier settings preserved opaque launchFields values. Only the versioned
    /// form declares fields that take effect at launch.
    pub fn read(raw: Option<&Value>) -> Result<Option<Self>, &'static str> {
        let Some(raw) = raw.filter(|raw| {
            raw.get("version").and_then(Value::as_str) == Some("macro-launch-fields/1")
        }) else {
            return Ok(None);
        };
        let schema: Self =
            serde_json::from_value(raw.clone()).map_err(|_| "Invalid launch field definition")?;
        let mut keys = BTreeSet::new();
        if schema.fields.is_empty()
            || schema.fields.len() > MAX_FIELDS
            || !schema.fields.iter().all(|field| {
                valid_key(&field.key)
                    && keys.insert(field.key.as_str())
                    && !field.label.trim().is_empty()
                    && field.label.chars().count() <= 80
                    && !field.label.chars().any(char::is_control)
            })
        {
            return Err("Invalid launch field definition");
        }
        Ok(Some(schema))
    }

    /// Returns the offending field key, or an empty key for a non-object.
    fn validate_values<'a>(&self, values: &'a Value) -> Result<&'a Value, String> {
        let object = values.as_object().ok_or_else(String::new)?;
        for field in &self.fields {
            let valid = match object.get(&field.key) {
                None => !field.required,
                Some(value) => match field.kind {
                    FieldType::Text => value.as_str().is_some_and(|text| {
                        !text.trim().is_empty() && text.len() <= MAX_TEXT_BYTES
                    }),
                    FieldType::Number => valid_number(value),
                    FieldType::Boolean => value.is_boolean(),
                },
            };
            if !valid {
                return Err(field.key.clone());
            }
        }
        if object.len() > self.fields.len()
            || object
                .keys()
                .any(|key| !self.fields.iter().any(|field| field.key == *key))
        {
            return Err(String::new());
        }
        Ok(values)
    }
}

/// Versioned Macro sidecar shared by editing and launch.
#[derive(Clone, Debug, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MacroSettings {
    schema_version: u32,
    /// Agents hidden in the editor.
    pub hidden_agent_ids: Vec<String>,
    /// Names the author gave agents. AgSDL knows an agent only by its identifier, which also
    /// names its files: the name is what people read, the identifier is what the files keep.
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub agent_names: BTreeMap<String, String>,
    /// Prompt shown to the operator.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry_message_hint: Option<String>,
    /// How the host chooses a working directory.
    pub working_folder_mode: WorkingFolderMode,
    /// Absent means a free message is required for an entry agent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start_message_required: Option<bool>,
    /// Raw definition, including opaque legacy values preserved by Desktop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_fields: Option<Value>,
}

/// Working directory selection policy.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum WorkingFolderMode {
    /// Use a managed directory for each run.
    #[default]
    PerExecution,
    /// Ask for a directory at launch.
    AtLaunch,
}

impl Default for MacroSettings {
    fn default() -> Self {
        Self {
            schema_version: 1,
            hidden_agent_ids: Vec::new(),
            agent_names: BTreeMap::new(),
            entry_message_hint: None,
            working_folder_mode: WorkingFolderMode::PerExecution,
            start_message_required: None,
            launch_fields: None,
        }
    }
}

/// Validate a display name supplied by the editor or a deployment.
pub fn agent_name_fits(id: &str, name: &str) -> bool {
    !id.is_empty()
        && id.len() <= 64
        && !name.trim().is_empty()
        && name.chars().count() <= 80
        && !name.chars().any(char::is_control)
}

/// Validate the input against the chosen version and encode Argentic's entry
/// message. Scheduled and interactive launches use the same encoding.
pub fn encode_message(
    has_entry: bool,
    requires_message: bool,
    fields: Option<&LaunchFields>,
    start_message: Option<&str>,
    launch_values: Option<&Value>,
) -> EngineResult<Option<String>> {
    let invalid_values = |key: &str| {
        let pointer = if key.is_empty() {
            "/launchValues".into()
        } else {
            format!("/launchValues/{key}")
        };
        failure(
            "INVALID_LAUNCH_VALUES",
            &pointer,
            "The launch values do not match the version's field definitions",
        )
    };
    if has_entry {
        if let Some(fields) = fields {
            let values = launch_values.ok_or_else(|| invalid_values(""))?;
            let values = fields
                .validate_values(values)
                .map_err(|key| invalid_values(&key))?;
            // Argentic accepts a text prompt. JSON inside that prompt preserves
            // field names and types and is delivered to the entry agent.
            return Ok(Some(json!({ "prompt": values.to_string() }).to_string()));
        }
    }
    if launch_values.is_some() {
        return Err(invalid_values(""));
    }
    if !has_entry {
        return Ok(None);
    }
    if !requires_message {
        return Ok(Some("{}".into()));
    }
    let message = start_message
        .filter(|message| !message.trim().is_empty())
        .ok_or_else(|| {
            failure(
                "START_MESSAGE_REQUIRED",
                "startMessage",
                "A start message is required",
            )
        })?;
    Ok(Some(json!({ "prompt": message }).to_string()))
}

/// A sidecar refusal without any submitted content.
#[derive(Debug, PartialEq, Eq, thiserror::Error)]
pub enum SettingsError {
    /// Invalid JSON, shape, size or agent names.
    #[error("Invalid Macro settings")]
    Invalid,
    /// The sidecar uses an unknown schema.
    #[error("Unsupported Macro settings schema")]
    UnsupportedSchema,
    /// The declared fields cannot be verified.
    #[error("Invalid launch field definition")]
    InvalidFields,
}

impl MacroSettings {
    /// Free-message policy for versions without a structured input.
    pub fn requires_start_message(&self, has_entry: bool) -> bool {
        has_entry && self.start_message_required.unwrap_or(true)
    }

    /// Check the persisted Desktop format, including its legacy compatibility.
    pub fn check_schema(&self) -> Result<(), SettingsError> {
        self.checked_fields().map(|_| ())
    }

    fn checked_fields(&self) -> Result<Option<LaunchFields>, SettingsError> {
        if self.schema_version != 1 {
            return Err(SettingsError::UnsupportedSchema);
        }
        self.launch_fields()
    }

    /// Resolve active fields while preserving opaque settings on Desktop.
    pub fn launch_fields(&self) -> Result<Option<LaunchFields>, SettingsError> {
        LaunchFields::read(self.launch_fields.as_ref()).map_err(|_| SettingsError::InvalidFields)
    }
}

fn valid_key(key: &str) -> bool {
    key.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && key.len() <= 64
        && key.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

fn valid_number(value: &Value) -> bool {
    value.as_f64().is_some_and(|number| {
        number.is_finite() && (number.fract() != 0.0 || number.abs() <= 9_007_199_254_740_991.0)
    })
}
