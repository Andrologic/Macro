//! User-scoped registration. Nothing is installed at startup. The unpacked
//! extension is built into the app so installation needs no download.
use super::{host::EXTENSION_ORIGIN, ChromeLink};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
};
use tauri::{Manager, Webview};
use tauri_plugin_opener::OpenerExt;

const NAME: &str = "com.macro.operate";
macro_rules! assets {
    ($($name:literal),+ $(,)?) => {
        &[$(($name, include_str!(concat!("../../../chrome-extension/", $name)))),+]
    };
}
const EXTENSION: &[(&str, &str)] = assets![
    "manifest.json",
    "popup.html",
    "popup.css",
    "popup.js",
    "worker.js",
    "picker.js",
    "_locales/en/messages.json",
    "_locales/fr/messages.json",
    "_locales/de/messages.json",
    "_locales/es/messages.json",
    "_locales/ja/messages.json",
    "_locales/ko/messages.json",
];

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) enum SetupAction {
    Status,
    Install,
    Reveal,
    Remove,
}

#[derive(Serialize)]
pub(crate) struct Setup {
    installed: bool,
    directory: PathBuf,
}

struct Locations {
    host: PathBuf,
    directory: PathBuf,
    executable: PathBuf,
}

impl Locations {
    fn current(caller: &Webview) -> io::Result<Self> {
        let data = caller
            .path()
            .app_local_data_dir()
            .map_err(io::Error::other)?
            .join("chrome");
        #[cfg(target_os = "linux")]
        let root = dirs::config_dir()
            .ok_or(io::ErrorKind::NotFound)?
            .join("google-chrome");
        #[cfg(target_os = "macos")]
        let root = dirs::data_dir()
            .ok_or(io::ErrorKind::NotFound)?
            .join("Google/Chrome");
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let root = data.clone();
        let executable = std::env::current_exe()?;
        #[cfg(target_os = "linux")]
        let executable = caller
            .env()
            .appimage
            .map(PathBuf::from)
            .unwrap_or(executable);
        Ok(Self {
            host: root
                .join("NativeMessagingHosts")
                .join(format!("{NAME}.json")),
            directory: data.join("extension"),
            executable,
        })
    }

    fn manifest(&self) -> Value {
        json!({
            "name": NAME, "description": "Macro Operate", "type": "stdio",
            "path": self.executable, "allowed_origins": [EXTENSION_ORIGIN],
        })
    }

