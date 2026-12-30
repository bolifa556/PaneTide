//! A control card contains a description and, at most, an expiring right to
//! request a *single* frame of the same authorised target. No frames enter
//! the agent input, receipt log, chat history, or a session replay buffer.
use super::{
    catalog::{Access, Plugin},
    local_tools::{Plan, Task},
    *,
};
use std::{sync::LazyLock, time::Instant};

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Notice {
    pub id: Uuid,
    pub chat_id: Uuid,
    tool: String,
    title: String,
    app: String,
    device: String,
    target: String,
    state: String,
    pub ticket: Option<Uuid>,
    remote: bool,
    pub channel: Option<Uuid>,
    pub route: Option<Uuid>,
}
impl Notice {
    pub fn valid(&self) -> bool {
        matches!(
            Plugin::from_op(&self.tool),
            Some(Plugin::Browser | Plugin::Desktop)
        ) && self.tool.len() < 48
            && matches!(
                self.state.as_str(),
                "running" | "finished" | "failed" | "handoff" | "stopped"
            )
            && [&self.title, &self.app, &self.device, &self.target]
                .iter()
                .all(|v| v.len() <= 256 && !v.chars().any(char::is_control))
    }
}
pub(crate) fn label(value: &str) -> Option<String> {
    let s = value.trim();
    let lower = s.to_lowercase();
    if s.is_empty()
        || s.chars().count() > 60
        || !s
            .chars()
            .all(|c| c.is_alphabetic() || c.is_numeric() || " -_，。、·（）()".contains(c))
        || s.split(|c: char| !c.is_ascii_alphanumeric())
            .any(|p| p.len() >= 22)
        || s.split(|c: char| !c.is_numeric()).any(|p| p.len() >= 5)
        || [
            "token",
            "passwd",
            "password",
            "secret",
            "api key",
            "apikey",
            "cookie",
            "authorization",
            "bearer",
            "sk-",
            "密钥",
            "口令",
            "密码",
            "凭证",
            "验证码",
            "私钥",
        ]
        .iter()
        .any(|v| lower.contains(v))
    {
        return None;
    }
    Some(s.into())
}
fn text(s: &str) -> String {
    s.chars().filter(|c| !c.is_control()).take(64).collect()
}

enum Target {
    Here {
        owner: Uuid,
        source: Option<Uuid>,
        kind: Plugin,
        revision: u64,
        expected: Value,
        args: Value,
        browser: String,
    },
    Peer {
        peer: String,
        id: Uuid,
    },
}
struct Permit {
    expires: Instant,
    chat: Uuid,
    viewer: Option<String>,
    target: Target,
    operation: Uuid,
}
static CLEANING: AtomicBool = AtomicBool::new(false);
static GRANTS: LazyLock<Mutex<HashMap<Uuid, Permit>>> = LazyLock::new(Default::default);

fn grant(operation: Uuid, chat: Uuid, viewer: Option<String>, target: Target) -> Uuid {
    let key = Uuid::new_v4();
    let mut map = GRANTS.lock().unwrap();
    let now = Instant::now();
    if !CLEANING.swap(true, Ordering::Relaxed) {
        tauri::async_runtime::spawn(async {
            loop {
                tokio::time::sleep(Duration::from_secs(12)).await;
                let mut map = GRANTS.lock().unwrap();
                map.retain(|_, p| p.expires > Instant::now());
                if map.is_empty() {
                    CLEANING.store(false, Ordering::Relaxed);
                    break;
                }
            }
        });
    }
    map.retain(|_, p| p.expires > now && (p.chat != chat || p.viewer != viewer));
    if map.len() >= 64 {
        if let Some(id) = map.iter().min_by_key(|(_, p)| p.expires).map(|(k, _)| *k) {
            map.remove(&id);
        }
    }
    map.insert(
        key,
        Permit {
            operation,
            expires: now + Duration::from_secs(12),
            chat,
            viewer,
            target,
        },
    );
    key
}

