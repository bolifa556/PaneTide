//! Only operation metadata leaves the worker.
//! No shell output, PTY keystrokes, query strings, forms, screen or page contents.
pub(crate) mod log;
use super::{now, AppHandle, Call, Emitter, Uuid};
pub(crate) use log::{purge_expired, History};
use serde::{Deserialize, Serialize};
use std::path::Path;
use tauri::Manager;

// Only the locally registered check, on the exact conversation, is omitted
// from history. A user command with the same shape remains a normal command.
static PROBES: std::sync::Mutex<std::collections::BTreeSet<(Uuid, String)>> =
    std::sync::Mutex::new(std::collections::BTreeSet::new());

pub(super) struct Probe(Uuid, pub String);
impl Probe {
    pub(super) fn start(chat: Uuid) -> Self {
        let marker = Uuid::new_v4().simple().to_string();
        PROBES
            .lock()
            .unwrap()
            .insert((chat, format!("echo {marker}")));
        Self(chat, marker)
    }
    fn take(chat: Uuid, command: &str) -> bool {
        command.starts_with("echo ") && PROBES.lock().unwrap().remove(&(chat, command.to_owned()))
    }
}
impl Drop for Probe {
    fn drop(&mut self) {
        PROBES
            .lock()
            .unwrap()
            .remove(&(self.0, format!("echo {}", self.1)));
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Summary {
    id: Uuid,
    chat_id: Uuid,
    tool: String,
    title: String,
    project: Option<String>,
    from: Option<String>,
    #[serde(skip)]
    started_at: Option<u64>,
    #[serde(skip)]
    check: bool,
}
#[derive(Serialize, Deserialize, Clone)]
pub(crate) struct ResultItem {
    #[serde(flatten)]
    summary: Summary,
    status: String,
    reason: Option<String>,
    time: u64,
    #[serde(
        rename = "durationMs",
        default,
        skip_serializing_if = "Option::is_none"
    )]
    duration: Option<u64>,
}

