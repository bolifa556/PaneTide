//! On-demand setup. Only a local account or its own authenticated SSH master can
//! install. Shared devices advertise programs, never an arbitrary command channel.
use crate::{
    blocking,
    profile::Agent,
    servers::Scope,
    ssh::{self, check_path, quote, Target},
    station,
    terminal::{Open, Transport},
    Desktop,
};
use portable_pty::CommandBuilder;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{io::Write, path::Path, sync::atomic::Ordering};
use tauri::ipc::{Channel, Response};
use uuid::Uuid;
use zeroize::{Zeroize, Zeroizing};

pub(crate) const RELEASES: &str = include_str!("agent-releases.json");
const SETUP: &str = agent_script!("agent_setup.py");
const UPDATES: &str = agent_script!("agent_updates.py", "agent_setup.py");

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Destination {
    pub route: Uuid,
    pub launcher: Option<String>,
    #[serde(default)]
    pub host: bool,
    #[serde(default)]
    pub native: bool,
}
impl Destination {
    pub fn resolve(&self, state: &Desktop) -> Result<Option<Target>, String> {
        if state.quitting.load(Ordering::Acquire) || state.station.is_some() {
            return Err("请在目标设备上添加 Agent".into());
        }
        if state.local.is_none() {
            let node = state.node()?;
            if node.station.id != self.route.to_string() || node.station.config().username.is_none()
            {
                return Err("本机登录状态已改变，请重新进入设备管理".into());
            }
            return Ok(None);
        }
        if self.host {
            if state.pool.owner() != self.route || state.session.lock().unwrap().is_some() {
                return Err("连接已改变，请重新检测".into());
            }
            let mut t = state
                .ssh_handshake
                .lock()
                .unwrap()
                .clone()
                .ok_or("服务器已断开")?;
            t.launcher.clear();
            return Ok(Some(t));
        }
        if let Some(p) = state
            .pending
            .lock()
            .unwrap()
            .as_ref()
            .filter(|p| p.id == self.route)
        {
            let t = p.runtime_for(self.launcher.as_deref().unwrap_or("auto"))?;
            return Ok(Some(if self.native { t.host_runtime()? } else { t }));
        }
        if state.pool.owner() == self.route {
            if let Some((t, _)) = state.direct.lock().unwrap().as_ref() {
                return Ok(Some(t.clone()));
            }
        }
        let guard = state.session.lock().unwrap();
        let active = guard
            .as_ref()
            .filter(|a| a.conn.device.route == self.route)
            .ok_or("连接已变更，请重新打开设备详情")?;
        active.conn.environment(self.native).map(Some)
    }
}

#[derive(Deserialize, Serialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum Action {
    Plan,
    Install,
    Status,
    Credential,
    #[serde(skip_deserializing)]
    Node,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Setup {
    action: Action,
    kind: Agent,
    directory: Option<String>,
    environment: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    secret: Option<String>,
}

impl Drop for Setup {
    fn drop(&mut self) {
        self.secret.zeroize();
    }
}

fn run(
    state: &Desktop,
    target: Option<&Target>,
    code: &str,
    body: Vec<u8>,
    timeout: u64,
) -> Result<Value, String> {
    run_reporting(state, target, code, body, timeout, None)
}
fn run_reporting(
    state: &Desktop,
    target: Option<&Target>,
    code: &str,
    body: Vec<u8>,
    timeout: u64,
    progress: Option<Channel<Value>>,
) -> Result<Value, String> {
    let input = Zeroizing::new(body);
    let send = move |mut w: std::process::ChildStdin| {
        let _ = w.write_all(&input);
    };
    let out = if let Some(t) = target {
        let script = t.inside(&format!("python3 -I -c {}", quote(code)));
        if progress.is_some() {
            ssh::execute_reporting(t.command(&script)?, send, timeout, progress)?
        } else {
            t.run_with_input(&script, send, timeout)?
        }
    } else {
        let mut cmd = crate::platform::python_command();
        crate::platform::script(&mut cmd, code);
        cmd.env("PATH", station::tool_path(state.tools(), None))
            .current_dir(dirs::home_dir().ok_or("找不到本机用户目录")?);
        ssh::execute_reporting(cmd, send, timeout, progress)?
    };
    serde_json::from_str(out.lines().last().unwrap_or_default())
        .map_err(|_| "未收到安装环境的有效响应".to_string())
}

