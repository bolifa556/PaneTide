mod bus;
mod launch;
use crate::{
    blocking,
    profile::{Agent, Auth, Connection},
    ssh::{channel_program, quote},
    Desktop,
};
use base64::{engine::general_purpose::STANDARD, Engine};
pub(crate) use launch::{launch_payload, peer_payload, stop_command};
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Deserialize;
use serde_json::json;
use std::{
    collections::HashMap,
    io::{Read, Write},
    sync::{Arc, Condvar, Mutex},
    thread,
};
use tauri::ipc::{Channel, Response};
use uuid::Uuid;

#[derive(Deserialize, Clone, Copy)]
#[serde(rename_all = "camelCase")]
pub struct Open {
    pub chat_id: Uuid,
    pub channel_id: Uuid,
    pub rows: u16,
    pub cols: u16,
    pub takeover: bool,
    pub fresh: bool,
    #[serde(default)]
    pub restore_only: bool,
}
#[derive(Default, Deserialize)]
struct Discovery {
    stamp: Option<String>,
    #[serde(default)]
    retry: bool,
    #[serde(default)]
    projects: crate::server_sync::Projects,
    found: HashMap<Uuid, Found>,
    catalog: Option<serde_json::Value>,
}

#[cfg(test)]
fn discovered(c: &Connection) -> Result<HashMap<Uuid, Found>, String> {
    Ok(discover_changes(c, None, None)?.found)
}

fn discover_changes(
    c: &Connection,
    revision: Option<String>,
    probe: Option<String>,
) -> Result<Discovery, String> {
    // One runtime HOME has one native index. Batch known IDs for all of
    // this account's Codex installations, never enumerate unrelated threads.
    let active = c.codex_ids(c.instance);
    if active.is_empty() {
        return Ok(Discovery::default());
    }
    let catalog = active
        .contains(&c.instance)
        .then_some(c.target.codex.as_str());
    let cmd = crate::runtime::command(&c.target, "sync");
    let read = |payload: serde_json::Value| -> Result<Discovery, String> {
        let out = crate::profile::decode_index(c.target.run(
            &cmd,
            serde_json::to_vec(&payload).map_err(|e| e.to_string())?,
        )?)?;
        serde_json::from_str(out.lines().last().unwrap_or_default())
            .map_err(|_| "会话索引暂不可用".into())
    };
    if let Some(stamp) = probe {
        let mut reply = read(json!({"probe":stamp,"revision":revision,"codex":catalog}))?;
        if !reply.retry {
            reply.found.clear();
            reply.projects.clear();
            return Ok(reply);
        }
    }
    let known: HashMap<_, _> = c
        .profile
        .chats
        .iter()
        .filter(|h| h.agent == Agent::Codex && active.contains(&h.instance))
        .map(|h| (h.id, h.thread))
        .collect();
    let confirmed: HashMap<_, _> = c
        .profile
        .chats
        .iter()
        .filter(|h| known.contains_key(&h.id))
        .filter_map(|h| h.native_source.as_ref().map(|s| (h.id, s)))
        .collect();
    let projects: HashMap<_, _> = c
        .profile
        .projects
        .iter()
        .map(|p| {
            (
                p.id,
                p.native
                    .get(&c.instance)
                    .filter(|_| active.contains(&c.instance))
                    .or_else(|| {
                        p.native
                            .iter()
                            .find(|(id, _)| active.contains(*id))
                            .map(|(_, id)| id)
                    }),
            )
        })
        .collect();
    let mut changes = read(
        json!({"projects":projects,"known":known,"confirmed":confirmed, "revision":revision, "codex":catalog}),
    )?;
    changes.found.retain(|key, found| {
        known
            .get(key)
            .is_some_and(|v| v.is_none_or(|id| id == found.thread))
    });
    changes.projects.retain(|id, _| projects.contains_key(id));
    Ok(changes)
}
#[derive(Debug, Clone, Deserialize)]
pub struct Found {
    #[serde(default)]
    pub source: Option<String>,
    #[serde(default)]
    pub missing: bool,
    #[serde(default)]
    pub archived: bool,
    #[serde(default)]
    pub project: Option<Uuid>,
    #[serde(default)]
    pub membership: bool,
    pub thread: Uuid,
    pub name: String,
}

pub(crate) enum Transport {
    Terminal(CommandBuilder, Option<Box<crate::ssh::Target>>),
    Protocol(std::process::Command),
    Remote(crate::ssh::Target, String, Option<Uuid>),
}
type ProcessIo = (
    Option<Box<dyn MasterPty + Send>>,
    Box<dyn Read + Send>,
    Box<dyn Write + Send>,
    Box<dyn portable_pty::Child + Send + Sync>,
);
type Credits = Arc<(Mutex<(usize, bool)>, Condvar)>;
#[derive(Clone)]
enum Input {
    Pipe(std::sync::mpsc::SyncSender<Vec<u8>>),
    Routed(bus::Channel),
}
impl Input {
    fn try_send(&self, bytes: Vec<u8>) -> Result<(), ()> {
        match self {
            Self::Pipe(tx) => tx.try_send(bytes).map_err(|_| ()),
            Self::Routed(channel) => channel.write(bytes),
        }
    }
}
struct Handle {
    viewer: Option<Uuid>,
    _cli: Option<crate::bridge::local::Lease>,
    tmux: bool,
    scope: Option<Box<crate::ssh::Target>>,
    chat_id: Uuid,
    master: Option<Box<dyn MasterPty + Send>>,
    writer: Input,
    exited: Arc<std::sync::atomic::AtomicBool>,
    killer: Option<Box<dyn ChildKiller + Send + Sync>>,
    ready: Arc<std::sync::atomic::AtomicBool>,
    credits: Credits,
    upload: crate::upload::Slot,
}
impl Drop for Handle {
    fn drop(&mut self) {
        let (lock, signal) = &*self.credits;
        lock.lock().unwrap().1 = true;
        signal.notify_all();
        if !self.exited.load(std::sync::atomic::Ordering::Acquire) {
            if let Input::Routed(ch) = &self.writer {
                ch.close()
            }
            if let Some(k) = &mut self.killer {
                let _ = k.kill();
            }
        }
    }
}
#[derive(Default, Clone)]
pub struct Pool(
    Arc<Mutex<HashMap<Uuid, Handle>>>,
    Arc<Mutex<Option<Uuid>>>,
    bus::Fleet,
);
fn dims(rows: u16, cols: u16) -> PtySize {
    PtySize {
        rows: rows.clamp(4, 400),
        cols: cols.clamp(16, 800),
        pixel_height: 0,
        pixel_width: 0,
    }
}

fn release_owned(target: &crate::ssh::Target, owner: Uuid, ids: Vec<(Uuid, Uuid)>) {
    let command = target.inside(&format!(
        "python3 -I -c {}",
        quote(include_str!("terminal/release.py"))
    ));
    let _ = target.run_bounded(&command, json!([owner, ids]).to_string().into_bytes(), 2);
}

impl Pool {
    pub fn bind(&self, owner: Uuid) {
        *self.1.lock().unwrap() = Some(owner)
    }
    pub fn owner(&self) -> Uuid {
        *self.1.lock().unwrap().get_or_insert_with(Uuid::new_v4)
    }
    pub fn owns_channel(&self, chat: Uuid, channel: Uuid) -> bool {
        self.0.lock().unwrap().get(&channel).is_some_and(|h| {
            h.chat_id == chat
                && h.ready.load(std::sync::atomic::Ordering::Acquire)
                && !h.exited.load(std::sync::atomic::Ordering::Acquire)
        })
    }
    pub fn local_uploads(&self, chat: Uuid, channel: Uuid) -> Option<std::path::PathBuf> {
        let sessions = self.0.lock().unwrap();
        let h = sessions.get(&channel)?;
        if h.chat_id != chat
            || h.master.is_some()
            || h.exited.load(std::sync::atomic::Ordering::Acquire)
        {
            return None;
        }
        Some(h._cli.as_ref()?.dir.join("attachments"))
    }
    pub fn upload_slot(&self, chat: Uuid, channel: Uuid) -> Option<crate::upload::Slot> {
        let sessions = self.0.lock().unwrap();
        let h = sessions.get(&channel)?;
        (h.chat_id == chat
            && h.ready.load(std::sync::atomic::Ordering::Acquire)
            && !h.exited.load(std::sync::atomic::Ordering::Acquire))
        .then(|| h.upload.clone())
    }
    pub fn may_be_active(&self) -> bool {
        self.0.try_lock().map_or(true, |p| !p.is_empty())
    }
    pub fn in_use(&self) -> bool {
        self.0
            .lock()
            .unwrap()
            .values()
            .any(|h| !h.exited.load(std::sync::atomic::Ordering::Acquire))
    }
    pub fn connected(&self, id: Uuid) -> bool {
        self.0.lock().unwrap().values().any(|h| {
            h.chat_id == id
                && h.ready.load(std::sync::atomic::Ordering::Acquire)
                && !h.exited.load(std::sync::atomic::Ordering::Acquire)
        })
    }

