//! Read the local CLI's account summary, independently of Argentic's execution profiles.
//! Never import a CLI credential or forward its raw output to the webview.
use crate::core::process::{background_contained_tokio_command, ContainedBackgroundProcess};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use ts_rs::TS;

#[derive(Clone, Copy, Deserialize, Serialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum ExternalHarness {
    Codex,
    ClaudeCode,
    Opencode,
}

#[derive(Debug, PartialEq, Serialize, TS)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum ExternalHarnessStatus {
    NotDetected,
    Unknown,
    SignedOut,
    Connected { email: Option<String> },
    ApiKey,
    Configured { integrations: Vec<String> },
    NeedsAuth,
}

use ExternalHarnessStatus as Status;

impl ExternalHarness {
    fn executable(self) -> &'static str {
        match self {
            Self::Codex => "codex",
            Self::ClaudeCode => "claude",
            Self::Opencode => "opencode",
        }
    }

    fn args(self) -> &'static [&'static str] {
        match self {
            Self::Codex => &["app-server"],
            Self::ClaudeCode => &["auth", "status", "--json"],
            Self::Opencode => &["auth", "list", "--format", "json", "--standalone"],
        }
    }
}

fn executable_path(harness: ExternalHarness) -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    // Desktop launches often omit per-user binary directories.
    let mut dirs: Vec<_> = std::env::split_paths(&path)
        .filter(|p| p.is_absolute())
        .collect();
    if let Some(home) = dirs::home_dir() {
        for bin in [".local/bin", ".opencode/bin", ".bun/bin", ".npm-global/bin"] {
            dirs.push(home.join(bin));
        }
    }
    #[cfg(windows)]
    if let Some(dir) = dirs::data_dir() {
        dirs.push(dir.join("npm"));
    }
    #[cfg(windows)]
    let suffixes = [".exe", ".cmd"];
    #[cfg(not(windows))]
    let suffixes = [""];
    dirs.into_iter()
        .flat_map(|dir| {
            suffixes
                .into_iter()
                .map(move |suffix| dir.join(format!("{}{suffix}", harness.executable())))
        })
        .find(|p| {
            let Ok(metadata) = p.metadata() else {
                return false;
            };
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if metadata.permissions().mode() & 0o111 == 0 {
                    return false;
                }
            }
            metadata.is_file()
        })
}

fn email(value: &Value) -> Option<String> {
    let address = value.as_str()?.trim();
    let (user, domain) = address.split_once('@')?;
    (!user.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && address.len() <= 254
        && !address.chars().any(|c| c.is_control() || c.is_whitespace()))
    .then(|| address.to_owned())
}

fn codex_status(result: &Value) -> Status {
    let account = &result["account"];
    match account["type"].as_str() {
        Some("chatgpt") => Status::Connected {
            email: email(&account["email"]),
        },
        Some("apiKey") => Status::ApiKey,
        None if result.get("account") == Some(&Value::Null)
            && result["requiresOpenaiAuth"] == true =>
        {
            Status::SignedOut
        }
        _ => Status::Unknown,
    }
}

fn claude_status(value: &Value) -> Status {
    match value["loggedIn"].as_bool() {
        Some(false) => Status::SignedOut,
        Some(true) if matches!(value["authMethod"].as_str(), Some("api_key" | "apiKey")) => {
            Status::ApiKey
        }
        Some(true) => Status::Connected {
            email: email(&value["email"]),
        },
        None => Status::Unknown,
    }
}

