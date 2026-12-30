//! Local installation is the source of truth. The SSH account stores names only.
use super::{
    catalog::Plugin,
    preferences::{self, Component, PluginState},
    *,
};
use crate::profile::Change;

fn with_route(d: &Desktop, route: Uuid) -> Result<Connection, String> {
    d.session
        .lock()
        .unwrap()
        .as_ref()
        .filter(|a| a.conn.device.route == route)
        .map(|a| a.conn.clone())
        .ok_or("登录状态已变化".into())
}
fn publish(d: &Desktop, route: Uuid) {
    let _serial = d.bridge.2.lock().unwrap();
    let mut auth = match d.session.lock().unwrap().clone() {
        Some(a) if a.conn.device.route == route => a,
        _ => return,
    };
    let names = {
        let inner = d.bridge.0.lock().unwrap();
        if inner.route != route || !inner.sync_pending {
            return;
        }
        inner.preferences.plugins()
    };
    if auth
        .update(&Change::Plugins {
            names: names.clone(),
        })
        .is_err()
    {
        return;
    }
    let mut active = d.session.lock().unwrap();
    let Some(a) = active.as_mut().filter(|a| a.conn.device.route == route) else {
        return;
    };
    if a.conn.profile.version <= auth.conn.profile.version {
        a.conn.device = auth.conn.device;
        a.conn.profile = auth.conn.profile;
    }
    let mut inner = d.bridge.0.lock().unwrap();
    if inner.route == route && inner.preferences.plugins() == names {
        inner.sync_pending = false
    }
}

fn view(d: &Desktop) -> Result<PluginState, String> {
    let (route, prefs, pending) = {
        let inner = d.bridge.0.lock().unwrap();
        (inner.route, inner.preferences.clone(), inner.sync_pending)
    };
    if pending {
        publish(d, route)
    }
    let mut state = prefs.state(false);
    {
        let session = d.session.lock().unwrap();
        session
            .as_ref()
            .filter(|a| a.conn.device.route == route)
            .ok_or("登录状态已变化")?;
    }
    #[cfg(target_os = "macos")]
    if state.active.installed.contains_key(&Plugin::Browser) {
        state.browser_fault = local_tools::browser::ensure(d, route).err();
    }
    let mut inner = d.bridge.0.lock().unwrap();
    if inner.route != route || prefs != inner.preferences {
        return Err("插件设置已变化".into());
    }
    state.link = inner.config.is_some() && !inner.local;
    state.sync_pending = inner.sync_pending;
    state.active.online = state.link && inner.status().online;
    if !state.link {
        inner.cancel(None);
        inner.seen.clear();
        #[cfg(unix)]
        {
            inner.connecting = None;
            inner.link.take();
        }
    }
    inner.permissions = if state.active.online {
        state.active.clone()
    } else {
        Capabilities::default()
    };
    Ok(state)
}

#[tauri::command]
pub async fn plugin_state(state: crate::servers::Scope) -> Result<PluginState, String> {
    let d = state.inner().clone();
    blocking(move || {
        let state = view(&d)?;
        #[cfg(unix)]
        if state.active.online {
            crate::network::account::sync(&d);
        }
        Ok(state)
    })
    .await
}
#[tauri::command]
pub async fn plugin_connect(
    app: AppHandle,
    state: crate::servers::Scope,
    route: Uuid,
) -> Result<PluginState, String> {
    let d = state.inner().clone();
    blocking(move || connect(app, &d, route)).await
}

