//! Device-specific providers. Only typed operations reach this boundary.

pub(crate) mod browser;

pub(crate) mod desktop;
use crate::bridge::{
    catalog::{Options, Plugin},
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
pub struct Plan {
    pub expected: Option<serde_json::Value>,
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
                Ok(Plan { expected: None })
            }
            Plugin::Browser if self.call.tool == "browser_preview" => {
                self.arg("port")?
                    .parse::<u16>()
                    .ok()
                    .filter(|v| *v >= 1024)
                    .ok_or("请选择 1024–65535 之间的开发服务端口")?;

                crate::preview::destination(self.app, self.owner, Some(self.call.chat_id))?;
                Ok(Plan { expected: None })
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

        Plugin::Desktop => desktop::ready(),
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
