//! Multiplex structured sessions on one ssh -T connection per login/runtime.
//! ACKs are byte offsets, not request IDs. A resumed carrier can only replay
//! unconsumed frames to its original, still-running peer, never to a new agent.
use crate::ssh::Target;
use std::{
    collections::{HashMap, VecDeque},
    io::{self, ErrorKind},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};
use tauri::{Emitter, Manager};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::mpsc::{self, UnboundedReceiver, UnboundedSender},
    time::timeout,
};
use uuid::Uuid;

const BLOCK: usize = 32768;
const HEADER: usize = 29;
const READY: &[u8] = b"PTBUS1\n";
const DEADLINE: Duration = Duration::from_secs(15);
const MAX_INPUT: usize = 8 * 1024 * 1024;
type Sender = UnboundedSender<Event>;
type Completion = Box<dyn FnOnce(u32) + Send>;

#[derive(Clone)]
pub(super) struct Channel {
    tx: Sender,
    id: Uuid,
    queued: Arc<AtomicUsize>,
    recovery: Arc<AtomicBool>,
}
impl Channel {
    pub fn write(&self, bytes: Vec<u8>) -> Result<(), ()> {
        if bytes.is_empty() {
            return Ok(());
        }
        if self.recovery.load(Ordering::Acquire) {
            return Err(());
        }
        let n = bytes.len();
        #[allow(deprecated)]
        self.queued
            .fetch_update(Ordering::Relaxed, Ordering::Relaxed, |used| {
                used.checked_add(n).filter(|v| *v <= MAX_INPUT)
            })
            .map_err(|_| ())?;
        self.tx.send(Event::Write(self.id, bytes)).map_err(|_| ())
    }
    pub fn retry(&self) {
        let _ = self.tx.send(Event::Retry);
    }
    pub fn ack(&self, len: usize, active: Option<bool>) {
        let _ = self.tx.send(Event::Ack(self.id, len, active));
    }
    pub fn close(&self) {
        let _ = self.tx.send(Event::Close(self.id));
    }
}

struct Lane {
    payload: Vec<u8>,
    emit: Box<dyn FnMut(Vec<u8>) -> bool + Send>,
    ended: Completion,
    delivered: u64,
    rendered: u64,
    accepted: u64,
    written: u64,
    buffered: Arc<AtomicUsize>,
    pending: VecDeque<(u64, Vec<u8>)>,
    opened: bool,
    closed: bool,
    active: bool,
    credit: bool,
}
enum Event {
    Open(Uuid, Lane),
    Write(Uuid, Vec<u8>),
    Ack(Uuid, usize, Option<bool>),
    Close(Uuid),
    Retry,
    Quit(std::sync::mpsc::Sender<()>),
}
struct Client {
    tx: Sender,
    recovery: Arc<AtomicBool>,
}
#[derive(Default, Clone)]
pub(super) struct Fleet(Arc<Mutex<HashMap<String, Client>>>);
impl Fleet {
    pub fn recovering(&self) -> bool {
        self.0
            .lock()
            .unwrap()
            .values()
            .any(|c| !c.tx.is_closed() && c.recovery.load(Ordering::Acquire))
    }
    pub fn shutdown(&self) {
        let clients = std::mem::take(&mut *self.0.lock().unwrap());
        let (send, recv) = std::sync::mpsc::channel();
        for c in clients.values() {
            let _ = c.tx.send(Event::Quit(send.clone()));
        }
        drop(send);
        let end = std::time::Instant::now() + Duration::from_millis(450);
        while recv
            .recv_timeout(end.saturating_duration_since(std::time::Instant::now()))
            .is_ok()
        {}
    }
    pub fn open(
        &self,
        owner: Uuid,
        target: Target,
        id: Uuid,
        payload: String,
        emit: impl FnMut(Vec<u8>) -> bool + Send + 'static,
        ended: impl FnOnce(u32) + Send + 'static,
    ) -> Result<Channel, String> {
        if payload.len() > 128 * 1024 {
            return Err("启动参数过长".into());
        }
        let mut clients = self.0.lock().unwrap();
        clients.retain(|_, c| !c.tx.is_closed());
        let client = clients.entry(target.launcher.clone()).or_insert_with(|| {
            let (tx, rx) = mpsc::unbounded_channel();
            let recovery = Arc::new(AtomicBool::new(false));
            let state = Driver::new(owner, target, rx, recovery.clone());
            tauri::async_runtime::spawn(state.run(crate::runtime::chat_channel));
            Client { tx, recovery }
        });
        let queued = Arc::new(AtomicUsize::new(0));
        client
            .tx
            .send(Event::Open(
                id,
                Lane {
                    payload: payload.into_bytes(),
                    emit: Box::new(emit),
                    ended: Box::new(ended),
                    delivered: 0,
                    rendered: 0,
                    written: 0,
                    accepted: 0,
                    buffered: queued.clone(),
                    pending: VecDeque::new(),
                    opened: false,
                    closed: false,
                    active: false,
                    credit: false,
                },
            ))
            .map_err(|_| "会话通道刚刚关闭，请重新连接")?;
        Ok(Channel {
            tx: client.tx.clone(),
            id,
            queued,
            recovery: client.recovery.clone(),
        })
    }
}

