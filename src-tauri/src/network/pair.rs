use super::*;
use rand_core::{OsRng, RngCore};
use zeroize::Zeroizing;
const ALPHABET: &[u8] = b"23456789ABCDEFGHJKLMNPQRSTUVWXYZ";

pub struct Pair {
    pub token: Uuid,
    pub offer: bool,
    pub code: Zeroizing<String>,
    pub deadline: Instant,
    pub attempts: u8,
    pub notice: String,
    pub session: Uuid,
    pub checking: u8,
    pub name: Option<String>,
    pub connecting: bool,
    pub(super) active: Option<Uuid>,
}
impl Pair {
    pub fn new(code: Option<String>) -> Result<Self, String> {
        let offer = code.is_none();
        let mut value = code
            .map(|s| {
                s.chars()
                    .filter(|c| *c != '-' && !c.is_whitespace())
                    .collect::<String>()
                    .to_ascii_uppercase()
            })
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
            deadline: Instant::now() + Duration::from_secs(600),
            attempts: 0,
            session: Uuid::new_v4(),
            checking: 0,
            name: None,
            notice: String::new(),
            connecting: false,
            active: None,
        })
    }
    pub fn valid(&self) -> bool {
        self.deadline > Instant::now() && self.attempts < 5
    }
    pub fn renewable(&self) -> bool {
        self.offer && !self.valid() && self.checking == 0 && self.active.is_none()
    }
    pub fn view(&self) -> Value {
        json!({"mode":if self.offer{"offer"}else{"join"},"code":&*self.code,
 "expires":profile::now()+self.deadline.saturating_duration_since(Instant::now()).as_millis() as u64,"notice":self.notice,
 "dialFailed":self.notice == internet::DIAL_FAILED,
 "name":self.name,"checking":self.checking>0,"session":self.session,"connecting":self.connecting})
    }
}
impl Node {
    pub(super) fn connecting(&self) {
        let mut pair = self.pair.lock().unwrap();
        if let Some(p) = pair
            .as_mut()
            .filter(|p| p.valid() && !p.connecting && p.checking == 0)
        {
            p.connecting = true;
            p.notice.clear();
            drop(pair);
            self.changed();
        }
    }
    pub fn pairing(&self, outgoing: bool) -> Result<secure::Auth, String> {
        let pair = self.pair.lock().unwrap();
        let p = pair
            .as_ref()
            .filter(|p| p.valid() && p.offer != outgoing && p.active.is_none())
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
            p.checking = p.checking.saturating_sub(1);
            // A late failure on another route cannot cancel the authenticated peer.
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
            p.name = None;
            p.connecting = false;
            drop(pair);
            self.internet.updated.notify_one();
            self.changed()
        }
    }
    pub(super) fn begin_check(&self, token: Uuid) -> Result<(), String> {
        let mut pending = self.pair.lock().unwrap();
        let p = pending
            .as_mut()
            .filter(|p| p.token == token && p.valid() && p.active.is_none())
            .ok_or("配对码已失效")?;
        if p.checking >= 5 - p.attempts {
            return Err("正在验证设备".into());
        }
        p.checking += 1;
        p.notice.clear();
        drop(pending);
        self.changed();
        Ok(())
    }
    pub(super) async fn enroll<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
        &self,
        token: Uuid,
        attempt: Uuid,
        io: &mut secure::Secure<R, W>,
        name: &str,
    ) -> Result<Option<String>, String> {
        let cancel = self.pair_wake.notified();
        {
            let mut pending = self.pair.lock().unwrap();
            let p = pending
                .as_mut()
                .filter(|p| p.token == token && p.active.is_none() && p.attempts < 5)
                .ok_or("配对已取消")?;
            p.active = Some(attempt);
            p.name = Some(name.to_owned());
            p.notice.clear();
        }
        self.changed();
        // Keep the wire acknowledgement compatible with peers that still prompt.
        let exchange = async {
            if !io.exchange(&true).await? {
                return Err("对方已取消配对".to_string());
            }
            let ours = self.station.config().username;
            let theirs = io.exchange(&ours).await?;
            if ours.as_deref().is_none_or(str::is_empty) || ours != theirs {
                return Err("请在两台设备上使用相同的用户名".into());
            }
            Ok(ours)
        };
        tokio::select! {
            _ = cancel => Err("配对已取消".into()),
            result=tokio::time::timeout(Duration::from_secs(45),exchange)=>result.map_err(|_|"设备验证超时".to_string())?
        }
    }
}

#[tauri::command]
pub async fn station_pair(
    state: tauri::State<'_, Desktop>,
    action: String,
    code: Option<String>,
    device: Option<String>,
    session: Option<Uuid>,
) -> Result<(), String> {
    let node = state.node()?;
    match action.as_str() {
        "offer" | "join" | "renew" => {
            let session = session.ok_or("关联界面已关闭")?;
            if node
                .station
                .config()
                .username
                .as_deref()
                .is_none_or(str::is_empty)
            {
                return Err("请先登录 PaneTide".into());
            }
            let mut pending = Pair::new(if action == "join" {
                Some(code.ok_or("请输入完整的配对码")?)
            } else {
                None
            })?;
            pending.session = session;
            let token = pending.token;
            {
                let mut current = node.pair.lock().unwrap();
                if action != "offer" {
                    let Some(previous) = current.as_ref().filter(|p| p.session == session) else {
                        return Ok(());
                    };
                    if action == "renew" && !previous.renewable() {
                        return Ok(());
                    }
                    if action == "join" && (previous.active.is_some() || previous.checking > 0) {
                        return Err("正在验证设备".into());
                    }
                    if action == "join" && previous.offer && previous.code == pending.code {
                        return Err("请输入另一台设备的配对码".into());
                    }
                }
                node.pair_wake.notify_waiters();
                *current = Some(pending);
            }
            if let Err(e) = node.prepare_key().await {
                let mut current = node.pair.lock().unwrap();
                if current.as_ref().is_some_and(|p| p.token == token) {
                    current.take();
                }
                return Err(e);
            }
            node.start_network();
            let weak = Arc::downgrade(&node);
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_secs(600)).await;
                if let Some(n) = weak.upgrade() {
                    if n.pair
                        .lock()
                        .unwrap()
                        .as_ref()
                        .is_some_and(|p| p.token == token)
                    {
                        n.changed();
                        n.wake.notify_one();
                        n.internet.updated.notify_one();
                    }
                }
            });
        }
        "cancel" => {
            let mut pair = node.pair.lock().unwrap();
            if pair.as_ref().is_some_and(|p| Some(p.session) == session) {
                pair.take();
                node.pair_wake.notify_waiters();
            }
        }
        "forget" => node.forget(&device.ok_or("请选择设备")?)?,
        _ => return Err("无效的设备操作".into()),
    }
    node.changed();
    node.wake.notify_one();
    node.internet.updated.notify_one();
    Ok(())
}
