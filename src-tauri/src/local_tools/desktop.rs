//! The native provider sees only the chosen application. References never come
//! from the agent as AX paths. A fresh read replaces the old window's refs.
use super::*;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};
#[cfg(target_os = "macos")]
use std::{
    ffi::{c_char, CStr, CString},
    process::Command,
};
use uuid::Uuid;
type Owner = (Uuid, Option<Uuid>, Uuid);

#[derive(Clone, Default)]
pub struct Controller {
    windows: Arc<Mutex<HashMap<String, Arc<Mutex<Window>>>>>,
    foreground: Arc<Mutex<()>>,
    appearance: Arc<Mutex<Option<Value>>>,
}
struct Window {
    app: String,
    title: String,
    owner: Option<Owner>,
    last: Instant,
    refs: HashMap<String, Value>,
}
impl Window {
    fn new(app: &str, title: &str) -> Self {
        Self {
            app: app.into(),
            title: title.into(),
            owner: None,
            last: Instant::now(),
            refs: HashMap::new(),
        }
    }
    fn free(&self) -> bool {
        self.last.elapsed() > Duration::from_secs(600)
    }
    fn available(&self, key: Owner) -> bool {
        self.free() || self.owner.is_none_or(|k| k == key)
    }
    fn claim(&mut self, key: Owner) -> Result<(), String> {
        if !self.available(key) {
            return Err("这个窗口正在其他对话中使用".into());
        }
        if self.free() || self.owner != Some(key) {
            self.refs.clear()
        }
        self.last = Instant::now();
        self.owner = Some(key);
        Ok(())
    }
    fn snapshot(&mut self, result: &Value) -> Result<String, String> {
        let mut lines = vec![format!("{} {}", self.title, result["frame"])];
        let generation = Uuid::new_v4().simple().to_string();
        self.refs.clear();
        for (i, node) in result["rows"]
            .as_array()
            .ok_or("无效控件列表")?
            .iter()
            .enumerate()
        {
            let role = node["role"].as_str().unwrap_or("").trim_start_matches("AX");
            let title = node["name"].as_str().unwrap_or("");
            if role == "StaticText" {
                lines.push(title.into());
                continue;
            }
            let id = format!("@{}.{}", &generation[..6], i + 1);
            lines.push(format!("{id} {role} {title}"));
            self.refs.insert(id, node.clone());
        }
        if result["partial"] == true {
            lines.push("只显示部分控件".into())
        }
        Ok(lines.join("\n"))
    }
}
impl Controller {
    pub fn reset(&self) {
        self.windows.lock().unwrap().clear()
    }
    fn remember(&self, app: &str, key: Owner, list: &Value) -> Result<String, String> {
        let mut windows = self.windows.lock().unwrap();
        windows.retain(|_, w| w.try_lock().map(|entry| !entry.free()).unwrap_or(true));
        let mut lines = vec![];
        for item in list["windows"].as_array().ok_or("应用未提供窗口")? {
            let id = item["window"].as_str().ok_or("无效窗口")?;
            let title = item["title"].as_str().unwrap_or("");
            if windows.len() >= 96 && !windows.contains_key(id) {
                continue;
            }
            let slot = windows
                .entry(id.to_owned())
                .or_insert_with(|| Arc::new(Mutex::new(Window::new(app, title))));
            let Ok(mut entry) = slot.try_lock() else {
                continue;
            };
            if !entry.available(key) {
                continue;
            }
            if entry.app != app || entry.title != title {
                *entry = Window::new(app, title)
            }
            lines.push(format!("{id} {title} {}", item["frame"]));
        }
        Ok(if lines.is_empty() {
            "没有可独占的可见窗口，请在目标电脑确认应用和当前桌面".into()
        } else {
            lines.join("\n")
        })
    }
    fn window(&self, id: &str) -> Result<Arc<Mutex<Window>>, String> {
        self.windows
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .ok_or("请先查询 desktop_windows".into())
    }
}