fn setup(state: &Desktop, target: Option<&Target>, request: &Setup) -> Result<Value, String> {
    setup_reporting(state, target, request, None)
}
fn setup_reporting(
    state: &Desktop,
    target: Option<&Target>,
    request: &Setup,
    progress: Option<Channel<Value>>,
) -> Result<Value, String> {
    if request.secret.is_some() != (request.action == Action::Credential)
        || request
            .secret
            .as_ref()
            .is_some_and(|s| s.len() > 1024 || request.kind != Agent::Dsh)
    {
        return Err("授权参数无效".into());
    }
    if request.action != Action::Plan && request.directory.is_none() {
        return Err("请先选择安装位置".into());
    }
    for path in [request.directory.as_deref(), request.environment.as_deref()]
        .into_iter()
        .flatten()
    {
        check_path(path)?;
        if !crate::platform::program_path(path, target.is_some()) {
            return Err("请选择绝对目录".into());
        }
    }
    let mut r = serde_json::to_value(request).map_err(|e| e.to_string())?;
    if target.is_none() {
        r["base"] = json!(state.tools());
    }
    // The catalog is built into the signed application, never supplied by the webview.
    let mut data =
        json!({"releases":serde_json::from_str::<Value>(RELEASES).map_err(|_|"安装包清单无效")?});
    data["request"] = r;
    data["progress"] = progress.is_some().into();
    let body = serde_json::to_vec(&data).map_err(|e| e.to_string())?;
    if let Some(Value::String(s)) = data["request"].get_mut("secret") {
        s.zeroize();
    }
    run_reporting(
        state,
        target,
        SETUP,
        body,
        if matches!(request.action, Action::Install | Action::Node) {
            1850
        } else {
            60
        },
        progress,
    )
}

pub(crate) fn private_node(
    state: &Desktop,
    target: Option<&Target>,
    environment: &str,
) -> Result<(), String> {
    setup(
        state,
        target,
        &Setup {
            kind: Agent::Codex,
            action: Action::Node,
            directory: Some(environment.into()),
            environment: Some(environment.into()),
            secret: None,
        },
    )?;
    Ok(())
}

#[tauri::command]
pub async fn agent_setup(
    state: Scope,
    destination: Destination,
    request: Setup,
    progress: Channel<Value>,
) -> Result<Value, String> {
    blocking(move || {
        let _guard = state
            .setup
            .lock()
            .map_err(|_| "设备环境配置已中断，请重新连接")?;
        let target = destination.resolve(&state)?;
        let result = setup_reporting(&state, target.as_ref(), &request, Some(progress))?;
        destination.resolve(&state)?;
        Ok(result)
    })
    .await
}

