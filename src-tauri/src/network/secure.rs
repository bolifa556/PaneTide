//! The same authenticated stream is used on LAN, through an SSH account, and
//! inside the optional internet transport. An advertised address is never a
//! credential. No request is parsed before identity verification.
use super::*;
use snow::{Builder, TransportState};
use spake2::{Ed25519Group, Identity, Password, Spake2};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use zeroize::Zeroizing;

pub const MAX: usize = 60 * 1024;
const PROLOGUE: &[u8] = b"dev.panetide.link/v1";
pub type Key = Zeroizing<[u8; 32]>;
pub enum Auth {
    Known,
    Pair {
        code: Zeroizing<String>,
        token: Uuid,
        attempt: Uuid,
    },
    Account {
        key: Key,
        device: String,
        owner: Uuid,
    },
}

pub fn identity(dir: &std::path::Path, id: &str) -> Result<Key, String> {
    #[cfg(all(target_os = "macos", not(test)))]
    {
        #[cfg(all(debug_assertions, feature = "ui-tests"))]
        if crate::qa::disposable() {
            // The disposable fixture must not touch the login keychain.
            return generate();
        }
        use security_framework::passwords::{get_generic_password, set_generic_password};
        let _ = dir;
        const SERVICE: &str = "dev.panetide.desktop.node.v1";
        match get_generic_password(SERVICE, id) {
            Ok(buf) => {
                let data = Zeroizing::new(buf);
                return Ok(Zeroizing::new(
                    data.as_slice().try_into().map_err(|_| "本机配对密钥无效")?,
                ));
            }
            Err(e) if e.code() == -25300 => {}
            Err(_) => return Err("请解锁登录钥匙串以使用设备互联".into()),
        }
        let secret = generate()?;
        set_generic_password(SERVICE, id, &secret[..]).map_err(|_| "无法保存设备密钥到钥匙串")?;
        Ok(secret)
    }
    #[cfg(any(not(target_os = "macos"), test))]
    {
        let _ = id;
        let path = dir.join(if id.ends_with(".internet") {
            "network-key.json"
        } else {
            "node-key.json"
        });
        if path.exists() {
            let value: Option<[u8; 32]> = station::read(&path)?;
            return Ok(Zeroizing::new(value.ok_or("设备密钥不可用")?));
        }
        let secret = generate()?;
        station::save(&path, &*secret)?;
        Ok(secret)
    }
}
fn generate() -> Result<Key, String> {
    let keys = Builder::new("Noise_XX_25519_ChaChaPoly_SHA256".parse().unwrap())
        .generate_keypair()
        .map_err(|_| "无法生成本机配对密钥")?;
    let private = Zeroizing::new(keys.private);
    Ok(Zeroizing::new(
        private.as_slice().try_into().map_err(|_| "密钥长度错误")?,
    ))
}

