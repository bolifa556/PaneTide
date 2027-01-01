use super::*;
use rand_core::{OsRng, RngCore};
use tokio::sync::oneshot;
use zeroize::Zeroizing;
const ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

pub struct Pair {
    pub token: Uuid,
    pub offer: bool,
    pub code: Zeroizing<String>,
    pub deadline: Instant,
    pub attempts: u8,
    pub notice: String,
    pub candidate: Option<(String, oneshot::Sender<bool>)>,
    pub personal: bool,
    pub waiting: bool,
    pub direct: bool,
    pub(super) active: Option<Uuid>,
}
impl Pair {
    pub fn new(code: Option<String>) -> Result<Self, String> {
        let offer = code.is_none();
        let mut value = code
            .map(|s| s.trim().replace(['-', ' '], "").to_ascii_uppercase())
            .unwrap_or_else(|| {
                let mut s = format!("{}", 1000 + OsRng.next_u32() % 9000);
                for _ in 0..8 {
                    s.push(ALPHABET[(OsRng.next_u32() as usize) % ALPHABET.len()] as char)
                }
                s
            });
        if !value.is_ascii()
            || value.len() != 12
            || !value.as_bytes()[..4].iter().all(u8::is_ascii_digit)
            || !value.as_bytes()[4..].iter().all(|c| ALPHABET.contains(c))
        {
            return Err("请输入完整的配对码".into());
        }
        value.insert(8, '-');
        value.insert(4, '-');
        Ok(Self {
            token: Uuid::new_v4(),
            code: Zeroizing::new(value),
            offer,
            deadline: Instant::now() + Duration::from_secs(300),
            attempts: 0,
            candidate: None,
            notice: String::new(),
            personal: false,
            waiting: false,
            direct: false,
            active: None,
        })
    }
    pub fn valid(&self) -> bool {
        self.deadline > Instant::now() && self.attempts < 5
    }
    pub fn view(&self) -> Value {
        json!({"mode":if self.offer{"offer"}else{"join"},"code":&*self.code,
 "expires":profile::now()+self.deadline.saturating_duration_since(Instant::now()).as_millis() as u64,"notice":self.notice,
 "dialFailed":self.notice == internet::DIAL_FAILED,
 "name":self.candidate.as_ref().map(|c|&c.0),"waiting":self.waiting,"direct":self.direct})
    }
}
impl Node {
    pub fn pairing(&self, outgoing: bool) -> Result<secure::Auth, String> {
        let pair = self.pair.lock().unwrap();
        let p = pair
            .as_ref()
            .filter(|p| p.valid() && p.offer != outgoing && !p.waiting && p.candidate.is_none())
            .ok_or("配对码已失效")?;
        Ok(secure::Auth::Pair {
            token: p.token,
            code: p.code.clone(),
            attempt: Uuid::new_v4(),
        })
    }
    pub fn failed(&self, token: Uuid, attempt: Uuid, notice: &str) {
        let mut pair = self.pair.lock().unwrap();
        if let Some(p) = pair.as_mut().filter(|p| p.token == token) {
            // A racing LAN/Internet handshake must never dismiss another prompt.
            if p.active.is_some_and(|id| id != attempt) {
                return;
            }
            p.active = None;
            p.attempts = p.attempts.saturating_add(1);
            if p.attempts >= 5 {
                p.deadline = Instant::now();
            }
            p.notice = if p.attempts >= 5 {
                "尝试次数过多，请重新生成配对码".into()
            } else {
                notice.into()
            };
            p.candidate = None;
            p.waiting = false;
            drop(pair);
            self.internet.updated.notify_one();
            self.changed()
        }
    }
    pub async fn confirm<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
        &self,
        token: Uuid,
        attempt: Uuid,
        io: &mut secure::Secure<R, W>,
        name: &str,
    ) -> Result<(), String> {
        let (tx, rx) = oneshot::channel();
        let limit = {
            let mut pair = self.pair.lock().unwrap();
            let p = pair
                .as_mut()
                .filter(|p| p.token == token && p.valid() && p.candidate.is_none() && !p.waiting)
                .ok_or("配对已取消")?;
            p.active = Some(attempt);
            p.candidate = Some((name.to_owned(), tx));
            p.notice.clear();
            p.deadline.saturating_duration_since(Instant::now())
        };
        self.changed();
        let cancel = self.pair_wake.notified();
        let confirmation = async {
            let allow = rx.await.unwrap_or(false);
            let theirs = io.exchange(&allow).await?;
            if !allow || !theirs {
                return Err("对方已取消配对".to_string());
            }
            if !self
                .pair
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|p| p.token == token && p.valid())
            {
                return Err("配对码已失效".into());
            }
            Ok(())
        };
        tokio::select! {
            _ = cancel => Err("配对已取消".into()),
            result = tokio::time::timeout(limit,confirmation) => result.map_err(|_|"配对码已过期".to_string())?
        }
    }
}

#[tauri::command]
pub async fn station_pair(
    state: tauri::State<'_, Desktop>,
    action: String,
    code: Option<String>,
    device: Option<String>,
) -> Result<(), String> {
    let node = state.node()?;
    match action.as_str() {
        "offer" | "join" => {
            let pending = Pair::new(if action == "join" {
                Some(code.ok_or("请输入配对码")?)
            } else {
                None
            })?;
            let token = pending.token;
            node.prepare_key().await?;
            node.pair_wake.notify_waiters();
            *node.pair.lock().unwrap() = Some(pending);
            node.start_network();
            let weak = Arc::downgrade(&node);
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(301)).await;
                if let Some(n) = weak.upgrade() {
                    let mut pair = n.pair.lock().unwrap();
                    if pair.as_ref().is_some_and(|p| p.token == token) {
                        pair.take();
                        drop(pair);
                        n.changed();
                        n.wake.notify_one();
                        n.internet.updated.notify_one();
                    }
                }
            });
        }
        "direct" => {
            let mut pending = node.pair.lock().unwrap();
            let p = pending
                .as_mut()
                .filter(|p| p.valid() && p.candidate.is_none() && !p.waiting)
                .ok_or("请重新配对")?;
            p.notice.clear();
            p.direct = true;
        }
        "accept" => {
            let mut pending = node.pair.lock().unwrap();
            let p = pending
                .as_mut()
                .filter(|p| p.valid())
                .ok_or("配对码已过期")?;
            let (_, tx) = p.candidate.take().ok_or("请等待对方连接")?;
            p.personal = true;
            tx.send(true).map_err(|_| "对方已断开")?;
            p.waiting = true;
        }
        "cancel" => {
            node.pair.lock().unwrap().take();
            node.pair_wake.notify_waiters();
        }
        "direct-on" | "direct-off" => {
            node.set_direct(&device.ok_or("请选择设备")?, action == "direct-on")?
        }
        "forget" => node.forget(&device.ok_or("请选择设备")?)?,
        _ => return Err("无效的设备操作".into()),
    }
    node.changed();
    node.wake.notify_one();
    node.internet.updated.notify_one();
    Ok(())
}