fn frame(kind: u8, id: Uuid, seq: u64, payload: &[u8]) -> Vec<u8> {
    let mut bytes = Vec::with_capacity(HEADER + payload.len());
    bytes.push(kind);
    bytes.extend_from_slice(id.as_bytes());
    bytes.extend_from_slice(&seq.to_be_bytes());
    bytes.extend_from_slice(&(payload.len() as u32).to_be_bytes());
    bytes.extend_from_slice(payload);
    bytes
}

struct Driver {
    owner: Uuid,
    target: Target,
    rx: UnboundedReceiver<Event>,
    token: [[u8; 16]; 2],
    recovery: Arc<AtomicBool>,
    lanes: HashMap<Uuid, Lane>,
    round: VecDeque<Uuid>,
    joined: bool,
    quit: Option<std::sync::mpsc::Sender<()>>,
}
impl Driver {
    fn new(
        owner: Uuid,
        target: Target,
        rx: UnboundedReceiver<Event>,
        recovery: Arc<AtomicBool>,
    ) -> Self {
        Self {
            owner,
            target,
            rx,
            token: [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()],
            recovery,
            lanes: HashMap::new(),
            round: VecDeque::new(),
            joined: false,
            quit: None,
        }
    }
    fn event(&mut self, event: Event) {
        match event {
            Event::Open(id, lane) => {
                self.lanes.insert(id, lane);
                self.round.push_back(id)
            }
            Event::Write(id, data) => {
                if let Some(l) = self.lanes.get_mut(&id) {
                    if !l.closed {
                        let mut at = l
                            .pending
                            .back()
                            .map_or(l.accepted, |(pos, bytes)| pos + bytes.len() as u64);
                        for block in data.chunks(BLOCK) {
                            l.pending.push_back((at, block.to_vec()));
                            at += block.len() as u64;
                        }
                    }
                }
            }
            Event::Ack(id, n, active) => {
                if let Some(l) = self.lanes.get_mut(&id) {
                    if let Some(a) = active {
                        l.active = a
                    }
                    l.rendered = l.delivered.min(l.rendered.saturating_add(n as u64));
                    l.credit = true;
                }
            }
            Event::Close(id) => {
                if let Some(l) = self.lanes.get_mut(&id) {
                    l.closed = true;
                    l.opened = false;
                    l.pending.clear()
                }
            }
            Event::Quit(done) => self.quit = Some(done),
            Event::Retry => {}
        }
    }
    // Open/close/credit and short control packets precede bulk input. Respect
    // order inside each lane, round-robin across lanes at 32 KiB boundaries.
    fn next(&mut self) -> Option<Vec<u8>> {
        for bulk in [false, true] {
            for _ in 0..self.round.len() {
                let id = self.round.pop_front()?;
                let Some(l) = self.lanes.get_mut(&id) else {
                    continue;
                };
                self.round.push_back(id);
                if !l.opened {
                    l.opened = true;
                    if l.closed {
                        return Some(frame(b'C', id, 0, &[]));
                    }
                    // Refresh the active flag too. The last credit may have been
                    // in flight when the previous SSH carrier was lost.
                    l.credit = true;
                    return Some(frame(b'O', id, l.rendered, &l.payload));
                }
                if l.closed {
                    continue;
                }
                if l.credit {
                    l.credit = false;
                    return Some(frame(b'A', id, l.rendered, &[u8::from(l.active)]));
                }
                if let Some((pos, bytes)) = l.pending.iter().find(|(at, _)| *at == l.written) {
                    if !bulk && bytes.len() > 4096 {
                        continue;
                    }
                    l.written += bytes.len() as u64;
                    return Some(frame(b'I', id, *pos, bytes));
                }
            }
        }
        None
    }
    fn message(&mut self, kind: u8, id: Uuid, seq: u64, bytes: &[u8]) -> io::Result<()> {
        let Some(l) = self.lanes.get_mut(&id) else {
            return Ok(());
        };
        if kind == b'C' && l.closed {
            self.lanes.remove(&id);
            self.round.retain(|k| *k != id);
            return Ok(());
        }
        if l.closed {
            return Ok(());
        }
        match kind {
            b'D' => {
                if seq > l.delivered {
                    return Err(ErrorKind::InvalidData.into());
                }
                let skip = (l.delivered - seq) as usize;
                if skip < bytes.len() {
                    let body = &bytes[skip..];
                    l.delivered += body.len() as u64;
                    if !(l.emit)(body.to_vec()) {
                        l.closed = true;
                        l.opened = false;
                        (std::mem::replace(&mut l.ended, Box::new(|_| {})))(255)
                    }
                }
            }
            b'K' => {
                if seq > l.written && !l.pending.iter().any(|(s, b)| *s + b.len() as u64 == seq) {
                    return Err(ErrorKind::InvalidData.into());
                }
                if seq > l.accepted {
                    let n = (seq - l.accepted) as usize;
                    if n > l.buffered.load(Ordering::Relaxed) {
                        return Err(ErrorKind::InvalidData.into());
                    }
                    l.buffered.fetch_sub(n, Ordering::Relaxed);
                    l.accepted = seq;
                    l.written = l.written.max(seq);
                    while l
                        .pending
                        .front()
                        .is_some_and(|(start, b)| start + b.len() as u64 <= seq)
                    {
                        l.pending.pop_front();
                    }
                }
            }
            b'E' if seq == l.delivered && bytes.len() == 1 => {
                l.closed = true;
                l.opened = false;
                (std::mem::replace(&mut l.ended, Box::new(|_| {})))(bytes[0] as u32)
            }
            _ => return Err(ErrorKind::InvalidData.into()),
        }
        Ok(())
    }
    fn notify(&self, attempt: u8) {
        if let Some(app) = crate::APP.get() {
            let channels: Vec<_> = self.lanes.keys().copied().collect();
            if let Some(desktop) = app.try_state::<crate::Desktop>() {
                if let Some(node) = desktop.network.get() {
                    node.forward_transport(self.owner, &channels, attempt)
                }
            }
            let _ = app.emit_to(
                "main",
                "panetide-transport",
                serde_json::json!({"channels":channels,"attempt":attempt}),
            );
        }
    }
    fn consume(&mut self, left: &mut Vec<u8>, data: &[u8]) -> io::Result<()> {
        if data.is_empty() {
            return Err(ErrorKind::UnexpectedEof.into());
        }
        left.extend_from_slice(data);
        let mut pos = 0;
        while left.len() - pos >= HEADER {
            let h = &left[pos..pos + HEADER];
            let size = u32::from_be_bytes(h[25..].try_into().unwrap()) as usize;
            if size > BLOCK {
                return Err(ErrorKind::InvalidData.into());
            }
            if left.len() - pos < HEADER + size {
                break;
            }
            let id = Uuid::from_slice(&h[1..17]).unwrap();
            let seq = u64::from_be_bytes(h[17..25].try_into().unwrap());
            self.message(h[0], id, seq, &left[pos + HEADER..pos + HEADER + size])?;
            pos += HEADER + size;
        }
        left.drain(..pos);
        Ok(())
    }
    async fn stream(&mut self, command: Result<std::process::Command, String>) -> io::Result<()> {
        let cmd = command.map_err(io::Error::other)?;
        let mut ssh = Command::from(cmd)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()?;
        let mut out = ssh.stdout.take().unwrap();
        let mut pipe = ssh.stdin.take().unwrap();
        let mut hello = vec![if self.joined { b'R' } else { b'N' }];
        for a in self.token {
            hello.extend_from_slice(&a)
        }
        pipe.write_all(&hello).await?;
        let mut marker = [0; 7];
        timeout(DEADLINE, out.read_exact(&mut marker)).await??;
        if &marker == b"PTGONE\n" {
            return Err(ErrorKind::ConnectionAborted.into());
        }
        if marker != READY {
            return Err(ErrorKind::InvalidData.into());
        }
        self.joined = true;
        self.recovery.store(false, Ordering::Release);
        if !self.lanes.is_empty() {
            self.notify(0)
        }
        for l in self.lanes.values_mut() {
            l.opened = false;
            l.written = l.accepted
        }
        let mut left = Vec::new();
        let mut bytes = vec![0u8; 65536];
        let mut idle = false;
        loop {
            for _ in 0..64 {
                if let Ok(e) = self.rx.try_recv() {
                    self.event(e)
                } else {
                    break;
                }
            }
            if (idle && self.lanes.is_empty()) || self.quit.is_some() || self.rx.is_closed() {
                // Wait for the relay to exit after Q. Closing the SSH master
                // before it has drained this packet can strand remote children.
                let _ = timeout(Duration::from_millis(380), async {
                    pipe.write_all(&frame(b'Q', Uuid::nil(), 0, &[])).await?;
                    pipe.shutdown().await?;
                    while out.read(&mut bytes).await? != 0 {}
                    ssh.wait().await
                })
                .await;
                return Ok(());
            }
            idle = false;
            if let Some(packet) = self.next() {
                // Keep draining output even when a large paste fills the input
                // pipe. Cancelling write_all after a partial write loses framing.
                let write = timeout(DEADLINE, pipe.write_all(&packet));
                tokio::pin!(write);
                loop {
                    tokio::select! {
                        done=&mut write=>{done??;break},
                        n=out.read(&mut bytes)=>self.consume(&mut left,&bytes[..n?])?,
                    }
                }
                continue;
            }
            tokio::select! {
                ev=self.rx.recv()=>if let Some(e)=ev{self.event(e)},
                n=out.read(&mut bytes)=>self.consume(&mut left,&bytes[..n?])?,
                _=tokio::time::sleep(Duration::from_secs(5)), if self.lanes.is_empty()=>{
                    idle=true;
                }
            }
        }
    }
    async fn run(mut self, command: impl Fn(&Target) -> Result<std::process::Command, String>) {
        let mut attempt = 0usize;
        let mut abandoned = None;
        let mut exit_code = 255;
        'outer: loop {
            if self.quit.is_some() || self.rx.is_closed() {
                break;
            }
            let began = std::time::Instant::now();
            let result = self.stream(command(&self.target)).await;
            if result.is_ok() && self.quit.is_none() && self.lanes.is_empty() {
                // Keep the mailbox while idle. A new conversation can arrive
                // during the last relay's shutdown without losing an Open.
                self.joined = false;
                self.token = [*Uuid::new_v4().as_bytes(), *Uuid::new_v4().as_bytes()];
                attempt = 0;
                abandoned = None;
                while let Some(e) = self.rx.recv().await {
                    self.event(e);
                    if self.quit.is_some() {
                        break 'outer;
                    }
                    if !self.lanes.is_empty() {
                        continue 'outer;
                    }
                }
                break;
            }
            if result.is_ok() {
                break;
            }
            if result.is_err_and(|e| e.kind() == ErrorKind::ConnectionAborted) {
                exit_code = 87;
                break;
            }
            if self.quit.is_some() || self.rx.is_closed() {
                break;
            }
            if began.elapsed() > Duration::from_secs(30) {
                attempt = 0;
                abandoned = None
            }
            // A failed initial greeting cannot have opened any lanes. Never
            // start a different broker once input has reached this peer.
            if !self.joined {
                self.token[0] = *Uuid::new_v4().as_bytes();
                if attempt >= 3 {
                    break;
                }
            }
            while let Ok(e) = self.rx.try_recv() {
                self.event(e)
            }
            if self.lanes.is_empty() {
                break;
            }
            self.recovery.store(true, Ordering::Release);
            self.notify(attempt as u8 + 1);
            let grace = if self.lanes.values().any(|l| l.active && !l.closed) {
                3605
            } else {
                605
            };
            let limit = *abandoned
                .get_or_insert_with(|| tokio::time::Instant::now() + Duration::from_secs(grace));
            let paused = attempt == 3;
            let wait = if paused {
                limit
            } else {
                tokio::time::Instant::now() + Duration::from_secs([1, 3, 8][attempt])
            };
            loop {
                tokio::select! {
                    _=tokio::time::sleep_until(wait)=>if paused{break 'outer}else{break},
                    ev=self.rx.recv()=>match ev{
                        Some(Event::Quit(_))|None=>return,
                        Some(Event::Retry)=>break,
                        Some(Event::Open(id,lane))=>{
                            self.event(Event::Open(id,lane));
                            self.notify(attempt as u8+1);
                            if paused {break}
                        }
                        Some(e)=>{
                            self.event(e);
                            if self.lanes.values().all(|l|l.closed){break}
                        }
                    }
                }
            }
            if paused {
                attempt = 0;
                self.notify(1)
            }
            attempt += 1;
            #[cfg(unix)]
            if self.target.control.as_ref().is_some_and(|c| !c.usable()) {
                let owner = self.owner;
                let launcher = self.target.launcher.clone();
                if let Ok(Ok(control)) =
                    tokio::task::spawn_blocking(move || repair(owner, &launcher)).await
                {
                    self.target.control = Some(control)
                }
            }
        }
        self.rx.close();
        while let Ok(e) = self.rx.try_recv() {
            self.event(e)
        }
        self.recovery.store(false, Ordering::Release);
        self.notify(0);
        for (_, l) in self.lanes.drain() {
            if !l.closed {
                (l.ended)(exit_code)
            }
        }
    }
}

