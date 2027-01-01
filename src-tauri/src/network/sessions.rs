//! The host resolves an opaque program and an owned chat. Existing bounded
//! byte streams carry PTY bytes or framed conversation events. Resume replays
//! only outstanding output, never a submitted command or approval.
use super::*;
use crate::terminal::{Open, Pool};
use stream::{Message, UPLOAD_FRAME};

type Emit = Box<dyn Fn(Vec<u8>) -> bool + Send>;
type Ended = Box<dyn Fn(u32) + Send>;
struct Viewer {
    structured: bool,
    workspace: Option<crate::bridge::Workspace>,
    owner: Uuid,
    link: Link,
    program: String,
    req: Open,
    offset: Progress,
    attempt: u8,
    emit: Emit,
    ended: Ended,
}
/// Counters are absolute within a PTY. A path change may leave output in
/// the renderer, in transit, or still waiting in the OS. Retain only the
/// unacknowledged suffix, bounded by the existing 256 KiB credit window.
#[derive(Clone, Copy, Default, Serialize, Deserialize)]
pub(super) struct Progress {
    received: u64,
    rendered: u64,
}
struct OutputQueue {
    current: Link,
    attempt: u8,
    base: u64,
    bytes: std::collections::VecDeque<u8>,
}
impl OutputQueue {
    fn release(&mut self, position: u64) -> usize {
        let count = position
            .saturating_sub(self.base)
            .min(self.bytes.len() as u64) as usize;
        self.bytes.drain(..count);
        self.base += count as u64;
        if self.bytes.is_empty() && self.bytes.capacity() > 65536 {
            self.bytes.shrink_to(16384)
        }
        count
    }
    fn resume(&mut self, link: &Link, p: Progress, channel: Uuid) -> Result<usize, String> {
        if p.rendered < self.base
            || p.rendered > p.received
            || p.received > self.base + self.bytes.len() as u64
        {
            return Err("终端输出位置不一致，请重新打开".into());
        }
        let start = (p.received - self.base) as usize;
        if start < self.bytes.len() {
            link.bytes(channel, true, &self.bytes.make_contiguous()[start..])?;
        }
        self.current = link.clone();
        if link.session_flow {
            link.send(&Message::Transport {
                channel,
                attempt: self.attempt,
            })?;
        }
        Ok(self.release(p.rendered))
    }
}
// Reassemble one JSON line before checking native ownership or writing it.
// Incomplete data from a previous link is never spliced into another request.
#[derive(Default)]
struct Submission {
    link: Uuid,
    id: Uuid,
    count: u8,
    bytes: Vec<u8>,
}
impl Submission {
    fn push(&mut self, link: Uuid, id: Uuid, data: &[u8]) -> Result<Option<Vec<u8>>, String> {
        let [seq, count, part @ ..] = data else {
            return Err("消息不完整".into());
        };
        let bad = "消息分块无效";
        if *count > 32
            || seq >= count
            || part.is_empty()
            || part.len() > 32768
            || (*seq + 1 < *count && part.len() != 32768)
        {
            return Err(bad.into());
        }
        if *seq == 0 {
            *self = Self {
                link,
                id,
                count: *count,
                bytes: Vec::new(),
            };
        }
        if self.link != link
            || self.id != id
            || self.count != *count
            || self.bytes.len() != *seq as usize * 32768
        {
            return Err(bad.into());
        }
        self.bytes.extend_from_slice(part);
        if *seq + 1 != *count {
            return Ok(None);
        }
        let bytes = std::mem::take(&mut self.bytes);
        let line = bytes.strip_suffix(b"\n").ok_or(bad)?;
        if line.contains(&b'\n')
            || !serde_json::from_slice::<Value>(line).is_ok_and(|v| v["op"].is_string())
        {
            return Err(bad.into());
        }
        Ok(Some(bytes))
    }
}
struct Host {
    submission: Mutex<Submission>,
    incoming: Mutex<Incoming>,
    structured: bool,
    pool: Pool,
    program: String,
    chat: Uuid,
    cli_owner: Option<Uuid>,
    channel: Uuid,
    output: Mutex<OutputQueue>,
}
impl Host {
    fn stop(&self) {
        {
            let link = self.output.lock().unwrap().current.clone();
            let _ = link.send(&Message::End {
                channel: self.channel,
                code: 255,
                reason: "设备已停止共享".into(),
            });
        }
        self.pool.release_viewer(self.channel);
    }
}
#[derive(Default)]
pub struct Sessions {
    viewers: Mutex<HashMap<Uuid, Viewer>>,
    hosts: Mutex<HashMap<(String, Uuid), Arc<Host>>>,
}
impl Node {
    #[cfg(test)]
    pub fn attach_remote(
        self: &Arc<Self>,
        owner: Uuid,
        binding: &station::Binding,
        req: Open,
        emit: impl Fn(Vec<u8>) -> bool + Send + 'static,
        ended: impl Fn(u32) + Send + 'static,
    ) -> Result<(), String> {
        self.attach_project(owner, binding, req, false, None, emit, ended)
    }
    #[allow(clippy::too_many_arguments)]
    pub fn attach_project(
        self: &Arc<Self>,
        owner: Uuid,
        binding: &station::Binding,
        req: Open,
        structured: bool,
        workspace: Option<crate::bridge::Workspace>,
        emit: impl Fn(Vec<u8>) -> bool + Send + 'static,
        ended: impl Fn(u32) + Send + 'static,
    ) -> Result<(), String> {
        let link = self.best(&binding.node).ok_or("目标设备离线")?;
        let mut viewers = self.sessions.viewers.lock().unwrap();
        if viewers.contains_key(&req.channel_id) {
            return Err("终端已经打开".into());
        }
        let msg = Message::Start {
            structured,
            workspace: workspace.clone(),
            channel: req.channel_id,
            chat: req.chat_id,
            program: binding.program.clone(),
            rows: req.rows,
            cols: req.cols,
            resume: None,
            restore_only: req.restore_only,
        };
        link.send(&msg)?;
        viewers.insert(
            req.channel_id,
            Viewer {
                structured,
                workspace,
                owner,
                link,
                offset: Progress::default(),
                attempt: 0,
                req,
                program: binding.program.clone(),
                emit: Box::new(emit),
                ended: Box::new(ended),
            },
        );
        Ok(())
    }
    pub fn needs_receipt(&self, owner: Uuid, id: Uuid, data: &[u8]) -> bool {
        self.sessions
            .viewers
            .lock()
            .unwrap()
            .get(&id)
            .is_some_and(|v| v.owner == owner && v.structured)
            && Self::tracked(data)
    }
    fn tracked(data: &[u8]) -> bool {
        // PTY keystrokes, image reads and shell resizes never consume a request slot.
        serde_json::from_slice::<Value>(data).ok().is_some_and(|m| {
            matches!(
                m["op"].as_str(),
                Some(
                    "send"
                        | "edit"
                        | "side"
                        | "decide"
                        | "fork"
                        | "stop"
                        | "permission"
                        | "configure"
                )
            )
        })
    }
    pub fn input(&self, owner: Uuid, id: Uuid, data: &[u8]) -> Option<Result<(), String>> {
        let sessions = self.sessions.viewers.lock().unwrap();
        let v = sessions.get(&id).filter(|v| v.owner == owner)?;
        if !v.link.live() {
            return Some(Err("正在恢复设备连接，输入未发送".into()));
        }
        if !v.structured {
            return Some(v.link.bytes(id, false, data));
        }
        let link = v.link.clone();
        drop(sessions);
        if data.is_empty() || data.len() > 1_048_576 {
            return Some(Err("消息长度无效".into()));
        }
        if !Self::tracked(data) {
            return Some(link.submission(id, Uuid::nil(), data));
        }
        Some(
            self.exchange(&link, |token| link.submission(id, token, data))
                .map(|_| ()),
        )
    }
    pub(super) fn visual_owner(
        &self,
        link: &Link,
        channel: Uuid,
        chat: Uuid,
    ) -> Option<(Uuid, Option<Uuid>)> {
        if !link.control_cards {
            return None;
        }
        self.sessions
            .viewers
            .lock()
            .unwrap()
            .get(&channel)
            .filter(|v| v.structured && v.link.id == link.id && v.req.chat_id == chat)
            .map(|v| (v.owner, Some(channel)))
            .or_else(|| {
                self.tool_viewer(link.id, channel, chat)
                    .map(|owner| (owner, None))
            })
    }
    pub(crate) fn visual_viewer(
        &self,
        owner: Uuid,
        chat: Uuid,
        source: Option<Uuid>,
    ) -> Option<(String, Uuid)> {
        let map = self.sessions.hosts.lock().unwrap();
        let mut hosts = map.iter().filter(|((peer, _), h)| {
            h.structured
                && h.chat == chat
                && match source {
                    Some(id) => Uuid::parse_str(peer).ok() == Some(id),
                    None => {
                        h.cli_owner == Some(owner)
                            || (h.program.starts_with("ssh:") && h.pool.owner() == owner)
                    }
                }
        });
        let (key, _) = hosts.next()?;
        hosts.next().is_none().then(|| key.clone())
    }
    pub(crate) fn send_visual(
        &self,
        peer: &str,
        channel: Uuid,
        mut event: crate::bridge::visual::Notice,
    ) {
        let map = self.sessions.hosts.lock().unwrap();
        if let Some(h) = map
            .get(&(peer.to_string(), channel))
            .filter(|h| h.structured && h.chat == event.chat_id)
        {
            let out = h.output.lock().unwrap();
            if out.current.control_cards {
                event.route = None;
                let _ = out.current.send(&Message::ControlCard { channel, event });
            }
        }
    }
    pub(crate) fn retry_carrier(&self, owner: Uuid, id: Uuid) {
        let views = self.sessions.viewers.lock().unwrap();
        if let Some(v) = views.get(&id).filter(|v| {
            v.owner == owner && v.structured && v.link.session_flow && v.program.starts_with("ssh:")
        }) {
            let _ = v.link.send(&Message::RetryTransport(id));
        }
    }
    // Only the authenticated viewer owning this particular SSH subscription
    // needs its status. A retry cannot select a different chat or login.
    pub(crate) fn forward_transport(&self, owner: Uuid, channels: &[Uuid], attempt: u8) {
        let hosts = self.sessions.hosts.lock().unwrap();
        for h in hosts.values().filter(|h| {
            h.structured
                && h.program.starts_with("ssh:")
                && h.pool.owner() == owner
                && channels.contains(&h.channel)
        }) {
            let mut out = h.output.lock().unwrap();
            out.attempt = attempt;
            if out.current.session_flow
                && out.current.live()
                && out
                    .current
                    .send(&Message::Transport {
                        channel: h.channel,
                        attempt,
                    })
                    .is_err()
            {
                out.current.close()
            }
        }
    }
    #[cfg(test)]
    pub fn ack(&self, owner: Uuid, id: Uuid, bytes: usize) -> bool {
        self.ack_state(owner, id, bytes, None)
    }
    pub fn ack_state(&self, owner: Uuid, id: Uuid, bytes: usize, active: Option<bool>) -> bool {
        let mut sessions = self.sessions.viewers.lock().unwrap();
        let Some(v) = sessions.get_mut(&id).filter(|v| v.owner == owner) else {
            return false;
        };
        v.offset.rendered = v
            .offset
            .rendered
            .saturating_add(bytes as u64)
            .min(v.offset.received);
        if v.link.live()
            && v.link
                .send(&Message::Ack {
                    channel: id,
                    rendered: v.offset.rendered,
                    active,
                })
                .is_err()
        {
            v.link.close()
        }
        true
    }
    pub fn resize(
        &self,
        owner: Uuid,
        id: Uuid,
        rows: u16,
        cols: u16,
    ) -> Option<Result<(), String>> {
        let mut sessions = self.sessions.viewers.lock().unwrap();
        let v = sessions.get_mut(&id).filter(|v| v.owner == owner)?;
        v.req.rows = rows;
        v.req.cols = cols;
        if !v.link.live() {
            return Some(Ok(()));
        }
        Some(v.link.send(&Message::Resize {
            channel: id,
            rows,
            cols,
        }))
    }
    pub fn detach(&self, owner: Uuid, id: Uuid) {
        let mut sessions = self.sessions.viewers.lock().unwrap();
        if sessions.get(&id).is_some_and(|v| v.owner == owner) {
            if let Some(v) = sessions.remove(&id) {
                let _ = v.link.send(&Message::Detach(id));
            }
        }
    }
}
impl Sessions {
    pub fn serving(&self) -> bool {
        !self.hosts.lock().unwrap().is_empty()
    }
    pub fn serving_program(&self, key: &str) -> bool {
        self.hosts
            .lock()
            .unwrap()
            .values()
            .any(|h| h.program == key)
    }
    pub fn stop_program(&self, key: &str) {
        self.hosts.lock().unwrap().retain(|_, h| {
            if h.program == key {
                h.stop();
                false
            } else {
                true
            }
        });
    }
    #[cfg(test)]
    pub(super) fn transport_attempt(&self, id: Uuid) -> Option<u8> {
        self.viewers.lock().unwrap().get(&id).map(|v| v.attempt)
    }
    pub(super) fn detach_all(&self) -> std::collections::HashSet<Uuid> {
        let viewers = std::mem::take(&mut *self.viewers.lock().unwrap());
        let mut flushing = std::collections::HashSet::new();
        for (channel, v) in viewers {
            if v.link.send(&Message::Detach(channel)).is_ok() {
                flushing.insert(v.link.id);
            }
        }
        flushing
    }
    pub fn stop_all(&self) {
        let hosts = std::mem::take(&mut *self.hosts.lock().unwrap());
        for host in hosts.into_values() {
            host.stop()
        }
    }
    pub fn forget(&self, peer: &str) {
        self.hosts.lock().unwrap().retain(|(p, _), h| {
            if p == peer {
                h.stop();
                false
            } else {
                true
            }
        });
        self.viewers.lock().unwrap().retain(|_, v| {
            if v.link.peer == peer {
                (v.ended)(255);
                false
            } else {
                true
            }
        });
    }
    pub(super) fn resume(&self, link: &Link) {
        for (&channel, v) in self.viewers.lock().unwrap().iter_mut() {
            if v.link.peer != link.peer || v.link.live() {
                continue;
            }
            let msg = Message::Start {
                structured: v.structured,
                workspace: v.workspace.clone(),
                channel,
                chat: v.req.chat_id,
                program: v.program.clone(),
                rows: v.req.rows,
                cols: v.req.cols,
                resume: Some(v.offset),
                restore_only: true,
            };
            if link.send(&msg).is_ok() {
                v.link = link.clone()
            }
        }
    }
    pub fn lost(&self, node: &Arc<Node>, link: &Link) {
        if let Some(other) = node.best(&link.peer) {
            self.resume(&other)
        }
        let id = link.id;
        if !self
            .hosts
            .lock()
            .unwrap()
            .values()
            .any(|host| host.output.lock().unwrap().current.id == id)
            && !self
                .viewers
                .lock()
                .unwrap()
                .values()
                .any(|v| v.link.id == id)
        {
            return;
        }
        let weak = Arc::downgrade(node);
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_secs(90)).await;
            if let Some(node) = weak.upgrade() {
                node.sessions.hosts.lock().unwrap().retain(|_, h| {
                    if h.output.lock().unwrap().current.id == id {
                        h.stop();
                        false
                    } else {
                        true
                    }
                });
                node.sessions.viewers.lock().unwrap().retain(|_, v| {
                    if v.link.id == id {
                        (v.ended)(255);
                        false
                    } else {
                        true
                    }
                });
            }
        });
    }
    fn host(&self, link: &Link, channel: Uuid) -> Option<Arc<Host>> {
        self.hosts
            .lock()
            .unwrap()
            .get(&(link.peer.clone(), channel))
            .filter(|host| host.output.lock().unwrap().current.id == link.id)
            .cloned()
    }
    pub fn receive(&self, link: &Link, id: Uuid, output: bool, data: &[u8]) -> Result<(), String> {
        if output {
            let mut views = self.viewers.lock().unwrap();
            if let Some(v) = views.get_mut(&id).filter(|v| v.link.id == link.id) {
                if (v.emit)(data.to_vec()) {
                    v.offset.received += data.len() as u64;
                } else {
                    views.remove(&id);
                    drop(views);
                    link.send(&Message::Detach(id))?;
                }
            }
        } else if let Some(h) = self.host(link, id) {
            if h.structured {
                return Err("结构化会话需要完整消息".into());
            }
            if let Err(e) = h.pool.send(id, data) {
                if !e.contains("输入未发送") {
                    return Err(e);
                }
                let text = format!("\r\n{e}\r\n");
                let mut out = h.output.lock().unwrap();
                out.bytes.extend(text.as_bytes());
                link.bytes(id, true, text.as_bytes())?;
            }
        }
        Ok(())
    }
    pub(super) fn submission(&self, link: &Link, channel: Uuid, data: &[u8]) -> Result<(), String> {
        let id = Uuid::from_slice(data.get(..16).ok_or("消息缺少回执")?).map_err(|_| "回执无效")?;
        let result = if let Some(h) = self.host(link, channel).filter(|h| h.structured) {
            let Some(bytes) = h
                .submission
                .lock()
                .unwrap()
                .push(link.id, id, &data[16..])?
            else {
                return Ok(());
            };
            h.pool.send(channel, &bytes)
        } else {
            if data.get(16) != Some(&0) {
                return Ok(());
            }
            Err("会话已关闭，输入未发送".to_owned())
        };
        if id.is_nil() {
            return result;
        }
        let path = link.clone();
        tokio::spawn(async move {
            tools::respond(&path, id, result.map(|_| String::new().into())).await;
        });
        Ok(())
    }
    pub fn control(&self, node: &Arc<Node>, link: &Link, msg: Message) -> Result<(), String> {
        match msg {
            Message::Start {
                structured,
                workspace,
                channel,
                chat,
                program,
                rows,
                cols,
                resume,
                restore_only,
            } => {
                let req = Open {
                    channel_id: channel,
                    chat_id: chat,
                    rows,
                    cols,
                    takeover: false,
                    fresh: resume.is_none(),
                    restore_only: restore_only || resume.is_some(),
                };
                if let Err(reason) =
                    self.start(node, link, req, program, resume, workspace, structured)
                {
                    link.send(&Message::End {
                        channel,
                        code: if structured
                            && matches!(
                                reason.as_str(),
                                "对话正在另一台设备上使用" | "该对话已经打开"
                            ) {
                            72
                        } else {
                            255
                        },
                        reason,
                    })?
                }
            }
            Message::Resize {
                channel,
                rows,
                cols,
            } => {
                if let Some(h) = self.host(link, channel) {
                    h.pool.resize(channel, rows, cols)?
                }
            }
            Message::Transport { channel, attempt } => {
                let changed = self
                    .viewers
                    .lock()
                    .unwrap()
                    .get_mut(&channel)
                    .filter(|v| {
                        attempt <= 4
                            && link.session_flow
                            && v.structured
                            && v.link.id == link.id
                            && v.program.starts_with("ssh:")
                    })
                    .is_some_and(|v| std::mem::replace(&mut v.attempt, attempt) != attempt);
                if changed {
                    if let Some(app) = node.app.lock().unwrap().as_ref() {
                        let _ = app.emit_to(
                            "main",
                            "panetide-transport",
                            serde_json::json!({"channels":[channel],"attempt":attempt}),
                        );
                    }
                }
            }
            Message::ControlCard { channel, event } => {
                if link.control_cards && event.valid() {
                    let owner = node.visual_owner(link, channel, event.chat_id);
                    if let (Some((owner, channel)), Ok(app)) = (owner, node.application()) {
                        crate::bridge::visual::received(&app, owner, channel, &link.peer, event)
                    }
                }
            }
            Message::RetryTransport(channel) => {
                if let Some(h) = self
                    .host(link, channel)
                    .filter(|h| link.session_flow && h.structured && h.program.starts_with("ssh:"))
                {
                    h.pool.retry_carrier(channel)
                }
            }
            Message::Ack {
                channel,
                rendered,
                active,
            } => {
                if let Some(h) = self.host(link, channel) {
                    let released = {
                        let mut out = h.output.lock().unwrap();
                        if out.current.id != link.id {
                            return Ok(());
                        }
                        out.release(rendered)
                    };
                    h.pool.ack_state(channel, released, active)
                }
            }
            Message::Detach(channel) => {
                if let Some(host) = self.host(link, channel) {
                    self.hosts
                        .lock()
                        .unwrap()
                        .remove(&(link.peer.clone(), channel));
                    host.stop();
                }
            }
            Message::End {
                channel,
                code,
                reason,
            } => {
                let mut views = self.viewers.lock().unwrap();
                if views.get(&channel).is_some_and(|v| v.link.id == link.id) {
                    if let Some(v) = views.remove(&channel) {
                        if !reason.is_empty() {
                            let safe: String = reason
                                .chars()
                                .filter(|c| !c.is_control())
                                .take(240)
                                .collect();
                            if v.structured {
                                (v.emit)(
                                    format!(
                                        "{}\n",
                                        serde_json::json!({"type":"notice","message":safe})
                                    )
                                    .into_bytes(),
                                );
                            } else {
                                (v.emit)(format!("\r\n{safe}\r\n").into_bytes());
                            }
                        }
                        (v.ended)(code)
                    }
                }
            }
            _ => return Err("不支持的终端消息".into()),
        }
        Ok(())
    }
    #[allow(clippy::too_many_arguments)]
    fn start(
        &self,
        node: &Arc<Node>,
        link: &Link,
        req: Open,
        program: String,
        resume: Option<Progress>,
        workspace: Option<crate::bridge::Workspace>,
        structured: bool,
    ) -> Result<(), String> {
        let channel = req.channel_id;
        let key = (link.peer.clone(), channel);
        let mut hosts = self.hosts.lock().unwrap();
        let shared = program.starts_with("ssh:");
        if (!shared && !node.station.config().share_agents) || !link.live() {
            return Err("此设备未共享 Agent".into());
        }
        if let Some(offset) = resume {
            let host = hosts
                .get(&key)
                .filter(|h| {
                    h.structured == structured && h.chat == req.chat_id && h.program == program
                })
                .ok_or("会话不可恢复，未重放输入")?;
            let count = host.output.lock().unwrap().resume(link, offset, channel)?;
            host.pool.ack(channel, count);
            return host.pool.resize(channel, req.rows, req.cols);
        }
        if hosts.contains_key(&key)
            || hosts.iter().any(|((peer, _), h)| {
                (peer == &link.peer || (!structured || !h.structured) && h.program == program)
                    && h.chat == req.chat_id
            })
        {
            return Err("该对话已经打开".into());
        }
        let (pool, cmd, cli, mut capture) = if shared {
            if workspace.is_some() {
                return Err("请在服务器项目中选择工作区".into());
            }
            let (pool, command) = node.command_on_server(&link.peer, &program, req, structured)?;
            (pool, command, None, None)
        } else {
            let mut cmd = node.station.command(&program, true)?;
            if let Some(ws) = workspace {
                ws.validate()?;
                if ws.kind != "device" || (ws.id != link.peer && ws.id != node.station.id) {
                    return Err("共享 Agent 不可访问第三方工作区".into());
                }
                if ws.id == node.station.id {
                    let p = std::fs::canonicalize(&ws.path).map_err(|e| e.to_string())?;
                    if !p.starts_with(dirs::home_dir().ok_or("用户目录不可用")?) || !p.is_dir()
                    {
                        return Err("工作区不可用".into());
                    }
                    cmd.cwd(p);
                }
                cmd.env(
                    "PANETIDE_WORKSPACE",
                    serde_json::to_string(&ws).map_err(|e| e.to_string())?,
                );
            }
            let mut cli =
                crate::bridge::local::expose(node, &mut cmd, req.chat_id, Some(link.peer.clone()))?;
            if node
                .station
                .info(false)
                .agents
                .iter()
                .any(|a| a.key == program && a.kind == "codex")
            {
                cli.monitor = Some(crate::native::watch(req.chat_id))
            }
            let (transport, capture) = crate::station_index::transport(
                &node.station,
                &link.peer,
                &program,
                req.chat_id,
                cmd,
                structured,
            )?;
            (Pool::default(), transport, Some(cli), capture)
        };
        let host = Arc::new(Host {
            incoming: Default::default(),
            submission: Default::default(),
            channel,
            program,
            chat: req.chat_id,
            cli_owner: cli.as_ref().map(|v| v.owner),
            pool,
            structured,
            output: Mutex::new(OutputQueue {
                current: link.clone(),
                attempt: 0,
                bytes: Default::default(),
                base: 0,
            }),
        });
        let source = Arc::downgrade(&host);
        let end = Arc::downgrade(node);
        let exit_key = key.clone();
        host.pool.start_transport(
            cmd,
            cli,
            shared && !structured,
            req,
            move |data| {
                if capture.as_mut().is_some_and(|c| !c.consume(&data)) {
                    return false;
                }
                let Some(host) = source.upgrade() else {
                    return false;
                };
                let mut out = host.output.lock().unwrap();
                out.bytes.extend(data.iter().copied());
                let path = &out.current;
                if path.live() && path.bytes(channel, true, &data).is_err() {
                    path.close()
                }
                true
            },
            move |code| {
                if let Some(node) = end.upgrade() {
                    if let Some(host) = node.sessions.hosts.lock().unwrap().remove(&exit_key) {
                        {
                            let path = host.output.lock().unwrap().current.clone();
                            let _ = path.send(&Message::End {
                                channel,
                                code,
                                reason: String::new(),
                            });
                        }
                    }
                }
            },
        )?;
        hosts.insert(key, host);
        Ok(())
    }
}