    // A watch-only client and a user's own terminal have no scope. Only the
    // exact PaneTide route that last attached to the private tmux may end it.
    pub fn quit(&self) {
        use std::sync::atomic::Ordering;
        use std::time::{Duration, Instant};
        let mut sessions = std::mem::take(&mut *self.0.lock().unwrap());
        let deadline = Instant::now() + Duration::from_millis(480);
        let mut batches = HashMap::new();
        for (&channel, h) in &mut sessions {
            if let Some(target) = h.scope.take() {
                let batch = batches
                    .entry(target.launcher.clone())
                    .or_insert((target, Vec::new()));
                batch.1.push((h.chat_id, channel));
            }
            if h.master.is_none() && matches!(h.writer, Input::Pipe(_)) {
                // Drop stdin first so the adapter can release its own subscriptions.
                h.writer = Input::Pipe(std::sync::mpsc::sync_channel(0).0)
            }
        }
        let (notify, done) = std::sync::mpsc::channel::<()>();
        for (target, ids) in batches.into_values() {
            let owner = self.owner();
            let guard = notify.clone();
            thread::spawn(move || {
                release_owned(&target, owner, ids);
                drop(guard)
            });
        }
        drop(notify);
        self.2.shutdown();
        let _ = done.recv_timeout(deadline.saturating_duration_since(Instant::now()));
        while Instant::now() < deadline
            && sessions.values().any(|h| {
                h.master.is_none()
                    && matches!(h.writer, Input::Pipe(_))
                    && !h.exited.load(Ordering::Acquire)
            })
        {
            thread::sleep(Duration::from_millis(8));
        }
    }

    pub fn recovering(&self) -> bool {
        self.2.recovering()
    }
    #[cfg(any(test, all(debug_assertions, feature = "ui-tests", target_os = "macos")))]
    pub fn close_all(&self) {
        self.2.shutdown();
        let ids: Vec<Uuid> = self.0.lock().unwrap().keys().copied().collect();
        for id in ids {
            self.detach(id)
        }
    }
    // End only the exact remote PTY the departing viewer had opened.
    // An SSH transport reconnect uses detach() without retiring that lease.
    pub(crate) fn release_viewer(&self, id: Uuid) {
        let scope = self
            .0
            .lock()
            .unwrap()
            .get_mut(&id)
            .and_then(|h| h.scope.take().map(|target| (target, h.chat_id)));
        self.detach(id);
        if let Some((target, chat)) = scope {
            let owner = self.owner();
            thread::spawn(move || release_owned(&target, owner, vec![(chat, id)]));
        }
    }
    pub fn detach(&self, id: Uuid) {
        self.detach_channel(id, false)
    }
    fn detach_channel(&self, id: Uuid, drain: bool) {
        let removed = self.0.lock().unwrap().remove(&id);
        if let Some(mut h) = removed {
            if (drain || h._cli.is_some())
                && h.master.is_none()
                && matches!(&h.writer, Input::Pipe(_))
            {
                // EOF releases the local ACP client or app-server subscription.
                h.writer = Input::Pipe(std::sync::mpsc::sync_channel(0).0);
                thread::spawn(move || {
                    for _ in 0..40 {
                        if h.exited.load(std::sync::atomic::Ordering::Acquire) {
                            break;
                        }
                        thread::sleep(std::time::Duration::from_millis(50));
                    }
                    drop(h)
                });
                return;
            }
            // Explicitly detach tmux. docker compose exec can outlive a killed SSH client.
            if h.tmux && h.ready.load(std::sync::atomic::Ordering::Acquire) {
                let _ = h.writer.try_send(vec![2, b'd']);
                thread::spawn(move || {
                    thread::sleep(std::time::Duration::from_millis(900));
                    drop(h)
                });
            }
        }
    }
    pub fn ack(&self, id: Uuid, bytes: usize) {
        self.ack_state(id, bytes, None)
    }
    pub(crate) fn retry_carrier(&self, id: Uuid) {
        if let Some(Handle {
            writer: Input::Routed(channel),
            ..
        }) = self.0.lock().unwrap().get(&id)
        {
            channel.retry()
        }
    }
    pub(crate) fn ack_state(&self, id: Uuid, bytes: usize, active: Option<bool>) {
        if let Some(h) = self.0.lock().unwrap().get(&id) {
            if let Input::Routed(ch) = &h.writer {
                ch.ack(bytes, active);
                return;
            }
            let (lock, signal) = &*h.credits;
            let mut guard = lock.lock().unwrap();
            guard.0 = guard.0.saturating_sub(bytes);
            signal.notify_one();
        }
    }
    pub fn send(&self, id: Uuid, buf: &[u8]) -> Result<(), String> {
        let (writer, guard) = {
            let sessions = self.0.lock().unwrap();
            let h = sessions.get(&id).ok_or("终端已断开")?;
            (
                h.writer.clone(),
                h._cli
                    .as_ref()
                    .filter(|_| {
                        h.master.is_some()
                            || serde_json::from_slice::<serde_json::Value>(buf)
                                .is_ok_and(|msg| msg["op"] == "send" && msg["side"] != true)
                    })
                    .and_then(|l| l.input_guard(h.chat_id)),
            )
        };
        if let Some((node, chat)) = guard {
            if crate::native::busy(&node.station, chat, Some(buf))? {
                return Err("Codex Desktop 正在使用此对话，输入未发送".into());
            }
        }
        writer
            .try_send(buf.to_vec())
            .map_err(|_| "终端输入通道繁忙或已断开".into())
    }
    pub fn resize(&self, id: Uuid, rows: u16, cols: u16) -> Result<(), String> {
        if let Some(h) = self.0.lock().unwrap().get(&id) {
            if let Some(master) = &h.master {
                master.resize(dims(rows, cols)).map_err(|e| e.to_string())?
            }
        }
        Ok(())
    }
    fn spawn(
        &self,
        auth: &Auth,
        bound: bool,
        req: Open,
        emit: impl Fn(Vec<u8>) -> bool + Send + 'static,
        ended: impl Fn(u32) + Send + 'static,
    ) -> Result<(), String> {
        let c = &auth.conn;
        let payload = launch_payload(c, req, self.owner(), bound, false)?;
        let command = crate::runtime::command(&c.target, &payload);
        self.start(&c.target, command, true, req, emit, ended)
    }
    fn start(
        &self,
        target: &crate::ssh::Target,
        command: String,
        tmux: bool,
        req: Open,
        emit: impl Fn(Vec<u8>) -> bool + Send + 'static,
        ended: impl Fn(u32) + Send + 'static,
    ) -> Result<(), String> {
        let mut cmd = CommandBuilder::new(channel_program());
        // Each PTY has an independent channel on the authenticated SSH master.
        cmd.args(target.channel_args(true, command)?);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        self.start_transport(
            Transport::Terminal(cmd, tmux.then(|| Box::new(target.clone()))),
            None,
            tmux,
            req,
            emit,
            ended,
        )
    }
    pub(crate) fn start_transport(
        &self,
        transport: Transport,
        cli: Option<crate::bridge::local::Lease>,
        tmux: bool,
        req: Open,
        mut emit: impl FnMut(Vec<u8>) -> bool + Send + 'static,
        ended: impl Fn(u32) + Send + 'static,
    ) -> Result<(), String> {
        let mut sessions = self.0.lock().unwrap();
        // Distinct authenticated viewers can share the SSH carrier. The host's
        // generation-checked lease still allows a single native writer. PTYs
        // and multiple channels from the same viewer remain exclusive.
        if sessions.contains_key(&req.channel_id)
            || sessions.values().any(|x| x.chat_id == req.chat_id &&
                !matches!((&x.writer,&transport), (Input::Routed(_), Transport::Remote(_,_,peer)) if x.viewer!=*peer))
        {
            return Err("当前会话已经打开".into());
        }
        let mut scope = None;
        let (master, mut reader, mut pipe, mut child): ProcessIo = match transport {
            Transport::Terminal(cmd, remote) => {
                scope = remote;
                let pair = native_pty_system()
                    .openpty(dims(req.rows, req.cols))
                    .map_err(|e| e.to_string())?;
                let reader = pair.master.try_clone_reader().map_err(|e| e.to_string())?;
                let pipe = pair.master.take_writer().map_err(|e| e.to_string())?;
                let child = pair.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
                drop(pair.slave);
                (Some(pair.master), reader, pipe, child)
            }
            Transport::Remote(target, payload, viewer) => {
                let id = req.channel_id;
                let owner = Arc::downgrade(&self.0);
                let ready = Arc::new(std::sync::atomic::AtomicBool::new(false));
                let started = ready.clone();
                let writer = self.2.open(
                    self.owner(),
                    target,
                    id,
                    payload,
                    move |bytes| {
                        started.store(true, std::sync::atomic::Ordering::Release);
                        emit(bytes)
                    },
                    move |code| {
                        if let Some(sessions) = owner.upgrade() {
                            let removed = sessions.lock().unwrap().remove(&id);
                            if let Some(h) = removed {
                                h.exited.store(true, std::sync::atomic::Ordering::Release);
                                drop(h);
                                ended(code);
                            }
                        }
                    },
                )?;
                sessions.insert(
                    id,
                    Handle {
                        viewer,
                        _cli: None,
                        tmux: false,
                        scope: None,
                        chat_id: req.chat_id,
                        master: None,
                        writer: Input::Routed(writer),
                        exited: Default::default(),
                        killer: None,
                        ready,
                        credits: Default::default(),
                        upload: Default::default(),
                    },
                );
                return Ok(());
            }
            Transport::Protocol(mut cmd) => {
                use std::process::Stdio;
                let mut proc = cmd
                    .stdin(Stdio::piped())
                    .stdout(Stdio::piped())
                    .stderr(Stdio::null())
                    .spawn()
                    .map_err(|e| e.to_string())?;
                (
                    None,
                    Box::new(proc.stdout.take().unwrap()),
                    Box::new(proc.stdin.take().unwrap()),
                    Box::new(proc),
                )
            }
        };
        let structured = master.is_none();
        // Neither a slow PTY nor a large paste should block the main thread or a different pane.
        let (writer, inputs) = std::sync::mpsc::sync_channel::<Vec<u8>>(64);
        thread::spawn(move || {
            for chunk in inputs {
                if pipe.write_all(&chunk).is_err() {
                    break;
                }
            }
        });
        let exited = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let credits: Credits = Default::default();
        let id = req.channel_id;
        let ready = Arc::new(std::sync::atomic::AtomicBool::new(false));
        sessions.insert(
            id,
            Handle {
                viewer: None,
                _cli: cli,
                scope,
                tmux,
                ready: ready.clone(),
                chat_id: req.chat_id,
                master,
                writer: Input::Pipe(writer),
                exited: exited.clone(),
                killer: Some(child.clone_killer()),
                credits: credits.clone(),
                upload: Default::default(),
            },
        );
        let owner = Arc::downgrade(&self.0);
        thread::spawn(move || {
            let mut buffer = [0u8; 32 * 1024];
            let (lock, signal) = &*credits;
            while let Ok(count) = reader.read(&mut buffer) {
                if count == 0 {
                    break;
                }
                if structured || buffer[..count].windows(3).any(|s| s == [27, 91, 63]) {
                    ready.store(true, std::sync::atomic::Ordering::Release)
                }
                {
                    let mut limit = lock.lock().unwrap();
                    while !limit.1 && limit.0 >= 256 * 1024 {
                        limit = signal.wait(limit).unwrap()
                    }
                    if limit.1 {
                        break;
                    }
                    limit.0 += count;
                }
                if !emit(buffer[..count].to_vec()) {
                    let _ = child.kill();
                    break;
                }
            }
            // In particular, release the PTY clone on cancelled output before waiting. A child
            // still flushing a macOS tty can otherwise remain blocked after WebKit closes.
            drop(reader);
            exited.store(true, std::sync::atomic::Ordering::Release);
            let code = child.wait().map(|s| s.exit_code()).unwrap_or(255);
            if let Some(sessions) = owner.upgrade() {
                let had = sessions.lock().unwrap().remove(&id).is_some();
                if had {
                    ended(code)
                }
            }
        });
        Ok(())
    }
}