#[cfg(target_os = "macos")]
extern "C" {
    fn panetide_desktop(
        data: *const c_char,
        cancel: extern "C" fn(*const AtomicBool) -> bool,
        ctx: *const AtomicBool,
    ) -> *mut c_char;
}
#[cfg(target_os = "macos")]
extern "C" fn stopped(ctx: *const AtomicBool) -> bool {
    // SAFETY: synchronous calls never retain the supplied cancellation token.
    unsafe { (*ctx).load(Ordering::Acquire) }
}
#[cfg(target_os = "macos")]
fn native(value: Value, cancel: &AtomicBool) -> Result<Value, String> {
    let data = CString::new(value.to_string()).map_err(|_| "无效参数")?;
    // SAFETY: data and cancellation token stay alive for the entire call.
    // The Objective-C provider returns a new NUL-terminated allocation.
    let raw = unsafe { panetide_desktop(data.as_ptr(), stopped, cancel) };
    if raw.is_null() {
        return Err("系统未能完成操作".into());
    }
    let result = unsafe {
        let parsed = serde_json::from_slice::<Value>(CStr::from_ptr(raw).to_bytes());
        libc::free(raw.cast());
        parsed
    }
    .map_err(|_| "系统返回了无效的响应")?;
    if let Some(err) = result["error"].as_str() {
        return Err(err.to_owned());
    }
    Ok(result)
}

#[cfg(not(target_os = "macos"))]
fn native(value: Value, cancel: &AtomicBool) -> Result<Value, String> {
    crate::platform::desktop::call(value, cancel)
}