// Metadata coming *from* a plugin peer or a running remote session must
// never be able to name a local ticket, route or unrelated conversation.
pub(crate) fn received(
    app: &AppHandle,
    owner: Uuid,
    channel: Option<Uuid>,
    peer: &str,
    mut event: Notice,
) {
    if !event.valid() {
        return;
    }
    event.channel = channel;
    event.remote = true;
    event.route = Some(owner);
    let recipient = if channel.is_none() {
        viewer(app, owner, event.chat_id, None)
    } else {
        None
    };
    bind_ticket(&mut event, peer, recipient.as_ref().map(|v| v.0.as_str()));
    deliver(app, recipient, event)
}
fn bind_ticket(event: &mut Notice, peer: &str, recipient: Option<&str>) {
    if let Some(id) = event.ticket {
        // A remote agent may invoke its own viewer's plugin. Return only
        // the notification across that hop; the pixels stay on this Mac.
        let local = event.channel.is_some()
            && GRANTS.lock().unwrap().get_mut(&id).is_some_and(|p| {
                if p.chat != event.chat_id
                    || p.operation != event.id
                    || p.viewer.as_deref() != Some(peer)
                    || !matches!(p.target, Target::Here { .. })
                {
                    return false;
                }
                p.viewer = None;
                true
            });
        if local {
            event.remote = false
        } else if recipient != Some(peer) {
            event.ticket = Some(grant(
                event.id,
                event.chat_id,
                recipient.map(str::to_owned),
                Target::Peer {
                    peer: peer.into(),
                    id,
                },
            ));
        }
    }
}
type Viewer = (String, Uuid, Arc<crate::network::Node>);
fn viewer(app: &AppHandle, owner: Uuid, chat: Uuid, source: Option<Uuid>) -> Option<Viewer> {
    let node = app.state::<Desktop>().node().ok()?;
    let (peer, channel) = node.visual_viewer(owner, chat, source)?;
    Some((peer, channel, node))
}
fn deliver(app: &AppHandle, recipient: Option<Viewer>, event: Notice) {
    if let Some((peer, channel, node)) = recipient {
        node.send_visual(&peer, channel, event);
    } else {
        let _ = app.emit_to("main", "panetide-control", event);
    }
}