#[cfg(unix)]
fn repair(owner: Uuid, launcher: &str) -> Result<Arc<crate::multiplex::Control>, String> {
    let app = crate::APP.get().ok_or("应用已退出")?;
    let desktop = crate::servers::owner(app, owner)?;
    let _single = desktop.setup.lock().unwrap();
    let mut snapshot = desktop.session.lock().unwrap().clone().ok_or("已退出")?;
    if snapshot.conn.device.route != owner {
        return Err("设备连接已变化".into());
    }
    if !snapshot
        .storage
        .control
        .as_ref()
        .is_some_and(|m| m.usable())
    {
        snapshot.storage.control = None;
        crate::ssh_prompt::scoped(true, None, || desktop.login_path(&mut snapshot.storage))?;
        snapshot.conn.target.control = snapshot.storage.control.clone();
        // Verify the same account and route before rebinding any running process.
        snapshot.update(&crate::profile::Change::Refresh)?;
        let mut live = desktop.session.lock().unwrap();
        let auth = live
            .as_mut()
            .filter(|a| a.conn.device.route == owner && !desktop.quitting.load(Ordering::Acquire))
            .ok_or("已退出")?;
        auth.conn.target.control = snapshot.storage.control.clone();
        auth.storage.control = snapshot.storage.control.clone();
        if let Ok(node) = desktop.node() {
            node.register_jump(&auth.conn);
            node.register_server(&auth.conn);
        }
    }
    let mut c = snapshot.conn;
    c.target.launcher = launcher.into();
    crate::bridge::prepare_channel(&desktop, &c, false)?;
    snapshot.storage.control.ok_or("SSH 尚未连接".into())
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::fs;

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn two_lanes_survive_a_replaced_stdio_carrier() {
        use std::os::unix::fs::DirBuilderExt;
        let dir = std::env::temp_dir().join(format!("pt-stdio-{}", Uuid::new_v4().simple()));
        let runtime = dir.join(".panetide/runtime");
        for part in [&dir, &dir.join(".panetide"), &runtime] {
            fs::DirBuilder::new().mode(0o700).create(part).unwrap();
        }
        let owner = Uuid::new_v4();
        let (tx, rx) = mpsc::unbounded_channel();
        let recovery = Arc::new(AtomicBool::new(false));
        let peer = Driver::new(owner, Target::default(), rx, recovery.clone());
        let fleet = Fleet::default();
        fleet
            .0
            .lock()
            .unwrap()
            .insert(String::new(), Client { tx, recovery });
        let home = dir.clone();
        let worker = tokio::spawn(peer.run(move |_| {
            let mut cmd = std::process::Command::new("python3");
            cmd.env("HOME", &home).current_dir(&home).args([
                "-u",
                "-c",
                concat!(
                    include_str!("../chat_bus.py"),
                    r#"
with open("carriers","a") as f:print(os.getpid(),file=f)
main("1"*64, """import sys,os
for i,line in enumerate(sys.stdin.buffer):
    sys.stdout.buffer.write(('%d-%d:'%(os.getpid(),i)).encode()+line)
    sys.stdout.buffer.flush()
""")"#
                ),
            ]);
            Ok(cmd)
        }));
        let open = || {
            let (send, receive) = mpsc::unbounded_channel();
            let channel = fleet
                .open(
                    owner,
                    Target::default(),
                    Uuid::new_v4(),
                    STANDARD.encode(
                        serde_json::json!({"id":Uuid::new_v4(),"structured":true}).to_string(),
                    ),
                    move |bytes| send.send(bytes).is_ok(),
                    |_| {},
                )
                .unwrap();
            (channel, receive)
        };
        let (a, mut left) = open();
        let (b, mut right) = open();
        async fn roundtrip(
            lane: &Channel,
            out: &mut UnboundedReceiver<Vec<u8>>,
            input: &str,
        ) -> String {
            lane.write(format!("{input}\n").into_bytes()).unwrap();
            let mut bytes = vec![];
            while bytes.last() != Some(&b'\n') {
                let part = timeout(Duration::from_secs(7), out.recv())
                    .await
                    .unwrap()
                    .unwrap();
                lane.ack(part.len(), None);
                bytes.extend_from_slice(&part);
            }
            String::from_utf8(bytes).unwrap()
        }
        let first = roundtrip(&a, &mut left, "left").await;
        let second = roundtrip(&b, &mut right, "right").await;
        assert!(first.ends_with("-0:left\n"));
        assert!(second.ends_with("-0:right\n"));
        let pid = second.split('-').next().unwrap();
        assert_ne!(first.split('-').next().unwrap(), pid);
        let path = dir.join("carriers");
        let ssh = fs::read_to_string(&path).unwrap();
        assert_eq!(ssh.lines().count(), 1);
        let relay = ssh.trim().parse::<i32>().unwrap();
        assert!(relay > 1);
        unsafe { assert_eq!(libc::kill(relay, libc::SIGKILL), 0) }
        timeout(Duration::from_secs(6), async {
            while !fleet.recovering() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert!(b.write(b"no replay\n".to_vec()).is_err());
            while fleet.recovering() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        a.close();
        assert_eq!(
            roundtrip(&b, &mut right, "still here").await,
            format!("{pid}-1:still here\n")
        );
        assert_eq!(fs::read_to_string(&path).unwrap().lines().count(), 2);
        tokio::task::spawn_blocking(move || fleet.shutdown())
            .await
            .unwrap();
        timeout(Duration::from_secs(2), worker)
            .await
            .unwrap()
            .unwrap();
        timeout(Duration::from_secs(4), async {
            while runtime.read_dir().unwrap().next().is_some() {
                tokio::time::sleep(Duration::from_millis(15)).await;
            }
        })
        .await
        .unwrap();
        fs::remove_dir_all(dir).unwrap();
    }
}
