//! Only installed, shared plugins can service requests over the pinned link.
use super::*;
use crate::bridge::{self, Call, Output};
use std::sync::mpsc::{sync_channel, SyncSender};
use stream::Message;
use tauri::Manager;

const LIMIT: usize = 1024 * 1024;
const MAX_ACTIVE: usize = 8;
type Reply = Result<Output, String>;

// The result is escaped once more inside the bridge envelope. Large
// histories with transfer metadata can hit the byte limit well before
// the usual 200 rows. Keep the normal array format for older readers.
fn index_reply(value: Value, pages: bool) -> Output {
    let mut body = value.to_string();
    if pages && body.len() > LIMIT / 2 - 1024 {
        if let Value::Array(mut rows) = value {
            while body.len() > LIMIT / 2 - 1024 && rows.len() > 1 {
                rows.truncate(rows.len().div_ceil(2));
                body = json!({"items":rows,"more":true}).to_string();
            }
        }
    }
    body.into()
}

struct Pending {
    link: Uuid,
    tx: SyncSender<Reply>,
    response: Vec<u8>,
    visual: Option<(Uuid, Uuid)>,
}
struct Activity {
    link: Uuid,
    cancel: Arc<AtomicBool>,
}
#[derive(Default)]
pub(super) struct Tools {
    pending: Mutex<HashMap<Uuid, Pending>>,
    running: Mutex<HashMap<Uuid, Activity>>,
}
impl Tools {
    pub fn lost(&self, link: Uuid) {
        self.pending.lock().unwrap().retain(|_, p| p.link != link);
        for a in self
            .running
            .lock()
            .unwrap()
            .values()
            .filter(|a| a.link == link)
        {
            a.cancel.store(true, Ordering::Release)
        }
    }
    pub fn reply(&self, link: &Link, id: Uuid, end: bool, chunk: &[u8]) -> Result<(), String> {
        let mut map = self.pending.lock().unwrap();
        let Some(p) = map.get_mut(&id).filter(|p| p.link == link.id) else {
            return Ok(());
        };
        if p.response.len() + chunk.len() > LIMIT {
            return Err("设备响应过大".into());
        }
        p.response.extend_from_slice(chunk);
        if end {
            let p = map.remove(&id).unwrap();
            drop(map);
            let result =
                serde_json::from_slice::<Reply>(&p.response).map_err(|_| "无效的设备响应")?;
            let _ = p.tx.send(result);
        }
        Ok(())
    }
}