pub(super) struct Control {
    event: Notice,
    recipient: Option<Viewer>,
    peer: Option<String>,
    target: Option<Target>,
}
impl Control {
    pub(super) fn new(
        task: &Task<'_>,
        id: Uuid,
        name: &str,
        title: Option<String>,
        peer: Option<String>,
    ) -> Self {
        let call = task.call;
        let recipient = if peer.is_none() {
            viewer(task.app, task.owner, call.chat_id, task.source)
        } else {
            None
        };
        let app = if task.kind == Plugin::Browser {
            task.options.browser.clone()
        } else {
            text(call.args["app"].as_str().unwrap_or(""))
        };
        let event = Notice {
            id,
            chat_id: call.chat_id,
            tool: call.tool.clone(),
            title: title.unwrap_or_default(),
            app,
            device: text(name),
            target: String::new(),
            state: "running".into(),
            ticket: None,
            channel: None,
            remote: false,
            route: Some(task.owner),
        };
        Self {
            event,
            recipient,
            peer,
            target: None,
        }
    }
    pub(super) fn bind(&mut self, task: &Task<'_>, plan: &Plan, revision: u64) {
        let Some(expected) = plan.expected.as_ref() else {
            return;
        };
        let mut args = json!({});
        let mut target = json!({});
        match task.kind {
            Plugin::Browser => {
                let Some(origin) = expected["origin"].as_str() else {
                    return;
                };
                self.event.target = tauri::Url::parse(origin)
                    .ok()
                    .and_then(|u| u.host_str().map(text))
                    .unwrap_or_default();
                if !matches!(
                    task.options.sites.get(origin),
                    Some(Access::Read | Access::Control)
                ) && expected["shared"] != true
                {
                    return;
                }
                if expected["cardVersion"] != 1 {
                    return;
                }
                if expected["tab"].as_u64().is_none() || expected["doc"].as_str().is_none() {
                    return;
                }
                for k in ["origin", "tab", "doc", "pointer"] {
                    target[k] = expected[k].clone()
                }
            }
            Plugin::Desktop => {
                let Some(app) = expected["app"].as_str() else {
                    return;
                };
                self.event.app = text(app);
                if !matches!(
                    task.options.apps.get(app),
                    Some(Access::Read | Access::Control)
                ) || task.call.args["window"].as_str().is_none()
                {
                    return;
                }
                for k in ["title", "app"] {
                    target[k] = expected[k].clone()
                }
                args["window"] = task.call.args["window"].clone();
                let (x, y) = if task.call.tool == "desktop_drag" {
                    ("toX", "toY")
                } else {
                    ("x", "y")
                };
                if let (Some(px), Some(py)) =
                    (task.call.args[x].as_str(), task.call.args[y].as_str())
                {
                    args["pointer"] = json!([px.parse::<u32>().ok(), py.parse::<u32>().ok()])
                }
            }
            Plugin::Terminal => return,
        }
        if !task.options.capture
            || matches!(
                task.call.tool.as_str(),
                "browser_close"
                    | "browser_back"
                    | "browser_reload"
                    | "browser_forward"
                    | "browser_release"
                    | "browser_key"
                    | "browser_fill"
                    | "browser_upload"
                    | "browser_capture"
                    | "desktop_capture"
                    | "desktop_key"
                    | "desktop_fill"
                    | "desktop_minimize"
                    | "desktop_release"
            )
        {
            return;
        }
        self.target = Some(Target::Here {
            owner: task.owner,
            source: task.source,
            kind: task.kind,
            revision,
            expected: target,
            args,
            browser: task.options.browser.clone(),
        });
    }
    pub(super) fn send(&self, app: &AppHandle, relay: Option<&dyn Fn(Notice)>) {
        if let Some(relay) = relay {
            relay(self.event.clone())
        } else {
            deliver(app, self.recipient.clone(), self.event.clone())
        }
    }
    pub(super) fn finish(
        mut self,
        app: &AppHandle,
        relay: Option<&dyn Fn(Notice)>,
        result: &Result<Output, String>,
        stopped: bool,
    ) {
        self.event.state = if stopped {
            "stopped"
        } else if let Err(error) = result {
            if ["登录", "验证", "手动", "敏感", "暂停", "接管"]
                .iter()
                .any(|s| error.contains(s))
            {
                "handoff"
            } else {
                "failed"
            }
        } else {
            "finished"
        }
        .into();
        if self.event.state == "finished" {
            if let Some(t) = self.target {
                self.event.ticket = Some(grant(
                    self.event.id,
                    self.event.chat_id,
                    self.peer
                        .or_else(|| self.recipient.as_ref().map(|v| v.0.clone())),
                    t,
                ))
            }
        }
        if let Some(relay) = relay {
            relay(self.event)
        } else {
            deliver(app, self.recipient, self.event)
        }
    }
}

