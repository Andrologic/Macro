use super::{
    agent_name_fits, encode_message, valid_key, valid_number, LaunchFields, MacroSettings,
    SettingsError, MAX_FIELDS, MAX_TEXT_BYTES,
};
use argentic_runtime::persistence::{failure, Result as EngineResult};
use serde::Deserialize;
use serde_json::{Map, Number, Value};

/// Maximum size in bytes of the settings file in a publication.
pub const MAX_SETTINGS_BYTES: usize = 1024 * 1024;

/// Verified publication sidecar. The host checks its digest separately.
#[derive(Debug)]
pub struct DeploymentSettings {
    settings: MacroSettings,
    fields: Option<LaunchFields>,
}

impl DeploymentSettings {
    /// Decode the exact received file, rejecting duplicate JSON keys and
    /// definitions that Desktop could preserve but cannot interpret.
    pub fn parse(bytes: &[u8]) -> Result<Self, SettingsError> {
        if bytes.len() > MAX_SETTINGS_BYTES {
            return Err(SettingsError::Invalid);
        }
        let text = std::str::from_utf8(bytes).map_err(|_| SettingsError::Invalid)?;
        let raw = argentic_core::durable_json::value(text).map_err(|_| SettingsError::Invalid)?;
        if !raw.is_object() {
            return Err(SettingsError::Invalid);
        }
        // Serde also accepts positional arrays for structs. F3 only carries
        // named field definitions, so require objects at every level.
        if let Some(definition) = raw.get("launchFields") {
            if !definition
                .get("fields")
                .and_then(Value::as_array)
                .is_some_and(|fields| fields.iter().all(Value::is_object))
            {
                return Err(SettingsError::InvalidFields);
            }
        }
        let settings: MacroSettings =
            serde_json::from_value(raw).map_err(|_| SettingsError::Invalid)?;
        let fields = settings.checked_fields()?;
        if settings.launch_fields.is_some() && fields.is_none() {
            return Err(SettingsError::InvalidFields);
        }
        if !settings
            .agent_names
            .iter()
            .all(|(id, name)| agent_name_fits(id, name))
        {
            return Err(SettingsError::Invalid);
        }
        Ok(Self { settings, fields })
    }

    /// Settings for host policy checks, including working directory selection.
    pub fn settings(&self) -> &MacroSettings {
        &self.settings
    }
}

/// One F3 configuration input. Numbers travel as JSON tokens in strings.
#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
pub enum DeploymentInput {
    /// Text supplied by the operator.
    Text {
        /// Declared input key.
        key: String,
        /// Original text, including any surrounding spaces.
        value: String,
    },
    /// A finite JSON number.
    Number {
        /// Declared input key.
        key: String,
        /// JSON number spelling, without whitespace.
        value: String,
    },
    /// A literal boolean.
    Boolean {
        /// Declared input key.
        key: String,
        /// Selected value.
        value: bool,
    },
}

fn filled(text: &str, limit: usize) -> bool {
    // Match JavaScript trim in F3 as well as Desktop's Rust trim.
    text.len() <= limit
        && !text.trim().is_empty()
        && text
            .chars()
            .any(|c| c == '\u{85}' || (!c.is_whitespace() && c != '\u{feff}'))
}

