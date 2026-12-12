//! Macro-owned site data. The settings database contains only opaque ids and
//! display names. A tab's storage choice cannot change after its creation.
use super::check_main;
use crate::{commands::DbPool, db::repository};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{webview::WebviewBuilder, AppHandle, Manager, Webview};
use uuid::Uuid;

const KEY: &str = "operate:browser-profiles:v1";
const UNAVAILABLE: &str = "Browser profile unavailable";

#[derive(Default)]
pub(crate) struct Profiles {
    // Includes hidden views. Serialize deletion with creation and reservation,
    // but never block the UI thread on asynchronous storage or WebKit calls.
    transition: tokio::sync::Mutex<()>,
    bindings: Mutex<HashMap<String, Uuid>>,
}

#[derive(Serialize, Deserialize)]
struct Profile {
    id: Uuid,
    name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Catalog {
    supported: bool,
    profiles: Vec<Profile>,
    in_use: Vec<Uuid>,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase", deny_unknown_fields)]
pub(crate) enum Action {
    List,
    Create { name: String },
    Delete { id: Uuid },
}

fn supported() -> bool {
    #[cfg(target_os = "macos")]
    return objc2::available!(macos = 14.0);
    #[cfg(not(target_os = "macos"))]
    cfg!(any(windows, target_os = "linux"))
}

fn add(profiles: &mut Vec<Profile>, name: &str) -> Result<(), String> {
    let name = name.trim();
    if name.is_empty()
        || name.chars().count() > 40
        || name.chars().any(char::is_control)
        || profiles
            .iter()
            .any(|entry| entry.name.to_lowercase() == name.to_lowercase())
    {
        return Err("Invalid or duplicate browser profile name".into());
    }
    profiles.push(Profile {
        id: Uuid::new_v4(),
        name: name.into(),
    });
    Ok(())
}

async fn load(pool: &sqlx::SqlitePool) -> Result<Vec<Profile>, String> {
    match repository::get_app_setting(pool, KEY)
        .await
        .map_err(|_| UNAVAILABLE)?
    {
        None => Ok(Vec::new()),
        Some(setting) => serde_json::from_str(&setting.value_json).map_err(|_| UNAVAILABLE.into()),
    }
}

async fn save(pool: &sqlx::SqlitePool, profiles: &[Profile]) -> Result<(), String> {
    let value = serde_json::to_string(profiles).map_err(|_| UNAVAILABLE)?;
    repository::set_app_setting(pool, KEY, &value)
        .await
        .map_err(|_| UNAVAILABLE)?;
    Ok(())
}

#[cfg(not(target_os = "macos"))]
fn directory(root: &std::path::Path, id: Uuid) -> Result<std::path::PathBuf, String> {
    let path = root.join("operate-profiles").join(id.to_string());
    crate::architect_library::storage::ensure_dir(root, &path).map_err(|_| UNAVAILABLE)?;
    Ok(path)
}

#[cfg(not(target_os = "macos"))]
async fn remove_site_data(app: &AppHandle, id: Uuid) -> Result<(), String> {
    let root = app.path().app_local_data_dir().map_err(|_| UNAVAILABLE)?;
    tokio::task::spawn_blocking(move || {
        let path = directory(&root, id)?;
        std::fs::remove_dir_all(path).map_err(|_| UNAVAILABLE.to_owned())
    })
    .await
    .map_err(|_| UNAVAILABLE)?
}

#[cfg(target_os = "macos")]
async fn remove_site_data(app: &AppHandle, id: Uuid) -> Result<(), String> {
    let stores = app
        .fetch_data_store_identifiers()
        .await
        .map_err(|_| UNAVAILABLE)?;
    if stores.contains(id.as_bytes()) {
        app.remove_data_store(*id.as_bytes())
            .await
            .map_err(|_| UNAVAILABLE)?;
    }
    Ok(())
}

impl Profiles {
    pub(super) fn check(&self, label: &str, profile: Option<Uuid>) -> Result<(), String> {
        if self
            .bindings
            .lock()
            .map_err(|_| UNAVAILABLE)?
            .get(label)
            .copied()
            != profile
        {
            return Err(UNAVAILABLE.into());
        }
        Ok(())
    }

    pub(super) fn forget(&self, label: &str) {
        if let Ok(mut bindings) = self.bindings.lock() {
            bindings.remove(label);
        }
    }

    pub(super) async fn configure(
        &self,
        app: &AppHandle,
        label: &str,
        profile: Option<Uuid>,
        builder: WebviewBuilder<tauri::Wry>,
    ) -> Result<WebviewBuilder<tauri::Wry>, String> {
        let Some(id) = profile else {
            self.check(label, None)?;
            return Ok(builder.incognito(true));
        };
        if !supported() {
            return Err(UNAVAILABLE.into());
        }
        let _transition = self.transition.lock().await;
        let pool = app
            .state::<DbPool>()
            .wait_until_ready()
            .await
            .map_err(|_| UNAVAILABLE)?;
        if !load(&pool).await?.iter().any(|profile| profile.id == id) {
            return Err(UNAVAILABLE.into());
        }
        #[cfg(target_os = "macos")]
        let builder = builder.data_store_identifier(*id.as_bytes());
        #[cfg(not(target_os = "macos"))]
        let builder = builder.data_directory(directory(
            &app.path().app_local_data_dir().map_err(|_| UNAVAILABLE)?,
            id,
        )?);
        self.check(label, None)?;
        self.bindings
            .lock()
            .map_err(|_| UNAVAILABLE)?
            .insert(label.to_owned(), id);
        Ok(builder.incognito(false))
    }
}

#[tauri::command]
pub(crate) async fn operate_browser_profiles(
    caller: Webview,
    action: Action,
) -> Result<Catalog, String> {
    check_main(&caller)?;
    if !supported() {
        return Ok(Catalog {
            supported: false,
            profiles: vec![],
            in_use: vec![],
        });
    }
    let state = caller.state::<Profiles>();
    let _transition = state.transition.lock().await;
    let in_use: Vec<_> = state
        .bindings
        .lock()
        .map_err(|_| UNAVAILABLE)?
        .values()
        .copied()
        .collect();
    let pool = caller
        .state::<DbPool>()
        .wait_until_ready()
        .await
        .map_err(|_| UNAVAILABLE)?;
    let mut profiles = load(&pool).await?;
    match action {
        Action::List => {}
        Action::Create { name } => {
            add(&mut profiles, &name)?;
            save(&pool, &profiles).await?;
        }
        Action::Delete { id } => {
            if in_use.contains(&id) || !profiles.iter().any(|profile| profile.id == id) {
                return Err(UNAVAILABLE.into());
            }
            remove_site_data(caller.app_handle(), id).await?;
            profiles.retain(|profile| profile.id != id);
            save(&pool, &profiles).await?;
        }
    }
    Ok(Catalog {
        supported: true,
        profiles,
        in_use,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn catalog_persists_names_and_independent_random_ids() {
        let db = sqlx::SqlitePool::connect("sqlite::memory:").await.unwrap();
        sqlx::query(
            "CREATE TABLE app_settings(key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT)",
        )
        .execute(&db)
        .await
        .unwrap();
        let mut catalog = load(&db).await.unwrap();
        add(&mut catalog, "  Test A  ").unwrap();
        add(&mut catalog, "Test B").unwrap();
        assert!(add(&mut catalog, "test a").is_err());
        assert!(add(&mut catalog, "  ").is_err());
        save(&db, &catalog).await.unwrap();
        let restored = load(&db).await.unwrap();
        assert_eq!(restored[0].name, "Test A");
        assert_eq!(restored[0].id, catalog[0].id);
        assert_ne!(restored[0].id, restored[1].id);
        let state = Profiles::default();
        state
            .bindings
            .lock()
            .unwrap()
            .insert("tab".into(), restored[0].id);
        assert!(state.check("tab", Some(restored[1].id)).is_err());
        assert!(state.check("tab", None).is_err());
        state.forget("tab");
        assert!(state.check("tab", None).is_ok());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn isolated_directories_are_private_and_reject_links() {
        use std::os::unix::fs::PermissionsExt;
        let root = tempfile::tempdir().unwrap();
        let first = directory(root.path(), Uuid::new_v4()).unwrap();
        assert_eq!(
            std::fs::metadata(&first).unwrap().permissions().mode() & 0o077,
            0
        );
        let second = Uuid::new_v4();
        std::os::unix::fs::symlink(&first, first.parent().unwrap().join(second.to_string()))
            .unwrap();
        assert!(directory(root.path(), second).is_err());
    }
}