fn claim(chat: Uuid, id: Uuid, viewer: Option<&str>) -> Result<Permit, String> {
    let unavailable = "预览已过期";
    let mut grants = GRANTS.lock().unwrap();
    let permit = grants.get(&id).ok_or(unavailable)?;
    if permit.viewer.as_deref() != viewer || permit.chat != chat || permit.expires < Instant::now()
    {
        return Err(unavailable.into());
    }
    Ok(grants.remove(&id).unwrap())
}
pub(crate) fn frame(
    app: &AppHandle,
    chat: Uuid,
    id: Uuid,
    viewer: Option<&str>,
) -> Result<Output, String> {
    let unavailable = "预览已过期";
    let p = claim(chat, id, viewer)?;
    match p.target {
        Target::Peer { peer, id } => {
            let node = app.state::<Desktop>().node()?;
            node.request(
                Uuid::nil(),
                &peer,
                Call {
                    chat_id: chat,
                    tool: "control_frame".into(),
                    args: json!({"ticket":id}),
                },
            )
        }
        Target::Here {
            owner,
            source,
            kind,
            revision,
            expected,
            args,
            browser,
        } => {
            let desktop = crate::servers::owner(app, owner)?;
            let mut options = {
                let mut inner = desktop.bridge.0.lock().unwrap();
                let mut caps = inner.status();
                if inner.route != owner || inner.revision != revision || !allowed(&caps, kind) {
                    return Err(unavailable.into());
                }
                caps.installed.remove(&kind).ok_or(unavailable)?
            };
            if !options.capture {
                return Err(unavailable.into());
            }
            if kind == Plugin::Browser {
                if !options.browsers.contains(&browser) {
                    return Err(unavailable.into());
                }
                options.browser = browser
            }
            let call = Call {
                chat_id: chat,
                tool: if kind == Plugin::Browser {
                    "browser_capture"
                } else {
                    "desktop_capture"
                }
                .into(),
                args,
            };
            let cancel = AtomicBool::new(false);
            let task = Task {
                app,
                call: &call,
                kind,
                options: &options,
                owner,
                source,
                cancel: &cancel,
            };
            #[cfg(target_os = "macos")]
            let result = if kind == Plugin::Browser {
                local_tools::browser::card(&task, &expected)?
            } else {
                local_tools::desktop::card(&task, expected)?
            };
            #[cfg(not(target_os = "macos"))]
            let result: Output = return Err(unavailable.into());
            let inner = desktop.bridge.0.lock().unwrap();
            if inner.route != owner || inner.revision != revision {
                return Err(unavailable.into());
            }
            Ok(result)
        }
    }
}
#[tauri::command]
pub async fn control_frame(app: AppHandle, chat: Uuid, ticket: Uuid) -> Result<Output, String> {
    blocking(move || {
        if crate::background::hidden(&app.state::<Desktop>()) {
            return Err("窗口不可见".into());
        }
        let reply = frame(&app, chat, ticket, None)?;
        if reply
            .image
            .as_deref()
            .is_none_or(|v| v.len() > 750_000 || !v.starts_with("/9j/"))
        {
            return Err("窗口不可用".into());
        }
        Ok(reply)
    })
    .await
}

