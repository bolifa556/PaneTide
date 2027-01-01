//! A private per-terminal command entry point for local and shared Agents.
//! Its directory is readable only by this OS user. The endpoint and capability
//! disappear with the PTY. No command service is installed at login.
use super::*;
use crate::network::Node;
use portable_pty::CommandBuilder;
use std::{
    fs,
    io::{BufRead, BufReader, Read, Write},
};

pub(crate) struct Lease {
    pub monitor: Option<Arc<Mutex<crate::native::Monitor>>>,
    pub(crate) dir: PathBuf,
    _wake: crate::readiness::Wake,
    ended: Arc<AtomicBool>,
    jobs: Arc<Mutex<Vec<std::sync::Weak<AtomicBool>>>>,
    node: std::sync::Weak<Node>,
    pub(crate) owner: Uuid,
}
impl Lease {
    pub fn input_guard(&self, chat: Uuid) -> Option<(Arc<Node>, Uuid)> {
        self.monitor.as_ref()?;
        Some((self.node.upgrade()?, chat))
    }
}
impl Drop for Lease {
    fn drop(&mut self) {
        self.ended.store(true, Ordering::Release);
        for job in self
            .jobs
            .lock()
            .unwrap()
            .drain(..)
            .filter_map(|job| job.upgrade())
        {
            job.store(true, Ordering::Release);
        }
        if let Some(n) = self.node.upgrade() {
            n.revoke_tunnels(Some(self.owner))
        }
        {
            for name in ["link", "panetide", "pt", "pt.cmd", "panetide.cmd"] {
                let _ = fs::remove_file(self.dir.join(name));
            }
            let _ = fs::remove_dir_all(self.dir.join("attachments"));
            let _ = fs::remove_dir(&self.dir);
        }
    }
}
#[derive(Clone)]
struct Session {
    workspace: Option<Workspace>,
    node: std::sync::Weak<Node>,
    chat: Uuid,
    owner: Uuid,
    source: Option<String>,
    ended: Arc<AtomicBool>,
    jobs: Arc<Mutex<Vec<std::sync::Weak<AtomicBool>>>>,
}
impl Session {
    fn node(&self) -> Result<Arc<Node>, String> {
        let n = self.node.upgrade().ok_or("会话已结束")?;
        if self.ended.load(Ordering::Acquire)
            || self
                .source
                .as_ref()
                .is_some_and(|id| !n.station.config().share_agents || n.best(id).is_none())
        {
            return Err("设备会话已关闭".into());
        }
        Ok(n)
    }
    fn request(&self, mut call: Call) -> Result<Output, String> {
        if call.chat_id != self.chat {
            return Err("会话不匹配".into());
        }
        let node = self.node()?;
        let app = node.application().ok();
        if crate::library::is_chat_tool(&call.tool) {
            if let Some(src) = &self.source {
                return node.request(self.owner, src, call);
            }
            let app = app.as_ref().ok_or("设备未就绪")?;
            return crate::library::read_reference(app, &call, "").map(Output::from);
        }
        if call.tool == "device_directory" {
            let caps = app
                .as_ref()
                .map(|a| a.state::<Desktop>().bridge.0.lock().unwrap().status());
            return Ok(directory_json(
                &node,
                app.as_ref(),
                None,
                caps.as_ref(),
                self.source.as_deref(),
                self.workspace.as_ref(),
            )
            .into());
        }
        if call.tool == "locate" {
            let n = call.args["name"].as_str().ok_or("目标无效")?;
            if let Some(src) = &self.source {
                let d = node.lookup(src).ok_or("发起设备不可用")?;
                if n.strip_prefix("device:").unwrap_or(n) != src && n != d.name {
                    return Err("共享 Agent 只能回连发起设备".into());
                }
                return Ok(json!({"kind":"device","id":src}).to_string().into());
            }
            return servers::locate(app.as_ref().ok_or("设备未就绪")?, None, n, true)
                .map(Output::from);
        }
        if call.tool == "workspace" {
            let ws = self.workspace.as_ref().ok_or("当前对话没有绑定工作区")?;
            ws.prepare(&mut call)?;
        }
        if call.tool == "devices" {
            catalog::validate(&call)?;
            if let Some(id) = &self.source {
                let d = node.lookup(id).ok_or("发起设备已离线")?;
                return Ok(format!(
                    "{} · Agent 所在设备\n{} · 当前操作设备（pt @{}） {}",
                    node.station.info(false).name,
                    d.name,
                    crate::ssh::quote(&d.name),
                    d.capabilities.join(", ")
                )
                .into());
            }
            let caps = app
                .as_ref()
                .map(|app| app.state::<Desktop>().bridge.0.lock().unwrap().status());
            let mut rows = directory(&node, app.as_ref(), None, caps.as_ref());
            if let Some(ws) = &self.workspace {
                rows.push_str(&format!("\n当前工作区 · {} · {}", ws.id, ws.path))
            }
            return Ok(rows.into());
        }
        if call.tool == "server_ssh" {
            if self.source.is_some() {
                return Err("共享终端不能代其他设备访问服务器".into());
            }
            let app = app.as_ref().ok_or("本机尚未就绪")?;
            return servers::request(app, &app.state::<Desktop>(), None, call, &self.ended);
        }
        let target = call.args.as_object_mut().and_then(|a| a.remove("device"));
        catalog::validate(&call)?;
        if let Some(target) = target {
            let machine = node
                .resolve(target.as_str().ok_or("设备名无效")?)?
                .ok_or("请先关联设备")?;
            if machine.id != node.station.id {
                if self.source.as_ref().is_some_and(|s| s != &machine.id) {
                    return Err("共享终端只允许回连发起设备".into());
                }
                return node.request(self.owner, &machine.id, call);
            }
        }
        if call.tool == "terminal_connect" {
            return Err(
                "当前 Agent 已在目标设备上运行。请直接使用终端，或用 device 指定另一台电脑。"
                    .into(),
            );
        }
        let origin = self
            .source
            .as_ref()
            .and_then(|id| node.lookup(id))
            .map(|d| Uuid::parse_str(&d.id).map(|id| (id, self.owner, d.name)))
            .transpose()
            .map_err(|_| "无效设备")?;
        if self.source.is_some() && origin.is_none() {
            return Err("已断开".into());
        }
        // A stop button cancels one operation, not the CLI's entire lease.
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut jobs = self.jobs.lock().unwrap();
            if self.ended.load(Ordering::Acquire) {
                return Err("会话已结束".into());
            }
            jobs.retain(|job| job.strong_count() > 0);
            jobs.push(Arc::downgrade(&cancel));
        }
        station_call(
            app.as_ref().ok_or("设备尚未就绪")?,
            call,
            origin,
            cancel,
            None,
        )
    }
    fn handle(&self, mut socket: crate::ipc::Stream) -> std::io::Result<()> {
        socket.set_nonblocking(false)?;
        socket.set_read_timeout(Some(Duration::from_secs(4)))?;
        socket.set_write_timeout(Some(Duration::from_secs(5)))?;
        let mut buf = vec![];
        BufReader::new(&socket)
            .take(65537)
            .read_until(b'\n', &mut buf)?;
        if buf.len() > 65536 || !buf.ends_with(b"\n") {
            return Ok(());
        }
        let Ok(mut packet) = serde_json::from_slice::<Value>(&buf) else {
            return Ok(());
        };
        let Some(obj) = packet.as_object_mut() else {
            return Ok(());
        };
        if obj.remove("session") != Some(json!(self.owner)) {
            return Ok(());
        }
        if let Some(req) = obj.remove("workspaceStream") {
            let result = (|| -> Result<_, String> {
                let node = self.node()?;
                if self.source.is_some() {
                    return Err("共享会话不可代为连接服务器".into());
                }

                let mut call: Call = serde_json::from_value(req).map_err(|_| "无效请求")?;
                if call.chat_id != self.chat {
                    return Err("对话已变化".into());
                }
                let ws =
                    if let Some(id) = call.args.as_object_mut().and_then(|m| m.remove("server")) {
                        servers::by_route(
                            &node.application()?,
                            None,
                            serde_json::from_value(id).map_err(|_| "目标无效")?,
                            None,
                        )?
                    } else {
                        self.workspace.clone().ok_or("未绑定工作区")?
                    };
                ws.prepare(&mut call)?;
                ws.server(&node.application()?, None, &call)
            })();
            return match result {
                Err(e) => writeln!(socket, "0{e}"),
                Ok(action) => {
                    socket.write_all(b"1")?;
                    socket.set_nonblocking(true)?;
                    let ended = self.ended.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Ok(s) = crate::ipc::AsyncStream::from_std(socket) {
                            tokio::select! {_=crate::endpoint::serve(s,action)=>(),_=async{while !ended.load(Ordering::Acquire){tokio::time::sleep(Duration::from_millis(250)).await}}=>()}
                        }
                    });
                    Ok(())
                }
            };
        }
        if let Some(ticket) = obj
            .remove("proxy")
            .and_then(|v| serde_json::from_value::<Uuid>(v).ok())
        {
            if let Ok(node) = self.node() {
                let _ = node.proxy(self.owner, ticket, socket);
            }
            return Ok(());
        }
        let ans = serde_json::from_value(packet)
            .map_err(|_| "无效请求".to_owned())
            .and_then(|req| self.request(req));
        writeln!(socket, "{}", super::reply(ans))
    }
}
fn features(mut capabilities: Vec<String>) -> Vec<String> {
    if capabilities.iter().any(|s| s == "terminal") && !capabilities.iter().any(|s| s == "files") {
        capabilities.push("files".to_owned());
    }
    capabilities
}
pub(super) fn directory_json(
    node: &Node,
    app: Option<&AppHandle>,
    source: Option<&Connection>,
    caps: Option<&Capabilities>,
    only: Option<&str>,
    workspace: Option<&Workspace>,
) -> String {
    let mut rows = vec![];
    fn entry(id: &str, name: &str, online: bool, mut available: Vec<String>) -> serde_json::Value {
        if !online {
            available.clear()
        }
        json!({"kind":"device","id":id,"name":name,"online":online,"capabilities":features(available)})
    }
    if only.is_none() {
        let this = node.station.info(false);
        let list = caps
            .map(|c| {
                catalog::available(c)
                    .iter()
                    .map(|p| p.name().to_owned())
                    .collect()
            })
            .unwrap_or_default();
        rows.push(entry(&this.id, &this.name, true, list));
        if let Some(app) = app {
            rows.extend(servers::directory(app, source));
        }
    }
    for (d, active) in node.devices() {
        if only.is_none_or(|id| d.id == id) {
            rows.push(entry(&d.id, &d.name, active, d.capabilities));
        }
    }
    let ws = workspace.map(|w| json!({"kind":w.kind,"id":w.id,"path":w.path}));
    json!({"devices":rows,"workspace":ws}).to_string()
}

