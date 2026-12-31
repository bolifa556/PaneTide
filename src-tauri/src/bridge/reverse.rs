//! Single-use terminal grants bind an approved action to a revocable, already authenticated stream.
use super::*;
use std::{net::Shutdown, time::Instant};

struct Grant {
    chat: Uuid,
    at: Instant,
    action: crate::endpoint::Request,
}
struct Pipe {
    chat: Uuid,
    client: crate::ipc::Stream,
}
impl Drop for Pipe {
    fn drop(&mut self) {
        let _ = self.client.shutdown(Shutdown::Both);
    }
}
#[derive(Default)]
pub(super) struct Gate {
    grants: HashMap<Uuid, Grant>,
    live: HashMap<Uuid, Pipe>,
}
impl Gate {
    pub(super) fn issue(
        &mut self,
        chat: Uuid,
        output: &mut Output,

        action: crate::endpoint::Request,
    ) -> Result<(), String> {
        self.grants
            .retain(|_, g| g.at.elapsed() < Duration::from_secs(20));
        let mut info: Value = serde_json::from_str(&output.text).map_err(|_| "终端设备信息无效")?;
        if self.grants.len() + self.live.len() >= 16 {
            return Err("本机终端繁忙，请关闭空闲会话后重试".into());
        }
        let ticket = Uuid::new_v4();
        self.grants.insert(
            ticket,
            Grant {
                chat,
                at: Instant::now(),
                action,
            },
        );
        info["reverse"] = json!(ticket);
        output.text = info.to_string();
        Ok(())
    }
    fn claim(
        &mut self,
        ticket: Uuid,
        client: &crate::ipc::Stream,
    ) -> std::io::Result<crate::endpoint::Request> {
        let g = self
            .grants
            .remove(&ticket)
            .filter(|g| g.at.elapsed() < Duration::from_secs(20) && self.live.len() < 16)
            .ok_or(std::io::ErrorKind::PermissionDenied)?;
        self.live.insert(
            ticket,
            Pipe {
                chat: g.chat,
                client: client.try_clone()?,
            },
        );
        Ok(g.action)
    }
    pub(super) fn revoke(&mut self, chat: Option<Uuid>) {
        if let Some(id) = chat {
            self.grants.retain(|_, g| g.chat != id);
            self.live.retain(|_, p| p.chat != id);
        } else {
            self.grants.clear();
            self.live.clear();
        }
    }
}
impl Bridge {
    pub(crate) fn revoke_chat(&self, chat: Uuid) {
        let mut inner = self.0.lock().unwrap();
        if let Some(link) = inner.link.as_mut() {
            link.gate.revoke(Some(chat))
        }
    }
    pub(super) fn authorize_terminal(
        &self,
        owner: Uuid,
        chat: Uuid,
        output: &mut Output,

        action: crate::endpoint::Request,
    ) -> Result<(), String> {
        let mut inner = self.0.lock().unwrap();
        if inner.config.is_none()
            || inner.route != owner
            || !inner.permissions.online
            || !inner
                .permissions
                .installed
                .get(&Plugin::Terminal)
                .is_some_and(|o| o.terminal_enabled)
        {
            return Err("终端控制授权已失效".into());
        }
        inner
            .link
            .as_mut()
            .ok_or("反向通道未连接")?
            .gate
            .issue(chat, output, action)
    }
    pub(super) fn reverse(
        &self,
        ticket: Uuid,
        mut stream: crate::ipc::Stream,
    ) -> std::io::Result<()> {
        use std::io::Write;
        if !self
            .0
            .lock()
            .unwrap()
            .link
            .as_ref()
            .is_some_and(|l| l.gate.grants.contains_key(&ticket))
        {
            return Err(std::io::ErrorKind::PermissionDenied.into());
        }
        stream.set_read_timeout(None)?;
        let action = self
            .0
            .lock()
            .unwrap()
            .link
            .as_mut()
            .ok_or(std::io::ErrorKind::NotConnected)?
            .gate
            .claim(ticket, &stream)?;
        let result = stream
            .write_all(b"1")
            .and_then(|_| stream.set_write_timeout(None))
            .and_then(|_| stream.set_nonblocking(true));
        let weak = Arc::downgrade(&self.0);
        tauri::async_runtime::spawn(async move {
            if result.is_ok() {
                if let Ok(client) = crate::ipc::AsyncStream::from_std(stream) {
                    crate::endpoint::serve(client, action).await;
                }
            }
            if let Some(inner) = weak.upgrade() {
                if let Some(link) = inner.lock().unwrap().link.as_mut() {
                    link.gate.live.remove(&ticket);
                }
            }
        });
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use std::io::{Read, Write};
    #[test]
    fn revoke_drops_existing_stream_and_unused_grants_only_for_that_chat() {
        let mut gate = Gate::default();
        let chat = Uuid::new_v4();
        let other = Uuid::new_v4();
        let mut grant = |id| {
            let mut output = Output::from("{}".to_owned());
            gate.issue(id, &mut output, crate::endpoint::Request::Interactive)
                .unwrap();
            let data: Value = serde_json::from_str(&output.text).unwrap();
            Uuid::parse_str(data["reverse"].as_str().unwrap()).unwrap()
        };
        let token = grant(chat);
        let unused = grant(chat);
        let keep = grant(other);
        let (client, mut peer) = crate::ipc::Stream::pair().unwrap();
        gate.claim(token, &client).unwrap();
        assert!(gate.claim(token, &client).is_err());
        peer.write_all(b"x").unwrap();
        gate.revoke(Some(chat));

        peer.set_read_timeout(Some(Duration::from_secs(1))).unwrap();
        assert_eq!(peer.read(&mut [0]).unwrap(), 0);

        assert!(!gate.grants.contains_key(&unused));
        assert!(gate.grants.contains_key(&keep));
    }
}