// One block (at most 512 KiB) in flight on a live structured channel.
// Only the host chooses a storage location. Terminal replay never includes bytes of an upload.
#[derive(Default)]
enum Incoming {
    #[default]
    Idle,
    Reading {
        path: Uuid,
        id: Uuid,
        part: crate::upload::Part,
    },
    Writing,
}
impl Incoming {
    fn append(
        &mut self,
        link: Uuid,
        id: Uuid,
        sequence: usize,
        mut data: &[u8],
    ) -> Result<Option<crate::upload::Part>, String> {
        const BAD: &str = "附件传输已中断，请重新发送";
        if id.is_nil() {
            return Err(BAD.into());
        }
        if sequence == 0 {
            if matches!(self, Self::Writing) {
                return Err("当前会话正在上传附件".into());
            }
            let end = data
                .iter()
                .take(1025)
                .position(|x| *x == b'\n')
                .ok_or(BAD)?;
            let part =
                serde_json::from_slice::<crate::upload::Part>(&data[..end]).map_err(|_| BAD)?;
            if data.len() - end - 1 != part.expected()?.min(UPLOAD_FRAME)
                || matches!(self, Self::Reading { id: active, .. } if *active == id)
            {
                return Err(BAD.into());
            }
            *self = Self::Reading {
                path: link,
                id,
                part,
            };
            data = &data[end + 1..];
        }
        let Self::Reading {
            path,
            id: active,
            part,
        } = self
        else {
            return Err(BAD.into());
        };
        let size = part.expected()?;
        if *path != link
            || *active != id
            || sequence * UPLOAD_FRAME != part.data.len()
            || data.len() != (size - part.data.len()).min(UPLOAD_FRAME)
        {
            return Err(BAD.into());
        }
        part.data.extend_from_slice(data);
        if part.data.len() < size {
            return Ok(None);
        }
        let Self::Reading { part, .. } = std::mem::replace(self, Self::Writing) else {
            unreachable!()
        };
        Ok(Some(part))
    }
}
impl Node {
    pub(crate) fn upload_part(
        &self,
        owner: Uuid,
        binding: &station::Binding,
        chat: Uuid,
        channel: Uuid,
        part: crate::upload::Part,
    ) -> Result<String, String> {
        let link = {
            let viewers = self.sessions.viewers.lock().unwrap();
            let viewer = viewers
                .get(&channel)
                .filter(|v| {
                    v.structured
                        && v.owner == owner
                        && v.req.chat_id == chat
                        && v.program == binding.program
                        && v.link.peer == binding.node
                        && v.link.live()
                })
                .ok_or("对话已切换，附件未发送")?;
            viewer.link.clone()
        };
        let reply = self.exchange(&link, |request| link.upload(channel, request, &part))?;
        let current = self.sessions.viewers.lock().unwrap();
        if !current
            .get(&channel)
            .is_some_and(|v| v.link.id == link.id && v.req.chat_id == chat && v.owner == owner)
        {
            return Err("对话已切换，附件未发送".into());
        }
        let path = reply.text;
        if part.offset + part.data.len() == part.length {
            crate::ssh::check_path(&path)?;
            if !crate::platform::absolute(&path)
                || path.rsplit(['/', '\\']).next() != Some(&part.name)
            {
                return Err("目标设备未确认附件".into());
            }
        } else if !path.is_empty() {
            return Err("附件传输状态不一致".into());
        }
        Ok(path)
    }
    pub(super) fn receive_part(
        self: &Arc<Self>,
        link: &Link,
        channel: Uuid,
        data: &[u8],
    ) -> Result<(), String> {
        if data.len() < 17 {
            return Err("附件信息不完整".into());
        }
        let id = Uuid::from_slice(&data[..16]).map_err(|_| "附件编号无效")?;
        let seq = data[16] as usize;
        let path = link.clone();
        let host = self.sessions.host(link, channel).filter(|h| h.structured);
        let Some(host) = host else {
            if seq == 0 {
                tokio::spawn(async move {
                    tools::respond(&path, id, Err("对话已关闭".into())).await;
                });
            }
            return Ok(());
        };
        let result = host
            .incoming
            .lock()
            .unwrap()
            .append(link.id, id, seq, &data[17..]);
        let part = match result {
            Ok(Some(p)) => p,
            Ok(None) => return Ok(()),
            Err(e) => {
                tokio::spawn(async move {
                    tools::respond(&path, id, Err(e)).await;
                });
                return Ok(());
            }
        };
        let node = self.clone();
        tokio::spawn(async move {
            let h = host.clone();
            let remote = path.clone();
            let result = tokio::task::spawn_blocking(move || {
                if !remote.live()
                    || !node
                        .sessions
                        .host(&remote, channel)
                        .is_some_and(|current| Arc::ptr_eq(&h, &current))
                {
                    return Err("附件会话已关闭".to_owned());
                }
                if h.program.starts_with("ssh:") {
                    let server = node.server(&remote.peer, &h.program)?;
                    return crate::runtime::write_attachment(&server, h.chat, channel, part);
                }
                if node.station.config().share_agents {
                    let root = h.pool.local_uploads(h.chat, channel).ok_or("对话已关闭")?;
                    return crate::upload::local_part(
                        &root,
                        part.token,
                        &part.name,
                        part.offset,
                        part.length,
                        &part.data,
                    );
                }
                Err("设备未共享此会话".into())
            })
            .await
            .unwrap_or_else(|_| Err("附件未送达".into()));
            *host.incoming.lock().unwrap() = Incoming::Idle;
            tools::respond(&path, id, result.map(Into::into)).await;
        });
        Ok(())
    }
}