#[derive(Clone, Copy, PartialEq)]
enum RegistryUse {
    Update,
    Login,
}
// Resolve executable paths from the authenticated registry, never from IPC.
// Version and key together are the explicit confirmation for one installation.
fn registered_programs(
    state: &Desktop,
    route: Uuid,
    key: Option<&str>,
    applying: bool,
    purpose: RegistryUse,
) -> Result<Vec<Value>, String> {
    let node = state.node()?;
    let selected = |s: &str| key.is_none_or(|v| v == s);
    let busy = "此 Agent 正在使用，请关闭相关对话后重试";
    let mut rows = vec![];
    if state.local.is_none() {
        let local = node.station.info(false);
        for p in local.agents.iter().filter(|p| selected(&p.key)) {
            if applying
                && (node.serving_local_program(&p.key)
                    || crate::servers::entries(state).iter().any(|d| {
                        d.station
                            .as_ref()
                            .is_some_and(|b| b.node == local.id && b.program == p.key)
                            && d.pool.in_use()
                    }))
            {
                return Err(busy.into());
            }
            rows.push(json!({"key":p.key,"kind":p.kind,"path":p.path,"version":p.version}));
        }
    } else {
        let lock = state.session.lock().unwrap();
        let conn = &lock
            .as_ref()
            .filter(|a| a.conn.device.route == route)
            .ok_or("请先连接目标服务器")?
            .conn;
        for (id, kind, path) in conn
            .programs()
            .filter(|(id, _, _)| selected(&id.to_string()))
        {
            // A shared install may store logins in the caller's own HOME.
            // Never offer a public update or a provider-owned sign-in.
            if conn.public_agents.iter().any(|row| {
                row.native == conn.profile.on_host(id)
                    && row.kind == kind
                    && row.path == path
                    && (row.managed || purpose == RegistryUse::Update)
            }) {
                continue;
            }
            if applying
                && (node.serving_program(id)
                    || conn
                        .profile
                        .chats
                        .iter()
                        .any(|h| h.instance == id && state.pool.connected(h.id)))
            {
                return Err(busy.into());
            }
            rows.push(json!({"key":id,"kind":kind,"path":path,"version":"","native":conn.profile.on_host(id)}));
        }
    }
    if rows.is_empty() || (key.is_some() && rows.len() != 1) {
        return Err("未找到已登记的 Agent，请重新打开设备详情".into());
    }
    Ok(rows)
}

#[tauri::command]
pub async fn agent_updates(
    state: Scope,
    destination: Destination,
    key: Option<String>,
    version: Option<String>,
) -> Result<Value, String> {
    blocking(move || {
        let applying = version.is_some();
        if destination.host
            || destination.native
            || destination.launcher.is_some()
            || version
                .as_deref()
                .is_some_and(|s| key.is_none() || s.is_empty() || s.len() > 96)
        {
            return Err("请先检查此 Agent 的版本".into());
        }
        let _guard = state
            .setup
            .try_lock()
            .map_err(|_| "正在处理此设备的 Agent，请稍候")?;
        let rows = registered_programs(
            &state,
            destination.route,
            key.as_deref(),
            applying,
            RegistryUse::Update,
        )?;
        let releases: Value = serde_json::from_str(RELEASES).map_err(|_| "安装包清单无效")?;
        let mut combined = serde_json::Map::new();
        let mut location = destination;
        for native in [false, true] {
            let group: Vec<_> = rows
                .iter()
                .filter(|r| (r["native"] == true) == native)
                .collect();
            if group.is_empty() {
                continue;
            }
            location.native = native;
            let target = location.resolve(&state)?;
            let data =
                json!({"releases": releases, "request": {"rows": group, "version": version}});
            let result = run(
                &state,
                target.as_ref(),
                UPDATES,
                serde_json::to_vec(&data).map_err(|e| e.to_string())?,
                if applying { 1850 } else { 155 },
            );
            location.resolve(&state)?;
            match result {
                Ok(Value::Object(map)) => combined.extend(map),
                Err(e) if key.is_none() => {
                    for row in group {
                        if let Some(key) = row["key"].as_str() {
                            combined.insert(key.to_owned(), json!({"error":e}));
                        }
                    }
                }
                Err(e) => return Err(e),
                _ => return Err("未收到有效版本信息".into()),
            }
        }
        Ok(Value::Object(combined))
    })
    .await
}

// Never accept a filesystem target for removal. Resolve the registered ID
// again on confirmation, using the same busy and ownership checks as updates.
#[tauri::command]
pub async fn managed_agent(
    state: Scope,
    mut destination: Destination,
    key: String,
    uninstall: bool,
) -> Result<bool, String> {
    blocking(move || {
        if destination.host || destination.launcher.is_some() {
            return Err("请选择已登记的程序".into());
        }
        let _lock = state
            .setup
            .try_lock()
            .map_err(|_| "正在处理此设备的 Agent，请稍后再试")?;
        let rows = registered_programs(
            &state,
            destination.route,
            Some(&key),
            uninstall,
            RegistryUse::Update,
        )?;
        destination.native = rows[0]["native"] == true;
        let target = destination.resolve(&state)?;
        let releases: Value = serde_json::from_str(RELEASES).map_err(|_| "安装清单无效")?;
        let data = json!({"releases":releases,"request":{"rows":rows,"uninstall":uninstall}});
        let result = run(
            &state,
            target.as_ref(),
            UPDATES,
            serde_json::to_vec(&data).map_err(|e| e.to_string())?,
            60,
        )?;
        if uninstall && result != true {
            return Err("无法确认程序归属或目录已更改，已保留程序".into());
        }
        Ok(result == true)
    })
    .await
}

