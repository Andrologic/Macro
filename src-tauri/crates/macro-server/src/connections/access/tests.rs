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
        host_default: false,
        local_network: false,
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

#[test]
fn argentic_gets_a_default_only_when_the_plan_uses_one() {
    let providers = [
        provider("first", Protocol::ChatCompletions, &["one"]),
        provider("second", Protocol::OpenAiResponses, &["two"]),
    ];
    let unnamed = json!({ "permissions": "read-only" });
    let mut plan = [approved(&providers[0], 0), approved(&providers[1], 0)];
    let named = argentic(approved_configuration(&providers, &plan).unwrap()).unwrap();
    let refusal = named.qualify_agent(&unnamed, "/agents/main").unwrap_err();
    assert_eq!(refusal.code, "MODEL_UNAVAILABLE");

    plan[1].host_default = true;
    let configuration = approved_configuration(&providers, &plan).unwrap();
    assert_eq!(configuration["defaultModel"], "second/two");
    let adapter = argentic(configuration).unwrap();
    adapter.qualify_agent(&unnamed, "/agents/main").unwrap();

    plan[0].host_default = true;
    assert!(matches!(
        approved_configuration(&providers, &plan),
        Err(ProviderError::PlanChanged)
    ));
}

#[tokio::test]
async fn adapter_credentials_follow_rotation_but_never_a_changed_route() {
    use crate::{
        connections::{Operation, WriteReason},
        identity::{effective_uid, ServerSpaceId, SpaceContext},
        support::{create_key, Spaces, A},
        vault::SpaceKey,
    };
    let spaces = Spaces::new();
    let root = spaces.create(A);
    create_key(spaces.path());
    let context =
        SpaceContext::open(ServerSpaceId::parse(A).unwrap(), root, effective_uid()).unwrap();
    let store = Arc::new(
        SpaceStore::open(
            context.lock().unwrap(),
            SpaceKey::from_credentials(spaces.path()).unwrap(),
        )
        .await
        .unwrap(),
    );
    let mut first = provider("first", Protocol::ChatCompletions, &["one", "two"]);
    let access = PersonalModels::new(store.clone(), Kind::Owner, vec![first.clone()]).unwrap();
    let source = ApprovedCredentials {
        access: access.clone(),
        approved: vec![approved(&first, 0)],
        providers: access.current(),
        names: |_, port| Ok(vec![([8, 8, 8, 8], port).into()]),
    };
    let route = reqwest::Url::parse("https://first.example.test/v1/chat/completions").unwrap();
    assert!(source.credential("first/one", &route).await.is_none());
    for (generation, key) in [(0, "fixture-original"), (1, "fixture-rotated")] {
        let operation = Operation {
            id: format!("write-key-{generation}"),
            actor: "actor_demo".into(),
            params_sha256: "a".repeat(64),
        };
        let receipt = store
            .write_secret(
                &operation,
                &first.declaration.connection(generation),
                WriteReason::Reconnection,
                key.as_bytes(),
            )
            .await
            .unwrap();
        assert!(receipt.succeeded);
        assert!(source
            .credential("first/one", &route)
            .await
            .is_some_and(|v| v.as_str() == key));
        assert!(source.credential("first/two", &route).await.is_none());
        for other in [
            "https://first.example.test/v1/responses",
            "https://second.example.test/v1/chat/completions",
        ] {
            assert!(source
                .credential("first/one", &other.parse().unwrap())
                .await
                .is_none());
        }
    }
    // The approval of a public model never covers the local network.
    let refused: [Names; 4] = [
        |_, port| Ok(vec![([192, 168, 1, 20], port).into()]),
        |_, port| {
            Ok(vec![
                ([8, 8, 8, 8], port).into(),
                ([127, 0, 0, 1], port).into(),
            ])
        },
        |_, _| Ok(Vec::new()),
        |_, _| Err(std::io::ErrorKind::NotFound.into()),
    ];
    for names in refused {
        let source = ApprovedCredentials {
            access: access.clone(),
            approved: vec![approved(&first, 0)],
            providers: access.current(),
            names,
        };
        assert!(source.credential("first/one", &route).await.is_none());
    }
    first.protocol = Protocol::OpenAiResponses;
    access.declare(vec![first]).unwrap();
    assert!(source.credential("first/one", &route).await.is_none());
}