    fn existing(&self) -> io::Result<Option<Value>> {
        match fs::read(&self.host) {
            Ok(raw) => {
                let value: Value = serde_json::from_slice(&raw)?;
                if value["name"] != NAME || value["allowed_origins"] != json!([EXTENSION_ORIGIN]) {
                    return Err(io::ErrorKind::AlreadyExists.into());
                }
                Ok(Some(value))
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn installed(&self) -> bool {
        self.existing().ok().flatten() == Some(self.manifest())
            && registry::registered(&self.host)
            && EXTENSION.iter().all(|(name, contents)| {
                fs::read_to_string(self.directory.join(name)).is_ok_and(|value| &value == contents)
            })
    }

    fn install(&self) -> io::Result<()> {
        self.existing()?;
        for (name, contents) in EXTENSION {
            replace(&self.directory.join(name), contents.as_bytes())?;
        }
        replace(&self.host, &serde_json::to_vec_pretty(&self.manifest())?)?;
        registry::register(&self.host)
    }

    fn remove(&self) -> io::Result<()> {
        if self.existing()?.is_some() {
            registry::unregister(&self.host)?;
            fs::remove_file(&self.host)?;
        }
        // Never recursively delete a folder that can be opened by the user.
        for (name, contents) in EXTENSION {
            let path = self.directory.join(name);
            if fs::read_to_string(&path).is_ok_and(|v| &v == contents) {
                fs::remove_file(&path)?;
                if let Some(dir) = path.parent() {
                    let _ = fs::remove_dir(dir);
                }
            }
        }
        let _ = fs::remove_dir(self.directory.join("_locales"));
        let _ = fs::remove_dir(&self.directory);
        Ok(())
    }
}

fn replace(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let dir = path.parent().ok_or(io::ErrorKind::NotFound)?;
    fs::create_dir_all(dir)?;
    let mut file = tempfile::NamedTempFile::new_in(dir)?;
    file.write_all(bytes)?;
    file.persist(path).map_err(|e| e.error)?;
    Ok(())
}

#[cfg(windows)]
mod registry {
    use super::*;
    use windows_registry::CURRENT_USER;
    const KEY: &str = r"Software\Google\Chrome\NativeMessagingHosts\com.macro.operate";

    pub(super) fn registered(path: &Path) -> bool {
        CURRENT_USER
            .open(KEY)
            .and_then(|k| k.get_string(""))
            .is_ok_and(|v| Path::new(&v) == path)
    }
    pub(super) fn register(path: &Path) -> io::Result<()> {
        let key = CURRENT_USER.create(KEY).map_err(io::Error::other)?;
        if let Ok(other) = key.get_string("") {
            if Path::new(&other) != path {
                return Err(io::ErrorKind::AlreadyExists.into());
            }
        }
        key.set_string("", path.to_string_lossy())
            .map_err(io::Error::other)
    }
    pub(super) fn unregister(path: &Path) -> io::Result<()> {
        if registered(path) {
            CURRENT_USER
                .create(KEY)
                .and_then(|k| k.remove_value(""))
                .map_err(io::Error::other)?;
        }
        Ok(())
    }
}
#[cfg(not(windows))]
mod registry {
    use super::*;
    pub(super) fn registered(_: &Path) -> bool {
        true
    }
    pub(super) fn register(_: &Path) -> io::Result<()> {
        Ok(())
    }
    pub(super) fn unregister(_: &Path) -> io::Result<()> {
        Ok(())
    }
}

#[tauri::command]
pub(crate) async fn operate_chrome_setup(
    caller: Webview,
    action: SetupAction,
) -> Result<Setup, String> {
    super::super::check_main(&caller)?;
    let paths = Locations::current(&caller).map_err(|_| "Chrome integration unavailable")?;
    match action {
        SetupAction::Status => {}
        SetupAction::Install => paths
            .install()
            .map_err(|_| "Cannot install the Chrome integration")?,
        SetupAction::Reveal => caller
            .opener()
            .open_path(
                paths.directory.to_string_lossy().to_string(),
                None::<String>,
            )
            .map_err(|_| "Cannot open the extension directory")?,
        SetupAction::Remove => {
            caller.state::<ChromeLink>().disconnect();
            paths
                .remove()
                .map_err(|_| "Cannot remove the Chrome integration")?;
        }
    }
    Ok(Setup {
        installed: paths.installed(),
        directory: paths.directory,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use sha2::{Digest, Sha256};

    #[test]
    fn only_the_shipped_active_tab_extension_is_allowed() {
        let manifest: Value = serde_json::from_str(EXTENSION[0].1).unwrap();
        let key = STANDARD.decode(manifest["key"].as_str().unwrap()).unwrap();
        let id: String = Sha256::digest(key)[..16]
            .iter()
            .flat_map(|b| [char::from(b'a' + (b >> 4)), char::from(b'a' + (b & 15))])
            .collect();
        assert_eq!(EXTENSION_ORIGIN, format!("chrome-extension://{id}/"));
        assert_eq!(
            manifest["permissions"],
            json!(["activeTab", "scripting", "nativeMessaging"])
        );
        assert!(manifest.get("host_permissions").is_none());
        assert!(manifest.get("content_scripts").is_none());
    }

    #[cfg(unix)]
    #[test]
    fn installation_is_reversible_and_leaves_unowned_files_alone() {
        let temp = tempfile::tempdir().unwrap();
        let paths = Locations {
            host: temp.path().join("host.json"),
            directory: temp.path().join("extension"),
            executable: temp.path().join("Macro"),
        };
        assert!(!paths.installed());
        paths.install().unwrap();
        paths.install().unwrap();
        assert!(paths.installed());
        let other = paths.directory.join("user-file.txt");
        fs::write(&other, "example").unwrap();
        paths.remove().unwrap();
        assert!(!paths.host.exists());
        assert!(other.exists());
        fs::write(&paths.host, "{}").unwrap();
        assert!(paths.install().is_err());
        assert!(paths.remove().is_err());
        assert_eq!(fs::read_to_string(&paths.host).unwrap(), "{}");
    }
}
