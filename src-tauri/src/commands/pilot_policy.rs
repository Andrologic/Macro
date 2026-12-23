type PolicyResult<T> = std::result::Result<T, String>;

fn unavailable<T>(_: T) -> String {
    "content_unavailable".into()
}

/// Detection-only secrets use the existing vault, including provider OAuth and MCP
/// values. Never log this result or store it in a Pilot journal.
#[tauri::command]
pub async fn pilot_content_policy() -> PolicyResult<Vec<String>> {
    crate::secrets::blocking::run(pilot_content_policy_sync)
        .await
        .map_err(unavailable)?
}

fn pilot_content_policy_sync() -> PolicyResult<Vec<String>> {
    if !cfg!(unix) || std::env::var_os("WSL_INTEROP").is_some() {
        return Err("content_unavailable".into());
    }
    let mut values = Vec::new();
    for entry in crate::secrets::list_secret_metadata().map_err(unavailable)? {
        match entry.secret_type.as_str() {
            "apiKey" => {
                if let Some(value) = crate::secrets::get_api_key(&entry.id).map_err(unavailable)? {
                    values.push(value);
                }
            }
            "chatgptSession" => {
                if let Some(value) =
                    crate::secrets::get_chatgpt_secret(&entry.id).map_err(unavailable)?
                {
                    values.push(value.access_token);
                    values.push(value.refresh_token);
                }
            }
            _ => return Err("content_unavailable".into()),
        }
    }
    if values.len() > 4096 || values.iter().map(String::len).sum::<usize>() > 1024 * 1024 {
        return Err("resource_limit".into());
    }
    Ok(values)
}