impl DeploymentSettings {
    /// Check publication inputs against the inspected version and return its
    /// Argentic message. The host derives entry presence and flow.input from
    /// the archive, never from the publication request.
    pub fn validate_entry(
        &self,
        has_entry: bool,
        run_input_schema: Option<&Value>,
        start_message: Option<&str>,
        inputs: &[DeploymentInput],
    ) -> EngineResult<Option<String>> {
        let invalid = || failure("INPUT_INVALID", "", "Invalid deployment input");
        if inputs.len() > MAX_FIELDS || start_message.is_some_and(|s| !filled(s, 16_384)) {
            return Err(invalid());
        }
        let mut values = Map::new();
        for input in inputs {
            let (key, value) = match input {
                DeploymentInput::Text { key, value } if filled(value, MAX_TEXT_BYTES) => {
                    (key, Value::String(value.clone()))
                }
                DeploymentInput::Number { key, value } if value.len() <= 64 => {
                    let number = Value::Number(value.parse::<Number>().map_err(|_| invalid())?);
                    if !valid_number(&number) {
                        return Err(invalid());
                    }
                    (key, number)
                }
                DeploymentInput::Boolean { key, value } => (key, Value::Bool(*value)),
                _ => return Err(invalid()),
            };
            if !valid_key(key) || values.insert(key.clone(), value).is_some() {
                return Err(invalid());
            }
        }
        let values = Value::Object(values);
        if let Some(schema) = run_input_schema {
            return crate::encode_run_input(
                schema,
                start_message,
                (!inputs.is_empty()).then_some(&values),
            );
        }
        let required = self.settings.requires_start_message(has_entry);
        // Desktop can ignore stale form state. Never silently drop a submitted
        // message, declared form or input during publication.
        if (!has_entry && self.fields.is_some())
            || (start_message.is_some() && (!required || self.fields.is_some()))
        {
            return Err(invalid());
        }
        encode_message(
            has_entry,
            required,
            self.fields.as_ref(),
            start_message,
            (self.fields.is_some() || !inputs.is_empty()).then_some(&values),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn parse(settings: Value) -> Result<DeploymentSettings, SettingsError> {
        DeploymentSettings::parse(&serde_json::to_vec(&settings).unwrap())
    }

    fn settings() -> Value {
        json!({"schemaVersion":1,"hiddenAgentIds":[],"workingFolderMode":"perExecution"})
    }

    fn form(required: bool) -> DeploymentSettings {
        let mut raw = settings();
        raw["launchFields"] = json!({"version":"macro-launch-fields/1","fields":[
            {"key":"orders","label":"Orders","type":"number","required":required},
            {"key":"note","label":"Note","type":"text","required":false},
            {"key":"send","label":"Send","type":"boolean","required":false}
        ]});
        parse(raw).unwrap()
    }

    #[test]
    fn refuses_opaque_or_ambiguous_sidecars() {
        for fields in [
            Value::Null,
            json!({"legacy":true}),
            json!({"version":"macro-launch-fields/2","fields":[]}),
            json!({"version":"macro-launch-fields/1","fields":[["x","X","text",true]]}),
        ] {
            let mut raw = settings();
            raw["launchFields"] = fields;
            assert_eq!(parse(raw).unwrap_err(), SettingsError::InvalidFields);
        }
        for (key, value) in [
            ("schemaVersion", json!(2)),
            ("extra", json!(true)),
            ("agentNames", json!({"a":" "})),
            ("workingFolderMode", json!("unknown")),
        ] {
            let mut raw = settings();
            raw[key] = value;
            assert!(parse(raw).is_err());
        }
        assert!(DeploymentSettings::parse(br#"{"schemaVersion":1,"hiddenAgentIds":[],"workingFolderMode":"perExecution","agentNames":{"a":"first","a":"second"}}"#).is_err());
        let mut bytes = settings().to_string().into_bytes();
        bytes.resize(MAX_SETTINGS_BYTES, b' ');
        assert!(DeploymentSettings::parse(&bytes).is_ok());
        bytes.push(b' ');
        assert!(DeploymentSettings::parse(&bytes).is_err());
    }

    #[test]
    fn converts_f3_inputs_to_the_desktop_prompt() {
        let inputs: Vec<DeploymentInput> = serde_json::from_value(json!([
            {"key":"orders","type":"number","value":"1.25e1"},
            {"key":"send","type":"boolean","value":false},
            {"key":"note","type":"text","value":" Équipe "}
        ]))
        .unwrap();
        let required = form(true);
        let message = required
            .validate_entry(true, None, None, &inputs)
            .unwrap()
            .unwrap();
        let entry: Value = serde_json::from_str(&message).unwrap();
        let prompt: Value = serde_json::from_str(entry["prompt"].as_str().unwrap()).unwrap();
        assert_eq!(prompt["orders"].as_f64(), Some(12.5));
        assert_eq!(prompt["send"], false);
        assert_eq!(prompt["note"], " Équipe ");
        assert!(required
            .validate_entry(true, None, Some("extra"), &inputs)
            .is_err());
        assert!(required.validate_entry(false, None, None, &inputs).is_err());
        assert!(required.validate_entry(true, None, None, &[]).is_err());
        assert!(form(false).validate_entry(true, None, None, &[]).is_ok());
    }

    #[test]
    fn rejects_invalid_tokens_types_unknown_and_duplicate_keys() {
        let form = form(false);
        let check = |inputs: &[DeploymentInput]| form.validate_entry(true, None, None, inputs);
        for value in [
            "01",
            "1 ",
            "+1",
            "NaN",
            "1e999",
            "9007199254740992",
            &"1".repeat(65),
        ] {
            assert!(check(&[DeploymentInput::Number {
                key: "orders".into(),
                value: value.into()
            }])
            .is_err());
        }
        for (key, value) in [
            ("orders", "1"),
            ("extra", "x"),
            ("note", "\u{feff}"),
            ("note", &"é".repeat(2049)),
        ] {
            assert!(check(&[DeploymentInput::Text {
                key: key.into(),
                value: value.into()
            }])
            .is_err());
        }
        let flag = || DeploymentInput::Boolean {
            key: "send".into(),
            value: false,
        };
        assert!(check(&[flag(), flag()]).is_err());
        assert!(serde_json::from_value::<DeploymentInput>(
            json!({"key":"orders","type":"number","value":1})
        )
        .is_err());
    }

    #[test]
    fn free_message_and_run_input_use_the_version_contract() {
        let version = parse(settings()).unwrap();
        assert!(version.validate_entry(true, None, None, &[]).is_err());
        assert!(version
            .validate_entry(true, None, Some(&"é".repeat(8193)), &[])
            .is_err());
        assert!(version
            .validate_entry(true, None, Some("start"), &[])
            .is_ok());
        assert_eq!(
            version.validate_entry(false, None, None, &[]).unwrap(),
            None
        );
        let schema = json!({"type":"object","properties":{"orders":{"type":"integer"}},"required":["orders"],"additionalProperties":false});
        let inputs = [DeploymentInput::Number {
            key: "orders".into(),
            value: "2".into(),
        }];
        assert!(version.validate_entry(true, None, None, &inputs).is_err());
        assert_eq!(
            version
                .validate_entry(true, Some(&schema), None, &inputs)
                .unwrap(),
            crate::encode_run_input(&schema, Some(r#"{"orders":2}"#), None).unwrap()
        );
        assert!(version
            .validate_entry(true, Some(&schema), Some("{}"), &[])
            .is_err());
        assert!(version
            .validate_entry(true, Some(&schema), Some("{}"), &inputs)
            .is_err());
    }
}
