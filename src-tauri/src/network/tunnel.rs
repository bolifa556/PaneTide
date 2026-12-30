//! Each paired terminal is opened only on its original authenticated device link.
use super::*;
use stream::Message;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{mpsc, oneshot},
};
const MAX: usize = 8;
// Limit in-flight data separately for each SSH/terminal stream. A stalled
// destination must neither overflow its receive queue nor block other chats.
const WINDOW: usize = 32;
const GRANT: usize = 8;
use crate::endpoint::Request;
type Claim = (Link, Uuid, Inbox, Option<Request>);
pub(super) struct Inbox {
    frames: mpsc::Receiver<Vec<u8>>,
    finish: oneshot::Receiver<()>,
    credit: Option<Arc<Semaphore>>,
}
struct Grant {
    client: Option<Request>,
    start: Instant,
    link: Link,
    outgoing: Option<(Uuid, Uuid, Uuid)>,
}
struct Channel {
    link: Uuid,
    owner: Option<Uuid>,
    chat: Option<Uuid>,
    transit: bool,
    data: mpsc::Sender<Vec<u8>>,
    finish: oneshot::Sender<()>,
    credit: Option<Arc<Semaphore>>,
}
#[derive(Default)]
pub(super) struct Tunnels {
    grants: Mutex<HashMap<Uuid, Grant>>,
    active: Mutex<HashMap<Uuid, Channel>>,
}
impl Tunnels {
    fn grant(
        &self,
        link: &Link,
        outgoing: Option<(Uuid, Uuid, Uuid)>,
        client: Option<Request>,
    ) -> Result<Uuid, String> {
        let mut grants = self.grants.lock().unwrap();
        grants.retain(|_, g| g.start.elapsed() < Duration::from_secs(20) && g.link.live());
        if grants.len() >= MAX || !link.live() {
            return Err("终端请求过多或已失效".into());
        }
        let id = Uuid::new_v4();
        grants.insert(
            id,
            Grant {
                start: Instant::now(),
                link: link.clone(),
                outgoing,
                client,
            },
        );
        Ok(id)
    }
    pub fn issue(&self, link: &Link, client: Request) -> Result<Uuid, String> {
        self.grant(link, None, Some(client))
    }
    pub fn outgoing(
        &self,
        owner: Uuid,
        chat: Uuid,
        link: &Link,
        token: Uuid,
    ) -> Result<Uuid, String> {
        self.grant(link, Some((owner, token, chat)), None)
    }
    fn claim(&self, id: Uuid, owner: Option<Uuid>, path: Option<Uuid>) -> Result<Claim, String> {
        let mut grants = self.grants.lock().unwrap();
        let g = grants
            .get(&id)
            .filter(|g| {
                g.outgoing.map(|v| v.0) == owner
                    && path.is_none_or(|l| g.link.id == l)
                    && g.link.live()
                    && g.start.elapsed() < Duration::from_secs(20)
            })
            .ok_or("终端请求不存在或已过期")?;
        let token = g.outgoing.map(|v| v.1).unwrap_or(id);
        // Move directly from grant to stream while holding the grant lock.
        // A revoke cannot slip between consuming a ticket and opening the channel.
        let g = grants.remove(&id).unwrap();
        let rx = self.channel(&g.link, token, owner, g.outgoing.map(|v| v.2))?;
        Ok((g.link, token, rx, g.client))
    }
    pub fn lost(&self, link: Uuid) {
        self.grants.lock().unwrap().retain(|_, g| g.link.id != link);
        self.active.lock().unwrap().retain(|_, ch| ch.link != link);
    }
    pub fn revoke(&self, owner: Option<Uuid>) {
        self.grants
            .lock()
            .unwrap()
            .retain(|_, g| g.outgoing.map(|v| v.0) != owner);
        self.active
            .lock()
            .unwrap()
            .retain(|_, ch| ch.owner != owner);
    }
    pub(super) fn channel(
        &self,
        link: &Link,
        id: Uuid,
        owner: Option<Uuid>,
        chat: Option<Uuid>,
    ) -> Result<Inbox, String> {
        let mut channels = self.active.lock().unwrap();
        if channels.len() >= MAX || channels.contains_key(&id) || !link.live() {
            return Err("终端连接繁忙".into());
        }
        let (tx, frames) = mpsc::channel(WINDOW);
        let (finish, done) = oneshot::channel();
        let credit = link.tunnel_flow.then(|| Arc::new(Semaphore::new(WINDOW)));
        channels.insert(
            id,
            Channel {
                link: link.id,
                owner,
                chat,
                transit: false,
                data: tx,
                finish,
                credit: credit.clone(),
            },
        );
        Ok(Inbox {
            frames,
            credit,
            finish: done,
        })
    }
    pub fn credit(&self, link: &Link, id: Uuid) {
        let active = self.active.lock().unwrap();
        if let Some(window) = active
            .get(&id)
            .filter(|c| c.link == link.id)
            .and_then(|c| c.credit.as_ref())
        {
            if window.available_permits() <= WINDOW - GRANT {
                window.add_permits(GRANT);
            }
        }
    }
    pub fn close(&self, link: &Link, id: Uuid) {
        let mut active = self.active.lock().unwrap();
        if active.get(&id).is_some_and(|a| a.link == link.id) {
            // An orderly EOF drains pending output. Losing the link, revoking
            // the grant or disabling transit drops the sender instead, so even
            // a blocked socket write can be cancelled immediately.
            if let Some(c) = active.remove(&id) {
                let _ = c.finish.send(());
            }
        }
    }
    pub fn receive(&self, link: &Link, id: Uuid, data: &[u8]) {
        let mut channels = self.active.lock().unwrap();
        if let Some(ch) = channels.get(&id).filter(|c| c.link == link.id) {
            if ch.data.try_send(data.to_vec()).is_err() {
                // Fail the terminal channel instead of dropping data from its stream.
                channels.remove(&id);
                let _ = link.send(&Message::CloseTerminal(id));
            }
        }
    }
}
impl Node {
    pub fn forwarding(&self) -> bool {
        self.tunnels
            .active
            .lock()
            .unwrap()
            .values()
            .any(|ch| ch.transit)
    }
    pub fn stop_transit(&self) {
        self.tunnels
            .active
            .lock()
            .unwrap()
            .retain(|_, c| !c.transit);
    }
    pub(super) fn mark_transit(&self, id: Uuid) {
        if let Some(c) = self.tunnels.active.lock().unwrap().get_mut(&id) {
            c.transit = true;
        }
    }
    pub fn revoke_chat_tunnels(&self, owner: Uuid, chat: Uuid) {
        let mut grants = self.tunnels.grants.lock().unwrap();
        grants.retain(|_, g| {
            !g.outgoing
                .is_some_and(|(route, _, id)| route == owner && id == chat)
        });
        self.tunnels
            .active
            .lock()
            .unwrap()
            .retain(|_, c| c.owner != Some(owner) || c.chat != Some(chat));
    }
    pub fn revoke_tunnels(&self, owner: Option<Uuid>) {
        self.tunnels.revoke(owner)
    }
    #[cfg(unix)]
    pub fn proxy(
        self: &Arc<Self>,
        owner: Uuid,
        id: Uuid,
        socket: std::os::unix::net::UnixStream,
    ) -> Result<(), String> {
        let node = self.clone();
        socket.set_nonblocking(true).map_err(|e| e.to_string())?;
        tauri::async_runtime::spawn(async move {
            let Ok(mut socket) = tokio::net::UnixStream::from_std(socket) else {
                return;
            };
            let Ok((link, token, rx, _)) = node.tunnels.claim(id, Some(owner), None) else {
                return;
            };
            if link.send(&Message::OpenTerminal(token)).is_ok()
                && socket.write_all(b"1").await.is_ok()
            {
                let _ = carry(&link, token, socket, rx).await;
                let _ = link.send(&Message::CloseTerminal(token));
            }
            node.tunnels.close(&link, token);
        });
        Ok(())
    }
    pub(super) fn accept_terminal(self: &Arc<Self>, link: &Link, id: Uuid) {
        if !self.shared_plugins().iter().any(|p| p == "terminal") {
            let _ = link.send(&Message::CloseTerminal(id));
            return;
        }
        let Ok((_, _, rx, Some(client))) = self.tunnels.claim(id, None, Some(link.id)) else {
            let _ = link.send(&Message::CloseTerminal(id));
            return;
        };
        let (node, link) = (self.clone(), link.clone());
        tokio::spawn(async move {
            relay_terminal(&link, id, rx, client).await;
            let _ = link.send(&Message::CloseTerminal(id));
            node.tunnels.close(&link, id);
        });
    }
}
async fn relay_terminal(link: &Link, id: Uuid, rx: Inbox, client: Request) {
    let (wire, remote) = tokio::io::duplex(65536);
    let pump = carry(link, id, wire, rx);
    tokio::pin!(pump);
    tokio::select! {
        _=&mut pump=>{},
        _=crate::endpoint::serve(remote,client)=>{let _=pump.await;}
    }
}
pub(super) async fn carry<S: AsyncRead + AsyncWrite + Unpin>(
    link: &Link,
    id: Uuid,
    socket: S,
    rx: Inbox,
) -> Result<(), String> {
    let (mut r, mut w) = tokio::io::split(socket);
    let Inbox {
        mut frames,
        credit,
        finish,
    } = rx;
    let upload = async {
        let mut buf = vec![0u8; 32768];
        loop {
            let count = r.read(&mut buf).await.map_err(|e| e.to_string())?;
            if count == 0 {
                break;
            }
            if let Some(window) = &credit {
                window.acquire().await.map_err(|_| "通道已关闭")?.forget();
            }
            link.send_frame(5, id, &buf[..count]).await?;
        }
        Ok(())
    };
    let download = async {
        let mut delivered = 0;
        while let Some(data) = frames.recv().await {
            w.write_all(&data).await.map_err(|e| e.to_string())?;
            if credit.is_none() {
                continue;
            }
            delivered += 1;
            if delivered == GRANT {
                link.enqueue(&Message::TerminalCredit(id)).await?;
                delivered = 0;
            }
        }
        Ok(())
    };
    tokio::select! {
        biased;
        Err(_) = finish => Ok(()),
        result = upload => result,
        result = download => result,
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::super::tests::{establish, Temp};
    use super::*;
    use tokio::{net::UnixStream, time::timeout};

    #[tokio::test]
    async fn ticket_is_one_use_and_bound_to_a_specific_session() {
        let a = Temp::new();
        let b = Temp::new();
        establish(&a, &b).await;
        let link = a.best(&b.station.id).unwrap();
        let owner = Uuid::new_v4();
        let token = Uuid::new_v4();
        let chat = Uuid::new_v4();
        let ticket = a.tunnels.outgoing(owner, chat, &link, token).unwrap();
        assert!(a.tunnels.claim(ticket, Some(Uuid::new_v4()), None).is_err());
        assert!(a.tunnels.claim(ticket, None, Some(link.id)).is_err());
        assert_eq!(a.tunnels.claim(ticket, Some(owner), None).unwrap().1, token);
        assert!(a.tunnels.claim(ticket, Some(owner), None).is_err());
        let other = Uuid::new_v4();
        let pending = a
            .tunnels
            .outgoing(owner, chat, &link, Uuid::new_v4())
            .unwrap();
        let keep = a
            .tunnels
            .outgoing(owner, other, &link, Uuid::new_v4())
            .unwrap();
        a.revoke_chat_tunnels(owner, chat);
        assert!(!a.tunnels.active.lock().unwrap().contains_key(&token));
        assert!(a.tunnels.claim(pending, Some(owner), None).is_err());
        assert!(a.tunnels.claim(keep, Some(owner), None).is_ok());
        let ticket = a.tunnels.issue(&link, Request::Interactive).unwrap();
        a.revoke_tunnels(None);
        assert!(a.tunnels.claim(ticket, None, Some(link.id)).is_err());
    }
    #[tokio::test]
    async fn paired_command_delivers_output_before_close() {
        let a = Temp::new();
        let b = Temp::new();
        establish(&a, &b).await;
        let left = a.best(&b.station.id).unwrap();
        let right = b.best(&a.station.id).unwrap();
        let id = b
            .tunnels
            .issue(&right, Request::Exec("printf paired; exit 17".into()))
            .unwrap();
        let (_, _, rx, action) = b.tunnels.claim(id, None, Some(right.id)).unwrap();
        let mut output = a
            .tunnels
            .channel(&left, id, Some(Uuid::new_v4()), Some(Uuid::new_v4()))
            .unwrap();
        timeout(Duration::from_secs(8), async {
            relay_terminal(&right, id, rx, action.unwrap()).await;
            right.send(&Message::CloseTerminal(id)).unwrap();
            let mut data = Vec::new();
            while let Some(part) = output.frames.recv().await {
                data.extend(part)
            }
            assert_eq!(data, b"\x0b\0\0\0\x06paired\x0d\0\0\0\x04\0\0\0\x11");
        })
        .await
        .unwrap();
    }
    #[tokio::test]
    async fn transport_moves_binary_in_both_directions_and_revoke_stops_it() {
        let a = Temp::new();
        let b = Temp::new();
        establish(&a, &b).await;
        let (mut source, ls) = UnixStream::pair().unwrap();
        let (mut target, rs) = UnixStream::pair().unwrap();
        let left = a.best(&b.station.id).unwrap();
        let right = b.best(&a.station.id).unwrap();
        let id = Uuid::new_v4();
        let l = a
            .tunnels
            .channel(&left, id, Some(Uuid::new_v4()), Some(Uuid::new_v4()))
            .unwrap();
        let r = b.tunnels.channel(&right, id, None, None).unwrap();
        let upload = tokio::spawn(async move { carry(&left, id, ls, l).await });
        let download = tokio::spawn(async move { carry(&right, id, rs, r).await });
        timeout(Duration::from_secs(4), async {
            let bytes = (0..190000usize)
                .map(|i| (i % 256) as u8)
                .collect::<Vec<_>>();
            let mut received = vec![0; bytes.len()];
            let (a, b) = tokio::join!(source.write_all(&bytes), target.read_exact(&mut received));
            a.unwrap();
            b.unwrap();
            assert_eq!(received, bytes);
            target.write_all(b"terminal-output\r\n").await.unwrap();
            source.read_exact(&mut received[..17]).await.unwrap();
            assert_eq!(&received[..17], b"terminal-output\r\n");
        })
        .await
        .unwrap();
        b.revoke_tunnels(None);
        timeout(Duration::from_secs(2), download)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        upload.abort();
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_stalled_tunnel_does_not_drop_bytes_or_block_other_channels() {
        let a = Temp::new();
        let b = Temp::new();
        establish(&a, &b).await;
        let left = a.best(&b.station.id).unwrap();
        let right = b.best(&a.station.id).unwrap();
        let id = Uuid::new_v4();
        let l = a
            .tunnels
            .channel(&left, id, Some(Uuid::new_v4()), None)
            .unwrap();
        let r = b.tunnels.channel(&right, id, None, None).unwrap();
        let credit = l.credit.clone().unwrap();
        let (mut source, ls) = tokio::io::duplex(8192);
        let (mut target, rs) = tokio::io::duplex(1024);
        let link = left.clone();
        let upload = tokio::spawn(async move { carry(&link, id, ls, l).await });
        let link = right.clone();
        let download = tokio::spawn(async move { carry(&link, id, rs, r).await });
        let payload: Vec<_> = (0..4 * 1024 * 1024).map(|i| (i % 251) as u8).collect();
        let expected = payload.clone();
        let writer = tokio::spawn(async move {
            source.write_all(&payload).await.unwrap();
            source
        });
        let blocked = || async {
            timeout(Duration::from_secs(4), async {
                while credit.available_permits() > 0 {
                    tokio::time::sleep(Duration::from_millis(2)).await;
                }
            })
            .await
            .unwrap();
        };
        blocked().await;
        assert!(!writer.is_finished());
        let other = Uuid::new_v4();
        let mut side = b.tunnels.channel(&right, other, None, None).unwrap();
        left.send_frame(5, other, b"another chat").await.unwrap();
        assert_eq!(
            timeout(Duration::from_secs(2), side.frames.recv())
                .await
                .unwrap()
                .unwrap(),
            b"another chat"
        );
        let mut bytes = vec![0; expected.len()];
        timeout(Duration::from_secs(12), target.read_exact(&mut bytes))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(bytes, expected);
        let mut source = writer.await.unwrap();
        let writing = tokio::spawn(async move { source.write_all(&expected).await });
        blocked().await;
        b.revoke_tunnels(None);
        timeout(Duration::from_secs(2), download)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        a.tunnels.lost(left.id);
        timeout(Duration::from_secs(2), upload)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        assert!(writing.await.unwrap().is_err());
    }
}