#[tauri::command]
pub async fn attach(
    state: crate::servers::Scope,
    request: Open,
    watch: Option<bool>,
    structured: Option<bool>,
    workspace: Option<crate::bridge::Workspace>,
    data: Channel<Response>,
    exit: Channel<u32>,
) -> Result<(), String> {
    let d = state.inner().clone();
    blocking(move || {
        let active = d.session.lock().map_err(|_| "请重新登录")?;
        if d.quitting.load(std::sync::atomic::Ordering::Acquire) {
            return Err("工作区已关闭".into());
        }
        let emit = move |v: Vec<u8>| data.send(Response::new(v)).is_ok();
        let chat = request.chat_id;
        let structured = structured.unwrap_or(false);
        if structured
            && d.station.is_none()
            && (watch == Some(true) || d.direct.lock().unwrap().is_some())
        {
            return Err("临时终端和旁观模式不支持结构化聊天".into());
        }
        if watch == Some(true) {
            let auth = active.as_ref().ok_or("服务器已断开")?;
            let c = &auth.conn;
            if c.chat(chat).is_err() {
                return Err("会话不属于当前账户".into());
            }
            let payload = STANDARD.encode(json!({"id":chat,"watch":true}).to_string());
            let target = c.target.clone();
            drop(active);
            return d.pool.start(
                &target,
                crate::runtime::command(&target, &payload),
                false,
                request,
                emit,
                move |code| {
                    let _ = exit.send(code);
                },
            );
        }
        let bridge = d.bridge.clone();
        let registry = d.network.clone();
        let owner = d.pool.owner();
        let pool = Arc::downgrade(&d.pool.0);
        let ended = move |code| {
            if !pool.upgrade().is_some_and(|pool| {
                pool.lock().unwrap().values().any(|h| {
                    h.chat_id == chat && h.ready.load(std::sync::atomic::Ordering::Acquire)
                })
            }) {
                bridge.revoke_chat(chat);
                if let Some(node) = registry.get() {
                    node.revoke_chat_tunnels(owner, chat)
                }
            }
            let _ = exit.send(code);
        };
        if let Some(station) = &d.station {
            let node = d.node()?;
            if station.node != node.station.id {
                return node.attach_project(
                    d.pool.owner(),
                    station,
                    request,
                    structured,
                    workspace,
                    emit,
                    ended,
                );
            }
            let mut command = node.station.command(&station.program, false)?;
            if let Some(ws) = &workspace {
                ws.validate()?;
                if ws.kind == "device" && ws.id == node.station.id {
                    command.cwd(&ws.path);
                }
                command.env(
                    "PANETIDE_WORKSPACE",
                    serde_json::to_string(ws).map_err(|e| e.to_string())?,
                );
            }
            let mut cli = crate::bridge::local::expose(&node, &mut command, request.chat_id, None)?;
            if node
                .station
                .info(false)
                .agents
                .iter()
                .any(|a| a.key == station.program && a.kind == "codex")
            {
                cli.monitor = Some(crate::native::watch(chat))
            }
            let (transport, mut capture) = crate::station_index::transport(
                &node.station,
                &node.station.id,
                &station.program,
                request.chat_id,
                command,
                structured,
            )?;
            return d.pool.start_transport(
                transport,
                Some(cli),
                false,
                request,
                move |data| {
                    if capture.as_mut().is_some_and(|c| !c.consume(&data)) {
                        return false;
                    }
                    emit(data)
                },
                ended,
            );
        }
        if let Some((t, _)) = d.direct.lock().unwrap().as_ref() {
            return d
                .pool
                .start(t, crate::direct::command(t), false, request, emit, ended);
        }
        let mut auth = active.as_ref().ok_or("服务器已断开")?.clone();
        drop(active);
        let item = auth.conn.chat(chat)?;
        if structured && !item.agent.structured() {
            return Err("当前 Agent 不支持结构化聊天".into());
        }
        if item.archived {
            return Err("请先恢复已归档的对话".into());
        }
        if item.linked_workspace && workspace.is_none() {
            return Err("无法定位原工作区，请从绑定工作区的设备打开".into());
        }
        auth.conn.select_program(item.instance)?;
        let requires_reverse = workspace.is_some()
            || auth.conn.target.runtime == crate::ssh::RuntimeKind::Managed
            || (auth.conn.agent != Agent::Codex && auth.conn.is_published(auth.conn.instance));
        crate::bridge::prepare_channel(&d, &auth.conn, requires_reverse)?;
        if let Some(text) = d.node()?.station.config().instructions {
            auth.conn.profile.instructions = text;
        }
        if let Some(ws) = &workspace {
            ws.validate()?;
            if !d.bridge.bound(owner) {
                return Err("跨设备工作区需要有效的服务器连接".into());
            }
            if let Some(p) = &ws.project {
                if let Some(h) = auth.conn.profile.chats.iter_mut().find(|h| h.id == chat) {
                    h.project_id = Some(p.id)
                }
                auth.conn.profile.projects.push(crate::profile::Project {
                    native: Default::default(),
                    id: p.id,
                    name: p.name.clone(),
                    path: String::new(),
                    pinned: false,
                })
            }
        }
        let cross = workspace.is_some();
        d.bridge.bind_workspace(chat, workspace);
        if structured {
            let c = &auth.conn;
            let cmd = launch_payload(c, request, owner, cross, true)?;
            return d.pool.start_transport(
                Transport::Remote(c.target.clone(), cmd, None),
                None,
                false,
                request,
                emit,
                ended,
            );
        }
        d.pool.spawn(&auth, cross, request, emit, ended)
    })
    .await
}
#[tauri::command]
pub fn resume_transport(state: crate::servers::Scope, id: Uuid) {
    if state.station.is_some() {
        if let Some(node) = state.network.get() {
            node.retry_carrier(state.pool.owner(), id)
        }
    }
    state.pool.retry_carrier(id)
}

