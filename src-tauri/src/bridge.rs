//! Per-device capabilities and per-operation decisions over the existing SSH channel.
//! The local catalog remains authoritative even if the CLI or the profile is stale.
use crate::{
    blocking, local_tools,
    profile::{now, Connection},
    Desktop,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Emitter, Manager};
use uuid::Uuid;
pub(crate) mod catalog;
pub(crate) mod local;
mod manage;
pub(crate) mod peers;
mod policy;
mod preferences;

pub(crate) mod receipt;
mod servers;
mod transfer;
pub(crate) mod visual;
mod workspace;
use catalog::{Options, Plugin};
pub use manage::*;
use preferences::Preferences;
pub(crate) use workspace::*;
#[cfg(unix)]
mod reverse;
#[cfg(unix)]
mod unix;

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Call {
    pub chat_id: Uuid,
    pub tool: String,
    pub args: Value,
}

#[derive(Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Capabilities {
    pub online: bool,
    pub installed: BTreeMap<Plugin, Options>,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Output {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
}
impl From<String> for Output {
    fn from(text: String) -> Self {
        Self { text, image: None }
    }
}
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Origin {
    id: Uuid,
    route: Uuid,
    name: String,
}
#[derive(Clone, Serialize)]
struct Approval {
    route: Uuid,
    origin: Option<Origin>,
    id: Uuid,
    call: Call,
    target: Option<String>,

    expires: u64,
}
struct Pending {
    expires: u64,
    plugin: Plugin,
    decision: mpsc::Sender<bool>,
}
impl Running {
    fn stop(&self) {
        self.cancel.store(true, Ordering::Release);
        if let Some(wake) = &self.wake {
            wake.notify_one()
        }
    }
}
struct Running {
    wake: Option<Arc<tokio::sync::Notify>>,
    plugin: Plugin,
    cancel: Arc<AtomicBool>,
}
#[derive(Default)]
struct Inner {
    revision: u64,
    local: bool,
    preferences: Preferences,
    config: Option<PathBuf>,
    workspaces: HashMap<Uuid, Workspace>,
    history: Option<Arc<receipt::History>>,
    route: Uuid,
    sync_pending: bool,
    permissions: Capabilities,
    seen: HashMap<Uuid, u64>,
    pending: HashMap<Uuid, Pending>,
    running: HashMap<Uuid, Running>,
    #[cfg(unix)]
    link: Option<unix::Link>,
    #[cfg(unix)]
    connecting: Option<Uuid>,
}
#[derive(Default, Clone)]
pub struct Bridge(
    Arc<Mutex<Inner>>,
    #[cfg(unix)] unix::Endpoints,
    #[cfg(not(unix))] (),
    Arc<Mutex<()>>,
);

impl Inner {
    fn status(&mut self) -> Capabilities {
        #[cfg(unix)]
        if !self.local && self.permissions.online && !self.link.as_mut().is_some_and(|l| l.alive())
        {
            self.cancel(None);
            self.permissions = Capabilities::default();
            self.link.take();
        }
        self.permissions.clone()
    }
    fn cancel(&mut self, plugin: Option<Plugin>) {
        if plugin.is_none_or(|k| k == Plugin::Terminal) {
            self.revision = self.revision.wrapping_add(1)
        }
        #[cfg(unix)]
        if plugin.is_none_or(|p| p == Plugin::Terminal) {
            if let Some(link) = self.link.as_mut() {
                link.gate.revoke(None);
            }
        }
        self.pending.retain(|_, p| {
            if plugin.is_none_or(|k| k == p.plugin) {
                let _ = p.decision.send(false);
                false
            } else {
                true
            }
        });
        for p in self
            .running
            .values()
            .filter(|p| plugin.is_none_or(|k| k == p.plugin))
        {
            p.stop();
        }
    }
}
impl Drop for Inner {
    fn drop(&mut self) {
        self.cancel(None)
    }
}