pub(super) async fn respond(link: &Link, id: Uuid, result: Reply) {
    let Ok(mut bytes) = serde_json::to_vec(&result) else {
        return;
    };
    if bytes.len() > LIMIT {
        bytes = serde_json::to_vec(&Reply::Err("结果过大，请缩小读取范围".into())).unwrap()
    }
    let mut chunks = bytes.chunks(32768).peekable();
    while let Some(chunk) = chunks.next() {
        if link
            .send_frame(if chunks.peek().is_none() { 4 } else { 3 }, id, chunk)
            .await
            .is_err()
        {
            break;
        }
    }
}
impl Node {
    pub(crate) fn application(&self) -> Result<tauri::AppHandle, String> {
        self.app
            .lock()
            .unwrap()
            .clone()
            .ok_or_else(|| "设备未就绪".into())
    }
    pub(super) fn tool_viewer(&self, link: Uuid, id: Uuid, chat: Uuid) -> Option<Uuid> {
        let requests = self.tools.pending.lock().unwrap();
        let p = requests.get(&id).filter(|p| p.link == link)?;
        let (owner, expected) = p.visual?;
        (expected == chat).then_some(owner)
    }
    pub fn shared_plugins(&self) -> Vec<String> {
        self.application()
            .map(|app| app.state::<Desktop>().bridge.public_plugins())
            .unwrap_or_default()
    }
    pub fn devices(&self) -> Vec<(Info, bool)> {
        let records = self.book.lock().unwrap().peers.clone();
        records
            .into_iter()
            .map(|(key, p)| (p.info, self.best(&key).is_some()))
            .collect()
    }
    pub fn resolve(&self, name: &str) -> Result<Option<Info>, String> {
        let name = name.trim().to_lowercase();
        if name.is_empty() {
            return Err("请指定设备名称".into());
        }
        let local = self.station.info(false);
        let mut all = self.devices();
        all.push((local, true));
        let mut matches = all
            .into_iter()
            .filter(|(d, _)| d.id == name || d.name.to_lowercase() == name);
        let Some((device, online)) = matches.next() else {
            return Ok(None);
        };
        if matches.next().is_some() {
            return Err("设备重名，请改用 devices 列出的设备 ID".into());
        }
        if !online {
            return Err("目标设备离线".into());
        }
        Ok(Some(device))
    }
    // Pending requests are associated with one authenticated link. They fail
    // closed on disconnect and are never automatically replayed on another path.
    pub(super) fn exchange(
        &self,
        link: &Link,
        send: impl FnOnce(Uuid) -> Result<(), String>,
    ) -> Reply {
        let id = Uuid::new_v4();
        let (tx, rx) = sync_channel(1);
        {
            let mut pending = self.tools.pending.lock().unwrap();
            if pending.len() >= MAX_ACTIVE {
                return Err("设备正在处理其他请求".into());
            }
            pending.insert(
                id,
                Pending {
                    link: link.id,
                    tx,
                    response: vec![],
                    visual: None,
                },
            );
        }
        let result = send(id).and_then(|_| {
            rx.recv_timeout(Duration::from_secs(155))
                .map_err(|_| "未收到结果。请先检查目标设备，避免重复执行".to_owned())?
        });
        self.tools.pending.lock().unwrap().remove(&id);
        result
    }
    /// Called only on a blocking worker. Never retry a tool after submission.
    pub fn request(&self, owner: Uuid, peer: &str, call: Call) -> Reply {
        let link = self.best(peer).ok_or("目标设备未连接")?;
        let chat = call.chat_id;
        let terminal = call.tool == "terminal_connect";
        let mut reply = self.exchange(&link, |id| {
            if link.control_cards
                && (call.tool.starts_with("browser_") || call.tool.starts_with("desktop_"))
            {
                if let Some(job) = self.tools.pending.lock().unwrap().get_mut(&id) {
                    job.visual = Some((owner, chat))
                }
            }
            link.send(&Message::Tool { id, call })
        })?;
        if terminal {
            let mut info: Value = serde_json::from_str(&reply.text).map_err(|_| "终端信息无效")?;
            // The client chooses the local ticket. A peer cannot claim an existing one.
            let token = info
                .get("tunnel")
                .and_then(|v| v.as_str())
                .and_then(|s| Uuid::parse_str(s).ok())
                .ok_or("设备未提供终端通道")?;
            let ticket = self.tunnels.outgoing(owner, chat, &link, token)?;
            info["tunnel"] = json!(ticket);
            reply.text = info.to_string();
        }
        Ok(reply)
    }
    pub(super) fn incoming(
        self: &Arc<Self>,
        link: &Link,
        id: Uuid,
        call: Call,
    ) -> Result<(), String> {
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut jobs = self.tools.running.lock().unwrap();
            if jobs.contains_key(&id) {
                return Err("设备请求重复".into());
            }
            if jobs.len() >= MAX_ACTIVE {
                let link = link.clone();
                tokio::spawn(async move {
                    respond(&link, id, Err("任务过多".into())).await;
                });
                return Ok(());
            }
            jobs.insert(
                id,
                Activity {
                    link: link.id,
                    cancel: cancel.clone(),
                },
            );
        }
        let (n, link) = (self.clone(), link.clone());
        tokio::spawn(async move {
            let (worker, path) = (n.clone(), link.clone());
            let result = tokio::task::spawn_blocking(move || {
                if !path.live() || cancel.load(Ordering::Acquire) {
                    return Err("连接已关闭".into());
                }
                // A remote computer can request a published device capability,
                // never a host command, forwarding rule or another device.
                // Not part of the pt catalog. The opaque right was issued
                // to this specific paired viewer by the authorised operation.
                if call.tool == "control_frame" && path.control_cards {
                    let token = call.args["ticket"]
                        .as_str()
                        .and_then(|s| Uuid::parse_str(s).ok())
                        .ok_or("预览不可用")?;
                    return bridge::visual::frame(
                        &worker.application()?,
                        call.chat_id,
                        token,
                        Some(&path.peer),
                    );
                }
                if crate::library::is_chat_tool(&call.tool) {
                    worker.lookup(&path.peer).ok_or("尚未关联设备")?;
                    let app = worker.application()?;
                    return crate::library::read_reference(&app, &call, &path.peer)
                        .map(Output::from);
                }
                if call.tool == "agent_quota" {
                    let cfg = worker.station.config();
                    if !cfg.share_agents || !cfg.members.contains(&path.peer) {
                        return Err("未共享该程序".into());
                    }
                    return crate::quota::local(
                        &worker.station,
                        call.args["key"].as_str().ok_or("未指定程序")?,
                    )
                    .map(|v| v.to_string().into());
                }
                if call.tool == "storage_summary" {
                    let mut v = crate::storage::measure(&worker.station.dir, false)?;
                    v["path"] = serde_json::Value::Null;
                    return Ok(v.to_string().into());
                }
                if call.tool == "station_index" {
                    let pages = call.args["op"] == "list" && call.args["pages"] == true;
                    let result = if call.args["program"]
                        .as_str()
                        .is_some_and(|k| k.starts_with("ssh:"))
                    {
                        worker.server_index(&path.peer, call.args)
                    } else {
                        crate::station_index::query(&worker.station, &path.peer, call.args)
                    };
                    return result.map(|v| index_reply(v, pages));
                }
                if call.tool == "document_read" {
                    let mut call = call;
                    if let Some(program) = call.args["program"].as_str() {
                        if program.starts_with("ssh:") {
                            return worker
                                .server_document(&path.peer, &call.args)
                                .map(Into::into);
                        }
                        let chat = Uuid::parse_str(call.args["chat"].as_str().unwrap_or(""))
                            .map_err(|_| "缺少对话")?;
                        let cwd = crate::station_index::chat_directory(
                            &worker.station,
                            &path.peer,
                            program,
                            chat,
                        )?;
                        call.args["cwd"] = json!(cwd);
                    }
                    let peer = worker.lookup(&path.peer).ok_or("尚未关联设备")?;
                    return bridge::peer_read(
                        &worker.application()?,
                        call,
                        &path.peer,
                        peer.name,
                        &cancel,
                    );
                }
                if call.tool == "workspace_browse" {
                    let source = worker.lookup(&path.peer).ok_or("尚未关联设备")?;
                    return bridge::peer_folders(
                        &worker.application()?,
                        call,
                        source.name,
                        &cancel,
                    );
                }
                let plugin = bridge::catalog::validate(&call)?;
                let shared = worker.shared_plugins();
                if let Some(p) = plugin {
                    if !shared.iter().any(|s| s == p.name()) {
                        return Err("该设备尚未共享此插件".into());
                    }
                } else if call.tool == "device_info" {
                    let local = worker.station.info(false);
                    return Ok(json!({"device":local.name,"plugins":shared})
                        .to_string()
                        .into());
                } else if call.tool != "help" {
                    return Err("不支持跨设备转发".into());
                }
                let d = worker.lookup(&path.peer).ok_or("尚未关联设备")?;
                let source = Uuid::parse_str(&d.id).map_err(|_| "身份不匹配")?;
                let client = if call.tool == "terminal_connect" {
                    let app = worker.application()?;
                    let owner = app.state::<crate::Desktop>().pool.owner();
                    Some(crate::endpoint::Request::parse(&call)?.tracked(
                        &app,
                        owner,
                        &call,
                        Some(&d.name),
                    ))
                } else {
                    None
                };
                let relay = |mut event: bridge::visual::Notice| {
                    if path.control_cards {
                        event.route = None;
                        let _ = path.send(&Message::ControlCard { channel: id, event });
                    }
                };
                let mut out = bridge::station_call(
                    &worker.application()?,
                    call,
                    Some((source, path.id, d.name)),
                    cancel,
                    Some(&relay),
                )?;
                if let Some(client) = client {
                    let mut info: Value =
                        serde_json::from_str(&out.text).map_err(|_| "终端信息不可用")?;
                    info["tunnel"] = json!(worker.tunnels.issue(&path, client)?);
                    out.text = info.to_string();
                }
                Ok(out)
            })
            .await
            .unwrap_or_else(|_| Err("设备未能完成操作".into()));
            n.tools.running.lock().unwrap().remove(&id);
            if link.live() {
                respond(&link, id, result).await
            }
        });
        Ok(())
    }
}

#[test]
fn large_index_returns_a_resumable_prefix_within_the_link_limit() {
    let rows: Vec<_> = (0..200)
        .map(|n| json!({"id":n,"transfer":{"text":"x".repeat(11000)}}))
        .collect();
    let out = index_reply(Value::Array(rows.clone()), true);
    let page: Value = serde_json::from_str(&out.text).unwrap();
    let count = page["items"].as_array().unwrap().len();
    assert!(count > 0 && count < rows.len());
    assert_eq!(page["more"], true);
    assert_eq!(page["items"], json!(&rows[..count]));
    assert!(serde_json::to_vec(&Reply::Ok(out)).unwrap().len() < LIMIT);
    assert_eq!(index_reply(json!([]), true).text, "[]");
}
