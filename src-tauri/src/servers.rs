//! A connection owns its SSH master, profile lock, directory readers and PTY pool.
//! Each authenticated route owns its bridge. Device components are shared.
use crate::{blocking, profile, Desktop};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use tauri::{
    ipc::{CommandArg, CommandItem, InvokeError},
    Runtime, State,
};
use uuid::Uuid;
pub type Slots = Arc<Mutex<HashMap<Uuid, Desktop>>>;
pub(crate) struct Scope(Desktop);
impl Scope {
    pub fn inner(&self) -> &Desktop {
        &self.0
    }
}
impl std::ops::Deref for Scope {
    type Target = Desktop;
    fn deref(&self) -> &Desktop {
        &self.0
    }
}
pub(crate) fn resolve(root: &Desktop, slot: Option<&str>) -> Result<Desktop, String> {
    let key = slot.ok_or("未指定服务器")?;
    let id = Uuid::parse_str(key).map_err(|_| "无效服务器标识")?;
    root.servers
        .lock()
        .unwrap()
        .get(&id)
        .cloned()
        .ok_or_else(|| "服务器已断开".into())
}
impl<'a, R: Runtime> CommandArg<'a, R> for Scope {
    fn from_command(command: CommandItem<'a, R>) -> Result<Self, InvokeError> {
        let header = command
            .message
            .headers()
            .get("x-panetide-server")
            .map(|v| v.to_str())
            .transpose()
            .map_err(|_| "无效服务器标识")?;
        let local = header == Some("@device")
            && matches!(
                command.name,
                "decide"
                    | "plugin_stop"
                    | "plugin_history"
                    | "browse_program"
                    | "installation_folders"
                    | "agent_setup"
                    | "agent_updates"
                    | "program_environment"
                    | "agent_authorize"
                    | "agent_account"
                    | "write_terminal"
                    | "resize_terminal"
                    | "ack_terminal"
                    | "detach"
                    | "terminal_control"
                    | "browser_control"
                    | "desktop_control"
            );
        let root = State::<Desktop>::from_command(command)?;
        if local {
            return Ok(Self(root.inner().clone()));
        }
        Ok(Self(resolve(&root, header)?))
    }
}