pub(super) fn preflight() -> Result<(), String> {
    let status = native(
        json!({"op":"status", "apps":false}),
        &AtomicBool::new(false),
    )?;
    if !status["accessibility"].is_boolean() || !status["screen"].is_boolean() {
        return Err("无法检测辅助功能和屏幕录制权限".into());
    }
    Ok(())
}
pub(super) fn ready(opts: &crate::bridge::catalog::Options) -> Result<bool, String> {
    let status = native(json!({"op":"status","apps":true}), &AtomicBool::new(false))?;
    if !status["accessibility"].as_bool().unwrap_or(false)
        || status["paused"] == true
        || (opts.capture && status["screen"] != true)
    {
        return Ok(false);
    }
    let apps = status["applications"]
        .as_array()
        .ok_or("无法读取可用应用，请重新打开设备设置")?;
    Ok(apps.iter().filter_map(|a| a["id"].as_str()).any(|id| {
        valid_app(id)
            && opts
                .apps
                .get(id)
                .is_some_and(|access| *access != crate::bridge::catalog::Access::Block)
    }))
}
pub(crate) fn valid_app(id: &str) -> bool {
    if id.len() > 180
        || !id.contains('.')
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return false;
    }
    let name = id.to_ascii_lowercase();
    ![
        "panetide",
        "terminal",
        "iterm",
        "keychain",
        "1password",
        "bitwarden",
        "password",
        "securityagent",
        "authenticator",
        "systemsettings",
        "systempreferences",
        "loginwindow",
        "apple.scripteditor",
        "automator",
        "com.apple.shortcuts",
        "com.apple.safari",
        "com.google.chrome",
        "com.microsoft.edgemac",
        "firefox",
        "brave.browser",
        "powershell",
        "pwsh.",
        "cmd.exe",
        "conhost",
        "keepass",
        "pinentry",
        "credential",
        "msedge",
        "chrome.exe",
        "chromium",
        "polkit",
        "gcr-prompter",
        "com.apple.mobilephone",
        "com.apple.wallet",
    ]
    .iter()
    .any(|blocked| name.contains(blocked))
}
fn rule(options: &Options, id: &str, write: bool) -> Result<Access, String> {
    if !valid_app(id) {
        return Err("此应用不可授权".into());
    }
    match options.apps.get(id).copied() {
        Some(Access::Read) if write => Err("此应用仅授权读取".into()),
        Some(mode @ (Access::Ask | Access::Read | Access::Control)) => Ok(mode),
        _ => Err("请先在电脑控制详情中选择要操作的应用".into()),
    }
}
fn foreground(op: &str) -> bool {
    matches!(
        op,
        "desktop_click"
            | "desktop_drag"
            | "desktop_key"
            | "desktop_focus"
            | "desktop_menu_press"
            | "desktop_hover"
            | "desktop_right_click"
            | "desktop_double_click"
    )
}
fn validate(op: &str, a: &Value, options: &Options) -> Result<(), String> {
    if foreground(op) && !options.foreground {
        return Err("请先在电脑控制中允许前台操作".into());
    }
    let number = |field: &str, min: i32, max: i32| {
        a[field]
            .as_str()
            .and_then(|s| s.parse::<i32>().ok())
            .is_some_and(|n| (min..=max).contains(&n))
    };
    let title = |key: &str| {
        a[key].as_str().is_some_and(|s| {
            !s.trim().is_empty() && s.len() <= 256 && !s.chars().any(char::is_control)
        })
    };
    let timeout = a.get("timeout").is_none() || number("timeout", 1, 8000);
    let safe = match op {
        "desktop_resize" => {
            number("width", 160, 10000)
                && number("height", 100, 10000)
                && number("x", -32768, 32768)
                && number("y", -32768, 32768)
        }
        "desktop_find" | "desktop_wait" => {
            a["text"]
                .as_str()
                .is_some_and(|v| !v.trim().is_empty() && v.len() <= 512)
                && timeout
        }
        "desktop_menu" | "desktop_windows" => {
            (a.get("title").is_none() || title("title")) && timeout
        }
        "desktop_menu_press" => title("title") && title("item"),
        "desktop_click"
        | "desktop_drag"
        | "desktop_hover"
        | "desktop_right_click"
        | "desktop_double_click" => {
            number("x", 0, 32768)
                && number("y", 0, 32768)
                && (op != "desktop_drag" || number("toX", 0, 32768) && number("toY", 0, 32768))
        }
        "desktop_key" => matches!(
            a["key"].as_str(),
            Some(
                "up" | "down"
                    | "left"
                    | "right"
                    | "tab"
                    | "esc"
                    | "return"
                    | "pageup"
                    | "pagedown"
                    | "home"
                    | "end"
                    | "space"
                    | "shift+tab"
                    | "cmd+f"
                    | "cmd+s"
                    | "cmd+a"
                    | "cmd+z"
                    | "cmd+shift+z"
                    | "cmd+left"
                    | "cmd+right"
                    | "cmd+up"
                    | "cmd+down"
            )
        ),
        "desktop_scroll" => matches!(a["direction"].as_str(), Some("up" | "down")),
        "desktop_fill" => a["text"].as_str().is_some_and(|s| s.len() <= 4096),
        "desktop_capture" => {
            if !options.capture {
                return Err("请先在电脑控制中允许窗口截图".into());
            }
            a["region"].as_str().is_none_or(|r| {
                r.split(',').count() == 4 && r.split(',').all(|n| n.parse::<u16>().is_ok())
            })
        }
        _ => true,
    };
    if safe {
        Ok(())
    } else {
        Err("不支持的参数，请检查坐标、按键和文本长度".into())
    }
}
fn owner(task: &Task<'_>) -> Owner {
    (task.owner, task.source, task.call.chat_id)
}
pub(super) fn plan(task: &Task<'_>) -> Result<Plan, String> {
    let op = task.call.tool.as_str();
    validate(op, &task.call.args, task.options)?;
    if op == "desktop_apps" {
        return Ok(Plan {
            target: None,
            expected: None,
            confirm: false,
        });
    }
    if let Some(app) = task.call.args["app"].as_str() {
        let mode = rule(task.options, app, op == "desktop_open")?;
        return Ok(Plan {
            target: Some(app.into()),
            confirm: mode == Access::Ask,
            expected: None,
        });
    }
    let desktop = crate::servers::owner(task.app, task.owner)?;
    let slot = desktop.controller.window(task.arg("window")?)?;
    let window = slot.lock().unwrap();
    if !window.available(owner(task)) || window.free() {
        return Err("窗口已过期或正在其他对话中使用".into());
    }
    let write = !matches!(
        op,
        "desktop_read"
            | "desktop_wait"
            | "desktop_find"
            | "desktop_menu"
            | "desktop_capture"
            | "desktop_release"
    );
    let mode = rule(task.options, &window.app, write)?;
    let mut target = format!("{} · {}", window.app, window.title);
    let mut expected = json!({"title":window.title,"app":window.app});
    if let Some(id) = task.call.args["ref"].as_str() {
        let node = window.refs.get(id).ok_or("请先重新读取目标窗口")?;
        target.push_str(&format!(" · {}", node["name"].as_str().unwrap_or("")));
        expected["node"] = node.clone();
    }
    let confirm = op != "desktop_release"
        && (mode == Access::Ask
            || (op == "desktop_press"
                && (expected["node"]["name"]
                    .as_str()
                    .is_none_or(|s| s.is_empty())
                    || super::sensitive(&target)))
            || matches!(
                op,
                "desktop_menu_press"
                    | "desktop_minimize"
                    | "desktop_restore"
                    | "desktop_click"
                    | "desktop_drag"
                    | "desktop_double_click"
                    | "desktop_right_click"
            )
            || (op == "desktop_key"
                && matches!(
                    task.call.args["key"].as_str(),
                    Some("return" | "space" | "cmd+s" | "cmd+z" | "cmd+shift+z")
                )));
    Ok(Plan {
        target: Some(target),
        expected: Some(expected),
        confirm,
    })
}
// Poll only when a tool explicitly asks to wait. Preserve the last list of
// usable references until the requested element actually appears.
fn wait_result(
    mut check: impl FnMut() -> Result<Value, String>,
    key: &str,
    timeout: u64,
) -> Result<Value, String> {
    let start = Instant::now();
    let mut backoff = 100u64;
    loop {
        let result = check()?;
        if timeout == 0 || result[key].as_array().is_some_and(|r| !r.is_empty()) {
            return Ok(result);
        }
        let remaining = Duration::from_millis(timeout).saturating_sub(start.elapsed());
        if remaining.is_zero() {
            return Err(if key == "windows" {
                "等待超时，尚未出现目标窗口"
            } else {
                "等待超时，尚未出现目标控件"
            }
            .into());
        }
        std::thread::sleep(remaining.min(Duration::from_millis(backoff)));
        backoff = (backoff * 2).min(650);
    }
}
pub(crate) fn card(task: &Task<'_>, mut expected: Value) -> Result<Output, String> {
    let desktop = crate::servers::owner(task.app, task.owner)?;
    let slot = desktop.controller.window(task.arg("window")?)?;
    let window = slot.try_lock().map_err(|_| "窗口正忙")?;
    if window.free()
        || window.owner != Some(owner(task))
        || expected["app"] != window.app
        || expected["title"] != window.title
        || !matches!(
            rule(task.options, &window.app, false)?,
            Access::Read | Access::Control
        )
    {
        return Err("窗口已变化".into());
    }
    expected["args"] = task.call.args.clone();
    expected["op"] = json!("desktop_capture");
    expected["preview"] = json!(true);
    drop(window);
    let value = native(expected, task.cancel)?;
    let window = slot.try_lock().map_err(|_| "窗口正忙")?;
    if window.free() || window.owner != Some(owner(task)) {
        return Err("窗口已变化".into());
    }
    Ok(Output {
        text: value["pointer"].to_string(),
        image: value["image"].as_str().map(str::to_owned),
    })
}
pub(super) fn run(task: &Task<'_>, plan: Plan) -> Result<Output, String> {
    let desktop = crate::servers::owner(task.app, task.owner)?;
    let controller = &desktop.controller;
    let timeout = task.call.args["timeout"]
        .as_str()
        .and_then(|v| v.parse::<u64>().ok());
    let key = owner(task);
    let op = task.call.tool.as_str();
    if op == "desktop_apps" {
        let list = task
            .options
            .apps
            .iter()
            .filter(|(id, _)| rule(task.options, id, false).is_ok())
            .map(|(id, m)| format!("{id} {m:?}"))
            .collect::<Vec<_>>();
        return Ok(if list.is_empty() {
            "请先授权一个应用".to_owned()
        } else {
            list.join("\n")
        }
        .into());
    }
    if let Some(app) = task.call.args["app"].as_str() {
        rule(task.options, app, op == "desktop_open")?;
        if op == "desktop_open" {
            native(json!({"op":"available"}), task.cancel)?;
            #[cfg(not(target_os = "macos"))]
            native(json!({"op":op,"app":app}), task.cancel)?;
            #[cfg(target_os = "macos")]
            {
                let status = Command::new("/usr/bin/open")
                    .args(["-g", "-b", app])
                    .status()
                    .map_err(|_| "无法打开该应用")?;
                if !status.success() {
                    return Err("应用未安装或不可用".into());
                }
            }
            return Ok("已请求打开应用".to_owned().into());
        }
        let result = wait_result(
            || {
                task.check()?;
                native(
                    json!({"op":op,"app":app,"args":task.call.args}),
                    task.cancel,
                )
            },
            "windows",
            timeout.unwrap_or(0),
        )?;
        return controller.remember(app, key, &result).map(Output::from);
    }
    let id = task.arg("window")?;
    let slot = controller.window(id)?;
    let _guard = foreground(op).then(|| controller.foreground.lock().unwrap());
    let mut window = slot.lock().unwrap();
    task.check()?;
    let mut request = plan.expected.ok_or("缺少窗口信息")?;
    if request["app"] != window.app || request["title"] != window.title {
        return Err("窗口已变化".into());
    }
    window.claim(key)?;
    if op == "desktop_release" {
        window.owner = None;
        window.refs.clear();
        return Ok("已释放窗口".to_owned().into());
    }
    if let Some(reference) = task.call.args["ref"].as_str() {
        if window.refs.get(reference) != request.get("node") {
            return Err("控件已变化，请重新读取".into());
        }
    }
    if foreground(op) {
        if let Some(appearance) = &*controller.appearance.lock().unwrap() {
            request["appearance"] = appearance.clone();
        }
    }
    request["op"] = json!(op);
    request["args"] = task.call.args.clone();
    if op == "desktop_wait" {
        let result = wait_result(
            || {
                task.check()?;
                native(request.clone(), task.cancel)
            },
            "rows",
            timeout.unwrap_or(5000),
        )?;
        return window.snapshot(&result).map(Output::from);
    }
    let result = native(request, task.cancel)?;
    if matches!(op, "desktop_read" | "desktop_find") {
        return window.snapshot(&result).map(Output::from);
    }
    if !matches!(op, "desktop_capture" | "desktop_menu") {
        window.refs.clear()
    }
    Ok(Output {
        text: result["text"].as_str().unwrap_or("已完成").into(),
        image: result["image"].as_str().map(str::to_owned),
    })
}
#[tauri::command]
pub fn control_appearance(
    state: tauri::State<'_, crate::Desktop>,
    light: bool,
    accent: u32,
    panel: u32,
) {
    *state.controller.appearance.lock().unwrap() =
        Some(json!({"light":light,"accent":accent&0xffffff,"panel":panel&0xffffff}));
}
#[tauri::command]
pub async fn desktop_control(
    state: crate::servers::Scope,
    route: Uuid,
    action: String,
) -> Result<Value, String> {
    let d = state.inner().clone();
    crate::blocking(move || {
        d.bridge.setup_options(route, Plugin::Desktop)?;
        let cancel = AtomicBool::new(false);
        match action.as_str() {
            "status" | "refresh" => {}
            "resume" => {
                native(json!({"op":"resume"}), &cancel)?;
            }
            "release" => {
                d.bridge.cancel_plugin(Plugin::Desktop);
                d.controller.reset();
            }
            "accessibility" | "screen" => {
                #[cfg(not(target_os = "macos"))]
                native(json!({"op":action}), &cancel)?;
                #[cfg(target_os = "macos")]
                {
                    let pane = if action == "screen" {
                        "ScreenCapture"
                    } else {
                        "Accessibility"
                    };
                    let url = format!(
                        "x-apple.systempreferences:com.apple.preference.security?Privacy_{pane}"
                    );
                    Command::new("/usr/bin/open")
                        .arg(url)
                        .status()
                        .map_err(|_| "无法打开系统设置")?;
                }
            }
            _ => return Err("无效操作".into()),
        }
        let mut status = native(json!({"op":"status","apps":action=="status"}), &cancel)?;
        if let Some(items) = status["applications"].as_array_mut() {
            items.retain(|a| a["id"].as_str().is_some_and(valid_app));
        }
        Ok(status)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    fn owner() -> Owner {
        (Uuid::new_v4(), None, Uuid::new_v4())
    }
    #[test]
    fn permission_and_input_boundaries() {
        let mut opts = Options::defaults(Plugin::Desktop);
        for denied in [
            "com.apple.Terminal",
            "dev.panetide.desktop",
            "com.google.Chrome",
            "com.apple.Passwords",
            "../malformed",
        ] {
            assert!(!valid_app(denied));
        }
        let app = "com.apple.TextEdit";
        assert!(rule(&opts, app, false).is_err());
        opts.apps.insert(app.into(), Access::Read);
        assert!(rule(&opts, app, false).is_ok());
        assert!(rule(&opts, app, true).is_err());
        assert!(validate("desktop_click", &json!({"x":"2","y":"4"}), &opts).is_err());
        assert!(validate("desktop_capture", &json!({}), &opts).is_err());
        opts.capture = true;
        opts.foreground = true;
        for key in ["cmd+v", "cmd+w", "cmd+q", "cmd+space", "cmd+tab"] {
            assert!(validate("desktop_key", &json!({"key":key}), &opts).is_err());
        }
        for key in ["cmd+f", "cmd+s", "cmd+a", "cmd+shift+z", "shift+tab"] {
            assert!(validate("desktop_key", &json!({"key":key}), &opts).is_ok());
        }
        assert!(validate(
            "desktop_menu_press",
            &json!({"title":"文件","item":"保存"}),
            &opts
        )
        .is_ok());
        assert!(validate(
            "desktop_menu_press",
            &json!({"title":"文件","item":""}),
            &opts
        )
        .is_err());
        assert!(validate("desktop_windows", &json!({"timeout":"8001"}), &opts).is_err());
        assert!(validate(
            "desktop_windows",
            &json!({"title":"文档","timeout":"4000"}),
            &opts
        )
        .is_ok());
        assert!(validate(
            "desktop_wait",
            &json!({"text":"done","timeout":"9000"}),
            &opts
        )
        .is_err());
        assert!(validate(
            "desktop_wait",
            &json!({"text":"done","timeout":"100"}),
            &opts
        )
        .is_ok());
        assert!(validate(
            "desktop_drag",
            &json!({"x":"2","y":"4","toX":"-1","toY":"7"}),
            &opts
        )
        .is_err());
        assert!(validate("desktop_capture", &json!({"region":"1,2,3,444"}), &opts).is_ok());
        assert!(validate("desktop_capture", &json!({"region":"-1,2,3,4"}), &opts).is_err());
    }
    #[test]
    fn waiting_is_explicit_scoped_and_cancellable() {
        let mut tries = 0;
        let got = wait_result(
            || {
                tries += 1;
                Ok(if tries == 2 {
                    json!({"windows":[{"window":"1.2"}]})
                } else {
                    json!({"windows":[]})
                })
            },
            "windows",
            8000,
        )
        .unwrap();
        assert_eq!(got["windows"][0]["window"], "1.2");
        assert_eq!(tries, 2);
        assert!(wait_result(|| Ok(json!({"rows":[]})), "rows", 1)
            .unwrap_err()
            .contains("控件"));
        assert!(wait_result(|| Ok(json!({"windows":[]})), "windows", 1)
            .unwrap_err()
            .contains("窗口"));
        assert_eq!(
            wait_result(|| Err("已取消".into()), "windows", 8000).unwrap_err(),
            "已取消"
        );
        assert!(wait_result(|| Ok(json!({"windows":[]})), "windows", 0).is_ok());
    }
    #[test]
    fn window_ownership_ref_invalidation_and_expiry() {
        let a = owner();
        let b = owner();
        let controller = Controller::default();
        let windows = json!({"windows":[{"window":"3.4","title":"Demo","frame":[0,0,320,200]}]});
        assert!(controller
            .remember("dev.demo", a, &windows)
            .unwrap()
            .contains("Demo"));
        let slot = controller.window("3.4").unwrap();
        {
            let mut w = slot.lock().unwrap();
            w.claim(a).unwrap();
            assert!(w.claim(b).is_err());
            assert!(w.claim((a.0, Some(Uuid::new_v4()), a.2)).is_err());
            let snapshot = json!({"rows":[{"role":"AXButton","name":"Test","path":[1]}]});
            let first = w.snapshot(&snapshot).unwrap();
            let old = w.refs.keys().next().unwrap().clone();
            assert!(first.contains(&old));
            w.snapshot(&snapshot).unwrap();
            assert!(!w.refs.contains_key(&old));
        }
        assert!(!controller
            .remember("dev.demo", b, &windows)
            .unwrap()
            .contains("Demo"));
        slot.lock().unwrap().last -= Duration::from_secs(605);
        assert!(controller
            .remember("dev.demo", b, &windows)
            .unwrap()
            .contains("Demo"));
        controller.reset();
        assert!(controller.window("3.4").is_err());
    }
}