pub(super) fn directory(
    node: &Node,
    app: Option<&AppHandle>,
    source: Option<&Connection>,
    caps: Option<&Capabilities>,
) -> String {
    let local = node.station.info(false);
    let allowed = caps
        .map(|c| {
            catalog::available(c)
                .iter()
                .map(|p| p.name().to_owned())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    let mut rows = vec![format!(
        "个人设备 · pt @名称 [命令]\n{} · 当前操作设备 · 在线 {}",
        local.name,
        features(allowed).join(", ")
    )];
    if node.resolve(&local.name).is_err() {
        rows[0].push_str(&format!(" · ID {}", local.id));
    }
    for (device, online) in node.devices() {
        let status = if online {
            format!("在线 {}", features(device.capabilities).join(", "))
        } else {
            "离线".into()
        };
        let id = if node.resolve(&device.name).is_err() && online {
            format!(" · ID {}", device.id)
        } else {
            String::new()
        };
        rows.push(format!("{} · {}{id}", device.name, status.trim_end()));
    }
    if let Some(app) = app {
        let servers = servers::list(app, source);
        if !servers.is_empty() {
            rows.push("服务器 · pt @名称 [命令]".into());
            rows.extend(servers)
        }
    }
    rows.join("\n")
}
pub(crate) fn expose(
    node: &Arc<Node>,
    cmd: &mut CommandBuilder,
    chat: Uuid,
    source: Option<String>,
) -> Result<Lease, String> {
    let owner = Uuid::new_v4();
    let dir = crate::ipc::private_dir("agent-").map_err(|e| e.to_string())?;
    let (wake, wait) = crate::readiness::pair().map_err(|e| {
        let _ = fs::remove_dir(&dir);
        e.to_string()
    })?;
    let guard = Lease {
        monitor: None,
        owner,
        dir: dir.clone(),
        _wake: wake,
        node: Arc::downgrade(node),
        ended: Default::default(),
        jobs: Default::default(),
    };
    let entry = dir.join("panetide");
    let mut options = fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o700);
    }
    options
        .create_new(true)
        .write(true)
        .open(&entry)
        .and_then(|mut file| file.write_all(include_bytes!("../panetide_cli.py")))
        .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    std::os::unix::fs::symlink("panetide", dir.join("pt")).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    {
        cmd.env("PANETIDE_PYTHON", crate::platform::python());
        for name in ["pt.cmd", "panetide.cmd"] {
            fs::write(dir.join(name), b"@echo off\r\nsetlocal\r\nset \"PANETIDE_ENTRY=%~n0\"\r\n\"%PANETIDE_PYTHON%\" -I -X utf8 \"%~dp0panetide\" %*\r\n").map_err(|e|e.to_string())?;
        }
    }
    let listener = crate::ipc::Listener::bind(dir.join("link")).map_err(|e| e.to_string())?;
    listener.set_nonblocking(true).map_err(|e| e.to_string())?;
    let old = cmd.get_env("PATH").unwrap_or_default();
    let path = std::env::join_paths(std::iter::once(dir.clone()).chain(std::env::split_paths(old)))
        .map_err(|e| e.to_string())?;
    cmd.env("PATH", path);
    cmd.env("PANETIDE_CLI", &entry);
    cmd.env("PANETIDE_MACHINE", &node.station.id);
    cmd.env("PANETIDE_CONTEXT", format!("{owner}/{chat}"));
    let session = Session {
        workspace: cmd
            .get_env("PANETIDE_WORKSPACE")
            .and_then(|s| serde_json::from_str(&s.to_string_lossy()).ok()),
        node: guard.node.clone(),
        chat,
        owner,
        source,
        ended: guard.ended.clone(),
        jobs: guard.jobs.clone(),
    };
    std::thread::spawn(move || {
        let count = Arc::new(());
        while wait.readable(&listener, None) {
            let Ok((socket, _)) = listener.accept() else {
                continue;
            };
            if Arc::strong_count(&count) > 8 {
                continue;
            }
            let (session, guard) = (session.clone(), count.clone());
            std::thread::spawn(move || {
                let _guard = guard;
                let _ = session.handle(socket);
            });
        }
    });
    Ok(guard)
}