pub(crate) fn installed(data: &std::path::Path) -> Vec<String> {
    let base = data
        .parent()
        .filter(|p| p.file_name().is_some_and(|n| n == "connections"))
        .and_then(|p| p.parent())
        .unwrap_or(data);
    manage::inventory(base).unwrap_or_default().plugins()
}
impl Bridge {
    #[cfg(target_os = "macos")]
    pub fn cancel_plugin(&self, plugin: Plugin) {
        self.0.lock().unwrap().cancel(Some(plugin))
    }
    pub fn options(&self, route: Uuid, kind: Plugin) -> Result<Options, String> {
        self.checked_options(route, kind, false)
    }
    // Only the local setup UI can inspect incomplete options. Tool requests
    // still resolve through options() and the verified capabilities snapshot.
    #[cfg(target_os = "macos")]
    pub(crate) fn setup_options(&self, route: Uuid, kind: Plugin) -> Result<Options, String> {
        self.checked_options(route, kind, true)
    }
    fn checked_options(&self, route: Uuid, kind: Plugin, setup: bool) -> Result<Options, String> {
        let inner = self.0.lock().unwrap();
        if route != inner.route {
            return Err("登录已改变".into());
        }
        inner
            .preferences
            .packages
            .get(&kind)
            .filter(|p| p.verified(kind) || (setup && inner.local && p.intact(kind)))
            .map(|p| p.options.clone())
            .ok_or("请先安装插件".into())
    }
    pub fn bind(
        &self,
        data: &std::path::Path,
        local: &std::path::Path,
        auth: &crate::profile::Auth,
    ) -> Result<(), String> {
        let c = &auth.conn;
        let mut inner = self.0.lock().unwrap();
        *inner = Inner::default();
        let dir = preferences::file(data, c);
        inner.route = c.device.route;
        // Only an authenticated full connection reaches this binding.
        inner.preferences = manage::inventory(local)?;
        inner.sync_pending = inner.preferences.plugins() != c.device.plugins;
        inner.history = Some(Arc::new(receipt::History::new(data, &dir, &auth.peer_key)));
        inner.config = Some(dir);
        Ok(())
    }
    pub fn public_plugins(&self) -> Vec<String> {
        let mut inner = self.0.lock().unwrap();
        if !inner.local {
            return vec![];
        }
        catalog::available(&inner.status())
            .into_iter()
            .map(|p| p.name().to_string())
            .collect()
    }
    #[cfg(unix)]
    pub fn has_station_route(&self) -> bool {
        self.0
            .lock()
            .unwrap()
            .link
            .as_mut()
            .is_some_and(|link| link.alive())
    }
    #[cfg(all(debug_assertions, feature = "ui-tests", target_os = "macos"))]
    pub fn online(&self) -> bool {
        self.0
            .try_lock()
            .map(|mut inner| inner.status().online)
            .unwrap_or(true)
    }
    pub(crate) fn prepare_program(&self, c: &Connection) -> Result<(), String> {
        #[cfg(unix)]
        if !c.runtime_launcher.is_empty() {
            let routes = {
                let inner = self.0.lock().unwrap();
                if inner.route != c.device.route {
                    return Err("设备连接已变化".into());
                }
                inner.link.as_ref().map(|l| l.routes.clone())
            };
            if let Some(routes) = routes {
                routes.ensure(&c.target, &c.host_home, c.device.route)?;
            }
        }
        Ok(())
    }
    // Explicit disconnect/removal still has its authenticated SSH master.
    // Never reconnect, prompt for credentials, or delay application shutdown.
    #[cfg(unix)]
    pub fn disconnect_tools(&self, desktop: &Desktop, removing: bool) {
        let link = {
            let mut inner = self.0.lock().unwrap();
            inner.connecting = None;
            inner.cancel(None);
            inner.link.take()
        };
        if link.is_none() && !removing {
            return;
        }
        let mut locations = link
            .as_ref()
            .map(|l| l.routes.locations())
            .unwrap_or_default();
        drop(link);
        let conn = desktop
            .session
            .lock()
            .unwrap()
            .as_ref()
            .map(|s| s.conn.clone());
        if let Some(c) = conn.filter(|c| c.target.control.as_ref().is_some_and(|m| m.alive())) {
            if locations.is_empty() {
                locations.push(c.target.launcher.clone());
            }
            for launcher in locations {
                let mut target = c.target.clone();
                target.launcher = launcher;
                let cmd = target.inside(&format!(
                    "python3 -I -c {} remove {}",
                    crate::ssh::quote(include_str!("install_cli.py")),
                    c.device.route.simple()
                ));
                let _ = target.run_bounded(&cmd, include_bytes!("panetide_cli.py").to_vec(), 4);
            }
        }
    }
    pub fn quit(&self) {
        #[cfg(unix)]
        self.1.close_all();
        self.shutdown();
    }
    pub fn shutdown(&self) {
        let mut inner = self.0.lock().unwrap();
        *inner = Inner::default();
    }
}
fn allowed(p: &Capabilities, plugin: Plugin) -> bool {
    p.online
        && p.installed
            .get(&plugin)
            .is_some_and(|o| plugin != Plugin::Terminal || o.terminal_enabled)
}
fn owns(d: &Desktop, c: &Connection, id: Uuid) -> bool {
    if d.pool.connected(id) {
        return true;
    }
    if !crate::background::hidden(d) {
        return false;
    }
    owner_matches(c, id)
}
fn owner_matches(c: &Connection, id: Uuid) -> bool {
    let Ok(t) = c.chat(id).and_then(|h| c.target_for(h.instance)) else {
        return false;
    };
    let cmd = t.inside(&format!(
        "tmux -L panetide-r{} show-options -qv -t r{} @panetide_owner",
        id.simple(),
        id.simple()
    ));
    t.run(&cmd, vec![])
        .is_ok_and(|v| v.trim() == c.device.route.to_string())
}
fn reply(result: Result<Output, String>) -> Value {
    match result {
        Ok(output) => json!({"ok":true,"result":output.text,"image":output.image}),
        Err(text) => json!({"ok":false,"result":text}),
    }
}
fn process(app: &AppHandle, mut call: Call, owner: Uuid) -> Result<Output, String> {
    let desktop = crate::servers::owner(app, owner)?;
    let mut auth = desktop.session.lock().unwrap().clone().ok_or("尚未登录")?;
    let caps = desktop.bridge.0.lock().unwrap().status();
    if !caps.online
        || owner != auth.conn.device.route
        || !owns(&desktop, &auth.conn, call.chat_id)
        || !auth.conn.chat(call.chat_id).is_ok_and(|h| !h.archived)
    {
        return Err("此对话未在本机打开".into());
    }
    let program = auth.conn.chat(call.chat_id)?.instance;
    auth.conn.select_program(program)?;
    if call.tool == "device_directory" {
        if !desktop.bridge.bound(owner) {
            return Err("服务器连接已失效".into());
        }
        let chat = auth.conn.chat(call.chat_id)?;
        let mut workspace = desktop
            .bridge
            .0
            .lock()
            .unwrap()
            .workspaces
            .get(&call.chat_id)
            .cloned();
        if workspace.is_none() && !chat.linked_workspace {
            workspace = servers::by_route(app, Some(&auth.conn), owner, Some(&chat.cwd)).ok()
        }
        return Ok(local::directory_json(
            desktop.node()?.as_ref(),
            Some(app),
            Some(&auth.conn),
            Some(&caps),
            None,
            workspace.as_ref(),
        )
        .into());
    }
    if call.tool == "locate" {
        if !desktop.bridge.bound(owner) {
            return Err("服务器连接已失效".into());
        }
        return servers::locate(
            app,
            Some(&auth.conn),
            call.args["name"].as_str().ok_or("目标无效")?,
            true,
        )
        .map(Output::from);
    }
    if call.tool == "workspace" {
        if !desktop.bridge.bound(owner) {
            return Err("当前连接已失效".into());
        }
        let ws = if let Some(id) = call.args.as_object_mut().and_then(|m| m.remove("server")) {
            servers::by_route(
                app,
                Some(&auth.conn),
                serde_json::from_value(id).map_err(|_| "无效服务器")?,
                None,
            )?
        } else {
            let bound = desktop
                .bridge
                .0
                .lock()
                .unwrap()
                .workspaces
                .get(&call.chat_id)
                .cloned();
            match bound {
                Some(ws) => ws,
                None => {
                    let chat = auth
                        .conn
                        .profile
                        .chats
                        .iter()
                        .find(|h| h.id == call.chat_id)
                        .ok_or("对话已失效")?;
                    if chat.linked_workspace {
                        return Err("无法定位原工作区，请从绑定工作区的设备打开".into());
                    }
                    servers::by_route(app, Some(&auth.conn), owner, Some(&chat.cwd))?
                }
            }
        };
        ws.prepare(&mut call)?;
        if ws.kind == "server" {
            let action = ws.server(app, Some(&auth.conn), &call)?;
            let mut out = Output::from(json!({"terminal":1,"route":owner}).to_string());
            let mut inner = desktop.bridge.0.lock().unwrap();
            if inner.route != owner || inner.config.is_none() || !inner.permissions.online {
                return Err("连接已失效".into());
            }
            inner
                .link
                .as_mut()
                .ok_or("终端未连接")?
                .gate
                .issue(call.chat_id, &mut out, action)?;
            return Ok(out);
        }
    }
    if call.tool == "server_ssh" && servers::current(app, &auth.conn, &call)? {
        return Err(
            "请使用 pt '命令' 在当前工作区执行，或 pt @服务器 '命令' 在指定服务器执行".into(),
        );
    }
    let bound = desktop.bridge.bound(owner);
    if call.tool == "terminal_connect" && call.args["device"].as_str().is_none() {
        return Err("请用 device 指定个人设备名称或 ID".into());
    }
    if call.tool == "terminal_connect" && !bound {
        return Err("当前服务器连接已失效".into());
    }
    if call.tool == "server_ssh" {
        if !bound {
            return Err("请重新连接服务器".into());
        }
        return servers::request(
            app,
            &desktop,
            Some(&auth.conn),
            call,
            &AtomicBool::new(false),
        );
    }
    let target = call.args.as_object_mut().and_then(|a| a.remove("device"));
    catalog::validate(&call)?;
    if call.tool == "devices" {
        if bound {
            let node = desktop.node()?;
            let mut out = local::directory(&node, Some(app), Some(&auth.conn), Some(&caps));
            let bound = desktop
                .bridge
                .0
                .lock()
                .unwrap()
                .workspaces
                .get(&call.chat_id)
                .cloned();
            if let Some(ws) = bound {
                let label = if ws.kind == "device" {
                    node.lookup(&ws.id).map(|n| n.name)
                } else {
                    crate::servers::resolve(&app.state::<Desktop>(), Some(&ws.id))
                        .ok()
                        .and_then(|d| {
                            d.session
                                .lock()
                                .unwrap()
                                .as_ref()
                                .map(|a| servers::current_name(&a.conn).to_owned())
                        })
                };
                out.push_str(&format!(
                    "\n当前工作区 · {} · {}",
                    label.as_deref().unwrap_or("离线"),
                    ws.path
                ))
            } else if let Some(h) = auth
                .conn
                .profile
                .chats
                .iter()
                .find(|h| h.id == call.chat_id)
            {
                if h.linked_workspace {
                    out.push_str("\n当前工作区不可用，未切换到服务器")
                } else {
                    out.push_str(&format!(
                        "\n当前工作区 · {} · {}",
                        servers::current_name(&auth.conn),
                        h.cwd
                    ))
                }
            }
            return Ok(out.into());
        }
        if caps.installed.is_empty() {
            return Ok(format!(
                "个人设备 · 尚未授权\n服务器 · server NAME COMMAND\n{}",
                servers::source_row(&auth.conn)
            )
            .into());
        }
        auth.update(&crate::profile::Change::Refresh)?;
        return peers::list(&auth, &caps).map(Output::from);
    }
    if let Some(target) = target {
        if bound {
            let node = desktop.node()?;
            let device = node
                .resolve(target.as_str().ok_or("设备名无效")?)?
                .ok_or("尚未关联该设备，请查询 devices")?;
            if device.id != node.station.id {
                let chat = call.chat_id;
                let terminal = call.tool == "terminal_connect";
                let revision = desktop.bridge.0.lock().unwrap().revision;
                if terminal
                    && (!desktop.bridge.bound(owner)
                        || !owns(&desktop, &auth.conn, chat)
                        || desktop.bridge.0.lock().unwrap().revision != revision)
                {
                    return Err("授权已变化".into());
                }
                let result = node.request(owner, &device.id, call);
                if terminal
                    && (desktop.bridge.0.lock().unwrap().revision != revision
                        || !desktop.bridge.bound(owner)
                        || !owns(&desktop, &auth.conn, chat))
                {
                    node.revoke_chat_tunnels(owner, chat);
                    return Err("会话已变更，远程终端未打开".into());
                }
                return result;
            }
            return run_local(app, call, owner, None);
        }
        if caps.installed.is_empty() {
            return Err("此连接尚未允许设备访问".into());
        }
        auth.update(&crate::profile::Change::Refresh)?;
        let device = peers::resolve(&auth.conn, target.as_str().ok_or("设备名无效")?)?;
        if device.id != auth.conn.device.id {
            return peers::dispatch(&auth, device, call);
        }
    }
    run_local(app, call, owner, None)
}
fn confirm(
    app: &AppHandle,
    bridge: &Bridge,
    kind: Plugin,
    approval: Approval,
    cancel: &AtomicBool,
) -> Result<bool, String> {
    #[derive(Clone, Serialize)]
    struct Display<'a> {
        #[serde(flatten)]
        approval: &'a Approval,
        #[serde(skip_serializing_if = "Option::is_none")]
        transfer: Option<transfer::Transfer>,
    }
    let payload = Display {
        approval: &approval,
        transfer: if kind == Plugin::Terminal {
            approval.call.args["command"]
                .as_str()
                .and_then(transfer::describe)
        } else {
            None
        },
    };
    let rx = {
        let mut inner = bridge.0.lock().unwrap();
        if cancel.load(Ordering::Acquire) {
            return Err("授权已撤销".into());
        }
        if inner.route != approval.route {
            return Err("连接已改变".into());
        }
        let (tx, rx) = mpsc::channel();
        let request = Pending {
            expires: approval.expires,
            plugin: kind,
            decision: tx,
        };
        inner.pending.insert(approval.id, request);
        if app.emit_to("main", "panetide-approval", payload).is_err() {
            inner.pending.remove(&approval.id);
            return Err("本机审批窗口不可用".into());
        }
        rx
    };
    if let Some(w) = app.get_webview_window("main") {
        if w.is_visible().ok() == Some(false) {
            crate::background::show(app)
        }
        let _ = w.request_user_attention(Some(tauri::UserAttentionType::Informational));
    }
    let limit = std::time::Instant::now() + Duration::from_secs(75);
    let decision = loop {
        if cancel.load(Ordering::Acquire) {
            break Ok(false);
        }
        match rx.recv_timeout(Duration::from_millis(250)) {
            Err(mpsc::RecvTimeoutError::Timeout) if std::time::Instant::now() < limit => continue,
            value => break value,
        }
    };
    bridge.0.lock().unwrap().pending.remove(&approval.id);
    let _ = app.emit_to("main", "panetide-resolved", approval.id);
    if approval.expires < now() || matches!(decision, Err(mpsc::RecvTimeoutError::Timeout)) {
        return Err("确认已超时".into());
    }
    if decision != Ok(true) {
        return Err("用户拒绝了操作".into());
    }
    Ok(true)
}
fn run_local(
    app: &AppHandle,
    call: Call,
    owner: Uuid,
    origin: Option<Origin>,
) -> Result<Output, String> {
    let desktop = crate::servers::owner(app, owner)?;
    let mut auth = desktop.session.lock().unwrap().clone().ok_or("尚未登录")?;
    let chat = call.chat_id;
    let peer = origin.is_some();
    if auth.conn.device.route != owner || (!peer && !owns(&desktop, &auth.conn, chat)) {
        return Err("会话已变化".into());
    }
    let label = desktop
        .node()
        .map(|n| n.station.info(false).name)
        .unwrap_or_else(|_| peers::label(&auth.conn.device).to_owned());
    execute_call(
        app,
        &desktop,
        call,
        owner,
        origin.clone(),
        label,
        Arc::new(AtomicBool::new(false)),
        None,
        || {
            auth.update(&crate::profile::Change::Refresh)?;
            if !auth.conn.chat(chat).is_ok_and(|h| !h.archived)
                || origin.as_ref().is_some_and(|o| {
                    !auth
                        .conn
                        .profile
                        .devices
                        .iter()
                        .any(|d| d.id == o.id && d.route == o.route)
                })
            {
                return Err("发起设备或对话不再可用".into());
            }
            if !peer && !owns(&desktop, &auth.conn, chat) {
                return Err("对话已断开或由其他设备接管".into());
            }
            Ok(())
        },
    )
}
pub(crate) fn station_call(
    app: &AppHandle,
    call: Call,
    origin: Option<(Uuid, Uuid, String)>,
    cancel: Arc<AtomicBool>,
    relay: Option<&dyn Fn(visual::Notice)>,
) -> Result<Output, String> {
    let desktop = app.state::<Desktop>();
    let node = desktop.node()?;
    let name = node.station.info(false).name;
    let origin = origin.map(|(id, route, name)| Origin { id, route, name });
    if call.tool == "browser_preview" {
        return Err("请从对应的 SSH 连接预览服务器网站".into());
    }
    execute_call(
        app,
        &desktop,
        call,
        desktop.pool.owner(),
        origin,
        name,
        cancel,
        relay,
        || Ok(()),
    )
}
#[allow(clippy::too_many_arguments)]
fn execute_call(
    app: &AppHandle,
    desktop: &Desktop,
    mut call: Call,
    owner: Uuid,
    origin: Option<Origin>,
    name: String,
    cancel: Arc<AtomicBool>,
    relay: Option<&dyn Fn(visual::Notice)>,
    revalidate: impl FnOnce() -> Result<(), String>,
) -> Result<Output, String> {
    let peer = origin.is_some();
    let id = Uuid::new_v4();
    let title = call
        .args
        .as_object_mut()
        .and_then(|args| args.remove("_ptTitle"))
        .and_then(|v| visual::label(v.as_str()?));
    let (kind, component, revision) = {
        let mut inner = desktop.bridge.0.lock().unwrap();
        let caps = inner.status();
        if owner != inner.route || owner != desktop.pool.owner() || !caps.online {
            return Err("本机已断开".into());
        }
        let Some(kind) = catalog::validate(&call)? else {
            return match call.tool.as_str() {
                "help" => catalog::help(&caps, &call).map(Output::from),
                "device_info" => {
                    let mut result = json!({"device":name,"plugins":catalog::available(&caps)});
                    #[cfg(target_os = "macos")]
                    if allowed(&caps, Plugin::Browser) {
                        let opts = &caps.installed[&Plugin::Browser];
                        result["browsers"] = json!(opts.browsers);
                        result["connected"] = json!(opts
                            .browsers
                            .iter()
                            .filter(|n| desktop.browser.connected(n))
                            .collect::<Vec<_>>());
                    }
                    Ok(result.to_string().into())
                }
                _ => Err("未知操作".into()),
            };
        };
        if !allowed(&caps, kind) {
            return Err("目标设备未安装插件或未允许此操作".into());
        }
        let component = inner
            .preferences
            .packages
            .get(&kind)
            .filter(|c| c.verified(kind))
            .cloned()
            .ok_or("插件不可用")?;
        if inner.running.len() >= 8 {
            return Err("本机任务过多，请稍后再试".into());
        }
        inner.running.insert(
            id,
            Running {
                wake: None,
                plugin: kind,
                cancel: cancel.clone(),
            },
        );
        (kind, component, inner.revision)
    };
    let mut card = None;
    let mut summary = receipt::Summary::new(id, &call, origin.as_ref().map(|o| o.name.as_str()));
    let result = (|| {
        let mut options = component.options.clone();
        #[cfg(target_os = "macos")]
        if kind == Plugin::Browser && desktop.local.is_none() {
            local_tools::browser::ensure(desktop, owner)?;
        }
        #[cfg(target_os = "macos")]
        if kind == Plugin::Browser {
            options.browser =
                local_tools::browser::select(&options, call.args["browser"].as_str())?;
        }
        let task = local_tools::Task {
            app,
            call: &call,
            kind,
            options: &options,

            cancel: &cancel,
            owner,
            source: origin.as_ref().map(|o| o.id),
        };
        if kind != Plugin::Terminal {
            let recipient = if relay.is_some() {
                origin.as_ref().map(|o| o.id.to_string())
            } else {
                None
            };
            card = Some(visual::Control::new(&task, id, &name, title, recipient))
        }
        let mut plan = task.plan()?;
        if let Some(c) = card.as_mut() {
            c.bind(&task, &plan, revision)
        }
        if kind == Plugin::Terminal {
            plan.confirm = policy::ask(options.terminal_policy, &call);
            plan.target = Some(
                call.args["cwd"]
                    .as_str()
                    .map(|p| format!("{name} · {p}"))
                    .unwrap_or_else(|| name.clone()),
            );
        }
        summary.target(plan.expected.as_ref());
        if plan.confirm {
            let approval = Approval {
                route: owner,
                origin: origin.clone(),
                id,
                call: call.clone(),
                target: plan.target.clone(),

                expires: now() + 75000,
            };
            if confirm(app, &desktop.bridge, kind, approval, &cancel)? {
                revalidate()?;
            }
        }
        {
            let mut inner = desktop.bridge.0.lock().unwrap();
            if inner.route != owner
                || !allowed(&inner.status(), kind)
                || cancel.load(Ordering::Acquire)
            {
                return Err("终端或设备授权已改变".into());
            }
        }
        if kind != Plugin::Terminal {
            summary.started(app, owner);
            if let Some(c) = &card {
                c.send(app, relay)
            }
        }
        let mut output = task.run(plan)?;
        #[cfg(unix)]
        if kind == Plugin::Terminal && desktop.local.is_some() {
            desktop.bridge.authorize_terminal(
                owner,
                call.chat_id,
                &mut output,
                crate::endpoint::Request::parse(&call)?.tracked(
                    app,
                    owner,
                    &call,
                    origin.as_ref().map(|o| o.name.as_str()),
                ),
            )?;
            if !peer && !desktop.pool.connected(call.chat_id) && !crate::background::hidden(desktop)
            {
                desktop.bridge.revoke_chat(call.chat_id);
                return Err("终端已断开".into());
            }
        }
        if cancel.load(Ordering::Acquire) {
            return Err("操作已停止，结果未回传，请检查现场".into());
        }
        Ok(output)
    })();
    if let Some(c) = card {
        c.finish(app, relay, &result, cancel.load(Ordering::Acquire))
    }
    if kind == Plugin::Terminal && result.is_ok() {
        // A grant is not a command result. The endpoint registers the actual
        // job when the single-use ticket is consumed.
        desktop.bridge.0.lock().unwrap().running.remove(&id);
        return result;
    }
    summary.finish(
        app,
        owner,
        result.as_ref().map(|_| Some(0)).map_err(String::as_str),
        cancel.load(Ordering::Acquire),
    );
    result
}