// OpenCode lists integrations rather than one authenticated user. Do not infer
// an active account from order or display arbitrary credential labels/IDs.
fn opencode_status(value: &Value) -> Status {
    let Some(entries) = value.as_array() else {
        return Status::Unknown;
    };
    if entries.is_empty() {
        return Status::SignedOut;
    }
    let mut integrations = Vec::new();
    let mut needs_auth = false;
    for entry in entries {
        let Some(name) = entry["name"]
            .as_str()
            .filter(|s| !s.trim().is_empty() && s.len() <= 80 && !s.chars().any(char::is_control))
        else {
            continue;
        };
        let Some(connections) = entry["connections"].as_array() else {
            continue;
        };
        for connection in connections {
            if connection["status"]["status"] == "needs_auth" {
                needs_auth = true;
                continue;
            }
            let label = match connection["type"].as_str() {
                Some("credential") if connection["method"] == "oauth" => {
                    email(&connection["label"])
                }
                Some("credential" | "env") => None,
                _ => continue,
            };
            let display =
                label.map_or_else(|| name.to_owned(), |label| format!("{name} · {label}"));
            if !integrations.contains(&display) {
                integrations.push(display);
            }
        }
    }
    if !integrations.is_empty() {
        Status::Configured { integrations }
    } else if needs_auth {
        Status::NeedsAuth
    } else {
        Status::Unknown
    }
}

const OUTPUT_LIMIT: u64 = 256 * 1024;

async fn codex_account(process: &mut ContainedBackgroundProcess) -> Option<Status> {
    let mut stdin = process.take_stdin()?;
    let mut lines = BufReader::new(process.take_stdout()?.take(OUTPUT_LIMIT)).lines();
    let init = json!({"id":1, "method":"initialize", "params":{
        "clientInfo":{"name":"macro","version":env!("CARGO_PKG_VERSION")}
    }});
    stdin.write_all(format!("{init}\n").as_bytes()).await.ok()?;
    let mut initialized = false;
    while let Some(line) = lines.next_line().await.ok()? {
        let frame: Value = serde_json::from_str(&line).ok()?;
        if frame.get("method").is_some() {
            continue;
        }
        if !initialized && frame["id"] == 1 {
            frame.get("result")?;
            initialized = true;
            stdin.write_all(b"{\"method\":\"initialized\"}\n{\"id\":2,\"method\":\"account/read\",\"params\":{\"refreshToken\":false}}\n").await.ok()?;
        } else if initialized && frame["id"] == 2 {
            return Some(codex_status(frame.get("result")?));
        }
    }
    None
}

async fn read_status(
    harness: ExternalHarness,
    process: &mut ContainedBackgroundProcess,
) -> Option<Status> {
    if matches!(harness, ExternalHarness::Codex) {
        return codex_account(process).await;
    }
    let mut bytes = Vec::new();
    process
        .take_stdout()?
        .take(OUTPUT_LIMIT + 1)
        .read_to_end(&mut bytes)
        .await
        .ok()?;
    if bytes.len() as u64 > OUTPUT_LIMIT {
        return None;
    }
    let exit = process.wait().await.ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    match harness {
        // Claude exits with code 1 when signed out.
        ExternalHarness::ClaudeCode
            if exit.success() || (exit.code() == Some(1) && value["loggedIn"] == false) =>
        {
            Some(claude_status(&value))
        }
        ExternalHarness::Opencode if exit.success() => Some(opencode_status(&value)),
        _ => None,
    }
}