async fn frame<R: AsyncRead + Unpin>(read: &mut R, limit: usize) -> Result<Vec<u8>, String> {
    let len = read.read_u16().await.map_err(|_| "连接已断开")? as usize;
    if len == 0 || len > limit {
        return Err("设备消息长度无效".into());
    }
    let mut data = vec![0; len];
    read.read_exact(&mut data)
        .await
        .map_err(|_| "设备消息不完整")?;
    Ok(data)
}
async fn send<W: AsyncWrite + Unpin>(write: &mut W, data: &[u8]) -> Result<(), String> {
    let len = u16::try_from(data.len()).map_err(|_| "设备消息过大")?;
    write.write_u16(len).await.map_err(|_| "连接已断开")?;
    write.write_all(data).await.map_err(|_| "发送失败")?;
    write.flush().await.map_err(|_| "通道已关闭".to_string())
}
pub struct Secure<R, W> {
    pub reader: R,
    pub writer: W,
    pub cipher: Arc<Mutex<TransportState>>,
    pub pin: [u8; 32],
}
pub type Cipher = Arc<Mutex<TransportState>>;
pub async fn write<W: AsyncWrite + Unpin>(w: &mut W, c: &Cipher, msg: &[u8]) -> Result<(), String> {
    if msg.len() > MAX {
        return Err("消息过长".into());
    }
    let mut buf = vec![0; msg.len() + 16];
    let n = c
        .lock()
        .unwrap()
        .write_message(msg, &mut buf)
        .map_err(|_| "加密失败")?;
    send(w, &buf[..n]).await
}
pub async fn read<R: AsyncRead + Unpin>(r: &mut R, c: &Cipher) -> Result<Vec<u8>, String> {
    let data = frame(r, MAX + 16).await?;
    let mut out = vec![0; data.len()];
    let n = c
        .lock()
        .unwrap()
        .read_message(&data, &mut out)
        .map_err(|_| "设备消息验证失败")?;
    out.truncate(n);
    Ok(out)
}
impl<R: AsyncRead + Unpin, W: AsyncWrite + Unpin> Secure<R, W> {
    pub async fn exchange<T: Serialize + serde::de::DeserializeOwned>(
        &mut self,
        v: &T,
    ) -> Result<T, String> {
        let data = serde_json::to_vec(v).map_err(|_| "无法编码设备消息")?;
        let (_, body) = tokio::try_join!(
            write(&mut self.writer, &self.cipher, &data),
            read(&mut self.reader, &self.cipher)
        )?;
        serde_json::from_slice(&body).map_err(|_| "设备版本不兼容".into())
    }
}
pub async fn authenticate<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    mut reader: R,
    mut writer: W,
    outgoing: bool,
    secret: &Key,
    auth: &Auth,
) -> Result<Secure<R, W>, String> {
    let fail = "设备验证失败，请核对配对码";
    let psk = match auth {
        Auth::Known => None,
        Auth::Pair { code, .. } => {
            let a = Identity::new(b"PaneTide/1/join");
            let b = Identity::new(b"PaneTide/1/offer");
            let pass = Password::new(code.as_bytes());
            let (state, first) = if outgoing {
                Spake2::<Ed25519Group>::start_a(&pass, &a, &b)
            } else {
                Spake2::<Ed25519Group>::start_b(&pass, &a, &b)
            };
            let (_, second) = tokio::try_join!(send(&mut writer, &first), frame(&mut reader, 128))?;
            let key = Zeroizing::new(state.finish(&second).map_err(|_| fail)?);
            Some(Zeroizing::new(key.as_slice().try_into().map_err(|_| fail)?))
        }
        Auth::Account { key, .. } => Some(key.clone()),
    };
    let suite = if psk.is_some() {
        "Noise_XXpsk3_25519_ChaChaPoly_SHA256"
    } else {
        "Noise_XX_25519_ChaChaPoly_SHA256"
    };
    let mut builder = Builder::new(suite.parse().map_err(|_| fail)?)
        .local_private_key(&secret[..])
        .map_err(|_| fail)?
        .prologue(PROLOGUE)
        .map_err(|_| fail)?;
    if let Some(key) = &psk {
        builder = builder.psk(3, key).map_err(|_| fail)?;
    }
    let mut state = if outgoing {
        builder.build_initiator()
    } else {
        builder.build_responder()
    }
    .map_err(|_| fail)?;
    let mut buf = [0u8; 512];
    for pass in 0..3 {
        if outgoing == (pass % 2 == 0) {
            let n = state.write_message(&[], &mut buf).map_err(|_| fail)?;
            send(&mut writer, &buf[..n]).await?;
        } else {
            let data = frame(&mut reader, 512).await?;
            if state.read_message(&data, &mut buf).map_err(|_| fail)? != 0 {
                return Err(fail.into());
            }
        }
    }
    let pin = state
        .get_remote_static()
        .ok_or(fail)?
        .try_into()
        .map_err(|_| fail)?;
    let mut io = Secure {
        reader,
        writer,
        pin,
        cipher: Arc::new(Mutex::new(state.into_transport_mode().map_err(|_| fail)?)),
    };
    let ready: u8 = io.exchange(&1u8).await?;
    if ready != 1 {
        return Err(fail.into());
    }
    Ok(io)
}