pub fn entries(root: &Desktop) -> Vec<Desktop> {
    root.servers.lock().unwrap().values().cloned().collect()
}
pub fn owner(app: &tauri::AppHandle, route: Uuid) -> Result<Desktop, String> {
    use tauri::Manager;
    let root = app.state::<Desktop>();
    if root.pool.owner() == route && !root.quitting.load(std::sync::atomic::Ordering::Acquire) {
        return Ok(root.inner().clone());
    }
    entries(&root)
        .into_iter()
        .find(|d| d.pool.owner() == route && !d.quitting.load(std::sync::atomic::Ordering::Acquire))
        .ok_or("连接已变更".into())
}
fn folder(root: &Desktop, id: Uuid) -> std::path::PathBuf {
    // The first 0.9 login stored its identity directly under the application directory.
    if id.is_nil() {
        return root.data.clone();
    }
    root.data.join("connections").join(id.to_string())
}
#[tauri::command]
pub async fn desktop_info(state: State<'_, Desktop>) -> Result<serde_json::Value, String> {
    let root = state.inner().clone();
    blocking(move || {
        let data = &root.data;
        let device = profile::device_id(data)?;
        root.pool.bind(device);
        let last = std::fs::read(data.join("last.json"))
            .ok()
            .and_then(|s| serde_json::from_slice::<serde_json::Value>(&s).ok());
        // Never hold up first paint for directory walks or receipt cleanup.
        // The cutoff protects new previews opened while the worker runs.
        let cleanup = data.clone();
        let previews = root.tools().to_owned();
        let before = std::time::SystemTime::now();
        tauri::async_runtime::spawn_blocking(move || {
            crate::bridge::receipt::purge_expired(&cleanup);
            crate::file_access::sweep(&previews, before);
        });
        Ok(serde_json::json!({
            "deviceId":device,
            "deviceName":profile::local_name(),
            "platform":std::env::consts::OS,
            "last":last
        }))
    })
    .await
}
fn migrate(root: &Desktop, id: Uuid) -> Result<(), String> {
    let dest = folder(root, id);
    if id.is_nil() || dest.exists() {
        return Ok(());
    }
    if let Ok(entries) = std::fs::read_dir(root.data.join("servers")) {
        for item in entries.flatten() {
            if !item.file_type().is_ok_and(|f| f.is_dir()) {
                continue;
            }
            let old = item.path().join(id.to_string());
            if old.symlink_metadata().is_ok_and(|m| m.is_dir()) && old.join("device-id").is_file() {
                std::fs::create_dir_all(dest.parent().unwrap()).map_err(|e| e.to_string())?;
                std::fs::rename(old, dest).map_err(|_| "无法迁移本机连接信息")?;
                break;
            }
        }
    }
    Ok(())
}
#[tauri::command]
pub async fn reserve_server(state: State<'_, Desktop>, id: Uuid) -> Result<(), String> {
    let root = state.inner().clone();
    blocking(move || {
        migrate(&root, id)?;
        let mut slots = root.servers.lock().unwrap();
        slots.entry(id).or_insert_with(|| Desktop {
            data: folder(&root, id),
            local: Some(root.data.clone()),
            network: root.network.clone(),
            background: root.background.clone(),
            #[cfg(target_os = "macos")]
            browser: root.browser.clone(),
            #[cfg(target_os = "macos")]
            controller: root.controller.clone(),
            ..Default::default()
        });
        Ok(())
    })
    .await
}
// An application round trip over the already authenticated SSH master.
// Never attempt login or change the connection state to measure latency.
pub(crate) fn probe_ssh(target: &crate::ssh::Target) -> Result<u64, String> {
    if !target.control.as_ref().is_some_and(|m| m.usable()) {
        return Err("SSH 通道不可用".into());
    }
    let start = std::time::Instant::now();
    let reply = target.run_bounded("printf '\nPT_READY\n'", Vec::new(), 5)?;
    if !reply.lines().any(|s| s.trim() == "PT_READY") {
        return Err("未收到服务器响应".into());
    }
    Ok((start.elapsed().as_millis() as u64).max(1))
}

#[tauri::command]
pub async fn server_ping(state: Scope) -> Result<u64, String> {
    blocking(move || {
        let target = state
            .session
            .lock()
            .unwrap()
            .as_ref()
            .map(|a| a.conn.target.clone())
            .or_else(|| {
                state
                    .direct
                    .lock()
                    .unwrap()
                    .as_ref()
                    .map(|(t, _)| t.clone())
            })
            .ok_or("服务器未连接")?;
        probe_ssh(&target)
    })
    .await
}

// Check the local master only. A nonzero command or PTY exit never proves a broken transport.
#[tauri::command]
pub fn ssh_alive(state: Scope) -> Option<bool> {
    {
        let guard = state.session.try_lock().ok()?;
        let master = guard.as_ref()?.conn.target.control.as_ref()?;
        if master.usable() {
            Some(true)
        } else if state.pool.recovering() {
            None
        } else {
            Some(false)
        }
    }
}

