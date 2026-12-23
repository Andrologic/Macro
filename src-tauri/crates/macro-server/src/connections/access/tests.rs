//! Configuration given to Argentic. `tests/providers.rs` covers the vault and
//! the public interface.
use super::*;
use crate::{
    connections::providers::ModelDeclaration,
    deployment::{ModelUse, Provider},
};

fn provider(prefix: &str, protocol: Protocol, models: &[&str]) -> PersonalProvider {
    PersonalProvider {
        declaration: ProviderDeclaration {
            connection_id: format!("conn_{prefix}"),
            provider_id: format!("provider-{prefix}"),
            destination: format!("https://{prefix}.example.test/v1"),
            local_network: false,
            models: models
                .iter()
                .map(|model| ModelDeclaration {
                    name: format!("{prefix}/{model}"),
                    model_id: model.split('#').next().unwrap().into(),
                    efforts: Vec::new(),
                })
                .collect(),
        },
        protocol,
    }
}

fn approved(provider: &PersonalProvider, index: usize) -> ApprovedModel {
    let declaration = &provider.declaration;
    let model = &declaration.models[index];
    ApprovedModel {
        name: model.name.clone(),
        effort: None,
        approved: ModelUse {
            component: "agents/main".into(),
            provider: Provider::OwnerProvider,
            provider_id: declaration.provider_id.clone(),
            model_id: model.model_id.clone(),
            destination: declaration.destination.clone(),
        },
    }
}

#[test]
fn argentic_only_knows_the_approved_models_at_their_destinations() {
    let providers = [
        provider("first", Protocol::ChatCompletions, &["team/one", "two"]),
        provider("second", Protocol::AnthropicMessages, &["three#fast"]),
        provider("third", Protocol::OpenAiResponses, &["four"]),
    ];
    check(&providers).unwrap();
    // Two agents may use the same model.
    let plan = [
        approved(&providers[0], 0),
        approved(&providers[1], 0),
        approved(&providers[0], 0),
    ];
    let configuration = approved_configuration(&providers, &plan).unwrap();
    assert_eq!(
        configuration,
        json!({ "providers": {
            "first": {
                "protocol": "chat-completions",
                "baseUrl": "https://first.example.test/v1",
                "models": ["team/one"],
            },
            "second": {
                "protocol": "anthropic-messages",
                "baseUrl": "https://second.example.test/v1",
                "models": ["three#fast"],
            },
        }})
    );
    let adapter = argentic(configuration).unwrap();
    qualify(&adapter, "first/team/one", None).unwrap();
    for other in ["first/two", "third/four"] {
        assert_eq!(
            qualify(&adapter, other, None).unwrap_err().code,
            "MODEL_UNAVAILABLE"
        );
    }
}
