//! The network plugin or a manual opt-in enables this WebRTC transport.
//! PeerJS only performs rendezvous. The ICE
//! configuration on the client contains STUN, never TURN. The webview carries
//! opaque bytes. A data channel is not a device identity or an authorization.
use super::*;
use sha2::{Digest, Sha256};
use tauri::ipc::{Channel, InvokeBody, Request, Response};
use tokio::io::{duplex, AsyncReadExt, AsyncWriteExt};
use tokio::sync::{mpsc, watch};

#[derive(Clone, Serialize)]
pub(super) struct Plan {
    key: String,
    mailbox: String,
    dial: bool,
    invitation: bool,
    automatic: bool,
    #[serde(skip)]
    device: Option<String>,
}
struct Pipe {
    key: String,
    write: mpsc::Sender<Vec<u8>>,
    close: watch::Sender<bool>,
}
#[derive(Default)]
pub(super) struct Direct(Mutex<HashMap<Uuid, Pipe>>);

fn address(a: &str, b: &str) -> String {
    let (first, second) = if a < b { (a, b) } else { (b, a) };
    let tag = Sha256::digest(format!("dev.panetide.direct/v1/{first}/{second}").as_bytes());
    format!(
        "ptd-{}",
        tag[..18]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    )
}
impl Node {
    pub(super) fn direct_plans(&self) -> Vec<Plan> {
        if self.station.config().private_network {
            return vec![];
        }
        if self.closing.load(Ordering::Acquire) {
            return vec![];
        }
        let automatic = self.internet.id().is_some();
        let mut plans = vec![];
        if let Some(p) =
            self.pair.lock().unwrap().as_ref().filter(|p| {
                p.valid() && (automatic || p.direct) && !p.waiting && p.candidate.is_none()
            })
        {
            plans.push(Plan {
                key: p.token.to_string(),
                mailbox: format!("pt1-{}", &p.code[..4]),
                dial: !p.offer,
                invitation: true,
                automatic,
                device: None,
            })
        }
        let peers = self.book.lock().unwrap().peers.clone();
        for (id, peer) in peers {
            if (!automatic && !peer.direct) || self.best(&id).is_some() {
                continue;
            }
            plans.push(Plan {
                key: id.clone(),
                dial: self.station.id > id,
                mailbox: address(&self.station.id, &id),
                invitation: false,
                automatic,
                device: Some(id),
            });
        }
        plans
    }
}

#[tauri::command]
pub async fn rtc_open(
    state: tauri::State<'_, Desktop>,
    id: Uuid,
    key: String,
    data: Channel<Response>,
) -> Result<(), String> {
    let node = state.node()?;
    let plan = node
        .direct_plans()
        .into_iter()
        .find(|p| p.key == key)
        .ok_or("跨网直连已取消")?;
    let auth = if plan.invitation {
        node.pairing(plan.dial)?
    } else {
        secure::Auth::Known
    };
    let (tx, mut rx) = mpsc::channel::<Vec<u8>>(32);
    let (close, mut closed) = watch::channel(false);
    {
        let mut streams = node.direct.0.lock().unwrap();
        if streams.len() >= 16
            || streams.contains_key(&id)
            || streams.values().any(|p| p.key == key)
        {
            return Err("直连通道正在使用".into());
        }
        streams.insert(
            id,
            Pipe {
                key,
                write: tx,
                close,
            },
        );
    }
    // Install the pipe before returning so input cannot beat its allocation.
    let (wire, local) = duplex(256 * 1024);
    let (r, w) = tokio::io::split(wire);
    let (mut reader, mut writer) = tokio::io::split(local);
    let other = node.clone();
    tokio::spawn(async move {
        let _ = other
            .link(r, w, plan.dial, PathKind::Direct, auth, plan.device)
            .await;
    });
    tokio::spawn(async move {
        let upstream = async {
            while let Some(bytes) = rx.recv().await {
                if writer.write_all(&bytes).await.is_err() {
                    break;
                }
            }
        };
        let downstream = async {
            let mut buf = vec![0; 16384];
            while let Ok(n) = reader.read(&mut buf).await {
                if n == 0 || data.send(Response::new(buf[..n].to_vec())).is_err() {
                    break;
                }
            }
        };
        tokio::select! {_=upstream=>{},_=downstream=>{},_=closed.changed()=>{}}
        node.direct.0.lock().unwrap().remove(&id);
        // Close a losing WebRTC attempt, including one rejected during authentication.
        let _ = data.send(Response::new(Vec::<u8>::new()));
    });
    Ok(())
}
#[tauri::command]
pub fn rtc_data(state: tauri::State<'_, Desktop>, request: Request<'_>) -> Result<(), String> {
    let id = request
        .headers()
        .get("x-panetide-stream")
        .and_then(|h| h.to_str().ok())
        .and_then(|s| Uuid::parse_str(s).ok())
        .ok_or("无效通道")?;
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("设备数据类型不正确".into());
    };
    if bytes.is_empty() || bytes.len() > 16384 {
        return Err("设备数据大小不正确".into());
    }
    let node = state.node()?;
    let channels = node.direct.0.lock().unwrap();
    let p = channels.get(&id).ok_or("设备通道已关闭")?;
    p.write
        .try_send(bytes.clone())
        .map_err(|_| "设备通信中断".into())
}
#[tauri::command]
pub fn rtc_close(state: tauri::State<'_, Desktop>, id: Uuid) -> Result<(), String> {
    if let Some(p) = state.node()?.direct.0.lock().unwrap().remove(&id) {
        p.close.send_replace(true);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_secret_or_device_name_in_discovery() {
        let n = Node::open(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
        let mut pending = pair::Pair::new(None).unwrap();
        let code = pending.code.to_string();
        *n.pair.lock().unwrap() = Some(pending);
        assert!(n.direct_plans().is_empty());
        pending = n.pair.lock().unwrap().take().unwrap();
        pending.direct = true;
        *n.pair.lock().unwrap() = Some(pending);
        let packet = serde_json::to_string(&n.direct_plans()).unwrap();
        assert!(!packet.contains(&code) && !packet.contains(&n.station.id));
        assert_eq!(address("first", "second"), address("second", "first"));
        assert_ne!(address("first", "second"), address("third", "first"));
        n.shutdown();
        let _ = std::fs::remove_dir_all(&n.station.dir);
    }
}
