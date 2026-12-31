use crate::{blocking, profile, station, Desktop};
use serde::{Deserialize, Serialize};
use std::{path::PathBuf, sync::Mutex};
use tauri::Manager;

#[derive(Default, Deserialize, Serialize)]
struct Accounts {
    active: Option<String>,
    primary: Option<String>,
    // Read and discard the old credential map once, without decoding its entries.
    #[serde(default, skip_serializing, rename = "passwords")]
    legacy: Option<serde::de::IgnoredAny>,
}
pub fn healthy(app: &tauri::AppHandle) {
    if let Some(g) = app.try_state::<Gate>() {
        g.migrate()
    }
}
pub struct Gate {
    root: PathBuf,
    users: Mutex<Accounts>,
}
#[cfg_attr(all(debug_assertions, feature = "ui-tests"), allow(dead_code))]
impl Gate {
    fn path(&self) -> PathBuf {
        self.root.join("accounts.json")
    }
    fn load(root: PathBuf) -> Result<Self, String> {
        let path = root.join("accounts.json");
        if path.is_symlink() {
            return Err("账户目录无效".into());
        }
        let mut users: Accounts = station::read(&path)?;
        if users.primary.is_none() {
            let old: station::Settings = station::read(&root.join("personal.json"))?;
            users.primary = old.username.or_else(|| {
                std::fs::read(root.join("last.json"))
                    .ok()
                    .and_then(|v| serde_json::from_slice::<serde_json::Value>(&v).ok())
                    .and_then(|j| j["account"].as_str().map(str::to_owned))
            });
        }
        Ok(Self {
            root,
            users: Mutex::new(users),
        })
    }
    // Until the first healthy frame the previous release can still roll back.
    fn migrate(&self) {
        if let Ok(mut users) = self.users.lock() {
            if users.legacy.is_some() && station::save(&self.path(), &*users).is_ok() {
                users.legacy = None;
            }
        }
    }
    fn activate(&self, app: &tauri::AppHandle, users: &Accounts, name: &str) -> Result<(), String> {
        if !profile::valid_name(name) {
            return Err("请重新登录".into());
        }
        let dir = if users.primary.as_deref() == Some(name) {
            self.root.clone()
        } else {
            // One directory per local account, including on case-insensitive volumes.
            let base = self.root.join("accounts");
            if base.is_symlink() {
                return Err("账户目录无效".into());
            }
            use sha2::{Digest, Sha256};
            base.join(
                Sha256::digest(name.as_bytes())
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect::<String>(),
            )
        };
        if dir.is_symlink() {
            return Err("账户目录无效".into());
        }
        let st = station::Station::load(dir.clone())?;
        st.update(|s| {
            s.username = Some(name.into());
            Ok(())
        })?;
        if !app.manage(Desktop {
            data: dir,
            ..Default::default()
        }) {
            return Err("账户已经打开".into());
        }
        Ok(())
    }
}
#[cfg_attr(all(debug_assertions, feature = "ui-tests"), allow(dead_code))]
fn setup(app: &tauri::AppHandle, root: PathBuf) -> Result<(), String> {
    let gate = Gate::load(root)?;
    {
        let users = gate.users.lock().unwrap();
        if let Some(name) = &users.active {
            gate.activate(app, &users, name)?
        }
    }
    app.manage(gate);
    Ok(())
}
#[cfg(not(all(debug_assertions, feature = "ui-tests", target_os = "macos")))]
pub fn prepare(app: &tauri::AppHandle) {
    // Do this concurrently with WebView creation. No SSH, credential prompt
    // or agent inspection is needed for restoring local navigation.
    let app = app.clone();
    let gate = std::sync::Arc::new(Mutex::new(()));
    app.manage(Entry(gate.clone()));
    tauri::async_runtime::spawn_blocking(move || {
        let _guard = gate.lock().unwrap();
        let _ = ensure(&app);
    });
}
#[cfg(not(all(debug_assertions, feature = "ui-tests", target_os = "macos")))]
struct Entry(std::sync::Arc<Mutex<()>>);
#[cfg(not(all(debug_assertions, feature = "ui-tests", target_os = "macos")))]
fn ensure(app: &tauri::AppHandle) -> Result<(), String> {
    if app.try_state::<Gate>().is_some() {
        return Ok(());
    }
    let old = app.path().app_local_data_dir().map_err(|e| e.to_string())?;
    let data = crate::storage::init(&old).map_err(|e| format!("无法准备数据目录 · {e}"))?;
    setup(app, data)
}
#[tauri::command]
pub async fn local_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    #[cfg(not(all(debug_assertions, feature = "ui-tests", target_os = "macos")))]
    if app.try_state::<Gate>().is_none() {
        let h = app.clone();
        blocking(move || {
            let entry = h.state::<Entry>();
            let _lock = entry.0.lock().map_err(|_| "账户暂不可用")?;
            ensure(&h)
        })
        .await?;
    }
    Ok(if let Some(g) = app.try_state::<Gate>() {
        let u = g.users.lock().unwrap();
        serde_json::json!({
            "active": u.active.is_some(),
            "primary": u.active == u.primary, "previous": u.primary, "platform": std::env::consts::OS
        })
    } else {
        serde_json::json!({"active":true})
    })
}
#[tauri::command]
pub async fn local_account(
    app: tauri::AppHandle,
    action: String,
    username: String,
) -> Result<(), String> {
    blocking(move || {
        let gate = app.try_state::<Gate>().ok_or("账户不可用")?;
        let mut users = gate.users.lock().unwrap();
        if action == "logout" {
            users.active = None;
            station::save(&gate.path(), &*users)?;
            drop(users);
            if let Some(d) = app.try_state::<Desktop>() {
                d.quit()
            }
            app.request_restart();
            return Ok(());
        }
        if !profile::valid_name(&username) {
            return Err("用户名限 1–48 个汉字、字母、数字、横线或下划线".into());
        }
        if action != "enter" || users.active.is_some() {
            return Err("账户状态已变化".into());
        }
        users.primary.get_or_insert(username.clone());
        users.active = Some(username.clone());
        if let Err(e) = station::save(&gate.path(), &*users)
            .and_then(|_| gate.activate(&app, &users, &username))
        {
            users.active = None;
            let _ = station::save(&gate.path(), &*users);
            return Err(e);
        }
        Ok(())
    })
    .await
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn migration_preserves_primary_active_and_secondary_data() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir_all(dir.join("accounts/other")).unwrap();
        let path = dir.join("accounts.json");
        std::fs::write(
            &path,
            r#"{"active":"B","primary":"A","passwords":{"A":"obsolete","B":"obsolete"}}"#,
        )
        .unwrap();
        let data = dir.join("accounts/other/marker");
        std::fs::write(&data, "kept").unwrap();
        let gate = Gate::load(dir.clone()).unwrap();
        assert!(std::fs::read_to_string(&path)
            .unwrap()
            .contains("passwords"));
        gate.migrate();
        let saved = Gate::load(dir.clone()).unwrap();
        let users = saved.users.lock().unwrap();
        assert_eq!(users.primary.as_deref(), Some("A"));
        assert_eq!(users.active.as_deref(), Some("B"));
        assert!(!std::fs::read_to_string(path).unwrap().contains("passwords"));
        assert_eq!(std::fs::read_to_string(data).unwrap(), "kept");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