#[tauri::command]
pub async fn installation_folders(
    state: Scope,
    destination: Destination,
    request: crate::runtime::Browse,
) -> Result<Value, String> {
    blocking(move || {
        let target = destination.resolve(&state)?;
        check_path(&request.path)?;
        if request.filter.len() > 1024 {
            return Err("搜索内容太长".into());
        }
        crate::environment::folders(&state, target.as_ref(), request)
    })
    .await
}

fn login_args(kind: Agent) -> Result<&'static [&'static str], String> {
    Ok(match kind {
        Agent::Codex => return Err("请使用设备码".into()),
        Agent::Qoder => &["login"],
        Agent::Antigravity => &["login", "--no-browser"],
        Agent::Claude => &["auth", "login"],
        Agent::Opencode => &["--standalone", "auth", "login"],
        Agent::Dsh => return Err("请使用 API Key 授权".into()),
    })
}

// Only registered identities may be signed out. The caller supplies a
// stable key, never a binary, credential file, or logout command.
struct Registration {
    kind: Agent,
    path: String,
    shared: Vec<Value>,
    target: Option<Target>,
}
fn registered_account(
    state: &Desktop,
    location: &Destination,
    key: &str,
    mutating: bool,
) -> Result<Registration, String> {
    if location.host || location.launcher.is_some() {
        return Err("请选择已添加的 Agent".into());
    }
    let rows = registered_programs(state, location.route, None, false, RegistryUse::Login)?;
    let matched = rows
        .iter()
        .find(|r| r["key"] == key)
        .ok_or("此 Agent 已移除")?;
    let kind = matched["kind"]
        .as_str()
        .and_then(Agent::from_id)
        .ok_or("程序类型无效")?;
    let path = matched["path"].as_str().ok_or("程序路径无效")?.to_owned();
    let native = matched["native"] == true;
    if native != location.native || (!kind.supports_logout() && kind != Agent::Qoder) {
        return Err("请在原生程序中管理账号".into());
    }
    let target = location.resolve(state)?;
    let shared = rows
        .into_iter()
        .filter(|r| r["kind"] == json!(kind) && (r["native"] == true) == native)
        .collect::<Vec<_>>();
    if mutating {
        // Vendors can share a single login across several installs in the same HOME.
        for r in &shared {
            let id = r["key"].as_str().ok_or("Agent 标识无效")?;
            registered_programs(state, location.route, Some(id), true, RegistryUse::Login)?;
        }
    }
    Ok(Registration {
        target,
        path,
        kind,
        shared,
    })
}
#[derive(Deserialize, Serialize, PartialEq, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub enum AccountAction {
    Status,
    Logout,
    Refresh,
}

