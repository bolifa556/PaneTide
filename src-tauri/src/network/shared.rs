// Only verified account members see online instances. Neither the SSH control
// socket nor the arguments used to open a channel ever cross the link.
use super::*;
use crate::{
    profile::{Change, Chat},
    station::Program,
    terminal::Open,
};
use portable_pty::CommandBuilder;

fn member(s: &station::Settings, peer: &str) -> bool {
    s.username.is_some() && s.members.iter().any(|p| p == peer)
}
fn instance(program: &str) -> Result<Uuid, String> {
    program
        .strip_prefix("ssh:")
        .and_then(|v| Uuid::parse_str(v).ok())
        .filter(|id| !id.is_nil())
        .ok_or_else(|| "无效的共享实例".into())
}
impl Node {
    pub(crate) fn register_server(&self, c: &profile::Connection) {
        if c.target
            .control
            .as_ref()
            .is_some_and(|m| m.via.is_none() && m.alive())
        {
            if let Err(error) = self.record_server(c) {
                eprintln!("无法同步服务器配置 · {error}");
            }
            let mut programs = std::collections::BTreeMap::new();
            for (id, agent, _) in c.programs() {
                let kind = json!(agent);
                if let Some((kind, name)) = station::PROGRAMS.iter().find(|(k, _)| kind == *k) {
                    programs.insert(
                        (c.device.route, id),
                        Program {
                            key: format!("ssh:{id}"),
                            kind: kind.to_string(),
                            name: format!(
                                "{name} · {}",
                                if c.target.alias.is_empty() {
                                    &c.target.host
                                } else {
                                    &c.target.alias
                                }
                            ),
                            version: String::new(),
                            path: String::new(),
                            problem: String::new(),
                        },
                    );
                }
            }
            let mut removed = vec![];
            {
                let mut available = self.available.lock().unwrap();
                available.retain(|key, _| {
                    if key.0 == c.device.route && !programs.contains_key(key) {
                        removed.push(key.1);
                        false
                    } else {
                        true
                    }
                });
                available.extend(programs);
            }
            for id in removed {
                self.sessions.stop_program(&format!("ssh:{id}"))
            }
        }
    }
    pub fn unpublish_server(&self, route: Uuid) {
        let mut previous = vec![];
        self.available.lock().unwrap().retain(|(owner, id), _| {
            if *owner == route {
                previous.push(*id);
                false
            } else {
                true
            }
        });
        if !previous.is_empty() {
            for id in previous {
                self.sessions.stop_program(&format!("ssh:{id}"))
            }
            self.broadcast_servers();
        }
    }
    pub(crate) fn serving_program(&self, id: Uuid) -> bool {
        self.sessions.serving_program(&format!("ssh:{id}"))
    }
    pub fn broadcast_servers(&self) {
        let links: Vec<_> = self
            .links
            .lock()
            .unwrap()
            .values()
            .flatten()
            .cloned()
            .collect();
        for link in links {
            self.send_servers(&link)
        }
        self.changed()
    }
    pub(super) fn send_servers(&self, link: &Link) {
        let s = self.station.config();
        if !member(&s, &link.peer) {
            return;
        }
        let programs = self
            .available
            .lock()
            .unwrap()
            .values()
            .take(16)
            .cloned()
            .collect();
        let _ = link.send(&stream::Message::Servers(programs));
    }
    pub(super) fn receive_servers(&self, link: &Link, items: Vec<Program>) -> Result<(), String> {
        if !member(&self.station.config(), &link.peer) {
            return Ok(());
        }
        if items.len() > 16
            || items.iter().any(|p| {
                instance(&p.key).is_err()
                    || p.name.len() > 320
                    || p.name.chars().any(char::is_control)
                    || !p.path.is_empty()
                    || !p.problem.is_empty()
                    || !p.version.is_empty()
                    || !station::PROGRAMS.iter().any(|(k, _)| *k == p.kind)
            })
        {
            return Err("共享程序列表无效".into());
        }
        self.received.lock().unwrap().insert(link.id, items);
        self.changed();
        Ok(())
    }
    pub(super) fn append_servers(&self, link: &Link, info: &mut Info) {
        if let Some(list) = self.received.lock().unwrap().get(&link.id) {
            info.agents.extend_from_slice(list)
        }
    }
    pub(super) fn server(&self, peer: &str, key: &str) -> Result<Desktop, String> {
        let id = instance(key)?;
        let s = self.station.config();
        if !member(&s, peer) {
            return Err("未授权复用此连接".into());
        }
        let route = self
            .available
            .lock()
            .unwrap()
            .keys()
            .find(|(_, instance)| *instance == id)
            .map(|(route, _)| *route)
            .ok_or("共享连接已断开")?;
        #[cfg(test)]
        if let Some(d) = self
            .fixture_server
            .lock()
            .unwrap()
            .as_ref()
            .filter(|d| d.pool.owner() == route)
        {
            return Ok(d.clone());
        }
        crate::servers::owner(&self.application()?, route)
    }
    pub(super) fn server_document(&self, peer: &str, args: &Value) -> Result<String, String> {
        let key = args["program"].as_str().ok_or("未指定程序")?;
        let program = instance(key)?;
        let id = Uuid::parse_str(args["chat"].as_str().unwrap_or("")).map_err(|_| "缺少对话")?;
        let resolve = || {
            let d = self.server(peer, key)?;
            let guard = d.session.lock().unwrap();
            let c = &guard.as_ref().ok_or("共享连接已断开")?.conn;
            let chat = c.chat(id)?;
            if chat.instance != program
                || chat.archived
                || chat.linked_workspace
                || d.pool.owner() != c.device.route
            {
                return Err("请在原对话的工作区中查看".to_string());
            }
            Ok((c.device.route, chat.cwd.clone(), c.target_for(program)?))
        };
        // Do not hold the session lock during I/O. Recheck the grant before
        // returning a block, including when the login changed mid-read.
        let (route, cwd, target) = resolve()?;
        let result = crate::file_access::shared_part(target, &cwd, args)?;
        let (now, folder, _) = resolve()?;
        if route != now || cwd != folder {
            return Err("共享连接已变更".into());
        }
        Ok(result)
    }
    pub(super) fn server_index(&self, peer: &str, input: Value) -> Result<Value, String> {
        let key = input["program"].as_str().ok_or("缺少实例")?;
        let d = self.server(peer, key)?;
        let mut locked = d.session.lock().unwrap();
        let auth = locked.as_mut().ok_or("连接已变更")?;
        let program = instance(key)?;
        let (agent, _) = auth.conn.program(program)?;
        // Only registered programs on a verified member's active connection.
        // No caller-supplied paths, commands or destructive storage actions.
        if matches!(
            input["op"].as_str(),
            Some("serverInfo" | "serverPing" | "serverUsage" | "serverRuntime")
        ) {
            let auth = auth.clone();
            drop(locked);
            let c = &auth.conn;
            let route = c.device.route;
            let result = match input["op"].as_str() {
                Some("serverPing") => json!(crate::servers::probe_ssh(&c.target)?),
                Some("serverUsage") => crate::storage::server_usage(&auth, "stat")?,
                Some("serverRuntime") => {
                    let report = crate::environment::inspect(
                        &d,
                        Some(&c.target),
                        (!c.instance.is_nil()).then_some(c.agent),
                        route,
                        Some(&c.target.codex),
                    )?;
                    json!({"checked": report.missing.is_empty(), "location": report.directory})
                }
                _ => {
                    let programs = c
                        .programs()
                        .take(128)
                        .map(|(id, kind, path)| {
                            (
                                id.to_string(),
                                json!({"kind":kind,"path":path,"version":c.versions.get(&id),
                            "signedOut": id==c.instance && c.signed_out}),
                            )
                        })
                        .collect::<serde_json::Map<_, _>>();
                    json!({"system":c.host_system, "programs":programs, "directory":c.profile.default_workspace})
                }
            };
            if self.server(peer, key)?.pool.owner() != route {
                return Err("服务器连接已变更".into());
            }
            return Ok(result);
        }
        if input["op"] == "quota" {
            let target = auth.conn.target_for(program)?;
            let route = auth.conn.device.route;
            drop(locked);
            let data = crate::quota::remote(&target, agent)?;
            if self.server(peer, key)?.pool.owner() != route {
                return Err("共享连接已变更".into());
            }
            return Ok(data);
        }
        if input["op"] == "models" {
            let c = auth.conn.clone();
            drop(locked);
            let menu = crate::runtime::server_menu(&c, program, input["inspect"] == true, None)?;
            if self.server(peer, key)?.pool.owner() != c.device.route {
                return Err("共享连接已变更".into());
            }
            return Ok(menu);
        }
        if input["op"] == "removedChats" {
            let ids = serde_json::from_value(input["ids"].clone()).map_err(|_| "无效的对话列表")?;
            let auth = auth.clone();
            drop(locked);
            return crate::library::replica::removed(&auth, ids, input["nativeOnly"] == true);
        }
        let mut chats = auth
            .conn
            .profile
            .chats
            .iter()
            .filter(|h| h.instance == program && h.agent == agent);
        if input["op"] == "projects" {
            let rows = &auth.conn.profile.projects;
            let offset = input["offset"].as_u64().unwrap_or(0) as usize;
            return Ok(Value::Array(
                rows.iter()
                    .skip(offset)
                    .take(64)
                    .map(|p| json!({"id":p.id,"name":p.name,"pinned":p.pinned,"path":p.path}))
                    .collect(),
            ));
        }
        if input["op"] == "list" {
            let after = input["after"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(Uuid::parse_str)
                .transpose()
                .map_err(|_| "无效的分页编号")?;
            let mut page: Vec<_> = chats.filter(|h| after.is_none_or(|id| h.id > id)).collect();
            if page.len() > 200 {
                page.select_nth_unstable_by_key(200, |h| h.id);
                page.truncate(200);
            }
            page.sort_unstable_by_key(|h| h.id);
            return Ok(Value::Array(page.into_iter().map(|h|json!({"id":h.id,"name":h.name,"customName":h.custom_name,"projectId":h.project_id,"cwd":h.cwd,"created":h.created,"updated":h.updated,"pinned":h.pinned,"archived":h.archived,"structured":h.structured,"branch":h.branch,"transfer":h.transfer})).collect()));
        }
        let id =
            Uuid::parse_str(input["id"].as_str().unwrap_or("")).map_err(|_| "无效的聊天编号")?;
        let prev = chats.find(|h| h.id == id).cloned();
        if input["op"] == "journal" {
            if prev.is_none() {
                return Err("对话不存在".into());
            }
            let auth = auth.clone();
            drop(locked);
            return crate::library::replica::ssh(&auth, id, input["journal"].clone());
        }
        if input["op"] == "removeCompanion" {
            if prev.is_none() {
                return Err("对话不存在".into());
            }
            let child = Uuid::parse_str(input["child"].as_str().unwrap_or(""))
                .map_err(|_| "侧聊编号无效")?;
            let c = auth.conn.clone();
            drop(locked);
            crate::terminal::remove_companion(&c, id, child)?;
            return Ok(json!({"removed":child}));
        }
        if input["op"] == "checkRemove" {
            if prev.is_none() {
                return Err("对话不存在".into());
            }
            crate::terminal::remove_owned(
                auth,
                id,
                d.pool.owner(),
                input["native"] == true,
                true,
                Some(&input["transfer"]),
            )?;
            return Ok(Value::Null);
        }
        if input["op"] == "remove" {
            if prev.is_none() {
                return Err("对话不存在".into());
            }
            let owner = d.pool.owner();
            crate::terminal::remove_owned(
                auth,
                id,
                owner,
                input["native"] == true,
                false,
                input.get("transfer").filter(|v| !v.is_null()),
            )?;
            return Ok(Value::Null);
        }
        let new = prev.is_none();
        let now = profile::now();
        let mut chat = prev.unwrap_or_else(|| Chat {
            id,
            instance: program,
            agent,
            cwd: auth.conn.profile.default_workspace.clone(),
            created: now,
            updated: now,
            project_id: None,
            thread: None,
            structured: agent.structured(),
            native_source: None,
            transfer: None,
            branch: None,
            linked_workspace: false,
            pinned: false,
            archived: false,
            custom_name: false,
            name: String::new(),
        });
        match input["op"].as_str() {
            Some("save") => {
                if new && !input["projectId"].is_null() {
                    let project = input["projectId"]
                        .as_str()
                        .and_then(|s| Uuid::parse_str(s).ok())
                        .and_then(|id| auth.conn.profile.projects.iter().find(|p| p.id == id))
                        .ok_or("项目已不存在")?;
                    chat.project_id = Some(project.id);
                    chat.cwd = project.path.clone();
                }
                chat.name = input["name"]
                    .as_str()
                    .filter(|n| {
                        !n.trim().is_empty() && n.len() <= 512 && !n.chars().any(char::is_control)
                    })
                    .ok_or("标题无效")?
                    .into();
                if !input["transfer"].is_null() {
                    chat.transfer = Some(input["transfer"].clone())
                }
                chat.custom_name = input["customName"] == true;
                chat.pinned = input["pinned"] == true;
                chat.archived = input["archived"] == true;
            }
            _ => return Err("请在连接服务器的设备上删除对话".into()),
        }
        auth.update(&if new && !input["branch"].is_null() {
            let branch: profile::Branch =
                serde_json::from_value(input["branch"].clone()).map_err(|_| "无效分支")?;
            branch.validate()?;
            let source = branch.source;
            let parent = auth.conn.chat(source)?;
            // Split routes through its source program. A peer may only create
            // a branch inside the specific instance it was granted.
            if parent.instance != program
                || parent.archived
                || !parent.structured
                || parent.agent != profile::Agent::Codex
                || parent.linked_workspace
            {
                return Err("请在原对话所属的 Agent 中创建分支".into());
            }
            chat.branch = Some(branch);
            Change::Split { source, chat }
        } else if new {
            Change::NewChat { chat }
        } else {
            Change::Chat { chat }
        })?;
        Ok(Value::Null)
    }
    pub(super) fn command_on_server(
        &self,
        peer: &str,
        key: &str,
        req: Open,
        structured: bool,
    ) -> Result<(crate::terminal::Pool, crate::terminal::Transport), String> {
        let d = self.server(peer, key)?;
        let mut c = d
            .session
            .lock()
            .unwrap()
            .as_ref()
            .ok_or("共享连接已断开")?
            .conn
            .clone();
        c.select_program(instance(key)?)?;
        crate::bridge::prepare_channel(&d, &c, true)?;
        if !structured && d.pool.connected(req.chat_id) {
            return Err("对话正在另一台设备上使用".into());
        }
        if let Some(text) = self.station.config().instructions {
            c.profile.instructions = text
        }
        let owner = d.pool.owner();
        let chat = c
            .profile
            .chats
            .iter()
            .find(|h| h.id == req.chat_id && h.instance == c.instance && !h.archived)
            .ok_or("对话不可用")?;
        if chat.linked_workspace {
            return Err("请从已绑定工作区的设备打开".into());
        }
        let viewer = Uuid::parse_str(peer).map_err(|_| "设备标识无效")?;
        let payload = crate::terminal::peer_payload(&c, req, owner, structured, viewer)?;
        if structured {
            return Ok((
                d.pool.clone(),
                crate::terminal::Transport::Remote(c.target.clone(), payload, Some(viewer)),
            ));
        }
        let command = crate::runtime::command(&c.target, &payload);
        let mut cmd = CommandBuilder::new(crate::ssh::channel_program());
        cmd.args(c.target.channel_args(true, command)?);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        Ok((
            d.pool.clone(),
            crate::terminal::Transport::Terminal(cmd, Some(Box::new(c.target.clone()))),
        ))
    }
}