#[test]
fn upload_frames_stay_with_one_request_and_path() {
    let mut incoming = Incoming::Idle;
    let (link, other, request) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let head = |name: &str, length: usize, offset: usize| {
        let mut bytes = serde_json::to_vec(&crate::upload::Part {
            token: Uuid::new_v4(),
            name: name.into(),
            length,
            offset,
            data: vec![],
        })
        .unwrap();
        bytes.push(b'\n');
        bytes
    };
    assert!(incoming.append(link, request, 1, &[9]).is_err());
    for bad in [
        head("../x", 0, 0),
        head("x", 1, 0),
        head("x", 1, 1),
        head("x", crate::upload::MAX + 1, 0),
        vec![2; 1026],
    ] {
        assert!(incoming.append(link, request, 0, &bad).is_err());
    }
    let mut start = head("a.png", UPLOAD_FRAME + 1, 0);
    start.extend(vec![42; UPLOAD_FRAME]);
    assert!(incoming.append(link, Uuid::nil(), 0, &start).is_err());
    assert!(incoming.append(link, request, 0, &start).unwrap().is_none());
    assert!(incoming.append(link, request, 0, &start).is_err());
    assert!(incoming.append(other, request, 1, &[9]).is_err());
    assert!(incoming.append(link, Uuid::new_v4(), 1, &[9]).is_err());
    assert!(incoming.append(link, request, 2, &[9]).is_err());
    assert!(incoming.append(link, request, 1, &[]).is_err());
    let first = incoming.append(link, request, 1, &[7]).unwrap().unwrap();
    assert_eq!(first.data[UPLOAD_FRAME], 7);
    assert!(first.data[..UPLOAD_FRAME].iter().all(|n| *n == 42));
    assert!(incoming.append(link, request, 0, &start).is_err());
    let mut incoming = Incoming::Idle;
    assert!(incoming.append(link, request, 0, &start).unwrap().is_none());
    let fresh = Uuid::new_v4();
    let empty = incoming
        .append(other, fresh, 0, &head("empty.txt", 0, 0))
        .unwrap()
        .unwrap();
    assert_eq!(empty.length, 0);
    assert!(empty.data.is_empty());
    assert!(incoming.append(link, request, 1, &[9]).is_err());
}