fn connect(app: AppHandle, d: &Desktop, route: Uuid) -> Result<PluginState, String> {
    let c = with_route(d, route)?;
    if crate::background::hidden(d) && !d.pool.recovering() {
        return Err("当前连接已变化".into());
    }
    let status = view(d)?;
    if !status.link || status.active.online {
        return Ok(status);
    }
    #[cfg(not(unix))]
    {
        let _ = (app, c);
        Err("当前系统暂不支持回连".into())
    }
    #[cfg(unix)]
    {
        // Serialize with a simultaneous first turn on this same SSH route.
        // Re-read settings only after releasing the publication lock.
        let lock = d.bridge.2.lock().unwrap();
        let attempt = Uuid::new_v4();
        {
            let mut inner = d.bridge.0.lock().unwrap();
            if inner.route == route && inner.status().online {
                drop(inner);
                drop(lock);
                return view(d);
            }
            if inner.route != route || inner.connecting.is_some() {
                return Err("连接已变化".into());
            }
            inner.connecting = Some(attempt);
        }
        let link = unix::Link::connect(app, &c, route, &d.bridge.1);
        let mut inner = d.bridge.0.lock().unwrap();
        if inner.connecting != Some(attempt) {
            return Err("回连已取消".into());
        }
        inner.connecting = None;
        inner.link = Some(link?);
        // Never reinstall a permission snapshot taken before the SSH handshake.
        // A settings change may have revoked a plugin during that interval.
        inner.permissions = inner.preferences.state(true).active;
        drop(inner);
        drop(lock);
        let state = view(d)?;
        crate::network::account::sync(d);
        Ok(state)
    }
}

// A user can send before the webview connects the plugins. In particular
// WKWebView may suspend its visibility timer while another window is in front.
// Do not require TCP/Unix forwarding on a server used only for native work.
pub(crate) fn prepare_channel(d: &Desktop, c: &Connection, required: bool) -> Result<(), String> {
    #[cfg(unix)]
    if !d.bridge.0.lock().unwrap().status().online {
        if let Some(app) = crate::APP.get() {
            let route = c.device.route;
            let result = connect(app.clone(), d, route).and_then(|v| {
                if v.active.online {
                    Ok(())
                } else {
                    Err("服务器回连未就绪".to_string())
                }
            });
            if let Err(reason) = result {
                if required {
                    return Err(format!("工作区回连失败 · {reason}"));
                }
                let _ = app.emit(
                    "panetide-bridge-error",
                    json!({"route":route,"message":reason}),
                );
            }
        }
    }
    #[cfg(not(unix))]
    let _ = required;
    d.bridge.prepare_program(c)
}

fn set_permissions(inner: &mut Inner, prefs: Preferences) {
    for p in Plugin::ALL {
        if inner.preferences.packages.get(&p) != prefs.packages.get(&p) {
            inner.cancel(Some(p));
            inner.permissions.installed.remove(&p);
        }
    }
    inner.sync_pending |= !inner.local && inner.preferences.plugins() != prefs.plugins();
    inner.preferences = prefs;
    if inner.local || (inner.config.is_some() && inner.permissions.online) {
        inner.permissions = inner.preferences.state(true).active;
    }
}
#[tauri::command]
pub async fn terminal_control(
    state: crate::servers::Scope,
    route: Uuid,
    action: String,
) -> Result<Value, String> {
    let d = state.inner().clone();
    blocking(move || {
        let opts = d.bridge.options(route, Plugin::Terminal)?;
        let shell = match action.as_str() {
            "status" | "refresh" => crate::endpoint::shell_path()?,
            "test" | "check" => crate::endpoint::check()?,
            _ => return Err("无效的终端操作".into()),
        };
        if action == "test" {
            let c = with_route(&d, route)?;
            if !opts.terminal_enabled || !d.bridge.bound(route) {
                return Err("请检查服务器连接和本机终端控制插件".into());
            }
            let chat = c
                .profile
                .chats
                .iter()
                .find(|h| {
                    !h.archived
                        && d.pool.connected(h.id)
                        && c.program(h.instance).is_ok_and(|(kind, _)| h.agent == kind)
                })
                .ok_or("请先在这台服务器打开一个对话，再测试回连")?;
            let id = chat.id;
            let scope = if chat.structured {
                format!("PANETIDE_ROUTE={route}")
            } else {
                String::new()
            };
            let probe = receipt::Probe::start(id);
            let marker = probe.1.as_str();
            let check = format!(
                "PATH=\"$HOME/.panetide/bin:$PATH\" {scope} pt --chat {id} @{} 'echo {marker}'",
                d.node()?.station.id
            );
            let target = c.target_for(chat.instance)?;
            let cmd = target.inside(&format!("sh -c {}", crate::ssh::quote(&check)));
            let out = target
                .run_bounded(&cmd, vec![], 20)
                .map_err(|e| format!("回连未建立 · {e}"))?;
            if !out.lines().any(|s| s.trim() == marker) {
                return Err("未收到本机终端的验证结果".into());
            }
        }
        Ok(json!({"shell":shell,"verified":action=="test","enabled":opts.terminal_enabled}))
    })
    .await
}