#[tauri::command]
pub fn detach(state: crate::servers::Scope, id: Uuid, drain: Option<bool>) {
    if state.station.is_some() {
        if let Ok(n) = state.node() {
            n.detach(state.pool.owner(), id)
        }
    }
    let chat = state.pool.0.lock().unwrap().get(&id).map(|h| h.chat_id);
    state.pool.detach_channel(id, drain.unwrap_or(false));
    if let Some(chat) = chat.filter(|chat| !state.pool.connected(*chat)) {
        state.bridge.revoke_chat(chat);
        if let Some(node) = state.network.get() {
            node.revoke_chat_tunnels(state.pool.owner(), chat)
        }
    }
}
#[tauri::command]
pub async fn write_terminal(
    state: crate::servers::Scope,
    id: Uuid,
    data: String,
) -> Result<(), String> {
    if data.len() > 1_048_576 {
        return Err("单次粘贴最多 1 MiB".into());
    }
    if state.station.is_some() {
        let node = state.node()?;
        let owner = state.pool.owner();
        if node.needs_receipt(owner, id, data.as_bytes()) {
            return crate::blocking(move || {
                node.input(owner, id, data.as_bytes())
                    .unwrap_or_else(|| Err("会话已关闭，输入未发送".into()))
            })
            .await;
        }
        if let Some(r) = node.input(owner, id, data.as_bytes()) {
            return r;
        }
    }
    state.pool.send(id, data.as_bytes())
}
#[tauri::command]
pub fn ack_terminal(state: crate::servers::Scope, id: Uuid, bytes: usize, active: Option<bool>) {
    if state.station.is_some() {
        if let Ok(n) = state.node() {
            if n.ack_state(state.pool.owner(), id, bytes, active) {
                return;
            }
        }
    }
    state.pool.ack_state(id, bytes, active)
}
#[tauri::command]
pub fn resize_terminal(
    state: crate::servers::Scope,
    id: Uuid,
    rows: u16,
    cols: u16,
) -> Result<(), String> {
    if state.station.is_some() {
        if let Some(r) = state.node()?.resize(state.pool.owner(), id, rows, cols) {
            return r;
        }
    }
    state.pool.resize(id, rows, cols)
}
#[tauri::command]
pub async fn stop_terminal(state: crate::servers::Scope, chat_id: Uuid) -> Result<(), String> {
    let s = state.session.clone();
    let owner = state.pool.owner();
    blocking(move || {
        let c = s.lock().unwrap().as_ref().ok_or("请先登录")?.conn.clone();
        c.target.run(&stop_command(&c, chat_id, owner)?, vec![])?;
        Ok(())
    })
    .await
}
#[cfg(test)]
pub(crate) fn delete_owned_chat(
    auth: &mut Auth,
    id: Uuid,
    owner: Uuid,
    native: bool,
) -> Result<crate::profile::Account, String> {
    remove_owned(auth, id, owner, native, false, None)
}
pub(crate) fn remove_owned(
    auth: &mut Auth,
    id: Uuid,
    owner: Uuid,
    native: bool,
    checking: bool,
    expected: Option<&serde_json::Value>,
) -> Result<crate::profile::Account, String> {
    use crate::profile::Change;
    let visible = auth.update(&Change::Refresh)?;
    // Removing PaneTide metadata does not launch the provider. Keep the
    // registered environment and owner checks even if the CLI is unavailable.
    let mut scoped = auth.conn.clone();
    let row = visible
        .chats
        .iter()
        .find(|row| row.id == id)
        .ok_or("对话已移除或不属于此账号")?;
    if !native {
        scoped.unavailable.retain(|key| *key != row.instance)
    }
    scoped.select_program(scoped.chat(id)?.instance)?;
    let c = &scoped;
    let chat = c.chat(id)?;
    if let Some(transfer) = expected {
        if chat.transfer.as_ref().unwrap_or(&serde_json::Value::Null) != transfer {
            return Err("对话关联已改变，请重新确认".into());
        }
    }
    if native
        && (!c.agent.structured()
            || (c.agent != Agent::Codex && !chat.structured)
            || c.profile.chats.iter().any(|h| {
                h.id != id
                    && (chat.thread.is_some() && h.thread == chat.thread
                        || h.branch
                            .as_ref()
                            .is_some_and(|b| b.source == id && b.turn.is_some()))
            }))
    {
        return Err("无法确认原生记录独属于此对话".into());
    }
    let mut body = json!({"agent":c.agent,"owner":owner,"id":id,"stop":true,"takeover":false,"checkRemoval":checking,"delete":!checking,"native":native,"codex":c.target.codex,"thread":chat.thread});
    if native && c.agent != Agent::Codex {
        if c.agent == Agent::Claude {
            body["adapter"] =
                crate::claude::adapter(Some(&c.target), None, c.is_published(c.instance))?;
        }
        body["structured"] = json!(true);
        body["executable"] = json!(c.target.codex);
        body["cwd"] = json!(chat.cwd);
        if c.is_published(c.instance) {
            body["published"] = json!(true);
            body["workspaceScope"] = launch::workspace_scope(c, chat, chat.linked_workspace);
        }
    }
    let payload = STANDARD.encode(body.to_string());
    let cmd = crate::runtime::command(&c.target, &payload);
    let result = c.target.run(&cmd, vec![])?;
    if checking {
        if result.lines().last() != Some("ready") {
            return Err("未能确认对话是否可删除".into());
        }
        return Ok(auth.conn.profile.clone());
    }
    if result.lines().last() != Some("deleted") {
        return Err("删除未确认，请重新登录后重试".into());
    }
    if !native && auth.conn.unavailable.contains(&row.instance) {
        let mut scoped_auth = auth.clone();
        scoped_auth.conn = scoped;
        let account = scoped_auth.update(&Change::Delete { id, native })?;
        auth.conn.profile = scoped_auth.conn.profile;
        return Ok(account);
    }
    auth.update(&Change::Delete { id, native })
}
// A companion never owns its parent's PTY, profile row or mapping file.
pub(crate) fn remove_companion(
    connection: &Connection,
    chat_id: Uuid,
    child: Uuid,
) -> Result<(), String> {
    let chat = connection.chat(chat_id)?;
    if chat.agent != Agent::Codex || child.is_nil() || chat.thread == Some(child) {
        return Err("侧聊关联无效".into());
    }
    let target = connection.target_for(chat.instance)?;
    let body = json!({"id":chat_id, "codex":target.codex, "thread":chat.thread, "companion":child});
    let cmd = crate::runtime::command(&target, &STANDARD.encode(body.to_string()));
    let reply = target.run(&cmd, vec![])?;
    if reply.lines().last() != Some("companion-deleted") {
        return Err("侧聊尚未删除".into());
    }
    Ok(())
}