#[test]
fn structured_input_requires_complete_line_and_same_link() {
    let mut input = Submission::default();
    let (link, id) = (Uuid::new_v4(), Uuid::new_v4());
    let body = format!("{}\n", json!({"op":"send","text":"测".repeat(24000)}));
    let pieces = body
        .as_bytes()
        .chunks(32768)
        .enumerate()
        .map(|(i, bytes)| [&[i as u8, 3][..], bytes].concat())
        .collect::<Vec<_>>();
    assert!(input.push(link, id, &pieces[0]).unwrap().is_none());
    assert!(input.push(Uuid::new_v4(), id, &pieces[1]).is_err());
    assert!(input.push(link, Uuid::new_v4(), &pieces[1]).is_err());
    assert!(input.push(link, id, &pieces[2]).is_err());
    assert!(input.push(link, id, &pieces[1]).unwrap().is_none());
    assert_eq!(
        input.push(link, id, &pieces[2]).unwrap().unwrap(),
        body.as_bytes()
    );
    assert!(input.push(link, id, &pieces[2]).is_err());
    for bad in [
        "{}",
        "{}\n{}\n",
        "{\"op\":1}\n",
        "{\"op\":\"send\"}\n{\"op\":\"send\"}\n",
    ] {
        assert!(input
            .push(link, id, &[&[0, 1][..], bad.as_bytes()].concat())
            .is_err());
    }
}
