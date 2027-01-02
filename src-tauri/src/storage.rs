use crate::{blocking, servers, Desktop};
use serde_json::{json, Value};
use std::{
    fs, io,
    path::{Path, PathBuf},
};
use uuid::Uuid;

pub fn location() -> Option<PathBuf> {
    dirs::home_dir().map(|h| h.join(".panetide").join("desktop"))
}
#[cfg(not(all(debug_assertions, feature = "ui-tests", target_os = "macos")))]
pub fn init(old: &Path) -> io::Result<PathBuf> {
    let p = location().ok_or_else(|| io::Error::other("无法确定家目录"))?;
    migrate(old, &p)?;
    Ok(p)
}
#[cfg(any(
    test,
    not(all(debug_assertions, feature = "ui-tests", target_os = "macos"))
))]
fn migrate(old: &Path, dest: &Path) -> io::Result<()> {
    let base = dest.parent().unwrap();
    for dir in [base, dest, old] {
        if dir.is_symlink() || (dir.exists() && !dir.is_dir()) {
            return Err(io::Error::other("PaneTide 数据目录异常"));
        }
    }
    let private = crate::platform::create_private;
    if !base.exists() {
        private(base)?
    }
    if !dest.exists() {
        // WebView2 creates and locks its own profile before setup. Move a
        // legacy PaneTide store only when its application marker is present.
        if old.join("device-id").is_file()
            || old.join("personal.json").is_file()
            || old.join("accounts.json").is_file()
        {
            fs::rename(old, dest)?
        } else {
            private(dest)?
        }
    } else if old.join("device-id").exists() {
        return Err(io::Error::other("发现两份设备数据，未覆盖"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(dest, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}

pub fn measure(root: &Path, clean: bool) -> Result<Value, String> {
    fn scan(root: &Path, clean: bool) -> io::Result<Value> {
        if !root.symlink_metadata()?.is_dir() {
            return Err(io::Error::other("数据目录异常"));
        }
        let mut total = 0;
        let mut cache = 0;
        let mut plugins = 0;
        let mut dirs = vec![(root.to_owned(), false)];
        while let Some((dir, plugin)) = dirs.pop() {
            for entry in fs::read_dir(&dir)? {
                let e = entry?;
                let path = e.path();
                let Ok(meta) = path.symlink_metadata() else {
                    continue;
                };
                if meta.is_dir() {
                    if dir == root
                        && !matches!(
                            e.file_name().to_str(),
                            Some(
                                "device-packages"
                                    | "Browser"
                                    | "network-v1"
                                    | "plugins-v2"
                                    | "connections"
                                    | "servers"
                            )
                        )
                    {
                        continue;
                    }
                    dirs.push((
                        path,
                        plugin
                            || matches!(
                                e.file_name().to_str(),
                                Some("device-packages" | "Browser" | "network-v1" | "plugins-v2")
                            ),
                    ));
                } else if meta.is_file() {
                    let quota = e.file_name().to_str().is_some_and(|n| {
                        n.strip_prefix("quota-")
                            .or_else(|| n.strip_prefix("menu-"))
                            .and_then(|s| s.strip_suffix(".json"))
                            .is_some_and(|s| {
                                s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit())
                            })
                    });
                    if dir == root && (quota || e.file_name() == "agents-cache.json") {
                        if clean {
                            fs::remove_file(path)?;
                            continue;
                        }
                        cache += meta.len();
                    }
                    total += meta.len();
                    if plugin {
                        plugins += meta.len()
                    }
                }
            }
        }
        Ok(json!({"bytes":total,"plugins":plugins,"cache":cache,"path":root}))
    }
    scan(root, clean).map_err(|e| e.to_string())
}
#[tauri::command]
pub async fn usage_local(
    state: tauri::State<'_, Desktop>,
    device: String,
    clean: bool,
) -> Result<Value, String> {
    let n = state.node()?;
    let store = state.store.clone();
    let library = state.library.clone();
    let root = state.data.clone();
    blocking(move || {
        if device == n.station.id {
            let bytes = store.preview_bytes(&root, clean)?;
            let mut data = measure(&n.station.dir, clean)?;
            data["cache"] = json!(data["cache"].as_u64().unwrap_or(0) + bytes);
            match library.info(&root) {
                Ok((path, length)) => {
                    data["historyPath"] = json!(path);
                    data["history"] = json!(length);
                    data["bytes"] = json!(data["bytes"].as_u64().unwrap_or(0) + length);
                }
                Err(e) => data["historyError"] = json!(e),
            }
            return Ok(data);
        }
        if clean {
            return Err("请在目标设备上清理".into());
        }
        let result = n.request(
            Uuid::nil(),
            &device,
            crate::bridge::Call {
                tool: "storage_summary".into(),
                args: Value::Null,
                chat_id: Uuid::nil(),
            },
        )?;
        serde_json::from_str(&result.text).map_err(|_| "未能读取设备容量".into())
    })
    .await
}
#[tauri::command]
pub async fn usage_remote(
    state: servers::Scope,
    action: String,
    identity: Uuid,
) -> Result<Value, String> {
    blocking(move || {
        let auth = state
            .session
            .lock()
            .unwrap()
            .clone()
            .ok_or("服务器未连接")?;
        if identity.is_nil() || auth.conn.device.route != identity {
            return Err("账户已变化，请重新打开详情".into());
        }
        if action == "remove" && state.pool.in_use() {
            return Err("请先关闭正在使用的终端".into());
        }
        server_usage(&auth, &action)
    })
    .await
}

pub(crate) fn server_usage(auth: &crate::profile::Auth, action: &str) -> Result<Value, String> {
    let a = &auth.conn.profile;
    let cmd = format!(
        "python3 -c {}",
        crate::ssh::quote(include_str!("storage.py"))
    );
    let input = json!({"action":action,"owner":auth.conn.device.route,"account":a.account,"version":a.version});
    let result = auth
        .storage
        .run_bounded(&cmd, input.to_string().into_bytes(), 12)?;
    serde_json::from_str(result.lines().last().unwrap_or(""))
        .map_err(|_| "服务器未返回存储信息".into())
}

fn check_desktop(root: &Path, id: &str) -> Result<Vec<Uuid>, String> {
    if root.join("accounts").exists() {
        return Err("这台设备有其他 PaneTide 账号，卸载时会保留本机数据。".into());
    }
    if root.is_symlink()
        || root.parent().is_none_or(|p| p.is_symlink())
        || root.join("device-id").is_symlink()
        || fs::read_to_string(root.join("device-id")).as_deref().ok() != Some(id)
    {
        return Err("设备目录不匹配".into());
    }
    let mut credentials = vec![];
    for item in fs::read_dir(root).map_err(|e| e.to_string())? {
        let item = item.map_err(|e| e.to_string())?;
        let name = item.file_name();
        let name = name.to_str().ok_or("目录包含未知数据")?;
        let kind = item.file_type().map_err(|e| e.to_string())?;
        if kind.is_dir() && name == "conversations" {
            for e in fs::read_dir(item.path()).map_err(|e| e.to_string())? {
                let e = e.map_err(|e| e.to_string())?;
                if !e.file_type().is_ok_and(|t| t.is_file())
                    || !matches!(
                        e.file_name().to_str(),
                        Some(
                            "history.sqlite"
                                | "history.sqlite-journal"
                                | "history.sqlite-wal"
                                | "history.sqlite-shm"
                        )
                    )
                {
                    return Err("聊天记录目录中还有其他文件，请保留本机数据".into());
                }
            }
            continue;
        }
        if kind.is_dir() && matches!(name, "agents" | "environment" | "toolchain") {
            return Err("数据目录内有程序或依赖，卸载时会保留本机数据。".into());
        }
        #[cfg(target_os = "macos")]
        if kind.is_file() && name == "PaneTide Keychain" {
            continue;
        }
        #[cfg(windows)]
        if kind.is_dir() && name == "credentials" {
            for entry in fs::read_dir(item.path()).map_err(|e| e.to_string())? {
                let credential = entry.map_err(|e| e.to_string())?;
                let key = credential.file_name();
                let key = key.to_str().ok_or("凭据目录异常")?;
                if key.len() != 64
                    || !key.bytes().all(|b| b.is_ascii_hexdigit())
                    || !credential.file_type().is_ok_and(|t| t.is_file())
                {
                    return Err("凭据目录内有未知文件，卸载时会保留本机数据。".into());
                }
            }
            continue;
        }
        if kind.is_dir()
            && matches!(
                name,
                "device-packages" | "network-v1" | "plugins-v2" | "Browser" | "connections"
            )
        {
            if name == "connections" {
                for entry in fs::read_dir(item.path()).map_err(|e| e.to_string())? {
                    let child = entry.map_err(|e| e.to_string())?;
                    let p = child.path();
                    if !child.file_type().is_ok_and(|t| t.is_dir())
                        || Uuid::parse_str(&child.file_name().to_string_lossy()).is_err()
                        || p.join("credential-id").is_symlink()
                    {
                        return Err("服务器连接目录异常".into());
                    }
                    if p.join("credential-id").is_file() {
                        credentials.push(crate::profile::remember::credential(&p)?)
                    }
                }
            }
        } else if !(kind.is_file()
            && (matches!(
                name,
                ".DS_Store"
                    | "activity-v2.sqlite3"
                    | "activity-v2.sqlite3-shm"
                    | "activity-v2.sqlite3-wal"
                    | "history-location.json"
                    | "personal.json"
                    | "paired.json"
                    | "installed-signing.sha256"
                    | "device-id"
                    | "accounts.json"
                    | "window.json"
                    | "network-source"
                    | "last.json"
                    | "index.db"
                    | "credential-id"
                    | "agents-cache.json"
            ) || (name.starts_with("quota-") || name.starts_with("menu-"))
                && name.ends_with(".json")))
        {
            return Err("数据目录中有未知文件，请保留本机数据".into());
        }
    }
    credentials.push(crate::profile::remember::credential(root)?);
    Ok(credentials)
}
// An additional local account can uninstall the app, but never remove the
// other accounts' data. The data directory comes from Gate, not the webview.
fn installation_root(data: &Path, base: &Path) -> bool {
    data == base
        || (data.parent() == Some(base.join("accounts").as_path())
            && data
                .file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|name| {
                    name.len() == 64 && name.bytes().all(|b| b.is_ascii_hexdigit())
                }))
}

#[tauri::command]
pub async fn check_local_cleanup(
    state: tauri::State<'_, Desktop>,
    device: String,
) -> Result<(), String> {
    let data = state.data.clone();
    blocking(move || {
        if location().as_ref() != Some(&data) {
            return Err("卸载时会保留本机各账号的数据。".into());
        }
        check_desktop(&data, &device).map(|_| ())
    })
    .await
}
#[tauri::command]
pub async fn uninstall_desktop(
    app: tauri::AppHandle,
    state: tauri::State<'_, Desktop>,
    device: String,
    purge: bool,
) -> Result<(), String> {
    let node = state.node()?;
    let base = location().ok_or("无法确定应用目录")?;
    if node.station.id != device || !installation_root(&state.data, &base) {
        return Err("仅可在本机正式应用操作".into());
    }
    if node.serving() {
        return Err("其他设备正在使用本机，请结束共享会话后再卸载。".into());
    }
    if state.pool.in_use() {
        return Err("本机仍有会话。请在对话标题菜单中选择「关闭连接」或「结束终端」。".into());
    }
    if servers::entries(&state)
        .iter()
        .any(|s| s.pool.in_use() || s.session.lock().unwrap().is_some())
    {
        return Err("请先在「设备管理」中断开服务器连接，再卸载应用。".into());
    }
    if purge && base != state.data {
        return Err("卸载时会保留本机各账号的数据。".into());
    }
    blocking(move || {
        let exe = std::env::current_exe().map_err(|e| e.to_string())?;
        #[cfg(target_os = "macos")]
        let bundle = {
            if !exe.ends_with("PaneTide.app/Contents/MacOS/panetide") {
                return Err("请使用已安装的应用".into());
            }
            exe.ancestors().nth(3).unwrap().to_owned()
        };
        #[cfg(not(target_os = "macos"))]
        let bundle = crate::platform::removal::inspect()?;
        if purge {
            for id in check_desktop(&base, &device)? {
                crate::profile::remember::forget(id)?
            }
            for suffix in ["", ".internet", ".activity"] {
                crate::platform::vault::remove(
                    "dev.panetide.desktop.node.v1",
                    &format!("{device}{suffix}"),
                )?;
            }
        }
        crate::local_tools::browser::unregister_bundle(&base, &exe)?;
        #[cfg(target_os = "macos")]
        {
            let mut trash = std::process::Command::new("/usr/bin/osascript");
            trash
                .args(["-l", "JavaScript", "-e", include_str!("trash.js")])
                .arg(bundle);
            if purge {
                trash.arg(base);
            }
            if !trash.status().map_err(|e| e.to_string())?.success() {
                return Err("移到废纸篓失败，请检查目录权限".into());
            }
        }
        #[cfg(not(target_os = "macos"))]
        crate::platform::removal::trash(bundle, purge.then_some(base.as_path()))?;
        #[cfg(windows)]
        crate::platform::alerts::unregister();
        app.exit(0);
        Ok(())
    })
    .await
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn uninstall_keeps_other_accounts_and_managed_programs() {
        let base = std::env::temp_dir().join(Uuid::new_v4().to_string());
        fs::create_dir(&base).unwrap();
        let id = crate::profile::device_id(&base).unwrap();
        assert!(installation_root(&base, &base));
        #[cfg(target_os = "macos")]
        fs::write(base.join("PaneTide Keychain"), b"fixture").unwrap();
        assert!(check_desktop(&base, &id.to_string()).is_ok());
        let second = base.join("accounts").join("a".repeat(64));
        fs::create_dir_all(&second).unwrap();
        assert!(installation_root(&second, &base));
        assert!(!installation_root(&base.join("accounts/wrong"), &base));
        assert!(!installation_root(
            &base.join("other").join("a".repeat(64)),
            &base
        ));
        assert!(check_desktop(&base, &id.to_string()).is_err());
        fs::remove_dir_all(base.join("accounts")).unwrap();
        fs::create_dir(base.join("agents")).unwrap();
        assert!(check_desktop(&base, &id.to_string()).is_err());
        fs::remove_dir_all(base).unwrap();
    }
    #[test]
    fn browser_profile_is_not_a_legacy_user_store() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let old = root.join("app");
        let dest = root.join(".panetide/desktop");
        fs::create_dir_all(old.join("EBWebView")).unwrap();
        migrate(&old, &dest).unwrap();
        assert!(old.join("EBWebView").is_dir());
        assert!(dest.is_dir() && !dest.join("EBWebView").exists());
        fs::remove_dir_all(root).unwrap()
    }
    #[test]
    fn only_managed_cache_is_removed() {
        let root = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let old = root.join("old");
        let dest = root.join(".panetide/desktop");
        fs::create_dir_all(&old).unwrap();
        fs::write(old.join("device-id"), "id").unwrap();
        fs::write(old.join("agents-cache.json"), "cache").unwrap();
        migrate(&old, &dest).unwrap();
        migrate(&old, &dest).unwrap();
        assert_eq!(measure(&dest, false).unwrap()["cache"], 5);
        assert_eq!(measure(&dest, true).unwrap()["bytes"], 2);
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(dest.join("device-id"), dest.join("agents-cache.json"))
                .unwrap();
            measure(&dest, true).unwrap();
            assert!(dest.join("device-id").exists());
        }
        fs::remove_dir_all(root).unwrap()
    }
}