#[tauri::command]
pub async fn delete_companion(
    state: crate::servers::Scope,
    chat_id: Uuid,
    child: Uuid,
) -> Result<(), String> {
    blocking(move || {
        let c = state
            .session
            .lock()
            .unwrap()
            .as_ref()
            .map(|a| a.conn.clone())
            .ok_or("服务器未连接")?;
        if c.device.route != state.pool.owner() {
            return Err("连接已变化".into());
        }
        remove_companion(&c, chat_id, child)
    })
    .await
}

#[tauri::command]
pub async fn check_removal(
    state: crate::servers::Scope,
    chat_id: Uuid,
    native: bool,
    transfer: serde_json::Value,
) -> Result<(), String> {
    let session = state.session.clone();
    let owner = state.pool.owner();
    blocking(move || {
        let mut guard = session.lock().unwrap();
        let auth = guard.as_mut().ok_or("请先登录")?;
        if auth.conn.device.route != owner {
            return Err("入口已切换".into());
        }
        remove_owned(auth, chat_id, owner, native, true, Some(&transfer)).map(|_| ())
    })
    .await
}
#[tauri::command]
pub async fn delete_chat(
    state: crate::servers::Scope,
    chat_id: Uuid,
    native: bool,
    transfer: Option<serde_json::Value>,
) -> Result<crate::profile::Account, String> {
    let session = state.session.clone();
    let owner = state.pool.owner();
    blocking(move || {
        let mut guard = session.lock().unwrap();
        let auth = guard.as_mut().ok_or("请先登录")?;
        if auth.conn.device.route != owner {
            return Err("入口已切换".into());
        }
        let account = remove_owned(auth, chat_id, owner, native, false, transfer.as_ref())?;
        Ok(account)
    })
    .await
}
fn native_titles(
    c: &Connection,
    instance: Uuid,
    kind: Agent,
    exe: &str,
) -> Result<HashMap<Uuid, String>, String> {
    let chats: HashMap<_, _> = c
        .profile
        .chats
        .iter()
        .filter(|h| h.instance == instance && h.agent == kind && !h.archived && !h.custom_name)
        .map(|h| (h.id, h))
        .collect();
    if chats.is_empty() {
        return Ok(HashMap::new());
    }
    let folders: HashMap<_, _> = chats.iter().map(|(id, h)| (id, &h.cwd)).collect();
    let target = c.prepared_target(instance)?;
    let body = json!({
        "chats": folders, "kind":kind, "exe":exe
    });
    let reply = target.run_bounded(
        &crate::runtime::command(&target, "native-titles"),
        body.to_string().into_bytes(),
        14,
    )?;
    let mut names: HashMap<Uuid, String> =
        serde_json::from_str(reply.lines().last().unwrap_or_default())
            .map_err(|_| "无法读取 Agent 会话标题")?;
    names.retain(|id, name| chats.get(id).is_some_and(|h| h.name != *name));
    Ok(names)
}

#[tauri::command]
pub async fn sync_threads(
    state: crate::servers::Scope,
    revision: Option<String>,
    manual: Option<bool>,
    known_version: Option<u64>,
) -> Result<serde_json::Value, String> {
    let session = state.session.clone();
    let d = state.inner().clone();
    blocking(move || {
        let (c, probe) = {
            let guard = session.lock().unwrap();
            let auth = guard.as_ref().ok_or("请先登录")?;
            let stamp = auth
                .sync_stamp
                .as_ref()
                .filter(|(v, _)| !manual.unwrap_or(false) && *v == auth.conn.profile.version)
                .map(|(_, s)| s.clone());
            (auth.conn.clone(), stamp)
        };
        let mut probe = probe.unwrap_or_default();
        let primary_stamp = probe.remove(&c.instance);
        let Discovery {
            found,
            projects,
            catalog,
            stamp,
            ..
        } = discover_changes(&c, revision, primary_stamp)?;
        // A host can publish multiple native indices. Read only indices with
        // known PaneTide records and merge them in a single profile revision.
        use crate::server_sync::Index;
        let mut indices = vec![];
        let mut stamps = HashMap::new();
        if let Some(key) = stamp {
            stamps.insert(c.instance, key);
        }
        if !found.is_empty() || !projects.is_empty() {
            indices.push(Index {
                origin: c.instance,
                found,
                projects,
            });
        }
        let mut visited = vec![c.instance];
        for (id, kind, _) in c.programs() {
            if kind != Agent::Codex
                || visited.iter().any(|prev| c.same_environment(*prev, id))
                || !(c.profile.chats.iter().any(|h| h.instance == id)
                    || c.profile
                        .projects
                        .iter()
                        .any(|p| p.native.contains_key(&id)))
            {
                continue;
            }
            visited.push(id);
            let mut other = c.clone();
            match other
                .select_program(id)
                .and_then(|()| discover_changes(&other, None, probe.remove(&id)))
            {
                Ok(d) => {
                    if let Some(stamp) = d.stamp {
                        stamps.insert(id, stamp);
                    }
                    if !d.found.is_empty() || !d.projects.is_empty() {
                        indices.push(Index {
                            origin: id,
                            projects: d.projects,
                            found: d.found,
                        });
                    }
                }
                Err(e) if manual.unwrap_or(false) => return Err(e),
                Err(_) => {}
            }
        }
        let mut titles = Vec::new();
        if manual.unwrap_or(false) {
            for (instance, kind, exe) in c
                .programs()
                .filter(|(_, k, _)| matches!(k, Agent::Claude | Agent::Opencode))
            {
                let names = native_titles(&c, instance, kind, exe)?;
                if !names.is_empty() {
                    titles.push((instance, names));
                }
            }
        }
        let mut guard = session.lock().unwrap();
        let a = guard.as_mut().ok_or("请先登录")?;
        if a.conn.instance != c.instance
            || a.conn.agent != c.agent
            || a.conn.target.codex != c.target.codex
            || a.conn.device.route != c.device.route
            || a.conn.device.last_seen != c.device.last_seen
            || a.conn.profile.account != c.profile.account
            || a.conn.host_home != c.host_home
            || a.conn.target.host != c.target.host
        {
            return Err("入口已切换".into());
        }
        let mut profile = a.update(&if indices.is_empty()
            || a.conn.profile.version != c.profile.version
        {
            crate::profile::Change::Refresh
        } else {
            crate::profile::Change::Link { indices }
        })?;
        for (instance, names) in titles {
            if a.conn.program(instance).is_ok() {
                profile = a.update_for(instance, &crate::profile::Change::Titles { names })?;
            }
        }
        if c.profile.instances != a.conn.profile.instances || c.profile.disabled != profile.disabled
        {
            crate::profile::refresh_anchor(&d, a)?;
        }
        // A concurrent profile edit, including a new pending chat, invalidates the probe.
        a.sync_stamp = (profile.version == c.profile.version).then_some((profile.version, stamps));
        if c.instance != a.conn.instance {
            let updated = a.visible();
            drop(guard);
            return Ok(json!({"connection":updated}));
        }
        if let Some(next) = &catalog {
            a.conn.catalog = Some(next.clone());
        }
        drop(guard);
        if c.agent != Agent::Codex {
            crate::network::account::sync(&d)
        }
        let changed = known_version != Some(profile.version);
        Ok(json!({"profile":changed.then_some(profile),"catalog":catalog}))
    })
    .await
}

