use super::*;
use std::sync::atomic::AtomicU64;
use tokio::sync::{mpsc, watch};

pub(super) const UPLOAD_FRAME: usize = 32 * 1024;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PathKind {
    Lan,
    Server(Uuid),
    Direct,
    Internet,
}
impl PathKind {
    pub fn label(self) -> &'static str {
        match self {
            Self::Lan => "局域网直连",
            Self::Server(_) => "SSH 中转",
            Self::Direct => "P2P 直连",
            Self::Internet => "跨网直连",
        }
    }
    fn cost(self) -> u64 {
        match self {
            Self::Lan => 4,
            Self::Server(_) => 45,
            Self::Direct => 30,
            Self::Internet => 80,
        }
    }
}
#[derive(Clone)]
pub struct Link {
    pub id: Uuid,
    pub peer: String,
    pub kind: PathKind,
    pub(super) tunnel_flow: bool,
    pub(super) session_flow: bool,
    pub(super) control_cards: bool,
    pub(super) choices: bool,
    pub(super) server_directory: bool,
    pub(super) journal_notice: bool,
    tx: mpsc::Sender<Vec<u8>>,
    stop: watch::Sender<bool>,
    rtt: Arc<AtomicU64>,
    quality: Arc<Mutex<Quality>>,
}
#[derive(Default)]
struct Quality {
    jitter: u64,
    penalty: u64,
    samples: u64,
    wins: u8,
    last_win: u64,
    switched: Option<Instant>,
    probe: Option<(u64, Instant)>,
}
impl Quality {
    fn sample(&mut self, old: u64, ms: u64) {
        self.samples += 1;
        if old > 0 {
            self.jitter = (2 * self.jitter + old.abs_diff(ms)) / 3;
        }
        self.penalty /= 2;
    }
    fn prefer(&mut self, now: Instant, improved: bool) -> bool {
        if !improved {
            self.wins = 0;
            return false;
        }
        if self.last_win != self.samples {
            self.wins = self.wins.saturating_add(1);
            self.last_win = self.samples;
        }
        self.wins >= 3
            && self
                .switched
                .is_none_or(|t| now.duration_since(t) >= Duration::from_secs(60))
    }
}
#[derive(Serialize, Deserialize)]
pub(super) enum Message {
    Info(Introduction),
    JournalChanged(Uuid),
    Reference {
        id: String,
        item: personal::Record,
    },
    Choices(crate::choices::Choices),
    Servers(Vec<station::Program>),
    Prompt {
        modified: u64,
        text: String,
    },
    Ping(u64),
    Pong(u64),
    Tool {
        id: Uuid,
        call: crate::bridge::Call,
    },
    Jump {
        id: Uuid,
        target: String,
    },
    OpenTerminal(Uuid),
    CloseTerminal(Uuid),
    TerminalCredit(Uuid),
    Start {
        #[serde(default)]
        structured: bool,
        channel: Uuid,
        chat: Uuid,
        program: String,
        #[serde(default)]
        workspace: Option<crate::bridge::Workspace>,
        rows: u16,
        cols: u16,
        resume: Option<sessions::Progress>,
        #[serde(default)]
        restore_only: bool,
    },
    Resize {
        channel: Uuid,
        rows: u16,
        cols: u16,
    },
    Ack {
        channel: Uuid,
        rendered: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        active: Option<bool>,
    },
    Transport {
        channel: Uuid,
        attempt: u8,
    },
    RetryTransport(Uuid),
    ControlCard {
        channel: Uuid,
        event: crate::bridge::visual::Notice,
    },
    Detach(Uuid),
    End {
        channel: Uuid,
        code: u32,
        reason: String,
    },
}
impl Link {
    pub fn latency(&self) -> Option<u64> {
        let r = self.rtt.load(Ordering::Relaxed);
        (r > 0).then_some(r)
    }
    pub fn close(&self) {
        self.stop.send_replace(true);
    }
    pub(super) fn finish(&self) {
        // Only an internal queue marker. No empty frames on the wire.
        if self.tx.try_send(Vec::new()).is_err() {
            self.close()
        }
    }
    pub fn live(&self) -> bool {
        !self.tx.is_closed() && !*self.stop.borrow()
    }
    fn cost(&self) -> u64 {
        // A real measurement outranks an unprobed path. Keep public relay as fallback.
        let cost = self
            .latency()
            .unwrap_or(1000 + self.kind.cost())
            .min(60_000);
        let q = self.quality.lock().unwrap();
        let cost = cost
            + q.jitter * 3 / 2
            + q.penalty
            + if matches!(self.kind, PathKind::Server(_)) {
                5
            } else {
                0
            };
        if self.kind == PathKind::Internet {
            cost + 100_000
        } else {
            cost
        }
    }
    pub(super) async fn enqueue(&self, msg: &Message) -> Result<(), String> {
        let body = serde_json::to_vec(msg).map_err(|e| e.to_string())?;
        if body.len() > secure::MAX {
            return Err("消息过长".into());
        }
        self.tx.send(body).await.map_err(|_| "设备已断开".into())
    }
    pub(super) fn send(&self, msg: &Message) -> Result<(), String> {
        let body = serde_json::to_vec(msg).map_err(|e| e.to_string())?;
        if body.len() > secure::MAX {
            return Err("消息过长".into());
        }
        self.tx
            .try_send(body)
            .map_err(|_| "设备连接繁忙或已断开".into())
    }
    pub(super) async fn send_frame(&self, kind: u8, id: Uuid, data: &[u8]) -> Result<(), String> {
        if data.len() > secure::MAX - 17 || !self.live() {
            return Err("设备已断开".into());
        }
        let mut frame = Vec::with_capacity(17 + data.len());
        frame.push(kind);
        frame.extend_from_slice(id.as_bytes());
        frame.extend_from_slice(data);
        self.tx
            .send(frame)
            .await
            .map_err(|_| "设备连接已关闭".into())
    }
    // Reserve all records before sending a block. A partially queued upload
    // can never share its terminal's input stream or be mistaken for keystrokes.
    pub(super) fn upload(
        &self,
        channel: Uuid,
        id: Uuid,
        part: &crate::upload::Part,
    ) -> Result<(), String> {
        let header = serde_json::to_vec(part).map_err(|_| "附件信息无效")?;
        if !self.live() || part.data.len() != part.expected()? || header.len() > 1024 {
            return Err("附件或对话不可用".into());
        }
        let count = part.data.len().div_ceil(UPLOAD_FRAME).max(1);
        let slots = self
            .tx
            .try_reserve_many(count)
            .map_err(|_| "设备连接繁忙或已断开")?;
        for (i, sender) in slots.enumerate() {
            let start = i * UPLOAD_FRAME;
            let chunk = &part.data[start..part.data.len().min(start + UPLOAD_FRAME)];
            let mut buf =
                Vec::with_capacity(34 + if i == 0 { header.len() + 1 } else { 0 } + chunk.len());
            buf.push(6);
            buf.extend_from_slice(channel.as_bytes());
            buf.extend_from_slice(id.as_bytes());
            buf.push(i as u8);
            if i == 0 {
                buf.extend_from_slice(&header);
                buf.push(b'\n');
            }
            buf.extend_from_slice(chunk);
            sender.send(buf);
        }
        Ok(())
    }
    pub(super) fn bytes(&self, channel: Uuid, output: bool, data: &[u8]) -> Result<(), String> {
        self.records(channel, if output { 2 } else { 1 }, None, data)
    }
    pub(super) fn submission(
        &self,
        channel: Uuid,
        receipt: Uuid,
        data: &[u8],
    ) -> Result<(), String> {
        self.records(channel, 7, Some(receipt), data)
    }
    fn records(
        &self,
        channel: Uuid,
        kind: u8,
        receipt: Option<Uuid>,
        data: &[u8],
    ) -> Result<(), String> {
        let chunks = data.chunks(32768);
        if chunks.len() > 64 {
            return Err("单次发送数据过多".into());
        }
        let slots = self
            .tx
            .try_reserve_many(chunks.len())
            .map_err(|_| "设备连接繁忙或已断开")?;
        let count = chunks.len();
        for (seq, (writer, chunk)) in slots.zip(chunks).enumerate() {
            let mut buf = Vec::with_capacity(if receipt.is_some() { 35 } else { 17 } + chunk.len());
            buf.push(kind);
            buf.extend_from_slice(channel.as_bytes());
            if let Some(id) = receipt {
                buf.extend_from_slice(id.as_bytes());
                buf.extend_from_slice(&[seq as u8, count as u8]);
            }
            buf.extend_from_slice(chunk);
            writer.send(buf);
        }
        Ok(())
    }
}

