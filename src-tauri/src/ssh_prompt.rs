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
// OpenSSH presents an unknown host as a confirmation, not a credential.
// Changed host keys are rejected by OpenSSH before this prompt can run.
fn fingerprint(prompt: &str) -> Option<&str> {
    if !prompt.starts_with("The authenticity of host ")
        || !prompt.contains("Are you sure you want to continue connecting")
    {
        return None;
    }
    // OpenSSH 10.2 (Ubuntu 26.04) inserts a colon before the hash and
    // omits the trailing period. Keep the full confirmation and hash checks.
    let (_, rest) = prompt.split_once(" key fingerprint is")?;
    let rest = rest
        .strip_prefix(": ")
        .or_else(|| rest.strip_prefix(' '))?
        .strip_prefix("SHA256:")?;
    let value = rest.split(['.', ' ', '\n', '\r']).next()?;
    (value.len() == 43
        && value
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'+' || c == b'/'))
    .then_some(value)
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
            serde_json::json!({"id":id,"host":host,"prompt":prompt,"fingerprint":fingerprint(prompt)}),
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
pub struct Prompt {
    listener: crate::ipc::Listener,
    path: std::path::PathBuf,
    token: Uuid,
    host: String,
    quiet: bool,
    password: Answer,
}
impl Drop for Prompt {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}
impl Prompt {
    pub fn bind(
        dir: &std::path::Path,
        target: &crate::ssh::Target,
        command: &mut std::process::Command,
    ) -> Result<Self, String> {
        let path = dir.join("ask");
        let listener = crate::ipc::Listener::bind(&path).map_err(|e| e.to_string())?;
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
        // Only explicit, foreground connections may ask to trust a new
        // fingerprint. A saved host, alias or quiet reconnect stays strict.
        if !quiet && target.alias.is_empty() && crate::APP.get().is_some() {
            command.arg("-oStrictHostKeyChecking=ask");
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
            Err(e)
                if matches!(
                    e.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                ) =>
            {
                return Ok(())
            }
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
        let secret = if fingerprint(prompt).is_some() {
            let choice = ask(&self.host, prompt)?;
            if choice.as_str() != "yes" {
                return Err("尚未信任服务器指纹".into());
            }
            choice
        } else if password_prompt(prompt) {
            match self.password.take() {
                Some(p) => p,
                None => ask(&self.host, prompt)?,
            }
        } else {
            ask(&self.host, prompt)?
        };
        if secret.is_empty() || secret.contains(['\r', '\n', '\0']) {
            return Err("验证内容无效".into());
        }
        stream
            .write_all(secret.as_bytes())
            .map_err(|_| "验证连接已关闭".into())
    }
}
pub fn helper(path: std::ffi::OsString) -> std::io::Result<()> {
    use std::io::{Read, Write};
    let question: String = std::env::args_os()
        .nth(1)
        .unwrap_or_default()
        .to_string_lossy()
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(1024)
        .collect();
    let host = fingerprint(&question).is_some();
    if std::env::var_os("SSH_ASKPASS_PROMPT").is_some_and(|flag| flag != "confirm" || !host)
        || (question.starts_with("The authenticity of host ") && !host)
    {
        return Err(std::io::ErrorKind::PermissionDenied.into());
    }
    let mut stream = crate::ipc::connect(path)?;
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
    fn only_openssh_host_confirmation_has_a_fingerprint() {
        let fp = "X".repeat(43);
        let prompt=format!("The authenticity of host 'test' can't be established. ED25519 key fingerprint is SHA256:{fp}. Are you sure you want to continue connecting (yes/no/[fingerprint])?");
        assert_eq!(fingerprint(&prompt), Some(fp.as_str()));
        let current = format!(
            "The authenticity of host 'test' can't be established.\nED25519 key fingerprint is: SHA256:{fp}\nThis key is not known by any other names.\nAre you sure you want to continue connecting (yes/no/[fingerprint])? "
        );
        assert_eq!(fingerprint(&current), Some(fp.as_str()));
        assert!(fingerprint(&current.replace("SHA256:", "MD5:")).is_none());
        assert!(fingerprint(&current.replace("is: ", "is:: ")).is_none());
        assert!(fingerprint(&current.replace(&fp, &format!("{fp}X"))).is_none());
        assert!(!password_prompt(&prompt));
        assert!(fingerprint("password:").is_none());
        assert!(fingerprint(&prompt.replace(&fp, "invalid")).is_none());
        assert!(fingerprint(&prompt.replace("The authenticity", "Offending key")).is_none());
    }
    #[test]
    fn silent_login_never_opens_a_prompt() {
        scoped(true, None, || assert!(MODE.with(|x| x.borrow().0)));
        assert!(!MODE.with(|x| x.borrow().0));
    }
}