pub async fn probe(harness: ExternalHarness) -> Status {
    let Some(executable) = executable_path(harness) else {
        return Status::NotDetected;
    };
    // Never load a selected project's local configuration for a settings probe.
    let Ok(cwd) = tempfile::tempdir() else {
        return Status::Unknown;
    };
    let mut command = background_contained_tokio_command(executable);
    command
        .args(harness.args())
        .current_dir(cwd.path())
        .env("PWD", cwd.path())
        .stdin(if matches!(harness, ExternalHarness::Codex) {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    let Ok(mut process) = ContainedBackgroundProcess::spawn(command) else {
        return Status::Unknown;
    };
    let status =
        tokio::time::timeout(Duration::from_secs(8), read_status(harness, &mut process)).await;
    let _ = process.terminate_with_grace(Duration::ZERO).await;
    status.ok().flatten().unwrap_or(Status::Unknown)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn codex_uses_only_the_account_response() {
        let reply =
            json!({"account":{"type":"chatgpt","email":"a@example.test","extra":"private"}});
        assert_eq!(
            codex_status(&reply),
            Status::Connected {
                email: Some("a@example.test".into())
            }
        );
        assert_eq!(
            codex_status(&json!({"account":{"type":"apiKey"}})),
            Status::ApiKey
        );
        assert_eq!(
            codex_status(&json!({"account":null, "requiresOpenaiAuth":true})),
            Status::SignedOut
        );
        assert_eq!(
            codex_status(&json!({"error":"bad response"})),
            Status::Unknown
        );
    }

    #[test]
    fn claude_does_not_expose_a_stale_identity() {
        assert_eq!(
            claude_status(&json!({"loggedIn":false,"email":"old@example.test"})),
            Status::SignedOut
        );
        assert_eq!(
            claude_status(&json!({"loggedIn":true,"email":"a@example.test"})),
            Status::Connected {
                email: Some("a@example.test".into())
            }
        );
        assert_eq!(
            claude_status(
                &json!({"loggedIn":true,"authMethod":"api_key","email":"old@example.test"})
            ),
            Status::ApiKey
        );
        assert_eq!(
            claude_status(&json!({"loggedIn":true,"email":"invalid"})),
            Status::Connected { email: None }
        );
    }

    #[test]
    fn opencode_keeps_distinct_integrations_without_raw_credential_details() {
        let result = opencode_status(&json!([
            {"name":"OpenAI","connections":[
                {"type":"credential","method":"oauth","label":"user@example.test","id":"not for display"},
                {"type":"credential","method":"oauth","label":"old@example.test","status":{"status":"needs_auth"}}
            ]},
            {"name":"OpenCode Go","connections":[
                {"type":"credential","method":"key","label":"private"},
                {"type":"env","name":"ENV_NAME"}
            ]}
        ]));
        assert_eq!(
            result,
            Status::Configured {
                integrations: vec!["OpenAI · user@example.test".into(), "OpenCode Go".into()]
            }
        );
        assert_eq!(opencode_status(&json!([])), Status::SignedOut);
        assert_eq!(
            opencode_status(
                &json!([{"name":"Cloud","connections":[{"type":"credential","status":{"status":"needs_auth"}}]}])
            ),
            Status::NeedsAuth
        );
        assert_eq!(
            opencode_status(&json!({"error":"unavailable"})),
            Status::Unknown
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn codex_waits_for_initialization_and_ignores_notifications() {
        let mut command = background_contained_tokio_command("/bin/sh");
        command
            .arg("-c")
            .arg(
                r#"
            read -r init
            case "$init" in *initialize*) ;; *) exit 1 ;; esac
            echo '{"id":1,"result":{}}'
            read -r ready
            read -r query
            case "$query" in *account/read*'"refreshToken":false'*) ;; *) exit 1 ;; esac
            echo '{"method":"account/updated","params":{}}'
            echo '{"id":2,"result":{"account":{"type":"chatgpt","email":"local@example.test"}}}'
        "#,
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped());
        let mut child = ContainedBackgroundProcess::spawn(command).unwrap();
        let reply = tokio::time::timeout(Duration::from_secs(3), codex_account(&mut child)).await;
        let _ = child.terminate_with_grace(Duration::ZERO).await;
        assert_eq!(
            reply.unwrap(),
            Some(Status::Connected {
                email: Some("local@example.test".into())
            })
        );
    }

    #[tokio::test]
    #[ignore = "Checks locally installed CLIs, without displaying account data"]
    async fn installed_cli_smoke() {
        let mut failed = false;
        for harness in [
            ExternalHarness::Codex,
            ExternalHarness::ClaudeCode,
            ExternalHarness::Opencode,
        ] {
            let status = probe(harness).await;
            let state = match status {
                Status::Unknown => {
                    failed = true;
                    "unavailable"
                }
                Status::NotDetected => "absent",
                _ => "status received",
            };
            eprintln!("{}: {state}", harness.executable());
        }
        assert!(!failed);
    }
}