// All authenticated connections use the same local plugin inventory.
static PACKAGES: Mutex<()> = Mutex::new(());
fn packages(base: &std::path::Path) -> std::path::PathBuf {
    base.join("device-packages")
}
fn grant_dirs(base: &std::path::Path) -> Vec<PathBuf> {
    let mut roots = vec![base.to_owned()];
    for entry in std::fs::read_dir(base.join("connections"))
        .into_iter()
        .flatten()
        .flatten()
    {
        if entry.file_type().is_ok_and(|ty| ty.is_dir()) {
            roots.push(entry.path())
        }
    }
    let mut result = vec![];
    for root in roots {
        for entry in std::fs::read_dir(root.join("plugins-v2"))
            .into_iter()
            .flatten()
            .flatten()
        {
            if entry.file_type().is_ok_and(|ty| ty.is_dir()) {
                result.push(entry.path())
            }
        }
    }
    result
}
pub(super) fn inventory(base: &std::path::Path) -> Result<Preferences, String> {
    preferences::load(&packages(base))
}
pub(crate) fn ensure_history(root: &Desktop) -> Result<(), String> {
    if root.local.is_some() {
        return Ok(());
    }
    if root.bridge.0.lock().unwrap().history.is_none() {
        let log = receipt::History::local(&root.data, root.node()?);
        root.bridge
            .0
            .lock()
            .unwrap()
            .history
            .get_or_insert_with(|| Arc::new(log));
    }
    Ok(())
}
#[tauri::command]
pub async fn plugin_inventory(
    app: AppHandle,
    state: tauri::State<'_, Desktop>,
    plugin: Option<Plugin>,
    action: Option<String>,
    options: Option<Options>,
) -> Result<PluginState, String> {
    let root = state.inner().clone();
    blocking(move || {
        let _guard = PACKAGES.lock().unwrap();
        let dir = packages(&root.data);
        let mut prefs = preferences::read(&dir, true)?;
        if action.as_deref() == Some("uninstall") {
            ensure_history(&root)?;
        }
        let mut browser_fault = None;
        #[cfg(target_os = "macos")]
        let mut removed_browsers = Vec::new();
        if let Some(plugin) = plugin {
            match action.as_deref() {
                Some("install") => {
                    if prefs
                        .packages
                        .get(&plugin)
                        .is_some_and(|p| p.intact(plugin))
                    {
                        return Err("插件已安装，请刷新列表".into());
                    }
                    let mut package = Component::new(plugin);
                    local_tools::validate_options(plugin, &package.options)?;
                    #[cfg(target_os = "macos")]
                    let fresh_browser = plugin == Plugin::Browser
                        && local_tools::browser::extension_missing(&root.data);
                    #[cfg(target_os = "macos")]
                    let new_files = if plugin == Plugin::Browser {
                        local_tools::browser::unregistered(root.tools())
                    } else {
                        vec![]
                    };
                    let installed =
                        local_tools::install(root.tools(), plugin, &mut package.options).and_then(
                            |()| {
                                #[cfg(target_os = "macos")]
                                if plugin == Plugin::Browser && !package.options.browsers.is_empty()
                                {
                                    root.browser.start(
                                        root.tools(),
                                        root.pool.owner(),
                                        package.options.browsers.clone(),
                                    )?;
                                }
                                package.pending = plugin != Plugin::Terminal;
                                prefs.packages.insert(plugin, package);
                                preferences::save(&dir, plugin, &prefs)
                            },
                        );
                    if let Err(error) = installed {
                        #[cfg(target_os = "macos")]
                        if plugin == Plugin::Browser {
                            root.browser.shutdown(false);
                            local_tools::browser::rollback(new_files);
                            if fresh_browser {
                                local_tools::browser::discard_new(root.tools());
                            }
                        }
                        return Err(error);
                    }
                }
                Some("verify") => {
                    let entry = prefs
                        .packages
                        .get_mut(&plugin)
                        .filter(|e| e.intact(plugin))
                        .ok_or("安装已取消")?;
                    if entry.pending {
                        if !local_tools::ready(&root, plugin, &entry.options)? {
                            return Err(match plugin {
                                Plugin::Browser => "浏览器尚未连接，请在扩展中确认",
                                Plugin::Desktop => "请完成辅助功能授权并选择允许的应用",
                                Plugin::Terminal => "终端自检未通过",
                            }
                            .into());
                        }
                        entry.pending = false;
                        preferences::save(&dir, plugin, &prefs)?;
                    }
                }
                Some("configure") => {
                    #[cfg(target_os = "macos")]
                    let mut new_files = Vec::new();
                    let entry = prefs
                        .packages
                        .get_mut(&plugin)
                        .filter(|e| e.intact(plugin))
                        .ok_or("请先安装插件")?;
                    {
                        let options = options.ok_or("缺少配置")?;
                        local_tools::validate_options(plugin, &options)?;
                        if plugin == Plugin::Terminal
                            && options.terminal_enabled
                            && !entry.options.terminal_enabled
                        {
                            crate::endpoint::check()?;
                        }
                        #[cfg(target_os = "macos")]
                        if plugin == Plugin::Browser && entry.options.browsers != options.browsers {
                            new_files = local_tools::browser::unregistered(root.tools());
                            removed_browsers.extend(
                                entry
                                    .options
                                    .browsers
                                    .difference(&options.browsers)
                                    .cloned(),
                            );
                            local_tools::browser::configure(root.tools(), &options)?;
                        }
                        entry.options = options;
                    }
                    if let Err(e) = preferences::save(&dir, plugin, &prefs) {
                        #[cfg(target_os = "macos")]
                        if plugin == Plugin::Browser {
                            local_tools::browser::rollback(new_files);
                        }
                        return Err(e);
                    }
                }
                Some("uninstall") => {
                    let mut changes = vec![];
                    for d in crate::servers::entries(&root) {
                        let mut inner = d.bridge.0.lock().unwrap();
                        if inner.preferences.packages.remove(&plugin).is_some() {
                            inner.cancel(Some(plugin));
                            inner.permissions.installed.remove(&plugin);
                            inner.sync_pending = true;
                            let history = inner.history.clone();
                            changes.push((d.clone(), inner.route));
                            drop(inner);
                            if let Some(log) = history {
                                log.remove(plugin)?;
                            }
                        }
                    }
                    for grant in grant_dirs(&root.data) {
                        if plugin == Plugin::Terminal {
                            policy::clear(&grant)?
                        }
                        preferences::save(&grant, plugin, &Preferences::default())?;
                    }
                    prefs.packages.remove(&plugin);
                    preferences::save(&dir, plugin, &prefs)?;
                    local_tools::reset(&app, plugin, true)?;
                    for (d, route) in changes {
                        std::thread::spawn(move || publish(&d, route));
                    }
                }
                _ => return Err("未知组件操作".into()),
            }
        }
        {
            let mut inner = root.bridge.0.lock().unwrap();
            inner.local = true;
            inner.route = root.pool.owner();
            set_permissions(&mut inner, prefs.clone());
            if let Some(kind) = plugin.filter(|_| action.as_deref() == Some("uninstall")) {
                if let Some(history) = inner.history.clone() {
                    drop(inner);
                    history.remove(kind)?;
                }
            }
        }
        if let Some(kind) = plugin {
            for d in crate::servers::entries(&root) {
                let mut inner = d.bridge.0.lock().unwrap();
                if inner.config.is_none() || inner.local {
                    continue;
                }
                set_permissions(&mut inner, prefs.clone());
                if inner.sync_pending {
                    let route = inner.route;
                    drop(inner);
                    std::thread::spawn(move || publish(&d, route));
                }
            }
            #[cfg(target_os = "macos")]
            if kind == Plugin::Browser && action.as_deref() != Some("uninstall") {
                let mut enabled = root.bridge.setup_options(root.pool.owner(), kind)?.browsers;
                for d in crate::servers::entries(&root) {
                    if let Ok(opts) = d.bridge.options(d.pool.owner(), kind) {
                        enabled.extend(opts.browsers)
                    }
                }
                for name in ["edge", "chrome"] {
                    if !enabled.contains(name) {
                        root.browser.disconnect(name)
                    }
                }
                if enabled.is_empty() {
                    root.browser.shutdown(true)
                }
                for name in removed_browsers {
                    if !enabled.contains(&name) {
                        if let Err(e) = local_tools::browser::remove_disabled(root.tools(), &name) {
                            browser_fault = Some(e);
                        }
                    }
                }
            }
            if let Ok(node) = root.node() {
                if kind == Plugin::Terminal
                    && (action.as_deref() == Some("configure")
                        || !prefs
                            .packages
                            .get(&kind)
                            .is_some_and(|p| p.options.terminal_enabled))
                {
                    node.revoke_tunnels(None)
                }
                node.publish()
            }
        }
        let mut result = prefs.state(true);
        result.preparing = prefs
            .packages
            .iter()
            .filter(|(k, p)| p.pending && p.intact(**k))
            .map(|(k, p)| (*k, p.options.clone()))
            .collect();
        #[cfg(target_os = "macos")]
        if (plugin.is_none() || plugin == Some(Plugin::Browser))
            && (result.active.installed.contains_key(&Plugin::Browser)
                || result.preparing.contains_key(&Plugin::Browser))
            && browser_fault.is_none()
        {
            browser_fault = local_tools::browser::ensure(&root, root.pool.owner()).err();
        }
        result.browser_fault = browser_fault;
        if plugin.is_none() {
            if let Ok(n) = root.node() {
                if !n.devices().is_empty() {
                    n.publish()
                }
            }
        }
        Ok(result)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn incomplete_providers_survive_restart_but_cannot_be_dispatched() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let mut prefs = Preferences::default();
        let bridge = Bridge::default();
        let route = Uuid::new_v4();
        let kind = Plugin::Browser;
        let mut package = Component::new(kind);
        package.pending = true;
        package.options.browsers.insert("edge".into());
        prefs.packages.insert(kind, package);
        preferences::save(&dir, kind, &prefs).unwrap();
        let mut saved = preferences::read(&dir, true).unwrap();
        assert!(saved.plugins().is_empty() && saved.state(true).outdated.is_empty());
        assert!(saved.state(true).active.installed.is_empty());
        {
            let mut inner = bridge.0.lock().unwrap();
            inner.route = route;
            set_permissions(&mut inner, saved.clone());
        }
        assert!(bridge.options(route, kind).is_err());
        #[cfg(target_os = "macos")]
        {
            assert!(bridge.setup_options(route, kind).is_err());
            bridge.0.lock().unwrap().local = true;
            assert!(bridge
                .setup_options(route, kind)
                .unwrap()
                .browsers
                .contains("edge"));
            assert!(bridge.options(route, kind).is_err());
        }
        saved.packages.get_mut(&kind).unwrap().pending = false;
        set_permissions(&mut bridge.0.lock().unwrap(), saved.clone());
        assert!(bridge.options(route, kind).is_ok());
        assert_eq!(saved.plugins(), ["browser"]);
        preferences::save(&dir, kind, &Preferences::default()).unwrap();
    }
    #[test]
    fn server_access_requires_live_route_and_installed_plugins() {
        let bridge = Bridge::default();
        let route = Uuid::new_v4();
        assert!(!bridge.bound(route));
        {
            let mut inner = bridge.0.lock().unwrap();
            inner.route = route;
            inner.config = Some(PathBuf::from("scope"));
            inner.permissions.online = true;
            let mut prefs = Preferences::default();
            let mut terminal = Component::new(Plugin::Terminal);
            terminal.options.terminal_enabled = true;
            prefs.packages.insert(Plugin::Terminal, terminal);
            set_permissions(&mut inner, prefs);
            assert!(allowed(&inner.permissions, Plugin::Terminal));
            assert!(!allowed(&inner.permissions, Plugin::Desktop));
            set_permissions(&mut inner, Preferences::default());
            assert!(!allowed(&inner.permissions, Plugin::Terminal));
        }
        assert!(bridge.bound(route));
        assert!(!bridge.bound(Uuid::new_v4()));
        bridge.shutdown();
        assert!(!bridge.bound(route));
    }
}