#[tauri::command]
pub async fn network_check(state: tauri::State<'_, Desktop>) -> Result<usize, String> {
    let node = state.node()?;
    let id = Uuid::new_v4().as_u128() as u64 | (1 << 63);
    let links: Vec<_> = node
        .links
        .lock()
        .unwrap()
        .values()
        .filter_map(|paths| paths.iter().find(|p| p.live()).cloned())
        .collect();
    for link in &links {
        link.quality.lock().unwrap().probe = Some((id, Instant::now()));
        let _ = link.send(&Message::Ping(id));
    }
    for _ in 0..20 {
        if links
            .iter()
            .all(|l| l.quality.lock().unwrap().probe.is_none())
        {
            break;
        }
        tokio::time::sleep(Duration::from_millis(75)).await;
    }
    Ok(links
        .iter()
        .filter(|l| l.live() && l.quality.lock().unwrap().probe.is_none())
        .count())
}
impl Node {
    pub fn best(&self, id: &str) -> Option<Link> {
        let mut all = self.links.lock().unwrap();
        let paths = all.get_mut(id)?;
        let winner = paths
            .iter()
            .enumerate()
            .filter(|(_, l)| l.live())
            .min_by_key(|(_, l)| l.cost())
            .map(|(i, _)| i)?;
        // Keep the warm route for small fluctuations. A running PTY stays pinned.
        if winner != 0 {
            let now = Instant::now();
            let improved = better(paths[0].cost(), paths[winner].cost());
            let failed = !paths[0].live();
            if failed || paths[winner].quality.lock().unwrap().prefer(now, improved) {
                paths.swap(0, winner);
                for p in paths.iter() {
                    let mut q = p.quality.lock().unwrap();
                    q.switched = Some(now);
                    q.wins = 0;
                }
            }
        } else {
            for p in paths.iter().skip(1) {
                p.quality.lock().unwrap().wins = 0
            }
        }
        paths.first().filter(|l| l.live()).cloned()
    }
    pub fn connected(&self, id: &str, via: PathKind) -> bool {
        self.links
            .lock()
            .unwrap()
            .get(id)
            .is_some_and(|paths| paths.iter().any(|l| l.live() && l.kind == via))
    }
    pub async fn link<R, W>(
        self: &Arc<Self>,
        reader: R,
        writer: W,
        outgoing: bool,
        kind: PathKind,
        auth: secure::Auth,
        expected: Option<String>,
    ) -> Result<(), String>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        let pending = match &auth {
            secure::Auth::Pair { token, attempt, .. } => Some((*token, *attempt)),
            _ => None,
        };
        if let Some((token, _)) = pending {
            self.begin_check(token)?;
        }
        let res = self
            .open_link(reader, writer, outgoing, kind, auth, expected)
            .await;
        if let (Some((token, attempt)), Err(reason)) = (pending, &res) {
            self.failed(token, attempt, reason)
        }
        res
    }
    async fn open_link<R, W>(
        self: &Arc<Self>,
        reader: R,
        writer: W,
        outgoing: bool,
        kind: PathKind,
        auth: secure::Auth,
        expected: Option<String>,
    ) -> Result<(), String>
    where
        R: AsyncRead + Unpin + Send + 'static,
        W: AsyncWrite + Unpin + Send + 'static,
    {
        use secure::Auth;
        let ticket = self
            .admissions
            .clone()
            .try_acquire_owned()
            .map_err(|_| "设备连接繁忙")?;
        let key = self.prepare_key().await?;
        let mut io = tokio::time::timeout(
            Duration::from_secs(10),
            secure::authenticate(reader, writer, outgoing, key, &auth),
        )
        .await
        .map_err(|_| "设备验证超时")??;
        if matches!(auth, Auth::Known)
            && !self
                .book
                .lock()
                .unwrap()
                .peers
                .values()
                .any(|k| k.pin == io.pin)
        {
            return Err("未配对的设备".into());
        }
        let mut intro = self.intro();
        // The remote name is needed to confirm a new pair; capabilities are only
        // exchanged after the invitation and account checks succeed.
        if matches!(auth, Auth::Pair { .. }) {
            intro.info.targets.clear();
            intro.info.agents.clear();
            intro.info.capabilities.clear()
        }
        let incoming = tokio::time::timeout(Duration::from_secs(8), io.exchange(&intro))
            .await
            .map_err(|_| "设备资料读取超时")??;
        incoming.validate(&self.station.id)?;
        let tunnel_flow = incoming.tunnel_flow;
        let session_flow = incoming.session_flow;
        let control_cards = incoming.control_cards;
        let choices = incoming.choices;
        let server_directory = incoming.server_directory;
        let peer = incoming.info.id.clone();
        if expected.is_some_and(|id| id != peer) {
            return Err("目标设备不匹配".into());
        }
        // The two transports can finish authentication together. Do not
        // start another session or modify saved permissions for a late path.
        if matches!(auth, Auth::Known)
            && matches!(kind, PathKind::Direct | PathKind::Internet)
            && self.best(&peer).is_some()
        {
            return Err("设备已连接".into());
        }
        let mut enrollment = None;
        match &auth {
            Auth::Known => {
                if !self
                    .book
                    .lock()
                    .unwrap()
                    .peers
                    .get(&peer)
                    .is_some_and(|p| p.pin == io.pin)
                {
                    return Err("设备身份不一致".into());
                }
            }
            Auth::Pair { token, attempt, .. } => {
                enrollment = self
                    .enroll(*token, *attempt, &mut io, &incoming.info.name)
                    .await?;
            }
            Auth::Account { device, owner, .. } => {
                if *device != peer || kind != PathKind::Server(*owner) {
                    return Err("账号设备不匹配".into());
                }
            }
        }
        if self.closing.load(Ordering::Acquire) {
            return Err("应用正在退出".into());
        }
        // Consume exactly the attempt we verified. Cancellation, replacement
        // and late replies cannot authorize a different invitation.
        if let Auth::Pair { token, attempt, .. } = &auth {
            let mut pair = self.pair.lock().unwrap();
            if !pair
                .as_ref()
                .is_some_and(|p| p.token == *token && p.active == Some(*attempt))
                || self.station.config().username != enrollment
            {
                return Err("关联已取消或账户已切换".into());
            }
            pair.take();
        }
        self.remember(
            Known {
                direct: false,
                info: incoming.info,
                pin: io.pin,
                wan: incoming.wan,
            },
            matches!(auth, Auth::Pair { .. }),
        )?;
        if let Some(name) = enrollment {
            self.station.update(|s| {
                if s.username.as_ref() != Some(&name) {
                    return Err("账户已切换".into());
                }
                if !s.members.contains(&peer) {
                    s.members.push(peer.clone())
                }
                Ok(())
            })?;
        }
        if let Auth::Account { owner, .. } = &auth {
            if let Ok(desktop) = self
                .application()
                .and_then(|app| crate::servers::owner(&app, *owner))
            {
                if let Some(a) = desktop.session.lock().unwrap().as_ref() {
                    self.station.update(|s| {
                        if s.username.as_ref() == Some(&a.conn.profile.account)
                            && !s.members.contains(&peer)
                        {
                            s.members.push(peer.clone());
                        }
                        Ok(())
                    })?;
                }
            }
        }
        drop(ticket);
        let (tx, rx) = mpsc::channel(128);
        let (stop, done) = watch::channel(false);
        let link = Link {
            id: Uuid::new_v4(),
            peer: peer.clone(),
            kind,
            tunnel_flow,
            session_flow,
            control_cards,
            choices,
            server_directory,
            journal_notice: incoming.journal_notice,
            tx,
            stop,
            rtt: Default::default(),
            quality: Default::default(),
        };
        {
            let book = self.book.lock().unwrap();
            if !book.peers.get(&peer).is_some_and(|p| p.pin == io.pin) {
                return Err("设备已解除关联".into());
            }
            let mut all = self.links.lock().unwrap();
            if matches!(kind, PathKind::Direct | PathKind::Internet)
                && self.station.config().private_network
            {
                return Err("已限制跨网连接".into());
            }
            let entries = all.entry(peer.clone()).or_default();
            if entries.iter().any(|l| l.live() && l.kind == kind) {
                return Err("设备已连接".into());
            }
            entries.push(link.clone());
        }
        self.start_network();
        let _ = link.send(&Message::Info(self.intro()));
        self.sync_references(&link);
        self.send_servers(&link);
        self.send_prompt(&link);
        self.sessions.resume(&link);
        self.changed();
        let node = self.clone();
        tokio::spawn(async move {
            let id = link.id;
            let _ = node.transfer(io, link.clone(), rx, done).await;
            link.close();
            {
                let mut all = node.links.lock().unwrap();
                if let Some(entries) = all.get_mut(&peer) {
                    entries.retain(|p| p.id != id);
                    if entries.is_empty() {
                        all.remove(&peer);
                    }
                }
            }
            node.received.lock().unwrap().remove(&link.id);
            node.tools.lost(link.id);
            node.tunnels.lost(link.id);
            node.sessions.lost(&node, &link);
            node.changed();
            node.wake.notify_one();
            node.internet.updated.notify_one();
        });
        Ok(())
    }
    async fn transfer<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
        self: &Arc<Self>,
        mut io: secure::Secure<R, W>,
        link: Link,
        mut rx: mpsc::Receiver<Vec<u8>>,
        mut stop: watch::Receiver<bool>,
    ) -> Result<(), String> {
        let read = async {
            let start = Instant::now();
            let mut last = Instant::now();
            let mut activity = Instant::now();
            let mut next = Box::pin(tokio::time::sleep(Duration::ZERO));
            let mut awaiting = false;
            let mut sent = 0;
            loop {
                // Never cancel read_exact between the length prefix and ciphertext.
                let incoming = secure::read(&mut io.reader, &io.cipher);
                tokio::pin!(incoming);
                let body = loop {
                    tokio::select! {
                        data = &mut incoming => break data?,
                        _ = &mut next => {
                            let idle=activity.elapsed()>Duration::from_secs(60);
                            let interval=if idle && !matches!(link.kind,PathKind::Internet|PathKind::Direct){45}else{20};
                            next.as_mut().reset(tokio::time::Instant::now()+Duration::from_secs(interval));
                            if awaiting {link.quality.lock().unwrap().penalty=500;}
                            if !awaiting && sent!=0 && activity.elapsed()<Duration::from_secs(10) && start.elapsed().as_micros() as u64 - sent<60_000_000 {continue}
                            awaiting=true;
                            if last.elapsed()>Duration::from_secs(65){return Err("设备连接超时".into())}
                            sent = start.elapsed().as_micros() as u64;
                            link.send(&Message::Ping(sent))?;
                        }
                    }
                };
                last = Instant::now();
                if !link.live() {
                    break;
                }
                if let Some(1..=7) = body.first() {
                    activity = Instant::now();
                    let id = Uuid::from_slice(body.get(1..17).ok_or("消息不完整")?)
                        .map_err(|_| "无效的终端标识")?;
                    match body[0] {
                        3 | 4 => self.tools.reply(&link, id, body[0] == 4, &body[17..])?,
                        5 => self.tunnels.receive(&link, id, &body[17..]),
                        6 => self.receive_part(&link, id, &body[17..])?,
                        7 => self.sessions.submission(&link, id, &body[17..])?,
                        _ => self
                            .sessions
                            .receive(&link, id, body[0] == 2, &body[17..])?,
                    }
                    continue;
                }
                let msg: Message = serde_json::from_slice(&body).map_err(|_| "无效的设备操作")?;
                match msg {
                    Message::Tool { id, call } => self.incoming(&link, id, call)?,
                    Message::Jump { id, target } => self.accept_jump(&link, id, target),
                    Message::OpenTerminal(id) => self.accept_terminal(&link, id),
                    Message::CloseTerminal(id) => self.tunnels.close(&link, id),
                    Message::TerminalCredit(id) => self.tunnels.credit(&link, id),
                    Message::Ping(n) => link.send(&Message::Pong(n))?,
                    Message::Pong(n) if n == sent => {
                        let ms = (start.elapsed().as_micros() as u64)
                            .saturating_sub(n)
                            .div_ceil(1000)
                            .max(1);
                        let old = link.rtt.load(Ordering::Relaxed);
                        awaiting = false;
                        link.quality.lock().unwrap().sample(old, ms);
                        link.rtt.store(
                            if old == 0 { ms } else { (old * 2 + ms) / 3 },
                            Ordering::Relaxed,
                        );
                        let previous = self
                            .links
                            .lock()
                            .unwrap()
                            .get(&link.peer)
                            .and_then(|paths| paths.first())
                            .map(|p| p.id);
                        let best = self.best(&link.peer).map(|p| p.id);
                        if old == 0 || previous != best {
                            self.changed()
                        }
                    }
                    Message::Pong(id) => {
                        let mut q = link.quality.lock().unwrap();
                        if let Some((_, at)) = q.probe.filter(|p| p.0 == id) {
                            let ms = at.elapsed().as_millis().max(1) as u64;
                            let old = link.rtt.swap(ms, Ordering::Relaxed);
                            q.sample(old, ms);
                            q.probe = None;
                        }
                    }
                    Message::JournalChanged(chat) if link.journal_notice => {
                        if let Some(app) = self.app.lock().unwrap().as_ref() {
                            let _ = app.emit("journal-changed", chat);
                        }
                    }
                    Message::Info(intro) => {
                        intro.validate(&self.station.id)?;
                        if intro.info.id != link.peer {
                            return Err("来源身份无效".into());
                        }
                        let mut book = self.book.lock().unwrap();
                        let record = book.peers.get_mut(&link.peer).ok_or("未关联的设备")?;
                        if record.info == intro.info && record.wan == intro.wan {
                            continue;
                        }
                        record.info = intro.info;
                        record.wan = intro.wan;
                        station::save(&self.station.dir.join("paired.json"), &*book)?;
                        drop(book);
                        self.internet.updated.notify_one();
                        self.changed();
                    }
                    Message::Reference { id, item } => self.receive_reference(&link, id, item)?,
                    Message::Servers(items) => self.receive_servers(&link, items)?,
                    Message::Choices(rows) => {
                        if link.choices && self.station.config().members.contains(&link.peer) {
                            self.receive_choices(rows)?;
                        }
                    }
                    Message::Prompt { modified, text } => {
                        let cfg = self.station.config();
                        if cfg.username.is_none() || cfg.members.contains(&link.peer) {
                            self.receive_prompt(modified, text)?
                        }
                    }
                    msg => self.sessions.control(self, &link, msg)?,
                }
            }
            Ok::<(), String>(())
        };
        let write = async {
            while let Some(body) = rx.recv().await {
                if body.is_empty() {
                    break;
                }
                tokio::time::timeout(
                    Duration::from_secs(20),
                    secure::write(&mut io.writer, &io.cipher, &body),
                )
                .await
                .map_err(|_| "设备写入超时")??;
            }
            Ok::<(), String>(())
        };
        tokio::select! {result=read=>result,result=write=>result,_=stop.changed()=>Ok(())}
    }
}
fn better(old: u64, new: u64) -> bool {
    old.saturating_sub(new) >= 15 && new * 4 <= old * 3
}

