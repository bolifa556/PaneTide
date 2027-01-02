//! Application-level links. No virtual interface, system routing changes,
//! plaintext terminal sockets or inbound SSH listener are required.
pub mod account;
pub mod direct;
pub mod internet;
mod jump;
mod lan;
pub mod pair;
pub mod personal;
mod secure;
mod sessions;
mod shared;
pub mod stream;
mod tools;
mod tunnel;
use crate::{
    profile,
    station::{self, Info, Station},
    Desktop,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashMap},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex, OnceLock,
    },
    time::{Duration, Instant},
};
use stream::{Link, PathKind};
use tauri::Emitter;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    sync::{Notify, Semaphore},
};
use uuid::Uuid;

pub type Registry = Arc<OnceLock<Arc<Node>>>;
impl Desktop {
    pub fn node(&self) -> Result<Arc<Node>, String> {
        if let Some(node) = self.network.get() {
            return Ok(node.clone());
        }
        // Only cache success. Serialize device identity creation on first access.
        static INIT: Mutex<()> = Mutex::new(());
        let _guard = INIT.lock().unwrap();
        if let Some(node) = self.network.get() {
            return Ok(node.clone());
        }
        let node = Node::open(self.tools().to_owned())?;
        Ok(self.network.get_or_init(|| node).clone())
    }
}
#[derive(Clone, Serialize, Deserialize, PartialEq, Eq)]
struct Known {
    #[serde(default)]
    direct: bool,
    pin: [u8; 32],
    info: Info,
    #[serde(default)]
    wan: Option<String>,
}
#[derive(Default, Clone, Serialize, Deserialize)]
struct Book {
    peers: BTreeMap<String, Known>,
    // Keep explicit removals across reconnects to a previously shared server.
    blocked: Vec<[u8; 32]>,
    #[serde(default)]
    blocked_devices: Vec<String>,
}
#[derive(Serialize, Deserialize)]
struct Introduction {
    // Negotiated on each link, never persisted in the device registry.
    #[serde(default)]
    tunnel_flow: bool,
    #[serde(default)]
    session_flow: bool,
    #[serde(default)]
    control_cards: bool,
    #[serde(default)]
    choices: bool,
    #[serde(default)]
    server_directory: bool,
    #[serde(default)]
    journal_notice: bool,
    info: Info,
    wan: Option<String>,
}
pub struct Node {
    pub station: Station,
    internet: internet::Internet,
    direct: direct::Direct,
    app: Mutex<Option<tauri::AppHandle>>,
    book: Mutex<Book>,
    links: Mutex<HashMap<String, Vec<Link>>>,
    key: Arc<OnceLock<secure::Key>>,
    pair: Mutex<Option<pair::Pair>>,
    pair_wake: Notify,
    pub wake: Notify,
    lan_running: AtomicBool,
    closing: AtomicBool,
    admissions: Arc<Semaphore>,
    sessions: sessions::Sessions,
    #[cfg(test)]
    fixture_server: Mutex<Option<Desktop>>,
    available: Mutex<std::collections::BTreeMap<(Uuid, Uuid), station::Program>>,
    received: Mutex<HashMap<Uuid, Vec<station::Program>>>,
    tools: tools::Tools,
    tunnels: tunnel::Tunnels,
    jumps: Mutex<HashMap<Uuid, jump::Destination>>,
    retries: Mutex<HashMap<(Uuid, Uuid), Instant>>,
}
impl Node {
    pub fn open(dir: std::path::PathBuf) -> Result<Arc<Node>, String> {
        let station = Station::load(dir)?;
        let book: Book = station::read(&station.dir.join("paired.json"))?;
        let internet = internet::Internet::load(&station.dir);
        if !station.config().network_defaults {
            // Before the switch existed, a missing package may have meant a deliberate
            // uninstall. Never widen an older user's discovery scope on upgrade.
            station.update(|s| {
                let had_direct = !book.peers.is_empty() && book.peers.values().all(|p| p.direct);
                s.private_network |= internet.id().is_none() && !had_direct;
                s.network_defaults = true;
                Ok(())
            })?;
        }
        Ok(Arc::new(Self {
            direct: Default::default(),
            internet,
            station,
            book: Mutex::new(book),
            links: Default::default(),
            key: Default::default(),
            pair: Default::default(),
            app: Default::default(),
            pair_wake: Notify::new(),
            wake: Notify::new(),
            lan_running: AtomicBool::new(false),
            closing: AtomicBool::new(false),
            admissions: Arc::new(Semaphore::new(8)),
            sessions: Default::default(),
            #[cfg(test)]
            fixture_server: Default::default(),
            available: Default::default(),
            received: Default::default(),
            tools: Default::default(),
            tunnels: Default::default(),
            jumps: Default::default(),
            retries: Default::default(),
        }))
    }
    // Both async transports and blocking receipt workers share the same
    // unlocked identity. Failed/cancelled Keychain requests are not cached.
    fn unlock<'a>(
        cell: &'a OnceLock<secure::Key>,
        dir: &std::path::Path,
        id: &str,
    ) -> Result<&'a secure::Key, String> {
        if let Some(key) = cell.get() {
            return Ok(key);
        }
        static INIT: Mutex<()> = Mutex::new(());
        let _guard = INIT.lock().unwrap();
        if let Some(key) = cell.get() {
            return Ok(key);
        }
        let key = secure::identity(dir, id)?;
        Ok(cell.get_or_init(|| key))
    }
    pub async fn prepare_key(&self) -> Result<&secure::Key, String> {
        if let Some(key) = self.key.get() {
            return Ok(key);
        }
        let dir = self.station.dir.clone();
        let id = self.station.id.clone();
        let key = self.key.clone();
        crate::blocking(move || Self::unlock(&key, &dir, &id).map(|_| ())).await?;
        self.key.get().ok_or_else(|| "设备密钥不可用".into())
    }
    pub(crate) fn activity_key(&self) -> Result<secure::Key, String> {
        let key = Self::unlock(&self.key, &self.station.dir, &self.station.id)?;
        let mut activity = zeroize::Zeroizing::new([0u8; 32]);
        hkdf::Hkdf::<sha2::Sha256>::new(None, &key[..])
            .expand(b"dev.panetide.desktop/activity/v2", &mut activity[..])
            .map_err(|_| "无法解锁本机操作记录")?;
        Ok(activity)
    }
    pub fn activate(self: &Arc<Self>, app: tauri::AppHandle) {
        let mut old = self.app.lock().unwrap();
        if old.is_none() {
            *old = Some(app);
            drop(old);
            self.start_network()
        }
    }
    pub fn start_network(self: &Arc<Self>) {
        self.start_internet();
        if self.needed() && !self.lan_running.swap(true, Ordering::AcqRel) {
            let this = self.clone();
            tokio::spawn(async move {
                loop {
                    if let Err(err) = lan::run(&this).await {
                        this.notice(&err);
                        tokio::select! {
                            _ = this.wake.notified() => {}
                            _ = tokio::time::sleep(Duration::from_secs(30)) => {}
                        }
                    }
                    this.lan_running.store(false, Ordering::Release);
                    if !this.needed() || this.lan_running.swap(true, Ordering::AcqRel) {
                        break;
                    }
                }
            });
        }
        self.wake.notify_one();
    }
    fn needed(&self) -> bool {
        !self.closing.load(Ordering::Acquire)
            && (self
                .pair
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(pair::Pair::valid)
                || !self.book.lock().unwrap().peers.is_empty())
    }
    pub fn shutdown(&self) {
        self.closing.store(true, Ordering::Release);
        self.app.lock().unwrap().take();
        self.pair.lock().unwrap().take();
        self.pair_wake.notify_waiters();
        self.wake.notify_waiters();
        self.internet.updated.notify_one();
        // Detach viewers before the writer goes away. Unexpected link loss
        // retains the separate per-device resume window.
        let draining = self.sessions.detach_all();
        let all = std::mem::take(&mut *self.links.lock().unwrap());
        for l in all.values().flatten() {
            if draining.contains(&l.id) {
                l.finish()
            } else {
                l.close()
            }
        }
        self.stop_shared()
    }
    pub fn changed(&self) {
        if let Some(app) = self.app.lock().unwrap().as_ref() {
            let _ = app.emit("station-change", ());
        }
    }
    fn notice(&self, s: &str) {
        let mut pair = self.pair.lock().unwrap();
        if let Some(p) = pair.as_mut().filter(|p| p.active.is_none()) {
            p.connecting = false;
            p.notice = s.into();
            drop(pair);
            self.changed()
        }
    }
    pub fn lookup(&self, id: &str) -> Option<Info> {
        if id == self.station.id {
            return Some(self.station.info(false));
        }
        let link = self.best(id)?;
        let mut info = self.book.lock().unwrap().peers.get(id)?.info.clone();
        self.append_servers(&link, &mut info);
        Some(info)
    }
    pub fn apply_policy(&self) {
        if self.station.config().private_network {
            for link in self
                .links
                .lock()
                .unwrap()
                .values()
                .flatten()
                .filter(|l| matches!(l.kind, PathKind::Direct | PathKind::Internet))
            {
                link.close()
            }
        }
        self.internet.updated.notify_one();
        self.changed();
    }
    pub fn stop_relay(&self, owner: Uuid) {
        for link in self
            .links
            .lock()
            .unwrap()
            .values()
            .flatten()
            .filter(|l| l.kind == PathKind::Server(owner))
        {
            link.close()
        }
    }
    pub fn snapshot(&self) -> Value {
        let cfg = self.station.config();
        let book = self.book.lock().unwrap().clone();
        let mut peers = book
            .peers
            .into_iter()
            .map(|(id, record)| {
                let link = self.best(&id);
                let mut extended = record.info;
                if let Some(l) = &link {
                    self.append_servers(l, &mut extended)
                }
                let mut info = json!(extended);
                info["online"] = json!(link.is_some());
                info["personal"] = json!(cfg.members.contains(&id));
                if let Some(link) = link {
                    match link.kind {
                        PathKind::Direct => info["transport"] = json!("WebRTC"),
                        PathKind::Internet => info["transport"] = json!("QUIC"),
                        _ => {}
                    }
                    info["path"] = json!(if link.kind == PathKind::Internet {
                        self.internet.path(record.wan.as_deref())
                    } else {
                        link.kind.label()
                    });
                    if let PathKind::Server(owner) = link.kind {
                        info["viaServer"] = json!(owner)
                    }
                    info["latency"] = json!(link.latency());
                }
                info
            })
            .collect::<Vec<_>>();
        peers.sort_by_key(|p| {
            (
                p["online"] != true,
                p["name"].as_str().unwrap_or("").to_lowercase(),
            )
        });
        let mut local = self.station.info(false);
        local.capabilities = self.shared_plugins();
        json!({
            "privateNetwork":cfg.private_network,"transit":cfg.transit,"noRelay":cfg.no_relay,"direct":self.direct_plans(),
            "references":cfg.references.iter().filter(|(k,_)| !k.starts_with("server:")).collect::<BTreeMap<_,_>>(),
            "servers":cfg.references.values().filter_map(personal::Record::server).collect::<Vec<_>>(),
            "username":cfg.username,"network":self.internet.view(),"local":local,
            "runtimeDirectory":self.station.dir.join("environment"),"directory":self.station.directory(),"instructions":cfg.instructions,
            "choices":cfg.choices,"modified":cfg.modified,"peers":peers,
            "pairing":self.pair.lock().unwrap().as_ref().map(pair::Pair::view)
        })
    }
    fn remember(&self, known: Known, manual: bool) -> Result<(), String> {
        let mut book = self.book.lock().unwrap();
        let id = known.info.id.clone();
        let mut next = book.clone();
        if !manual && (next.blocked.contains(&known.pin) || next.blocked_devices.contains(&id)) {
            return Err("此设备已解除关联".into());
        }
        if next.peers.get(&id).is_some_and(|k| k.pin != known.pin) {
            return Err("设备身份已变化，请先解除原有关联".into());
        }
        if next
            .peers
            .iter()
            .any(|(i, k)| k.pin == known.pin && i != &id)
        {
            return Err("设备标识不匹配".into());
        }
        if next.peers.len() >= 64 && !next.peers.contains_key(&id) {
            return Err("关联设备达到上限".into());
        }
        next.blocked.retain(|p| *p != known.pin);
        next.blocked_devices.retain(|old| old != &id);
        if next.peers.get(&id) == Some(&known) {
            return Ok(());
        }
        next.peers.insert(id, known);
        station::save(&self.station.dir.join("paired.json"), &next)?;
        *book = next;
        Ok(())
    }
    fn forget(&self, id: &str) -> Result<(), String> {
        let mut book = self.book.lock().unwrap();
        let mut next = book.clone();
        let record = next.peers.remove(id).ok_or("设备未关联")?;
        self.station.update(|s| {
            s.members.retain(|p| p != id);
            Ok(())
        })?;
        next.blocked.push(record.pin);
        next.blocked_devices.push(id.to_owned());
        station::save(&self.station.dir.join("paired.json"), &next)?;
        *book = next;
        drop(book);
        if let Some(links) = self.links.lock().unwrap().remove(id) {
            for link in links {
                link.close()
            }
        }
        self.sessions.forget(id);
        Ok(())
    }
    pub(crate) fn journal_changed(&self, chat: Uuid) {
        if let Some(app) = self.app.lock().unwrap().as_ref() {
            let _ = app.emit("journal-changed", chat);
        }
        let peers: Vec<_> = self
            .links
            .lock()
            .unwrap()
            .values()
            .filter_map(|links| links.iter().find(|link| link.journal_notice).cloned())
            .collect();
        for link in peers {
            let _ = link.send(&stream::Message::JournalChanged(chat));
        }
    }
    pub fn publish(&self) {
        let msg = stream::Message::Info(self.intro());
        let mut links = vec![];
        for peers in self.links.lock().unwrap().values() {
            if let Some(link) = peers.first() {
                links.push(link.clone())
            }
        }
        for link in links {
            let _ = link.send(&msg);
        }
        self.changed();
    }
    pub fn serving_local_program(&self, key: &str) -> bool {
        self.sessions.serving_program(key)
    }
    pub fn serving(&self) -> bool {
        self.sessions.serving() || self.forwarding()
    }
    pub fn stop_shared(&self) {
        self.sessions.stop_all()
    }
    fn intro(&self) -> Introduction {
        let mut info = self.station.info(true);
        info.capabilities = self.shared_plugins();
        if self.station.config().transit {
            info.targets = self.jump_targets();
        }
        Introduction {
            tunnel_flow: true,
            session_flow: true,
            control_cards: true,
            choices: true,
            server_directory: true,
            journal_notice: true,
            info,
            wan: self.internet.id(),
        }
    }
    pub fn publish_prompt(&self) {
        let links: Vec<_> = self
            .links
            .lock()
            .unwrap()
            .values()
            .filter_map(|paths| paths.first().cloned())
            .collect();
        for link in links {
            self.send_prompt(&link);
        }
        self.changed();
    }
    fn send_prompt(&self, link: &Link) {
        let s = self.station.config();
        if s.username.is_some() && !s.members.contains(&link.peer) {
            return;
        }
        if link.choices && s.members.contains(&link.peer) && !s.choices.is_empty() {
            let mut batch = crate::choices::Choices::default();
            let mut bytes = 0;
            for (key, value) in s.choices.iter() {
                let size = key.len() + serde_json::to_vec(value).unwrap().len() + 4;
                if bytes + size > secure::MAX - 64 {
                    let _ = link.send(&stream::Message::Choices(std::mem::take(&mut batch)));
                    bytes = 0;
                }
                bytes += size;
                batch.insert(key.clone(), value.clone());
            }
            let _ = link.send(&stream::Message::Choices(batch));
        }
        if let Some(text) = s.instructions {
            let _ = link.send(&stream::Message::Prompt {
                modified: s.modified,
                text,
            });
        }
    }
    pub(crate) fn receive_choices(&self, choices: crate::choices::Choices) -> Result<(), String> {
        if choices.is_empty() {
            return Ok(());
        }
        let mut changed = false;
        self.station.update(|s| {
            changed = crate::choices::merge(std::sync::Arc::make_mut(&mut s.choices), &choices)?;
            Ok(())
        })?;
        if changed {
            self.publish_prompt()
        }
        Ok(())
    }
    pub(crate) fn receive_prompt(&self, modified: u64, text: String) -> Result<(), String> {
        if modified == 0
            || modified > profile::now() + 300_000
            || text.chars().count() > 1900
            || text.contains('\0')
        {
            return Err("无效的提示词更新".into());
        }
        let mut change = false;
        self.station.update(|old| {
            // Total order for concurrent edits in the same millisecond. Device
            // clocks may disagree, so advance the local revision after breaking a tie.
            if old.modified < modified
                || old.modified == modified && old.instructions.as_ref().is_none_or(|s| s < &text)
            {
                old.instructions = Some(text);
                old.modified = modified.max(old.modified.saturating_add(1));
                change = true;
            }
            Ok(())
        })?;
        if change {
            self.publish_prompt()
        }
        Ok(())
    }
}
impl Introduction {
    fn validate(&self, local: &str) -> Result<(), String> {
        let i = &self.info;
        if Uuid::parse_str(&i.id).is_err()
            || local == i.id
            || i.name.is_empty()
            || i.name.chars().count() > 80
            || i.name
                .chars()
                .chain(i.cpu.chars())
                .chain(i.platform.chars())
                .any(|c| {
                    c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
                })
            || i.platform.len() > 24
            || i.cpu.len() > 32
            || i.targets.len() > 64
            || i.targets
                .iter()
                .any(|t| t.len() != 64 || !t.bytes().all(|b| b.is_ascii_hexdigit()))
            || i.agents.len() > 16
            || i.capabilities.len() > 3
            || i.capabilities
                .iter()
                .any(|s| crate::bridge::catalog::Plugin::parse(s).is_err())
            || i.agents.iter().any(|a| {
                !i.share_agents
                    || !a.problem.is_empty()
                    || !a.path.is_empty()
                    || a.key.len() != 64
                    || !a.key.bytes().all(|b| b.is_ascii_hexdigit())
                    || a.version.len() > 48
                    || !station::PROGRAMS
                        .iter()
                        .any(|(k, n)| *k == a.kind && *n == a.name)
            })
            || self
                .wan
                .as_ref()
                .is_some_and(|s| s.len() != 64 || !s.bytes().all(|c| c.is_ascii_hexdigit()))
        {
            return Err("设备资料无效".into());
        }
        Ok(())
    }
}
#[cfg(all(test, unix))]
mod tests;