fn inspect_detached(c: &Connection, ids: &[Uuid]) -> Result<HashMap<Uuid, String>, String> {
    if ids.is_empty() {
        return Ok(HashMap::new());
    }
    // Partition in one pass. A long chat index must not be rescanned for
    // every requested chat or every possible Agent.
    let wanted: std::collections::HashSet<_> = ids.iter().collect();
    let runtimes: HashMap<_, _> = c
        .programs()
        .filter(|(_, kind, _)| *kind == Agent::Codex)
        .map(|(id, _, _)| (id, c.native_channel(id)))
        .collect();
    let mut groups = [HashMap::new(), HashMap::new()];
    for chat in &c.profile.chats {
        if chat.structured || chat.agent != Agent::Codex || !wanted.contains(&chat.id) {
            continue;
        }
        let Some(native) = runtimes.get(&chat.instance) else {
            continue;
        };
        groups[usize::from(*native)].insert(
            chat.id,
            json!({
                "thread": chat.thread,
                "route": c.device.route,
            }),
        );
    }
    let mut result = HashMap::new();
    for (index, chats) in groups.into_iter().enumerate() {
        if chats.is_empty() {
            continue;
        }
        let target = c.environment(index == 1)?;
        c.prepare_home(&target, index == 1)?;
        let cmd = crate::runtime::command(&target, "observe");
        let out = target.run(&cmd, serde_json::to_vec(&chats).map_err(|e| e.to_string())?)?;
        let records: HashMap<Uuid, String> = serde_json::from_str(out.lines().last().unwrap_or(""))
            .map_err(|_| "终端状态不可用".to_string())?;
        result.extend(records.into_iter().filter(|(id, _)| chats.contains_key(id)));
    }
    Ok(result)
}
#[tauri::command]
pub async fn terminal_status(
    state: crate::servers::Scope,
    ids: Vec<Uuid>,
) -> Result<HashMap<Uuid, String>, String> {
    let desktop = state.inner().clone();
    blocking(move || sweep(&desktop, &ids)).await
}
fn sweep(desktop: &Desktop, ids: &[Uuid]) -> Result<HashMap<Uuid, String>, String> {
    let auth = desktop.session.lock().unwrap().clone().ok_or("请先登录")?;
    let results = inspect_detached(&auth.conn, ids)?;
    for (id, state) in &results {
        if matches!(state.as_str(), "failed" | "other" | "detached") && !desktop.pool.connected(*id)
        {
            desktop.bridge.revoke_chat(*id);
            if let Some(node) = desktop.network.get() {
                node.revoke_chat_tunnels(desktop.pool.owner(), *id)
            }
        }
    }
    Ok(results)
}
fn recover(c: &Connection, owner: Uuid, chat: Uuid) -> Result<String, String> {
    let target = c.target_for(c.chat(chat)?.instance)?;
    let command = target.inside(&format!(
        "python3 -c {} {} {}",
        quote(include_str!("recover.py")),
        chat,
        owner
    ));
    let stdout = target.run(&command, vec![])?;
    serde_json::from_str(stdout.lines().last().unwrap_or_default())
        .map_err(|_| "终端状态不可用".into())
}

#[tauri::command]
pub async fn recover_terminal(state: crate::servers::Scope, id: Uuid) -> Result<String, String> {
    let desktop = state.inner().clone();
    blocking(move || {
        let c = desktop
            .session
            .lock()
            .unwrap()
            .as_ref()
            .ok_or("请先登录")?
            .conn
            .clone();
        let chat = desktop
            .pool
            .0
            .lock()
            .unwrap()
            .get(&id)
            .ok_or("会话已关闭")?
            .chat_id;
        recover(&c, desktop.pool.owner(), chat)
    })
    .await
}

#[cfg(any(test, all(debug_assertions, feature = "ui-tests", target_os = "macos")))]
pub fn check_shared_backend(c: &Connection) -> Result<String, String> {
    assert!(c.profile.account.starts_with("panetideqa-"));
    let command = c.target.inside(&format!(
        "python3 -c {}",
        quote(include_str!("../../tests/shared_backend.py"))
    ));
    let ids: Vec<_> = c.profile.chats.iter().map(|chat| chat.id).collect();
    c.target.run(&command, serde_json::to_vec(&ids).unwrap())
}

#[cfg(any(test, all(debug_assertions, feature = "ui-tests", target_os = "macos")))]
pub fn cleanup_test_sessions(c: &Connection) -> Result<(), String> {
    assert!(c.profile.account.starts_with("panetideqa-"));
    let command = c.target.inside(&format!(
        "python3 -c {}",
        quote(concat!(
            include_str!("history.py"),
            "\n",
            include_str!("../qa/cleanup.py")
        ))
    ));
    let ids: Vec<_> = c.profile.chats.iter().map(|chat| chat.id).collect();
    let data = json!({"ids":ids,"account":c.profile.account,"codex":c.target.codex});
    c.target
        .run(&command, serde_json::to_vec(&data).unwrap())
        .map(|_| ())
}

#[cfg(test)]
mod live {
    use super::*;
    use crate::profile::{
        connect,
        live::{cleanup, request},
        Change,
    };
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    #[test]
    fn delete_drains_one_protocol_without_touching_another() {
        let pool = Pool::default();
        let attach = || {
            let mut cmd = std::process::Command::new("/bin/sh");
            cmd.args(["-c", "cat; printf released"]);
            let (tx, rx) = mpsc::channel();
            let req = Open {
                chat_id: Uuid::new_v4(),
                channel_id: Uuid::new_v4(),
                rows: 24,
                cols: 80,
                takeover: false,
                fresh: false,
                restore_only: false,
            };
            pool.start_transport(
                Transport::Protocol(cmd),
                None,
                false,
                req,
                move |bytes| tx.send(bytes).is_ok(),
                |_| {},
            )
            .unwrap();
            (req, rx)
        };
        let (one, a) = attach();
        let (two, b) = attach();
        pool.detach_channel(one.channel_id, true);
        assert_eq!(a.recv_timeout(Duration::from_secs(3)).unwrap(), b"released");
        assert!(pool.send(one.channel_id, b"late").is_err());
        pool.send(two.channel_id, b"continues").unwrap();
        assert_eq!(
            b.recv_timeout(Duration::from_secs(3)).unwrap(),
            b"continues"
        );
        pool.detach_channel(two.channel_id, true);
        assert_eq!(b.recv_timeout(Duration::from_secs(3)).unwrap(), b"released");
    }