#[tauri::command]
pub fn decide(state: crate::servers::Scope, id: Uuid, approve: bool) -> Result<(), String> {
    let mut inner = state.bridge.0.lock().unwrap();
    let pending = inner
        .pending
        .remove(&id)
        .filter(|p| p.expires >= now())
        .ok_or("请求已过期")?;

    pending
        .decision
        .send(approve)
        .map_err(|_| "连接已关闭".into())
}

#[tauri::command]
pub fn plugin_stop(state: crate::servers::Scope, id: Option<Uuid>) {
    // The device history can stop a specific task owned by a connected
    // server. A bulk stop always remains scoped to the requesting route.
    if state.local.is_none() && id.is_some() {
        for d in crate::servers::entries(&state) {
            stop_operation(&d.bridge, id);
        }
    }
    stop_operation(&state.bridge, id);
}
pub(crate) fn stop_all(root: &Desktop) {
    for d in crate::servers::entries(root) {
        stop_operation(&d.bridge, None)
    }
    stop_operation(&root.bridge, None)
}
fn stop_operation(bridge: &Bridge, id: Option<Uuid>) {
    let mut inner = bridge.0.lock().unwrap();
    if let Some(id) = id {
        if let Some(job) = inner.running.get(&id) {
            job.stop()
        }
        if let Some(p) = inner.pending.remove(&id) {
            let _ = p.decision.send(false);
        }
    } else {
        inner.cancel(None)
    }
    drop(inner);
}