#[tauri::command]
pub async fn agent_account(
    state: Scope,
    destination: Destination,
    key: String,
    action: AccountAction,
) -> Result<Value, String> {
    blocking(move || {
        // A read-only lookup may run alongside another row's status query.
        let _lock = if action != AccountAction::Status {
            Some(
                state
                    .setup
                    .try_lock()
                    .map_err(|_| "此设备正在处理其他操作，请稍后重试")?,
            )
        } else {
            None
        };
        let registration =
            registered_account(&state, &destination, &key, action == AccountAction::Logout)?;
        if action == AccountAction::Logout && !registration.kind.supports_logout() {
            return Err("请在原生程序中退出此账号".into());
        }
        let paths = registration
            .shared
            .iter()
            .map(|r| &r["path"])
            .collect::<Vec<_>>();
        let request = json!({
            "kind": registration.kind, "path": registration.path,
            "paths": paths, "action": action,
            "base": registration.target.is_none().then(|| state.tools()),
        });
        let mut response = run(
            &state,
            registration.target.as_ref(),
            agent_script!("agent_account.py"),
            serde_json::to_vec(&request).map_err(|e| e.to_string())?,
            55,
        )?;
        destination.resolve(&state)?;
        let signed_in = response["active"].as_bool().ok_or("登录状态不可用")?;
        let keys: Vec<_> = registration.shared.iter().map(|r| &r["key"]).collect();
        let mut session = state.session.lock().unwrap();
        if let Some(auth) = session
            .as_mut()
            .filter(|a| a.conn.device.route == destination.route)
        {
            if keys.contains(&&json!(auth.conn.instance)) {
                if !signed_in || action == AccountAction::Refresh {
                    auth.conn.catalog = None;
                    auth.sync_stamp = None;
                }
                auth.conn.signed_out = !signed_in;
            }
        }
        response["programs"] = json!(keys);
        Ok(response)
    })
    .await
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Authorization {
    Directory(String),
    Registered(String),
}
#[tauri::command]
pub async fn agent_authorize(
    state: Scope,
    destination: Destination,
    kind: Agent,
    source: Authorization,
    id: Uuid,
    data: Channel<Response>,
    exit: Channel<u32>,
) -> Result<(), String> {
    blocking(move || {
        let (target, executable) = match source {
            Authorization::Registered(key) => {
                let reg = registered_account(&state, &destination, &key, true)?;
                if reg.kind != kind {
                    return Err("已登记的程序已改变".into());
                }
                (reg.target, reg.path)
            }
            Authorization::Directory(directory) => {
                let target = destination.resolve(&state)?;
                let plan = setup(
                    &state,
                    target.as_ref(),
                    &Setup {
                        action: Action::Plan,
                        kind,
                        directory: Some(directory),
                        environment: None,
                        secret: None,
                    },
                )?;
                if plan["installed"] != true {
                    return Err("程序尚未安装".into());
                }
                let exe = plan["programPath"].as_str().ok_or("找不到已验证的程序")?;
                (target, exe.to_owned())
            }
        };
        let exe = executable.as_str();
        let transport = if kind == Agent::Codex {
            let helper = include_str!("codex_login.py");
            let mut cmd = if let Some(t) = target.as_ref() {
                t.command(&t.inside(&format!("python3 -I -c {} {}", quote(helper), quote(exe))))?
            } else {
                let mut cmd = crate::platform::python_command();
                cmd.args(["-I", "-c", helper, exe]).env(
                    "PATH",
                    station::tool_path(state.tools(), Some(Path::new(exe))),
                );
                cmd
            };
            cmd.env_remove("CODEX_THREAD_ID");
            Transport::Protocol(cmd)
        } else {
            let args = login_args(kind)?;
            let mut cmd = if let Some(target) = &target {
                let mut cmd = CommandBuilder::new(ssh::channel_program());
                cmd.args(target.channel_args(
                    true,
                    target.inside(&format!("{} {}", quote(exe), args.join(" "))),
                )?);
                cmd
            } else {
                let mut cmd = CommandBuilder::new(exe);
                cmd.args(args);
                cmd.cwd(dirs::home_dir().ok_or("找不到本机用户目录")?);
                cmd.env(
                    "PATH",
                    station::tool_path(state.tools(), Some(Path::new(exe))),
                );
                cmd
            };
            cmd.env("TERM", "xterm-256color");
            cmd.env_remove("CODEX_THREAD_ID");
            cmd.env_remove("CLAUDECODE");
            Transport::Terminal(cmd, None)
        };
        destination.resolve(&state)?;
        // A separate channel carries only the vendor's sign-in interaction. It is
        // detached on close and never registered as a chat or granted a pt lease.
        state.pool.start_transport(
            transport,
            None,
            false,
            Open {
                chat_id: Uuid::new_v4(),
                channel_id: id,
                rows: 16,
                cols: 76,
                takeover: false,
                fresh: true,
                restore_only: false,
            },
            move |v| data.send(Response::new(v)).is_ok(),
            move |code| {
                let _ = exit.send(code);
            },
        )
    })
    .await
}
