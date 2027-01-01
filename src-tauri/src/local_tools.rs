//! Device-specific providers. Only typed operations reach this boundary.

pub(crate) mod browser;

pub(crate) mod desktop;
use crate::bridge::{
    catalog::{Access, Options, Plugin},
    Call, Output,
};
use std::{
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};
use tauri::{
    webview::NewWindowResponse, AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder,
};

pub struct Task<'a> {
    pub app: &'a AppHandle,
    pub call: &'a Call,
    pub kind: Plugin,
    pub options: &'a Options,

    pub cancel: &'a AtomicBool,
    pub owner: uuid::Uuid,
    pub source: Option<uuid::Uuid>,
}
pub fn sensitive(label: &str) -> bool {
    let mut s = String::new();
    let mut lower = false;
    for c in label.chars() {
        if lower && c.is_ascii_uppercase() {
            s.push(' ')
        }
        s.push(c.to_ascii_lowercase());
        lower = c.is_ascii_lowercase();
    }
    // Check the operator-facing control label, not the document title.
    // "payload" and "sender" are not the actions "pay" and "send".
    s.split(|c: char| !c.is_ascii_alphabetic()).any(|word| {
        matches!(
            word,
            "delete"
                | "remove"
                | "purchase"
                | "send"
                | "pay"
                | "confirm"
                | "submit"
                | "publish"
                | "erase"
                | "transfer"
                | "install"
                | "password"
                | "payment"
                | "checkout"
                | "uninstall"
                | "buy"
                | "authorize"
                | "withdraw"
                | "resend"
                | "approve"
        )
    }) || [
        "删除", "移除", "发送", "付款", "支付", "确认", "提交", "购买", "转账", "发布", "密码",
        "安装", "授权", "提现", "清空", "注销",
    ]
    .iter()
    .any(|word| s.contains(word))
}
#[test]
fn control_names_distinguish_actions_from_informational_words() {
    assert!(!sensitive("tab Payload formats"));
    assert!(sensitive("button Send now"));
    assert!(sensitive("deleteAccount"));
    assert!(sensitive("确认付款"));
    assert!(sensitive("Uninstall"));
}
pub struct Plan {
    pub expected: Option<serde_json::Value>,
    pub target: Option<String>,
    pub confirm: bool,
}
impl Task<'_> {
    pub fn check(&self) -> Result<(), String> {
        if self.cancel.load(Ordering::Acquire) {
            return Err("任务已停止".into());
        }
        Ok(())
    }
    pub fn arg(&self, name: &str) -> Result<&str, String> {
        self.call.args[name]
            .as_str()
            .ok_or_else(|| format!("缺少参数 {name}"))
    }
    pub fn plan(&self) -> Result<Plan, String> {
        self.check()?;
        match self.kind {
            Plugin::Terminal => {
                crate::endpoint::Request::parse(self.call)?;
                Ok(Plan {
                    target: None,
                    expected: None,
                    confirm: false,
                })
            }
            Plugin::Browser if self.call.tool == "browser_preview" => {
                let port = self
                    .arg("port")?
                    .parse::<u16>()
                    .ok()
                    .filter(|v| *v >= 1024)
                    .ok_or("请选择 1024–65535 之间的开发服务端口")?;
                let target =
                    crate::preview::destination(self.app, self.owner, Some(self.call.chat_id))?;
                let name = target.as_ref().map(|t| t.host.as_str()).unwrap_or("本机");
                Ok(Plan {
                    target: Some(format!("工作区预览 · {name} · {port}")),
                    expected: None,
                    confirm: true,
                })
            }

            Plugin::Browser => browser::plan(self),

            Plugin::Desktop => desktop::plan(self),
        }
    }
    pub fn run(&self, _plan: Plan) -> Result<Output, String> {
        self.check()?;
        match self.kind {
            Plugin::Terminal => Ok(serde_json::json!({"route":self.owner,"terminal":1})
                .to_string()
                .into()),
            Plugin::Browser if self.call.tool == "browser_preview" => {
                let port = self.arg("port")?.parse().map_err(|_| "端口无效")?;

                if self
                    .app
                    .state::<crate::Desktop>()
                    .browser
                    .connected(&self.options.browser)
                {
                    return browser::preview(self, port);
                }
                crate::preview::launch(self.app, port, self.owner, Some(self.call.chat_id))
                    .map(Output::from)
            }

            Plugin::Browser => browser::run(self, _plan),

            Plugin::Desktop => desktop::run(self, _plan),
        }
    }
}

pub fn validate_options(kind: Plugin, opts: &Options) -> Result<(), String> {
    if opts.apps.len() > 64 || opts.sites.len() > 128 {
        return Err("授权配置无效".into());
    }

    if opts.apps.keys().any(|id| !desktop::valid_app(id)) {
        return Err("不能授权该应用".into());
    }

    for key in opts.sites.keys() {
        if browser::site(key)? != *key {
            return Err("请仅输入 HTTPS 站点域名".into());
        }
    }
    match kind {
        Plugin::Browser
            if (!opts.browser.is_empty() && !opts.browsers.contains(&opts.browser))
                || opts
                    .browsers
                    .iter()
                    .any(|n| !matches!(n.as_str(), "edge" | "chrome")) =>
        {
            Err("浏览器无效".into())
        }
        _ => Ok(()),
    }
}
pub fn install(_data: &Path, kind: Plugin, _opts: &mut Options) -> Result<(), String> {
    match kind {
        Plugin::Browser => {
            browser::install(_data, _opts)?;
        }
        Plugin::Terminal => {
            crate::endpoint::check()?;
            _opts.terminal_enabled = true;
        }
        Plugin::Desktop => desktop::preflight()?,
    }
    Ok(())
}
// Terminal setup already checked the PTY and shell. The other providers
// must finish a live check before they can be made visible to an agent.
pub fn ready(_root: &crate::Desktop, kind: Plugin, _options: &Options) -> Result<bool, String> {
    match kind {
        Plugin::Terminal => Ok(_options.terminal_enabled),

        Plugin::Browser => browser::ready(_root, _options),

        Plugin::Desktop => desktop::ready(_options),
    }
}
pub fn reset(app: &AppHandle, kind: Plugin, _remove: bool) -> Result<(), String> {
    if kind == Plugin::Desktop {
        app.state::<crate::Desktop>().controller.reset();
        #[cfg(not(target_os = "macos"))]
        crate::platform::desktop::close()
    }
    if kind == Plugin::Browser {
        close_browser(app);

        browser::reset(app, _remove)?;
    }
    Ok(())
}
pub fn create_browser(
    app: &AppHandle,
    url: Url,
    port: u16,
    p: crate::preview::Preview,
) -> Result<(), String> {
    let w = WebviewWindowBuilder::new(app, "panetide-browser", WebviewUrl::External(url))
        .incognito(true)
        .title("PaneTide · 服务器预览")
        .inner_size(990., 745.)
        .on_navigation(move |url| {
            url.scheme() == "http"
                && url.host_str() == Some("127.0.0.1")
                && url.port() == Some(port)
        })
        .on_new_window(|_, _| NewWindowResponse::Deny)
        .on_download(|_, _| false)
        .build()
        .map_err(|e| e.to_string())?;
    {
        w.on_window_event(move |event| {
            if matches!(event, tauri::WindowEvent::Destroyed) && p.active() == Some(port) {
                p.close()
            }
        });
    }
    Ok(())
}
pub fn close_browser(app: &AppHandle) {
    app.state::<crate::Desktop>().preview.close();
    if let Some(w) = app.get_webview_window("panetide-browser") {
        let _ = w.destroy();
    }
}