    struct Fixture {
        auth: Auth,
        dir: std::path::PathBuf,
        pool: Pool,
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            self.pool.close_all();
            let c = &self.auth.conn;
            for chat in &c.profile.chats {
                let _ = c.target.run(
                    &stop_command(c, chat.id, self.pool.owner()).unwrap(),
                    vec![],
                );
            }
            if let Err(e) = cleanup_test_sessions(c) {
                eprintln!("Test session cleanup: {e}");
            }
            cleanup(&self.auth);
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }
    fn capture(
        pool: &Pool,
        a: &Auth,
        id: Uuid,
        takeover: bool,
    ) -> (Uuid, mpsc::Receiver<Vec<u8>>, mpsc::Receiver<u32>) {
        let channel = Uuid::new_v4();
        let r = Open {
            channel_id: channel,
            chat_id: id,
            rows: 30,
            cols: 105,
            takeover,
            fresh: false,
            restore_only: false,
        };
        let (tx, rx) = mpsc::channel();
        let (exit, ended) = mpsc::channel();
        let p = pool.clone();
        pool.spawn(
            a,
            false,
            r,
            move |v| {
                p.ack(channel, v.len());
                tx.send(v).is_ok()
            },
            move |n| {
                let _ = exit.send(n);
            },
        )
        .unwrap();
        (channel, rx, ended)
    }
    fn until(rx: &mpsc::Receiver<Vec<u8>>, s: &str, seconds: u64) -> String {
        let start = Instant::now();
        let mut bytes = vec![];
        loop {
            let d = Duration::from_secs(seconds).saturating_sub(start.elapsed());
            if let Ok(buf) = rx.recv_timeout(d) {
                bytes.extend(buf);
                if String::from_utf8_lossy(&bytes).contains(s) {
                    return String::from_utf8_lossy(&bytes).into_owned();
                }
            } else {
                let data = String::from_utf8_lossy(&bytes);
                let clean = data
                    .chars()
                    .rev()
                    .take(500)
                    .collect::<Vec<_>>()
                    .into_iter()
                    .rev()
                    .collect::<String>();
                panic!(
                    "missing {s:?} after {:?}: last bytes {clean:?}",
                    start.elapsed()
                );
            }
        }
    }
    fn wait_for_prompt(f: &Fixture, id: Uuid) -> String {
        // Model routing can take several seconds after the first splash.
        let deadline = Instant::now() + Duration::from_secs(90);
        let t = &f.auth.conn.target;
        let cmd = t.inside(&format!(
            "tmux -L panetide-r{} capture-pane -p -t r{}",
            id.simple(),
            id.simple()
        ));
        while Instant::now() < deadline {
            let capture = match t.run(&cmd, vec![]) {
                Ok(text) => text,
                Err(e) if e.contains("no server running") || e.contains("No such file") => {
                    std::thread::sleep(Duration::from_millis(500));
                    continue;
                }
                Err(e) => panic!("Unable to check terminal startup: {e}"),
            };
            if capture.contains("Pane is dead") {
                panic!(
                    "Codex startup stopped: {}",
                    recover(&f.auth.conn, f.pool.owner(), id).unwrap()
                );
            } else if capture.contains("for agents") || capture.contains("for commands") {
                return cmd;
            }
            std::thread::sleep(Duration::from_secs(1));
        }
        panic!("No native Codex prompt after 90 s");
    }
    #[test]
    #[ignore = "requires a disposable PaneTide-marked test transcript"]
    fn history_resume() {
        let id: Uuid = std::env::var("PANETIDE_TEST_MARKER")
            .unwrap()
            .parse()
            .unwrap();
        let create = std::env::var("PANETIDE_TEST_SUBMIT").as_deref() == Ok("yes");
        let name = format!("panetideqa-{}", Uuid::new_v4().simple());
        let dir = std::env::temp_dir().join(&name);
        let auth = connect(&dir, request(&name, &Uuid::new_v4().to_string(), true)).unwrap();
        let mut f = Fixture {
            auth,
            dir,
            pool: Pool::default(),
        };
        f.auth.conn.profile.chats[0].id = id;
        f.auth.conn.profile.chats[0].created = 0;
        if create {
            let (first, rx, _) = capture(&f.pool, &f.auth, id, false);
            until(&rx, "Codex", 30);
            wait_for_prompt(&f, id);
            f.pool
                .send(
                    first,
                    b"Do not call tools or access any files. Reply only with PANETIDE_OK.",
                )
                .unwrap();
            std::thread::sleep(Duration::from_millis(550));
            f.pool.send(first, b"\r").unwrap();
            std::thread::sleep(Duration::from_secs(15));
        }
        let found = discovered(&f.auth.conn).unwrap();
        assert!(found.contains_key(&id));
        println!("Disposable native QA session {}", found[&id].thread);
        if create {
            f.pool.close_all();
            let t = &f.auth.conn.target;
            t.run(
                &stop_command(&f.auth.conn, id, f.pool.owner()).unwrap(),
                vec![],
            )
            .unwrap();
        }
        println!("Matched the PaneTide thread mapping and indexed title");
        f.auth
            .update(&Change::Link {
                indices: vec![crate::server_sync::Index {
                    origin: f.auth.conn.instance,
                    found,
                    projects: Default::default(),
                }],
            })
            .unwrap();
        let (_, rx, _) = capture(&f.pool, &f.auth, id, false);
        wait_for_prompt(&f, id);
        until(&rx, "PANETIDE_OK", 15);
        println!("Restored saved native chat");
    }
    #[test]
    #[ignore = "delete only a newly generated disposable QA chat"]
    fn delete_disposable_chat() {
        let name = format!("panetideqa-{}", Uuid::new_v4().simple());
        let dir = std::env::temp_dir().join(&name);
        let auth = connect(&dir, request(&name, &Uuid::new_v4().to_string(), true)).unwrap();
        let mut f = Fixture {
            auth,
            dir,
            pool: Pool::default(),
        };
        let chat = f.auth.conn.profile.chats[0].clone();
        let id = chat.id;
        let (_, out, _) = capture(&f.pool, &f.auth, id, false);
        until(&out, "Codex", 40);
        wait_for_prompt(&f, id);
        let found = discovered(&f.auth.conn).unwrap();
        let native = found[&id].thread;
        f.auth
            .update(&Change::Link {
                indices: vec![crate::server_sync::Index {
                    origin: f.auth.conn.instance,
                    found,
                    projects: Default::default(),
                }],
            })
            .unwrap();
        let t = f.auth.conn.target.clone();
        let check=format!("python3 -c {} {} {} {}",quote("import json,sys,pathlib;record=json.loads((pathlib.Path.home()/'.panetide/threads'/sys.argv[1]).read_text());assert record['testOwner']==sys.argv[2] and record['createdHere'] and record['thread']==sys.argv[3]"),id,name,native);
        t.run(&t.inside(&check), vec![]).unwrap();
        assert!(delete_owned_chat(&mut f.auth, Uuid::new_v4(), f.pool.owner(), false).is_err());
        assert!(delete_owned_chat(&mut f.auth, id, Uuid::new_v4(), true).is_err());
        let mut keep = chat.clone();
        keep.id = Uuid::new_v4();
        f.auth
            .update(&Change::NewChat { chat: keep.clone() })
            .unwrap();
        let mut stale = f.auth.clone();
        let result = delete_owned_chat(&mut f.auth, id, f.pool.owner(), true).unwrap();
        assert_eq!(result.chats.len(), 1);
        assert_eq!(result.chats[0].id, keep.id);
        assert!(stale.update(&Change::Chat { chat }).is_err());
        let check = format!(
            "test ! -e ~/.panetide/threads/{id} && ! tmux -L panetide-r{} has-session 2>/dev/null",
            id.simple()
        );
        t.run(&t.inside(&format!("sh -c {}", quote(&check))), vec![])
            .unwrap();
        let result = delete_owned_chat(&mut f.auth, keep.id, f.pool.owner(), false).unwrap();
        assert!(result.chats.is_empty());
        println!("Deleted only verified QA chat, protected other writer and rejected stale update")
    }
    #[test]
    #[ignore = "real tmux and Codex, idle checks only for a new disposable QA conversation"]
    fn move_preserves_native_session() {
        use crate::profile::Project;
        let name = format!("panetideqa-{}", Uuid::new_v4().simple());
        let dir = std::env::temp_dir().join(&name);
        let auth = connect(&dir, request(&name, &Uuid::new_v4().to_string(), true)).unwrap();
        let mut f = Fixture {
            auth,
            dir,
            pool: Pool::default(),
        };
        let id = f.auth.conn.profile.chats[0].id;
        f.pool.bind(f.auth.conn.device.route);
        let (channel, out, _) = capture(&f.pool, &f.auth, id, false);
        until(&out, "Codex", 40);
        wait_for_prompt(&f, id);
        let found = discovered(&f.auth.conn).unwrap();
        let thread = found[&id].thread;
        f.auth
            .update(&Change::Link {
                indices: vec![crate::server_sync::Index {
                    origin: f.auth.conn.instance,
                    found,
                    projects: Default::default(),
                }],
            })
            .unwrap();
        let t = f.auth.conn.target.clone();
        let tm = |cmd: &str| {
            t.run(
                &t.inside(&format!("tmux -L panetide-r{} {cmd}", id.simple())),
                vec![],
            )
            .unwrap()
            .trim()
            .to_owned()
        };
        let initial_path = f.auth.conn.personal_workspace.clone();
        let project = Project {
            native: Default::default(),
            id: Uuid::new_v4(),
            path: t.root.clone(),
            name: "Workspace QA".into(),
            pinned: false,
        };
        f.auth
            .update(&Change::Project {
                project: project.clone(),
            })
            .unwrap();
        let conflict = f.auth.update(&Change::Move {
            id,
            project: Some(project.id),
        });
        assert_eq!(conflict.unwrap_err(), "只能移到同一工作区的项目");
        assert_eq!(f.auth.conn.profile.chats[0].thread, Some(thread));
        assert_eq!(f.auth.conn.profile.chats[0].cwd, initial_path);
        assert_eq!(
            tm("display-message -p '#{pane_current_path}'"),
            initial_path
        );
        let status = inspect_detached(&f.auth.conn, &[id]).unwrap();
        println!("Native foreground status: {status:?}");
        assert_eq!(status[&id], "idle");
        f.pool.send(channel, b"test-draft-without-submit").unwrap();
        std::thread::sleep(Duration::from_millis(400));
        f.pool.detach(channel);
        std::thread::sleep(Duration::from_millis(1200));
        let _ = inspect_detached(&f.auth.conn, &[id]).unwrap();
        assert!(tm("capture-pane -p").contains("test-draft-without-submit"));
        let (channel, out, _) = capture(&f.pool, &f.auth, id, false);
        until(&out, "test-draft-without-submit", 30);
        f.pool.send(channel, b"\x15").unwrap();
        std::thread::sleep(Duration::from_millis(600));
        assert_eq!(inspect_detached(&f.auth.conn, &[id]).unwrap()[&id], "idle");
        assert_eq!(
            tm("display-message -p '#{pane_current_path}'"),
            initial_path
        );
        assert_eq!(tm("show-options -qv @panetide_thread"), thread.to_string());
        println!("Recovered the same Codex thread and draft in the original workspace")
    }
    #[test]
    #[ignore = "exercise the generic tmux transport with cat, without installing an agent"]
    fn generic_pty() {
        let name = format!("panetideqa-{}", Uuid::new_v4().simple());
        let pw = Uuid::new_v4().to_string();
        let dir = std::env::temp_dir().join(&name);
        let mut f = Fixture {
            auth: connect(&dir, request(&name, &pw, true)).unwrap(),
            dir,
            pool: Pool::default(),
        };
        let auth = &mut f.auth;
        auth.conn.agent = Agent::Claude;
        auth.conn.target.codex = "/usr/bin/cat".into();
        assert!(auth.visible().profile.chats.is_empty());
        let mut chat = auth.conn.profile.chats[0].clone();
        assert!(auth.update(&Change::Chat { chat: chat.clone() }).is_err());
        chat.id = Uuid::new_v4();
        let id = chat.id;
        assert!(auth
            .update(&Change::NewChat { chat: chat.clone() })
            .is_err());
        chat.agent = Agent::Claude;
        chat.structured = false;
        let visible = auth.update(&Change::NewChat { chat }).unwrap();
        assert_eq!(visible.chats.len(), 1);
        assert_eq!(visible.chats[0].agent, Agent::Claude);
        auth.conn.profile = visible;
        let (channel, rx, _) = capture(&f.pool, &f.auth, id, false);
        until(&rx, "\x1b", 15);
        f.pool.send(channel, b"PANETIDE_PTY_OK\r").unwrap();
        until(&rx, "PANETIDE_PTY_OK", 10);
        f.pool.detach(channel);
        let (_, rx, _) = capture(&f.pool, &f.auth, id, false);
        until(&rx, "PANETIDE_PTY_OK", 10);
    }
    #[test]
    #[ignore = "explicit real CLI and restart smoke test, no model input"]
    fn native_cli() {
        let name = format!("panetideqa-{}", Uuid::new_v4().simple());
        let pw = Uuid::new_v4().to_string();
        let dir = std::env::temp_dir().join(&name);
        let mut auth = connect(&dir, request(&name, &pw, true)).unwrap();
        auth.update(&Change::Plugins {
            names: vec!["terminal".into()],
        })
        .unwrap();
        let f = Fixture {
            auth,
            dir,
            pool: Pool::default(),
        };
        let id = f.auth.conn.profile.chats[0].id;
        let (one, out, _) = capture(&f.pool, &f.auth, id, false);
        until(&out, "Codex", 30);
        let t = &f.auth.conn.target;
        let cmd = wait_for_prompt(&f, id);
        let send = |bytes: &[u8]| {
            f.pool.send(one, bytes).unwrap();
            std::thread::sleep(Duration::from_millis(500));
        };
        let screen = || t.run(&cmd, vec![]).unwrap();
        assert!(screen().contains("Ask Codex"));
        let inputs = crate::runtime::command(t, "inputs");
        let recall = |owner| {
            let data = json!({"chat": id, "owner": owner});
            let out = t.run(&inputs, data.to_string().into_bytes()).unwrap();
            serde_json::from_str::<serde_json::Value>(out.lines().last().unwrap()).unwrap()
        };
        assert_eq!(recall(f.pool.owner()), json!([]));
        assert_eq!(recall(Uuid::new_v4()), serde_json::Value::Null);
        send(b"\x1b[A");
        assert!(
            screen().contains("Ask Codex"),
            "new thread recalled an earlier prompt"
        );
        let query = t.inside(&format!(
            "tmux -L panetide-r{} display-message -p '#{{pane_in_mode}}:#{{pane_width}}'",
            id.simple()
        ));
        let position = || t.run(&query, vec![]).unwrap().trim().to_owned();
        let before = position();
        let cols = before.strip_prefix("0:").unwrap().parse::<usize>().unwrap();
        let data = json!({"chat": id, "owner": f.pool.owner(), "cols":cols});
        let out = t
            .run(
                &crate::runtime::command(t, "scrollback"),
                data.to_string().into_bytes(),
            )
            .unwrap();
        let _: Vec<String> = serde_json::from_str(out.lines().last().unwrap()).unwrap();
        assert_eq!(position(), before);
        assert!(screen().contains("Ask Codex"));
        assert!(!screen().contains("MCP server"));
        t.run(
            &t.inside("test ! -e ~/.panetide/terminal/history.jsonl"),
            vec![],
        )
        .unwrap();
    }
    #[test]
    #[ignore = "explicit real terminal test, no model input submitted"]
    fn dual_terminal() {
        let name = format!("panetideqa-{}", Uuid::new_v4().simple());
        let pw = Uuid::new_v4().to_string();
        let dir = std::env::temp_dir().join(&name);
        let auth = connect(&dir, request(&name, &pw, true)).unwrap();
        let mut f = Fixture {
            auth,
            dir,
            pool: Pool::default(),
        };
        let mut chat = f.auth.conn.profile.chats[0].clone();
        let a = chat.id;
        let b = Uuid::new_v4();
        chat.id = b;
        f.auth.update(&Change::NewChat { chat }).unwrap();
        let (one, out, _) = capture(&f.pool, &f.auth, a, false);
        let (two, out2, _) = capture(&f.pool, &f.auth, b, false);
        until(&out, "Codex", 35);
        until(&out2, "Codex", 35);
        println!("both native login screens reached");
        wait_for_prompt(&f, a);
        wait_for_prompt(&f, b);
        f.pool.send(one, b"left-draft").unwrap();
        f.pool.send(two, b"right-draft").unwrap();
        assert!(!until(&out, "left-draft", 35).contains("right-draft"));
        assert!(!until(&out2, "right-draft", 35).contains("left-draft"));
        f.pool.resize(two, 40, 110).unwrap();
        println!("isolated drafts received");
        println!("{}", check_shared_backend(&f.auth.conn).unwrap().trim());
        let remote = Pool::default();
        let (_, refused, code) = capture(&remote, &f.auth, a, false);
        until(&refused, "PANETIDE_IN_USE", 15);
        assert_eq!(code.recv_timeout(Duration::from_secs(15)).unwrap(), 72);
        let c = &f.auth.conn;
        let foreign_stop = stop_command(c, a, remote.owner()).unwrap();
        assert!(c
            .target
            .run(&foreign_stop, vec![])
            .unwrap_err()
            .contains("另一台设备"));
        println!("second writer and unauthorized stop denied");
        let (newone, newout, _) = capture(&remote, &f.auth, a, true);
        until(&newout, "left-draft", 15);
        remote.detach(newone);
        f.pool.detach(two);
        std::thread::sleep(Duration::from_secs(2));
        let (_, resumed, _) = capture(&f.pool, &f.auth, b, false);
        until(&resumed, "right-draft", 20);
        println!("explicit takeover and detach/reconnect preserved input");
    }
}
