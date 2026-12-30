// SSH_ASKPASS connects to the private socket of one foreground master.
// No password is written to disk, command-line arguments or the environment.
use std::{
    collections::HashMap,
    sync::{mpsc, LazyLock, Mutex},
    time::Duration,
};
use tauri::Emitter;
use uuid::Uuid;
use zeroize::Zeroizing;
type Answer = Option<Zeroizing<String>>;
static PENDING: LazyLock<Mutex<HashMap<Uuid, mpsc::Sender<Answer>>>> =
    LazyLock::new(Default::default);
#[tauri::command]
pub fn ssh_reply(id: Uuid, value: Option<String>) -> Result<(), String> {
    let tx = PENDING.lock().unwrap().remove(&id).ok_or("验证已过期")?;
    tx.send(value.map(Zeroizing::new))
        .map_err(|_| "连接已结束".into())
}
fn ask(host: &str, prompt: &str) -> Result<Zeroizing<String>, String> {
    let app = crate::APP.get().ok_or("无法打开验证窗口")?;
    let id = Uuid::new_v4();
    let (tx, rx) = mpsc::channel();
    PENDING.lock().unwrap().insert(id, tx);
    let response = app
        .emit_to(
            "main",
            "ssh-challenge",
            serde_json::json!({"id":id,"host":host,"prompt":prompt}),
        )
        .ok()
        .and_then(|_| rx.recv_timeout(Duration::from_secs(90)).ok())
        .flatten();
    PENDING.lock().unwrap().remove(&id);
    let _ = app.emit_to("main", "ssh-finished", id);
    response.ok_or_else(|| "验证已取消或超时".into())
}
thread_local! {
 static MODE:std::cell::RefCell<(bool,Answer)>=const{std::cell::RefCell::new((false,None))};
}
pub fn scoped<T>(quiet: bool, password: Option<String>, f: impl FnOnce() -> T) -> T {
    struct Reset((bool, Answer));
    impl Drop for Reset {
        fn drop(&mut self) {
            MODE.set(std::mem::take(&mut self.0))
        }
    }
    let _guard = Reset(MODE.replace((quiet, password.map(Zeroizing::new))));
    f()
}
// Never send a saved first factor in response to an OTP or key passphrase.
fn password_prompt(prompt: &str) -> bool {
    let lower = prompt.trim().to_lowercase();
    matches!(lower.as_str(), "password:" | "密码：" | "密码:")
        || lower.ends_with("'s password:")
        || (lower.starts_with('(') && lower.ends_with(") password:"))
}
#[cfg(unix)]
pub struct Prompt {
    listener: std::os::unix::net::UnixListener,
    path: std::path::PathBuf,
    token: Uuid,
    host: String,
    quiet: bool,
    password: Answer,
}
#[cfg(unix)]
impl Drop for Prompt {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}
#[cfg(unix)]
impl Prompt {
    pub fn bind(
        dir: &std::path::Path,
        target: &crate::ssh::Target,
        command: &mut std::process::Command,
    ) -> Result<Self, String> {
        let path = dir.join("ask");
        let listener = std::os::unix::net::UnixListener::bind(&path).map_err(|e| e.to_string())?;
        listener.set_nonblocking(true).map_err(|e| e.to_string())?;
        let token = Uuid::new_v4();
        let (quiet, password) = MODE.take();
        let host = if target.alias.is_empty() {
            format!("{}@{}:{}", target.user, target.host, target.port)
        } else {
            target.alias.clone()
        };
        if target.password_login || password.is_some() {
            if !target.alias.is_empty() || !target.identity.is_empty() {
                return Err("密码仅用于手动输入的服务器".into());
            }
            command.args([
                "-oPasswordAuthentication=yes",
                "-oPubkeyAuthentication=no",
                "-oPreferredAuthentications=password,keyboard-interactive",
            ]);
        }
        command
            .env("PANETIDE_ASK_SOCKET", &path)
            .env("PANETIDE_ASK_TOKEN", token.to_string())
            .env("SSH_ASKPASS_REQUIRE", "force")
            .env(
                "SSH_ASKPASS",
                std::env::current_exe().map_err(|e| e.to_string())?,
            )
            .env("DISPLAY", ":0");
        Ok(Self {
            listener,
            path,
            token,
            host,
            quiet,
            password,
        })
    }
    pub fn poll(&mut self) -> Result<(), String> {
        use std::io::{Read, Write};
        let (mut stream, _) = match self.listener.accept() {
            Ok(pair) => pair,
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => return Ok(()),
            Err(e) => return Err(e.to_string()),
        };
        stream
            .set_read_timeout(Some(Duration::from_secs(2)))
            .map_err(|e| e.to_string())?;
        let mut s = String::new();
        (&mut stream)
            .take(2048)
            .read_to_string(&mut s)
            .map_err(|e| e.to_string())?;
        let (token, prompt) = s.split_once('\n').ok_or("验证请求无效")?;
        if token != self.token.to_string() {
            return Err("验证请求无效".into());
        }
        if self.quiet {
            return Err("需要验证身份".into());
        }
        let is_password = password_prompt(prompt);
        let secret = match self.password.take() {
            Some(p) if is_password => p,
            _ => ask(&self.host, prompt)?,
        };
        if secret.is_empty() || secret.contains(['\r', '\n', '\0']) {
            return Err("验证内容无效".into());
        }
        stream
            .write_all(secret.as_bytes())
            .map_err(|_| "验证连接已关闭".into())
    }
}
#[cfg(unix)]
pub fn helper(path: std::ffi::OsString) -> std::io::Result<()> {
    use std::io::{Read, Write};
    if std::env::var_os("SSH_ASKPASS_PROMPT").is_some() {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    let mut stream = std::os::unix::net::UnixStream::connect(path)?;
    let question: String = std::env::args_os()
        .nth(1)
        .unwrap_or_default()
        .to_string_lossy()
        .chars()
        .filter(|c| !c.is_control())
        .take(320)
        .collect();
    write!(
        stream,
        "{}\n{}",
        std::env::var("PANETIDE_ASK_TOKEN").unwrap_or_default(),
        question
    )?;
    stream.shutdown(std::net::Shutdown::Write)?;
    let mut value = Zeroizing::new(Vec::new());
    stream.take(8192).read_to_end(&mut value)?;
    if value.is_empty() {
        return Err(std::io::ErrorKind::Interrupted.into());
    }
    std::io::stdout().write_all(&value)
}

#[tauri::command]
pub fn dropped_key(name: String) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    {
        extern "C" {
            fn panetide_dropped_path(name: *const libc::c_char) -> *mut libc::c_char;
        }
        let file = std::ffi::CString::new(name.as_bytes()).map_err(|_| "文件名无效")?;
        // SAFETY: the native helper returns a strdup copy or null.
        unsafe {
            let raw = panetide_dropped_path(file.as_ptr());
            if !raw.is_null() {
                let path = std::ffi::CStr::from_ptr(raw).to_string_lossy().into_owned();
                libc::free(raw.cast());
                if std::path::Path::new(&path).is_file() {
                    return Ok(path);
                }
            }
        }
    }
    Err(format!("请选择文件 {name}"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn first_factor_is_not_an_otp() {
        for text in [
            "Password: ",
            "dev@host's password:",
            "(user@host) Password:",
        ] {
            assert!(password_prompt(text));
        }
        for text in [
            "One-time password:",
            "Verification code:",
            "Enter passphrase for key:",
            "动态密码：",
        ] {
            assert!(!password_prompt(text));
        }
    }
    #[test]
    fn silent_login_never_opens_a_prompt() {
        scoped(true, None, || assert!(MODE.with(|x| x.borrow().0)));
        assert!(!MODE.with(|x| x.borrow().0));
    }
}