#[tauri::command]
pub async fn close_server(
    state: State<'_, Desktop>,
    id: Uuid,
    forget: bool,
    remove: Option<bool>,
) -> Result<(), String> {
    let root = state.inner().clone();
    blocking(move || {
        let slot = root.servers.lock().unwrap().remove(&id);
        if let Some(d) = slot {
            d.bridge.disconnect_tools(&d, remove.unwrap_or(false));
            d.quit();
        }
        if forget {
            migrate(&root, id)?;
            let path = folder(&root, id);
            if path.join("device-id").exists() {
                profile::remember::forget(profile::remember::credential(&path)?)?;
            }
            if remove.unwrap_or(false) {
                if id.is_nil() {
                    let file = path.join("last.json");
                    if file.exists() {
                        std::fs::remove_file(file).map_err(|e| e.to_string())?
                    }
                } else if path.exists() {
                    std::fs::remove_dir_all(path).map_err(|e| e.to_string())?;
                }
            }
        }
        Ok(())
    })
    .await
}
pub fn drain(root: &Desktop, done: &std::sync::mpsc::Sender<()>) {
    for (_, child) in std::mem::take(&mut *root.servers.lock().unwrap()) {
        let finished = done.clone();
        std::thread::spawn(move || {
            child.quit();
            drop(finished);
        });
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn migration_does_not_need_the_old_login_online() {
        let base = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let root = Desktop {
            data: base.clone(),
            ..Default::default()
        };
        let id = Uuid::new_v4();
        let old = base.join("servers").join("legacy").join(id.to_string());
        let device = profile::device_id(&old).unwrap();
        migrate(&root, id).unwrap();
        migrate(&root, id).unwrap();
        assert_eq!(profile::device_id(&folder(&root, id)).unwrap(), device);
        assert!(!old.exists());
        assert!(root.session.lock().unwrap().is_none());
        std::fs::remove_dir_all(base).unwrap();
    }
    #[test]
    fn routes_never_fall_back() {
        let root = Desktop::default();
        let id = Uuid::new_v4();
        let key = id.to_string();
        let slot = Desktop::default();
        root.servers.lock().unwrap().insert(id, slot.clone());
        assert!(resolve(&root, None).is_err());
        assert!(Arc::ptr_eq(
            &resolve(&root, Some(&key)).unwrap().session,
            &slot.session
        ));
        assert!(resolve(&root, Some("")).is_err());
        root.servers.lock().unwrap().clear();
        assert!(resolve(&root, Some(&key)).is_err());
    }
}

#[tauri::command]
pub async fn inspect_host(
    ssh_password: Option<String>,
    state: Scope,
    mut target: crate::ssh::Target,
) -> Result<serde_json::Value, String> {
    blocking(move || {
        if state.session.lock().unwrap().is_some() {
            return Err("服务器已连接".into());
        }
        target.launcher.clear();
        crate::ssh_prompt::scoped(false, ssh_password, || state.prepare_ssh(&mut target))?;
        let route = Uuid::new_v4();
        let report = crate::environment::host(&state, &target, route)?;
        if report.missing.is_empty() {
            return Ok(serde_json::json!({"direct":false}));
        }
        state.pool.bind(route);
        Ok(serde_json::json!({"direct":true,"setup":report}))
    })
    .await
}
#[tauri::command]
pub async fn available_agents(state: Scope) -> Result<serde_json::Value, String> {
    blocking(move || {
        let conn = state
            .session
            .lock()
            .unwrap()
            .as_ref()
            .map(|a| a.conn.clone());
        if let Some(c) = conn {
            crate::profile::available(&c)
        } else {
            let (t, _) = state
                .direct
                .lock()
                .unwrap()
                .clone()
                .ok_or("请先连接服务器")?;
            crate::direct::available(&t)
        }
    })
    .await
}

pub fn program_check(t: &crate::ssh::Target, folder: &str) -> Result<serde_json::Value, String> {
    use crate::ssh::quote;
    let script = r#"exe=0; dir=0; [ -f "$1" ] && [ -x "$1" ] && exe=1; [ -d "$2" ] && [ -x "$2" ] && dir=1; echo "PT_CHECK $exe $dir""#;
    let command = t.inside(&format!(
        "sh -c {} panetide {} {}",
        quote(script),
        quote(&t.codex),
        quote(folder)
    ));
    let result = t.run(&command, vec![])?;
    let parts: Vec<_> = result
        .lines()
        .last()
        .unwrap_or_default()
        .split_whitespace()
        .collect();
    match parts.as_slice() {
        ["PT_CHECK", exe, dir] => {
            Ok(serde_json::json!({"program":*exe=="1","directory":*dir=="1"}))
        }
        _ => Err("无法读取检测结果".into()),
    }
}