#[tauri::command]
pub async fn control_badge(
    app: AppHandle,
    bundle: String,
    activate: bool,
) -> Result<Value, String> {
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, bundle, activate);
        Err("当前系统不支持应用图标".into())
    }
    #[cfg(target_os = "macos")]
    blocking(move || {
        let (kind, id) = match bundle.as_str() {
            "edge" => (Plugin::Browser, "com.microsoft.edgemac"),
            "chrome" => (Plugin::Browser, "com.google.Chrome"),
            id if local_tools::desktop::valid_app(id) => (Plugin::Desktop, id),
            _ => return Err("应用不可用".into()),
        };
        let state = app.state::<Desktop>();
        let caps = state.bridge.0.lock().unwrap().status();
        let options = caps.installed.get(&kind).ok_or("插件不可用")?;
        if kind == Plugin::Browser && !options.browsers.contains(&bundle)
            || kind == Plugin::Desktop
                && !matches!(
                    options.apps.get(id),
                    Some(Access::Control | Access::Read | Access::Ask)
                )
        {
            return Err("应用未授权".into());
        }
        extern "C" {
            fn pt_control_badge(
                raw: *const std::ffi::c_char,
                activate: bool,
            ) -> *mut std::ffi::c_char;
        }
        let ident = std::ffi::CString::new(id).map_err(|_| "应用不可用")?;
        // SAFETY: the borrowed input remains live during the call and the
        // returned allocation belongs exclusively to this invocation.
        unsafe {
            let p = pt_control_badge(ident.as_ptr(), activate);
            if p.is_null() {
                return Err("未找到正在运行的应用".into());
            }
            let v = serde_json::from_slice(std::ffi::CStr::from_ptr(p).to_bytes());
            libc::free(p.cast());
            v.map_err(|_| "读取应用失败".into())
        }
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn paired_preview_routes_metadata_only_and_rebinds_a_local_ticket() {
        let chat = Uuid::new_v4();
        let op = Uuid::new_v4();
        let token = grant(
            op,
            chat,
            Some("worker".into()),
            Target::Here {
                owner: Uuid::new_v4(),
                source: None,
                kind: Plugin::Browser,
                revision: 3,
                expected: json!({}),
                args: json!({}),
                browser: "edge".into(),
            },
        );
        let mut e = Notice {
            id: op,
            chat_id: chat,
            tool: "browser_read".into(),
            title: "核对页面".into(),
            app: "edge".into(),
            device: "viewer".into(),
            target: "example.org".into(),
            state: "finished".into(),
            ticket: Some(token),
            remote: true,
            route: None,
            channel: None,
        };
        bind_ticket(&mut e, "viewer", Some("viewer"));
        assert_eq!(e.ticket, Some(token));
        assert!(claim(chat, token, None).is_err());
        let json = serde_json::to_string(&e).unwrap();
        assert!(!json.contains("image") && !json.contains("expected"));
        let mut received: Notice = serde_json::from_str(&json).unwrap();
        received.channel = Some(Uuid::new_v4());
        bind_ticket(&mut received, "worker", None);
        assert!(!received.remote);
        assert!(claim(chat, token, Some("worker")).is_err());
        assert!(matches!(
            claim(chat, token, None).unwrap().target,
            Target::Here { .. }
        ));
        assert!(claim(chat, token, None).is_err());
        // With a different plugin host, create a viewer-bound relay right.
        bind_ticket(&mut e, "plugin", Some("viewer"));
        let relayed = e.ticket.unwrap();
        assert_ne!(relayed, token);
        assert!(claim(chat, relayed, None).is_err());
        assert!(
            matches!(claim(chat,relayed,Some("viewer")).unwrap().target,Target::Peer{peer,id} if peer=="plugin"&&id==token)
        );
    }
    #[test]
    fn only_the_same_viewer_may_redeem_the_last_frame_once() {
        let id = Uuid::new_v4();
        let issue = || {
            grant(
                Uuid::new_v4(),
                id,
                Some("paired".into()),
                Target::Peer {
                    peer: "source".into(),
                    id: Uuid::new_v4(),
                },
            )
        };
        let old = issue();
        let token = issue();
        assert!(claim(id, old, Some("paired")).is_err());
        assert!(claim(Uuid::new_v4(), token, Some("paired")).is_err());
        assert!(claim(id, token, None).is_err());
        assert!(claim(id, token, Some("other")).is_err());
        assert!(claim(id, token, Some("paired")).is_ok());
        assert!(claim(id, token, Some("paired")).is_err());
        let expired = issue();
        GRANTS.lock().unwrap().get_mut(&expired).unwrap().expires =
            Instant::now() - Duration::from_secs(1);
        assert!(claim(id, expired, Some("paired")).is_err());
    }
    #[test]
    fn controls_keep_form_and_session_values_out_of_action_titles() {
        assert_eq!(label("核对发布记录").as_deref(), Some("核对发布记录"));
        for value in [
            "abc@example.org",
            "https://example.org/",
            "Token abc",
            "填入验证码",
            "点击 123456",
            "api_key=foo",
            "a\nb",
            "--password abc",
            "sk-long-example-credential",
        ] {
            assert!(label(value).is_none())
        }
        let call = Call {
            chat_id: Uuid::new_v4(),
            tool: "control_frame".into(),
            args: json!({"ticket":Uuid::new_v4()}),
        };
        assert!(catalog::validate(&call).is_err());
    }
}
