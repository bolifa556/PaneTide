use super::*;

// The desktop binds this capability to a chat. The CLI supplies no path or host.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Workspace {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project: Option<ProjectRef>,
    pub kind: String,
    pub id: String,
    pub path: String,
    #[serde(default)]
    pub identity: String,
}
#[derive(Clone, Debug, Deserialize, Serialize)]
pub(crate) struct ProjectRef {
    pub id: Uuid,
    pub name: String,
}
impl Bridge {
    pub(crate) fn workspace_for(&self, chat: Uuid) -> Option<Workspace> {
        self.0.lock().unwrap().workspaces.get(&chat).cloned()
    }
    pub(crate) fn match_workspace(&self, chat: Uuid, requested: &Workspace) -> bool {
        self.0
            .lock()
            .unwrap()
            .workspaces
            .get(&chat)
            .is_some_and(|w| {
                w.id == requested.id
                    && w.kind == requested.kind
                    && w.identity == requested.identity
                    && w.path == requested.path
            })
    }
    pub(crate) fn bind_workspace(&self, chat: Uuid, ws: Option<Workspace>) {
        let mut inner = self.0.lock().unwrap();
        if let Some(ws) = ws {
            inner.workspaces.insert(chat, ws);
        } else {
            inner.workspaces.remove(&chat);
        }
    }
}
impl Workspace {
    pub fn validate(&self) -> Result<(), String> {
        if self.project.as_ref().is_some_and(|p| {
            p.name.trim().is_empty() || p.name.len() > 512 || p.name.chars().any(char::is_control)
        }) {
            return Err("项目名称无效".into());
        }
        crate::ssh::check_path(&self.path)?;
        if !matches!(self.kind.as_str(), "server" | "device")
            || !crate::platform::absolute(&self.path)
            || (self.kind == "server" && !self.path.starts_with('/'))
            || self.path == "/"
            || (!self.path.starts_with('/') && self.path.len() <= 3)
            || Uuid::parse_str(&self.id).is_err()
        {
            return Err("工作区信息无效".into());
        }
        Ok(())
    }
    pub(super) fn prepare(&self, call: &mut Call) -> Result<(), String> {
        self.validate()?;
        if call.tool != "workspace"
            || !call
                .args
                .as_object()
                .is_some_and(|m| m.keys().all(|k| matches!(k.as_str(), "mode" | "command")))
        {
            return Err("工作区由对话指定".into());
        }
        call.tool = "terminal_connect".into();
        // Validate the command before attaching the destination directory.
        // The local OS cannot parse another machine's native path separator.
        crate::endpoint::Request::parse(call)?;
        call.args["cwd"] = json!(self.path);
        catalog::validate(call)?;
        if self.kind == "device" {
            call.args["device"] = json!(self.id)
        }
        Ok(())
    }
    pub(super) fn server(
        &self,
        app: &AppHandle,
        source: Option<&Connection>,
        call: &Call,
    ) -> Result<crate::endpoint::Request, String> {
        if self.kind != "server" {
            return Err("目标不是服务器".into());
        }
        let d = crate::servers::resolve(&app.state::<Desktop>(), Some(&self.id))?;
        let owner = d.pool.owner();
        if !d.bridge.bound(owner) {
            return Err("工作区服务器未连接或登录已失效".into());
        }
        let lock = d.session.lock().unwrap();
        let c = &lock.as_ref().ok_or("工作区服务器已离线")?.conn;
        let identity = format!(
            "{}@{}:{}#{}",
            c.workspace, c.target.host, c.target.port, c.profile.account
        );
        if self.identity != identity
            || c.device.route != owner
            || source.is_some_and(|s| {
                s.profile.account != c.profile.account || s.device.id != c.device.id
            })
        {
            return Err("工作区的登录身份已变化，请恢复原服务器连接和账号".into());
        }
        let command = call.args["command"].as_str();
        let run = command
            .map(|s| format!("exec \"$SHELL\" -c {}", crate::ssh::quote(s)))
            .unwrap_or_else(|| "exec \"$SHELL\" -i".into());
        let args = c.target.channel_args(
            command.is_none(),
            format!("cd {} && {run}", crate::ssh::quote(&self.path)),
        )?;
        Ok(crate::endpoint::Request::Ssh(args, command.is_none()))
    }
}
pub(crate) fn folders(req: &Value, peer: bool) -> Result<Value, String> {
    let path = req["path"].as_str().ok_or("请选择目录")?;
    let home = dirs::home_dir()
        .ok_or("本机用户目录不可用")?
        .canonicalize()
        .map_err(|e| e.to_string())?;
    if let Some(name) = req["project"].as_str() {
        if name.trim().is_empty()
            || name.contains(['/', '\\'])
            || name.chars().any(char::is_control)
            || matches!(name, "." | "..")
        {
            return Err("项目名不能包含路径或控制字符".into());
        }
        let mut root = home;
        let mut exists = false;
        for segment in ["Documents", "PaneTide", name] {
            root.push(segment);
            exists = match std::fs::create_dir(&root) {
                Ok(()) => false,
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => true,
                Err(e) => return Err(e.to_string()),
            };
            if root.is_symlink() || !root.is_dir() {
                return Err("路径已被文件或链接占用，请选择其他目录".into());
            }
        }
        return Ok(json!({"path":crate::platform::display(&root),"exists":exists}));
    }
    let root = if path == "~" {
        home.clone()
    } else if let Some(s) = path.strip_prefix("~/") {
        home.join(s)
    } else {
        std::path::PathBuf::from(path)
    };
    if !root.is_absolute() {
        return Err("请输入绝对路径".into());
    }
    let dir = if req["initial"] == true && req["create"].is_null() {
        crate::platform::initial_directory(&root, &home, peer)
    } else {
        root.canonicalize().map_err(|e| e.to_string())?
    };
    if peer && !dir.starts_with(&home) {
        return Err("仅允许浏览已关联设备的用户目录".into());
    }
    if let Some(name) = req["create"].as_str() {
        if name.trim().is_empty()
            || matches!(name, "." | "..")
            || name.contains(['/', '\\'])
            || name.chars().any(char::is_control)
            || name.len() > 255
        {
            return Err("文件夹名称无效".into());
        }
        std::fs::create_dir(dir.join(name)).map_err(|e| e.to_string())?;
    }
    let q = req["filter"].as_str().unwrap_or("").to_lowercase();
    let hidden = req["hidden"] == true;
    let files = req["includeFiles"] == true;
    let mut names = std::fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().into_string().ok()?;
            let ty = e.file_type().ok()?;
            if (!hidden && crate::platform::hidden_entry(&e, &name))
                || !name.to_lowercase().contains(&q)
                || !(ty.is_dir() || (files && ty.is_file()))
                || name.chars().any(char::is_control)
            {
                return None;
            }
            Some((ty.is_file(), name))
        })
        .collect::<Vec<_>>();
    names.sort_by_cached_key(|(file, n)| (*file, n.to_lowercase()));
    let start = (req["offset"].as_u64().unwrap_or_default() as usize).min(names.len());
    let results = &names[start..names.len().min(start + 160)];
    let page = json!({"path":crate::platform::display(&dir),"home":crate::platform::display(&home),
        "folders":results.iter().map(|(_,name)|name).collect::<Vec<_>>(),
        "files":results.iter().filter(|(f,_)|*f).map(|(_,name)|name).collect::<Vec<_>>(),
        "count":names.len(),"writable":true});
    Ok(if peer {
        page
    } else {
        crate::platform::local_page(page)
    })
}
#[tauri::command]
pub async fn device_folders(
    state: tauri::State<'_, Desktop>,
    device: String,
    request: Value,
) -> Result<Value, String> {
    let d = state.inner().clone();
    blocking(move || {
        let node = d.node()?;
        if device == node.station.id {
            return folders(&request, false);
        }
        let call = Call {
            chat_id: Uuid::new_v4(),
            tool: "workspace_browse".into(),
            args: request,
        };
        let out = node.request(d.pool.owner(), &device, call)?;
        serde_json::from_str(&out.text).map_err(|_| "目录返回无效".into())
    })
    .await
}
pub(crate) fn peer_folders(
    app: &AppHandle,
    call: Call,
    source: String,
    cancel: &AtomicBool,
) -> Result<Output, String> {
    let root = app.state::<Desktop>();
    let owner = root.pool.owner();
    let options = root.bridge.options(owner, Plugin::Terminal)?;
    if !options.terminal_enabled {
        return Err("请在目标设备安装终端控制".into());
    }
    let action = if let Some(n) = call.args["create"].as_str() {
        format!("创建文件夹 {n}")
    } else {
        "浏览文件夹".into()
    };
    if options.terminal_policy != policy::Mode::Allow {
        confirm(
            app,
            &root.bridge,
            Plugin::Terminal,
            Approval {
                route: owner,
                origin: None,
                id: Uuid::new_v4(),
                target: Some(format!(
                    "{source} · {action} · {}",
                    call.args["path"].as_str().unwrap_or("")
                )),
                call: call.clone(),
                expires: now() + 75000,
            },
            cancel,
        )?;
    }
    if cancel.load(Ordering::Acquire) || root.bridge.options(owner, Plugin::Terminal)? != options {
        return Err("授权已变化".into());
    }
    Ok(folders(&call.args, true)?.to_string().into())
}
// A document transfer can span many bounded reads. A grant is valid for a
// single file, authenticated sender, transfer id and unchanged plugin policy.
pub(crate) fn peer_read(
    app: &AppHandle,
    call: Call,
    peer: &str,
    source: String,
    cancel: &AtomicBool,
) -> Result<Output, String> {
    use std::sync::LazyLock;
    type Tickets = HashMap<(String, Uuid), (PathBuf, std::time::Instant, u64)>;
    static GRANTS: LazyLock<Mutex<Tickets>> = LazyLock::new(Default::default);
    let root = app.state::<Desktop>();
    let route = root.pool.owner();
    let options = root.bridge.options(route, Plugin::Terminal)?;
    if !options.terminal_enabled {
        return Err("目标设备未启用终端控制".into());
    }
    let path = crate::file_access::peer_path(&call.args)?;
    let key = (peer.to_owned(), call.chat_id);
    let revision = root.bridge.0.lock().unwrap().revision;
    let active = {
        let mut tickets = GRANTS.lock().unwrap();
        tickets.retain(|_, v| v.1.elapsed() < Duration::from_secs(60) && v.2 == revision);
        tickets.get(&key).is_some_and(|(p, ..)| *p == path)
    };
    if !active && options.terminal_policy != policy::Mode::Allow {
        confirm(
            app,
            &root.bridge,
            Plugin::Terminal,
            Approval {
                route,
                origin: None,
                id: Uuid::new_v4(),
                target: Some(format!("{source} · 读取文件 · {}", path.display())),
                call: call.clone(),
                expires: now() + 75000,
            },
            cancel,
        )?;
    }
    if cancel.load(Ordering::Acquire)
        || root.bridge.options(route, Plugin::Terminal)? != options
        || root.bridge.0.lock().unwrap().revision != revision
    {
        return Err("授权已变化".into());
    }
    let result = crate::file_access::peer_part(&path, &call.args)?;
    if options.terminal_policy != policy::Mode::Allow {
        let mut tickets = GRANTS.lock().unwrap();
        if tickets.len() < 256 || active {
            tickets.insert(key, (path, std::time::Instant::now(), revision));
        }
    }
    Ok(result.into())
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn workspace_is_bound_not_caller_selected() {
        let mut ws = Workspace {
            project: None,
            kind: "device".into(),
            id: Uuid::new_v4().to_string(),
            path: "/tmp/my dir".into(),
            identity: String::new(),
        };
        let mut call = Call {
            chat_id: Uuid::new_v4(),
            tool: "workspace".into(),
            args: json!({"mode":"exec","command":"pwd","cwd":"/other"}),
        };
        assert!(ws.prepare(&mut call).is_err());
        call.args.as_object_mut().unwrap().remove("cwd");
        ws.prepare(&mut call).unwrap();
        assert_eq!(call.args["device"], ws.id);
        assert_eq!(call.args["cwd"], ws.path);
        for (kind, path) in [
            ("device", r"D:\Projects\Example"),
            ("server", "/home/test/Project"),
        ] {
            ws.kind = kind.into();
            ws.path = path.into();
            let mut remote = Call {
                chat_id: Uuid::new_v4(),
                tool: "workspace".into(),
                args: json!({"mode":"exec","command":"pwd"}),
            };
            ws.prepare(&mut remote).unwrap();
            assert_eq!(remote.args["cwd"], path);
        }
        ws.path = "/tmp/../".into();
        assert!(ws.validate().is_err());
    }
}