#[cfg(all(debug_assertions, feature = "ui-tests", target_os = "macos"))]
impl Bridge {
    pub fn simulate_lost_link(&self) {
        self.0.lock().unwrap().link.take();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn grants_require_a_link_and_installed_plugin() {
        let mut caps = Capabilities::default();
        caps.installed.insert(Plugin::Browser, Options::default());
        assert!(!allowed(&caps, Plugin::Browser));
        caps.online = true;
        assert!(allowed(&caps, Plugin::Browser));

        assert!(!allowed(&caps, Plugin::Terminal));
    }
    #[test]
    fn revoke_only_matching_pending_and_inflight_tasks() {
        let mut inner = Inner::default();
        let (tx, rx) = mpsc::channel();
        let run = Arc::new(AtomicBool::new(false));
        inner.pending.insert(
            Uuid::new_v4(),
            Pending {
                decision: tx,
                plugin: Plugin::Terminal,
                expires: now() + 1000,
            },
        );
        inner.running.insert(
            Uuid::new_v4(),
            Running {
                wake: None,
                plugin: Plugin::Terminal,
                cancel: run.clone(),
            },
        );
        inner.cancel(Some(Plugin::Browser));
        assert_eq!(inner.pending.len(), 1);
        assert!(!run.load(Ordering::Acquire));
        inner.cancel(Some(Plugin::Terminal));
        assert!(!rx.try_recv().unwrap());
        assert!(run.load(Ordering::Acquire));
    }
}