#[cfg(test)]
mod selection_tests {
    use super::*;
    #[test]
    fn hysteresis_requires_independent_samples() {
        let mut q = Quality::default();
        let t = Instant::now();
        q.sample(15, 95);
        assert!(q.jitter > 0);
        for _ in 0..20 {
            assert!(!q.prefer(t, true))
        }
        q.sample(15, 15);
        assert!(!q.prefer(t, true));
        q.sample(15, 15);
        assert!(q.prefer(t, true));
        q.switched = Some(t);
        assert!(!q.prefer(t, true));
        assert!(q.prefer(t + Duration::from_secs(61), true));
        assert!(!q.prefer(t, false));
    }
    fn lane(kind: PathKind, milliseconds: u64) -> Link {
        let (tx, rx) = mpsc::channel(1);
        drop(rx);
        let (stop, _) = watch::channel(false);
        Link {
            id: Uuid::new_v4(),
            peer: String::new(),
            kind,
            tunnel_flow: true,
            session_flow: true,
            control_cards: true,
            choices: true,
            server_directory: true,
            journal_notice: true,
            tx,
            stop,
            rtt: Arc::new(AtomicU64::new(milliseconds)),
            quality: Default::default(),
        }
    }
    #[test]
    fn measured_latency_stays_stable_and_relay_is_last() {
        let fast = lane(PathKind::Server(Uuid::new_v4()), 15);
        let slow = lane(PathKind::Direct, 90);
        let nearby = lane(PathKind::Lan, 8);
        let pending = lane(PathKind::Lan, 0);
        let fallback = lane(PathKind::Internet, 5);
        assert!(better(slow.cost(), fast.cost()));
        assert!(!better(fast.cost(), nearby.cost()));
        assert!(!better(fast.cost(), pending.cost()));
        assert!(better(fallback.cost(), slow.cost()));
    }
}
