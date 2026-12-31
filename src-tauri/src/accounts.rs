use crate::{blocking, profile, station, Desktop};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, path::PathBuf, sync::Mutex};
use tauri::Manager;
use zeroize::Zeroizing;

#[derive(Default, Deserialize, Serialize)]
struct Accounts {
    active: Option<String>,
    primary: Option<String>,
    passwords: BTreeMap<String, String>,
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
    fn activate(&self, app: &tauri::AppHandle, users: &Accounts, name: &str) -> Result<(), String> {
        if !profile::valid_name(name) || !users.passwords.contains_key(name) {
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
pub async fn local_status(
    app: tauri::AppHandle,
    username: Option<String>,
) -> Result<serde_json::Value, String> {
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
            "active": u.active.is_some(), "known": username.is_some_and(|s|u.passwords.contains_key(&s)),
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
    password: String,
    old: Option<String>,
) -> Result<(), String> {
    let pass = Zeroizing::new(password);
    let old = Zeroizing::new(old.unwrap_or_default());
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
        if action == "password" {
            if users.active.as_ref() != Some(&username) {
                return Err("请重新登录".into());
            }
            profile::verify(&old, users.passwords.get(&username).ok_or("账户不存在")?)?;
            let hash = profile::verifier(&pass)?;
            let previous = users.passwords.insert(username.clone(), hash).unwrap();
            if let Err(e) = station::save(&gate.path(), &*users) {
                users.passwords.insert(username, previous);
                return Err(e);
            }
            return Ok(());
        }
        if action != "enter" || users.active.is_some() {
            return Err("账户状态已变化".into());
        }
        if let Some(hash) = users.passwords.get(&username) {
            profile::verify(&pass, hash)?
        } else {
            users
                .passwords
                .insert(username.clone(), profile::verifier(&pass)?);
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
    fn password_accepts_empty_short_unicode_and_long_input() {
        for secret in ["", "x", "  ", "🍀 密码 ", &"a".repeat(1024)] {
            let hash = profile::verifier(secret).unwrap();
            assert!(profile::verify(secret, &hash).is_ok());
            assert!(profile::verify(&format!("{secret}x"), &hash).is_err());
        }
    }
    #[test]
    fn registration_is_local_and_users_are_independent() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        let gate = Gate::load(dir.clone()).unwrap();
        let mut users = gate.users.lock().unwrap();
        users.primary = Some("A".into());
        users
            .passwords
            .insert("A".into(), profile::verifier("fixture-a").unwrap());
        users
            .passwords
            .insert("B".into(), profile::verifier("fixture-b").unwrap());
        station::save(&gate.path(), &*users).unwrap();
        let restored = Gate::load(dir.clone()).unwrap();
        let saved = restored.users.lock().unwrap();
        assert!(profile::verify("fixture-a", &saved.passwords["A"]).is_ok());
        assert!(profile::verify("fixture-a", &saved.passwords["B"]).is_err());
        assert!(!std::fs::read_to_string(gate.path())
            .unwrap()
            .contains("fixture-"));
        std::fs::remove_dir_all(dir).unwrap();
    }
}