fn basename(text: &str) -> Option<&str> {
    let name = Path::new(text).file_name()?.to_str()?;
    let low = name.to_ascii_lowercase();
    if name.starts_with(['.', '-'])
        || name.len() > 80
        || !name
            .chars()
            .all(|c| c.is_alphanumeric() || " ._-".contains(c))
        || [
            "token",
            "secret",
            "password",
            "credential",
            "id_rsa",
            "private",
            "auth.",
            "api_key",
            "密钥",
            "密码",
            ".key",
            ".pem",
        ]
        .iter()
        .any(|k| low.contains(k))
    {
        return None;
    }
    Some(name)
}
// No model calls or captured keystrokes. Suppress the whole command
// when a secret or arbitrary payload may span more than one shell word.
fn command_title(raw: &str) -> String {
    if let Some(operation) = super::transfer::describe(raw) {
        return if operation.write {
            "接收文件".into()
        } else {
            "发送文件".into()
        };
    }
    let cmd = raw.trim();
    let lower = cmd.to_lowercase();
    if [
        "password",
        "passwd",
        "passphrase",
        "pwd=",
        "auth login",
        "proxy-user",
        "private_key",
        "private-key",
        "-----begin",
        "accesskey",
        ".env",
        "token",
        "secret",
        "credential",
        "private key",
        "api-key",
        "apikey",
        "api_key",
        "access_key",
        "authorization",
        "bearer ",
        "cookie",
        "sshpass",
        "--auth",
        "--user ",
        "--header",
        "--data",
        "--key ",
        " -p ",
        " -u ",
        " -h ",
        " -d ",
        "sk-",
        "ghp_",
        "github_pat_",
        "xox",
        "密钥",
        "密码",
        "<<",
        "?",
        "@",
        "base64",
        "id_rsa",
        "id_ed25519",
    ]
    .iter()
    .any(|s| lower.contains(s))
        || cmd
            .split_whitespace()
            .any(|w| w.contains('=') || w.len() > 160 || w.starts_with("-p") && w.len() > 3)
    {
        let command = cmd.split_whitespace().next().unwrap_or_default();
        return match command {
            "git" | "npm" | "cargo" | "curl" | "wget" | "docker" | "ssh" | "python" | "python3"
            | "mysql" | "psql" | "node" | "ls" | "cat" | "grep" | "rg" | "find" | "sed" => {
                format!("{command}（已隐藏参数）")
            }
            _ => "终端命令（已隐藏参数）".into(),
        };
    }
    let mut chars = cmd.chars();
    let mut title: String = chars
        .by_ref()
        .take(2048)
        .filter(|c| !c.is_control() || matches!(c, '\n' | '\t'))
        .collect();
    if chars.next().is_some() {
        title.push('…')
    }
    title
}
impl Summary {
    pub(super) fn new(id: Uuid, call: &Call, from: Option<&str>) -> Self {
        let args = &call.args;

        let title = match call.tool.as_str() {
            "terminal_connect" => args["command"]
                .as_str()
                .map(command_title)
                .unwrap_or_else(|| "交互式终端".into()),
            "browser_preview" => format!(
                "预览端口 {}",
                args["port"]
                    .as_str()
                    .and_then(|s| s.parse::<u16>().ok())
                    .unwrap_or_default()
            ),
            _ => String::new(),
        };
        let project = if call.tool == "terminal_connect" {
            args["cwd"].as_str().and_then(basename).map(str::to_owned)
        } else if call.tool.starts_with("browser_") {
            args["url"]
                .as_str()
                .and_then(|url| tauri::Url::parse(url).ok())
                .and_then(|u| u.host_str().map(str::to_owned))
        } else {
            args["app"]
                .as_str()
                .and_then(|v| v.split('.').next_back())
                .and_then(basename)
                .map(str::to_owned)
        };
        Self {
            id,
            chat_id: call.chat_id,
            tool: call.tool.clone(),
            title,

            project,
            from: from.map(str::to_owned),
            started_at: None,
            check: call.tool == "terminal_connect"
                && args["command"]
                    .as_str()
                    .is_some_and(|cmd| Probe::take(call.chat_id, cmd)),
        }
    }
    pub(super) fn target(&mut self, expected: Option<&serde_json::Value>) {
        if let Some(v) = expected {
            if matches!(self.tool.as_str(), "browser_click" | "desktop_press") {
                if let Some(label) = v["label"]
                    .as_str()
                    .or_else(|| v["node"]["name"].as_str())
                    .filter(|s| {
                        !s.is_empty()
                            && s.chars().count() <= 32
                            && !s.contains(['/', '@', '\\', '=', ':'])
                            && !s.chars().any(char::is_control)
                    })
                    .and_then(basename)
                {
                    self.title = format!("点击「{label}」")
                }
            }
            if let Some(site) = v["origin"]
                .as_str()
                .and_then(|s| tauri::Url::parse(s).ok())
                .and_then(|u| u.host_str().map(str::to_owned))
            {
                self.project = Some(site)
            } else if let Some(app) = v["app"]
                .as_str()
                .and_then(|s| s.split('.').next_back())
                .and_then(basename)
            {
                self.project = Some(app.to_owned());
            }
        }
    }
    pub(super) fn started(&mut self, app: &AppHandle, owner: Uuid) {
        if self.check {
            return;
        }
        self.started_at = Some(now());
        crate::background::activity(app, self.id, true);
        let mut event = serde_json::json!(&self);
        event["route"] = serde_json::json!(owner);
        let _ = app.emit_to("main", "panetide-running", event);
    }
    pub(super) fn finish(
        &self,
        app: &AppHandle,
        owner: Uuid,
        exit: Result<Option<i32>, &str>,
        cancelled: bool,
    ) {
        let ended = now();
        if self.started_at.is_some() {
            crate::background::activity(app, self.id, false);
            let _ = app.emit_to("main", "panetide-ended", self.id);
        }
        let Ok(d) = crate::servers::owner(app, owner) else {
            return;
        };
        let mut inner = d.bridge.0.lock().unwrap();
        inner.running.remove(&self.id);
        if inner.route != owner || self.check {
            return;
        }
        drop(inner);
        // Device-wide history lives in one encrypted slot. Never duplicate the
        // same receipt in each server's database.
        let root = app.state::<crate::Desktop>();
        let local = root.pool.owner();
        let _ = crate::bridge::ensure_history(&root);
        let log = root.bridge.0.lock().unwrap().history.clone();
        let (status, reason) = outcome(&self.tool, exit, cancelled);
        let item = ResultItem {
            summary: self.clone(),
            status: status.into(),
            reason,
            time: ended,
            duration: self.started_at.map(|t| ended.saturating_sub(t)),
        };
        let mut item = item;
        if owner != local && item.summary.from.is_none() {
            item.summary.from = d
                .session
                .lock()
                .unwrap()
                .as_ref()
                .filter(|s| s.conn.device.route == owner)
                .map(|s| {
                    let t = &s.conn.target;
                    if t.alias.is_empty() {
                        t.host.clone()
                    } else {
                        t.alias.clone()
                    }
                });
        }
        let saved = log.is_some_and(|log| log.append_if_active(&root.bridge, local, &item).is_ok());
        let _ = app.emit_to(
            "main",
            "panetide-receipt",
            serde_json::json!({
                "id": self.id,"route":owner,"tool":self.tool,"saved":saved
            }),
        );
    }
}
// Held by the approved terminal stream, including paired-device streams.
// Unclaimed tickets never create a running indicator or a success record.
#[derive(Debug)]
pub(crate) struct TerminalActivity {
    wake: std::sync::Arc<tokio::sync::Notify>,
    app: AppHandle,
    owner: Uuid,
    summary: Summary,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
}
impl TerminalActivity {
    pub(crate) fn new(app: &AppHandle, owner: Uuid, call: &Call, from: Option<&str>) -> Self {
        Self {
            app: app.clone(),
            owner,
            summary: Summary::new(Uuid::new_v4(), call, from),
            cancel: Default::default(),
            wake: Default::default(),
        }
    }
    pub(crate) fn start(&mut self) -> bool {
        let Ok(d) = crate::servers::owner(&self.app, self.owner) else {
            return false;
        };
        let mut inner = d.bridge.0.lock().unwrap();
        if inner.route != self.owner
            || inner.running.len() >= 8
            || !super::allowed(&inner.permissions, super::Plugin::Terminal)
        {
            return false;
        }
        inner.running.insert(
            self.summary.id,
            super::Running {
                wake: Some(self.wake.clone()),
                plugin: super::Plugin::Terminal,
                cancel: self.cancel.clone(),
            },
        );
        drop(inner);
        self.summary.started(&self.app, self.owner);
        true
    }
    pub(crate) async fn cancelled(&self) {
        self.wake.notified().await;
    }
    pub(crate) fn complete(&mut self, code: Option<u32>) {
        if self.summary.started_at.is_none() {
            return;
        }
        let (summary, app, owner) = (self.summary.clone(), self.app.clone(), self.owner);
        self.summary.started_at = None;
        let stopped = self.cancel.load(std::sync::atomic::Ordering::Acquire) || code == Some(130);
        tauri::async_runtime::spawn_blocking(move || {
            summary.finish(
                &app,
                owner,
                code.map(|v| Some(v as i32)).ok_or("连接断开"),
                stopped,
            )
        });
    }
}
impl Drop for TerminalActivity {
    fn drop(&mut self) {
        self.complete(None)
    }
}
fn outcome(
    tool: &str,
    result: Result<Option<i32>, &str>,
    cancelled: bool,
) -> (&'static str, Option<String>) {
    if cancelled {
        return ("stopped", None);
    }
    match result {
        Ok(Some(0))
            if matches!(
                tool,
                "desktop_key"
                    | "desktop_click"
                    | "desktop_drag"
                    | "desktop_open"
                    | "desktop_menu_press"
                    | "desktop_double_click"
                    | "desktop_right_click"
                    | "desktop_hover"
                    | "browser_download"
                    | "browser_upload"
                    | "browser_key"
                    | "browser_hover"
                    | "browser_reload"
                    | "browser_back"
                    | "browser_forward"
            ) =>
        {
            ("sent", None)
        }
        Ok(Some(0)) => ("success", None),
        Ok(Some(code)) => ("failed", Some(format!("命令退出码 {code}"))),
        Ok(None) => ("stopped", Some("进程收到了终止信号".into())),
        Err(err) if err.contains("用户拒绝") => ("denied", None),
        Err(err) if err.contains("超时") || err.contains("过期") => ("timeout", None),
        Err(err) if err.contains("停止") || err.contains("取消") || err.contains("撤销") => {
            ("stopped", None)
        }
        Err(err) => {
            let reason = if err.contains("工作区") || err.contains("目录") {
                "工作目录不可用，请重新选择。"
            } else if err.contains("连接") || err.contains("断开") {
                "连接中断，请先核对是否已执行。"
            } else if err.contains("授权") || err.contains("权限") || err.contains("禁止") {
                "当前授权不允许这项操作。"
            } else if err.contains("验证") || err.contains("敏感") {
                "需要你在目标设备上处理。"
            } else if err.contains("窗口")
                || err.contains("控件")
                || err.contains("网页")
                || err.contains("页面")
            {
                "目标已变化或不可用，请重新读取。"
            } else {
                "未能完成操作，请查看当前对话。"
            };
            ("failed", Some(reason.into()))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_owned_checks_are_excluded() {
        let chat = Uuid::new_v4();
        let marker = Probe::start(chat);
        let cmd = format!("echo {}", marker.1);
        assert!(!Probe::take(Uuid::new_v4(), &cmd));
        assert!(!Probe::take(chat, "echo hello"));
        assert!(Probe::take(chat, &cmd));
        assert!(!Probe::take(chat, &cmd));
        let marker = Probe::start(chat);
        let cmd = format!("echo {}", marker.1);
        drop(marker);
        assert!(!Probe::take(chat, &cmd));
    }
    #[test]
    fn plugin_actions_have_distinct_titles() {
        let mut c = Call {
            chat_id: Uuid::new_v4(),
            tool: "terminal_connect".into(),
            args: serde_json::json!({"command":"git status --short","cwd":"/tmp/My Game"}),
        };
        let item = Summary::new(Uuid::new_v4(), &c, None);
        assert_eq!(item.title, "git status --short");
        assert_eq!(item.project.as_deref(), Some("My Game"));
        for raw in [
            "curl -H 'Authorization: Bearer abc'",
            "PASSWORD=abc git status",
            "curl https://foo:abc@foo.local",
            "mysql -pabc",
        ] {
            assert!(!command_title(raw).contains("abc"))
        }
        c.tool = "browser_click".into();
        let mut item = Summary::new(Uuid::new_v4(), &c, None);
        item.target(Some(
            &serde_json::json!({"origin":"https://example.org/?password=abc","label":"Next"}),
        ));
        assert_eq!(item.title, "点击「Next」");
        assert_eq!(item.project.as_deref(), Some("example.org"));
        c.tool = "desktop_press".into();
        let mut item = Summary::new(Uuid::new_v4(), &c, None);
        item.target(Some(
            &serde_json::json!({"app":"com.apple.Finder","node":{"name":"新建文件夹"}}),
        ));
        assert_eq!(item.title, "点击「新建文件夹」");
        assert_eq!(item.project.as_deref(), Some("Finder"));
    }
    #[test]
    fn no_private_input_in_receipt() {
        let input = Call {
            chat_id: Uuid::new_v4(),
            tool: "desktop_key".into(),
            args: serde_json::json!({"text":"never-keep-this","job":"example"}),
        };
        let info = Summary::new(Uuid::new_v4(), &input, None);
        assert!(!serde_json::to_string(&info)
            .unwrap()
            .contains("never-keep-this"));
    }
    #[test]
    fn outcomes_distinguish_input_and_exit_status() {
        assert_eq!(
            outcome("terminal_connect", Err("用户拒绝"), false).0,
            "denied"
        );
        assert_eq!(outcome("terminal_connect", Ok(Some(0)), true).0, "stopped");
        assert_eq!(outcome("desktop_key", Ok(Some(0)), false).0, "sent");
        assert_eq!(
            outcome("terminal_connect", Ok(Some(3)), false).1.unwrap(),
            "命令退出码 3"
        );
        assert!(!outcome("browser_read", Err("secret"), false)
            .1
            .unwrap()
            .contains("secret"))
    }
}
