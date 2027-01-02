//! The operation log records the arguments of validated tool calls. It does
//! not subscribe to physical input devices, PTY streams or screen frames.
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
    #[serde(default, skip_serializing_if = "Option::is_none")]
    args: Option<serde_json::Value>,
    project: Option<String>,
    from: Option<String>,
    #[serde(skip)]
    started_at: Option<u64>,
    #[serde(skip)]
    check: bool,
    #[serde(skip)]
    interactive: bool,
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
    Some(name)
}

fn command_title(raw: &str) -> String {
    if let Some(operation) = super::transfer::describe(raw) {
        return if operation.write {
            "接收文件".into()
        } else {
            "发送文件".into()
        };
    }
    raw.to_owned()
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
        // A normal shell command already is the title. Keep the other
        // arguments once, including the real command under a transfer title.
        let mut details = args.clone();
        if let Some(values) = details.as_object_mut() {
            if call.tool == "terminal_connect"
                && values.get("command").and_then(|v| v.as_str()) == Some(&title)
            {
                values.remove("command");
            }
        }
        Self {
            id,
            chat_id: call.chat_id,
            tool: call.tool.clone(),
            title,
            args: details
                .as_object()
                .is_some_and(|v| !v.is_empty())
                .then_some(details),
            project,
            from: from.map(str::to_owned),
            started_at: None,
            interactive: call.tool == "terminal_connect" && args["command"].as_str().is_none(),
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
                    .filter(|s| !s.is_empty())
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
        if self.interactive {
            event["interactive"] = serde_json::Value::Bool(true);
        }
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
        let (status, reason) = outcome(&self.tool, exit, cancelled);
        if self.started_at.is_some() {
            crate::background::activity(app, self.id, false);
            let _ = app.emit_to(
                "main",
                "panetide-ended",
                serde_json::json!({"id":self.id,"status":status}),
            );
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
        Err(err) => {
            let state = if err.contains("用户拒绝") {
                "denied"
            } else if err.contains("超时") || err.contains("过期") {
                "timeout"
            } else if err.contains("停止") || err.contains("取消") || err.contains("撤销") {
                "stopped"
            } else {
                "failed"
            };
            (state, (!err.is_empty()).then(|| err.to_owned()))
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
            assert_eq!(command_title(raw), raw)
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
    fn receipt_preserves_the_submitted_action() {
        let input = Call {
            chat_id: Uuid::new_v4(),
            tool: "desktop_key".into(),
            args: serde_json::json!({"key":"shift+enter","window":"example"}),
        };
        let info = Summary::new(Uuid::new_v4(), &input, None);
        assert_eq!(info.args.as_ref(), Some(&input.args));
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
        assert_eq!(
            outcome("browser_read", Err("example.org/?token=test"), false)
                .1
                .as_deref(),
            Some("example.org/?token=test")
        )
    }
}
