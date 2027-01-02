// The signed reader has a stable code identity across application releases.
// Embed it in the main executable so older updaters can still install the app.
use std::{
    fs,
    io::{self, Read, Write},
    net::Shutdown,
    os::{
        fd::OwnedFd,
        unix::{
            fs::{MetadataExt, OpenOptionsExt},
            net::UnixStream,
        },
    },
    path::PathBuf,
    process::{Command, Stdio},
    sync::Mutex,
};

const READER: &[u8] = include_bytes!(env!("PANETIDE_VAULT"));
const HASH: &str = concat!(env!("PANETIDE_VAULT_HASH"), "\0");
const UNAVAILABLE: &str = "无法连接钥匙串，请重新打开 PaneTide";

extern "C" {
    fn panetide_check_vault(pid: i32, hash: *const std::ffi::c_char) -> i32;
}

fn reader() -> io::Result<PathBuf> {
    let base =
        crate::storage::location().ok_or_else(|| io::Error::other("no application directory"))?;
    if base.is_symlink() || base.parent().is_none_or(|d| d.is_symlink()) || !base.is_dir() {
        return Err(io::ErrorKind::InvalidInput.into());
    }
    let path = base.join("PaneTide Keychain");
    if path.symlink_metadata().is_ok_and(|m| {
        m.is_file()
            && m.mode() & 0o7777 == 0o700
            && m.nlink() == 1
            && m.len() == READER.len() as u64
    }) && fs::read(&path)?.as_slice() == READER
    {
        return Ok(path);
    }
    let tmp = base.join(format!("vault-{}.tmp", std::process::id()));
    let mut writer = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o700)
        .open(&tmp)?;
    let result = writer.write_all(READER).and_then(|_| writer.sync_all());
    drop(writer);
    result
        .and_then(|_| fs::rename(&tmp, &path))
        .inspect_err(|_| {
            let _ = fs::remove_file(&tmp);
        })?;
    Ok(path)
}

// A single private socket, no listener or background service. One operation
// per process keeps secrets out of command lines, logs and the environment.
fn exchange(op: u8, service: &str, key: &str, value: &[u8]) -> io::Result<(i32, Vec<u8>)> {
    static SERIAL: Mutex<()> = Mutex::new(());
    let _guard = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let namespace = match service {
        "dev.panetide.desktop.login.v1" => 0,
        "dev.panetide.desktop.node.v1" => 1,
        _ => return Err(io::ErrorKind::InvalidInput.into()),
    };
    let len = u8::try_from(key.len()).map_err(|_| io::ErrorKind::InvalidInput)?;
    let (mut conn, peer) = UnixStream::pair()?;
    let mut child = Command::new(reader()?)
        .env_clear()
        .current_dir("/")
        .stdin(Stdio::from(OwnedFd::from(peer)))
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()?;
    // SAFETY: the child PID cannot be recycled before wait(), and HASH is
    // a NUL-terminated ASCII string with static lifetime.
    let verified = unsafe { panetide_check_vault(child.id() as i32, HASH.as_ptr().cast()) } == 1;
    if !verified {
        let _ = child.kill();
        let _ = child.wait();
        return Err(io::ErrorKind::PermissionDenied.into());
    }
    let result = (|| {
        conn.write_all(&[op, namespace, len])?;
        conn.write_all(key.as_bytes())?;
        conn.write_all(value)?;
        conn.shutdown(Shutdown::Write)?;
        let mut status = [0; 4];
        conn.read_exact(&mut status)?;
        let mut bytes = Vec::new();
        conn.read_to_end(&mut bytes)?;
        Ok((i32::from_ne_bytes(status), bytes))
    })();
    drop(conn);
    if !child.wait()?.success() {
        return Err(io::Error::other("keychain reader exited"));
    }
    result
}

pub fn read(service: &str, key: &str) -> Result<Option<Vec<u8>>, String> {
    match exchange(0, service, key, &[]).map_err(|_| UNAVAILABLE)? {
        (0, data) => Ok(Some(data)),
        (-25300, _) => Ok(None),
        _ => Err("请解锁登录钥匙串后重试".into()),
    }
}
pub fn save(service: &str, key: &str, data: &[u8]) -> Result<(), String> {
    match exchange(1, service, key, data).map_err(|_| UNAVAILABLE)?.0 {
        0 => Ok(()),
        _ => Err("无法保存到登录钥匙串".into()),
    }
}
pub fn remove(service: &str, key: &str) -> Result<(), String> {
    match exchange(2, service, key, &[]).map_err(|_| UNAVAILABLE)?.0 {
        0 | -25300 => Ok(()),
        _ => Err("无法清除自动登录，请解锁钥匙串后再退出。".into()),
    }
}
