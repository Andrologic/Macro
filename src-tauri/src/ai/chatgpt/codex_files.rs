use super::types::{CodexVersionFile, ModelsCacheFile, DEFAULT_CODEX_CLIENT_VERSION};
use semver::Version;
use std::ffi::OsString;
use std::path::PathBuf;

fn read_models_cache_file() -> Result<ModelsCacheFile, String> {
    let path = codex_models_cache_path()?;
    let content = std::fs::read_to_string(&path)
        .map_err(|error| format!("Failed to read {}: {}", path.display(), error))?;
    serde_json::from_str(&content)
        .map_err(|error| format!("Failed to parse {}: {}", path.display(), error))
}

fn read_codex_version_file() -> Result<CodexVersionFile, String> {
    let path = codex_version_path()?;
    let content = std::fs::read_to_string(&path)
        .map_err(|error| format!("Failed to read {}: {}", path.display(), error))?;
    serde_json::from_str(&content)
        .map_err(|error| format!("Failed to parse {}: {}", path.display(), error))
}

pub(super) fn resolve_codex_client_version() -> String {
    let cached = read_models_cache_file()
        .ok()
        .and_then(|file| file.client_version);
    let latest = read_codex_version_file()
        .ok()
        .and_then(|file| file.latest_version);
    newest_client_version(cached.as_deref(), latest.as_deref())
}

fn newest_client_version(cached: Option<&str>, latest: Option<&str>) -> String {
    [cached, latest, Some(DEFAULT_CODEX_CLIENT_VERSION)]
        .into_iter()
        .flatten()
        .filter_map(|value| Version::parse(value.trim()).ok())
        .max()
        .map_or_else(
            || DEFAULT_CODEX_CLIENT_VERSION.to_owned(),
            |version| version.to_string(),
        )
}

fn codex_models_cache_path() -> Result<PathBuf, String> {
    codex_home_dir().map(|path| path.join("models_cache.json"))
}

fn codex_version_path() -> Result<PathBuf, String> {
    codex_home_dir().map(|path| path.join("version.json"))
}

fn codex_home_dir() -> Result<PathBuf, String> {
    if let Some(codex_home) = std::env::var_os("CODEX_HOME").filter(|value| !value.is_empty()) {
        return Ok(PathBuf::from(codex_home));
    }

    let home = default_home_dir()
        .ok_or_else(|| "Could not resolve the user home directory.".to_string())?;
    Ok(PathBuf::from(home).join(".codex"))
}

fn default_home_dir() -> Option<OsString> {
    std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chooses_the_newest_valid_codex_client_version() {
        assert_eq!(
            newest_client_version(Some("0.0.0"), Some("0.167.0")),
            "0.167.0"
        );
        assert_eq!(
            newest_client_version(Some("0.170.0"), Some("0.166.0")),
            "0.170.0"
        );
        assert_eq!(
            newest_client_version(Some("invalid"), Some("0.1.0")),
            DEFAULT_CODEX_CLIENT_VERSION
        );
        assert_eq!(
            newest_client_version(None, None),
            DEFAULT_CODEX_CLIENT_VERSION
        );
    }
}
