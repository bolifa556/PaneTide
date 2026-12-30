//! Standalone WKWebView fixture. Always use isolated data, an incognito
//! browser and disposable CLI executables. No SSH server or real login.
use super::*;
use std::os::unix::fs::{DirBuilderExt, PermissionsExt};

pub(super) fn install(app: &App, root: PathBuf) -> Result<PathBuf, Box<dyn std::error::Error>> {
    if app.config().identifier != "dev.panetide.qa.offline"
        || !app.config().app.windows.iter().all(|w| w.incognito)
    {
        return Err("Offline QA requires the incognito test config".into());
    }
    std::fs::create_dir_all(&root)?;
    let data = std::env::temp_dir().join(format!("panetide-wk-{}", uuid::Uuid::new_v4().simple()));
    std::fs::DirBuilder::new().mode(0o700).create(&data)?;
    let mut cfg = crate::station::Settings {
        name: "设计工作站".into(),
        username: Some("panetideqa-offline".into()),
        directory: data.to_string_lossy().into_owned(),
        ..Default::default()
    };
    for (kind, _) in crate::station::PROGRAMS {
        let path = data.join(kind);
        std::fs::write(
            &path,
            if kind == "qoder" {
                include_str!("../qa/fixture-acp.py")
            } else {
                r#"#!/bin/sh
if [ "$1" = --version ];then echo '0.180.0';exit;fi
if [ "${0##*/}" = codex ];then
  case "$1" in
    login) if [ -e "$0.off" ];then echo "Not logged in" >&2;exit 1;fi;exit 0;;
    logout) touch "$0.off";exit $?;;
    app-server) exit 1;;
  esac
fi
printf 'LOCAL-PTY-READY\n'
pt list
while read -r input;do printf '%s\n' "$input";done
"#
            },
        )?;
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700))?;
        cfg.paths
            .insert(kind.into(), path.to_string_lossy().into_owned());
    }
    crate::station::save(&data.join("personal.json"), &cfg)?;
    let tmp = data.clone();
    let measure = std::env::var("PANETIDE_TEST_PERF").as_deref() == Ok("yes");
    let app_handle = app.handle().clone();
    app.listen("panetide-offline", move |event| {
        let action: String = serde_json::from_str(event.payload()).unwrap_or_default();
        println!("Offline QA {action}");
        if matches!(action.as_str(), "qa-park" | "qa-expire") {
            let app = app_handle.clone();
            thread::spawn(move || {
                let w = app.get_webview_window("main").unwrap();
                w.close().unwrap();
                thread::sleep(Duration::from_millis(400));
                let hidden = crate::background::hidden(&app.state::<Desktop>())
                    && !w.is_visible().unwrap_or(true);
                crate::background::show(&app);
                thread::sleep(Duration::from_millis(200));
                let ok = hidden
                    && w.is_visible().unwrap_or(false)
                    && !crate::background::hidden(&app.state::<Desktop>());
                let _ = w.eval(format!("window.qaWake={ok}"));
            });
        } else if matches!(action.as_str(), "qa-terminal-failure" | "qa-terminal-stop") {
            // Fixed, disposable offline fixture. No command is accepted from the webview.
            let cmd = if action == "qa-terminal-stop" {
                "sleep 9"
            } else {
                "sleep 0.4; exit 7"
            };
            let call = crate::bridge::Call {
                chat_id: uuid::Uuid::new_v4(),
                tool: "terminal_connect".into(),
                args: serde_json::json!({"mode":"exec","command":cmd}),
            };
            let request = crate::endpoint::Request::parse(&call).unwrap().tracked(
                &app_handle,
                app_handle.state::<Desktop>().pool.owner(),
                &call,
                Some("测试设备"),
            );
            tauri::async_runtime::spawn(async move {
                let (_client, server) = tokio::io::duplex(2048);
                crate::endpoint::serve(server, request).await;
            });
        } else if let Some(name) = action.strip_prefix("shot:") {
            if measure {
                return;
            }
            if !name.is_empty() && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
                let path =
                    CString::new(root.join(format!("{name}.png")).to_string_lossy().as_ref())
                        .unwrap();
                let _ = app_handle.get_webview_window("main").unwrap().with_webview(
                    move |view| unsafe { panetide_snapshot(view.inner(), path.as_ptr()) },
                );
            }
        } else if action == "ok" || action.starts_with("error ") {
            let _ = std::fs::remove_dir_all(&tmp);
            app_handle.exit(if action == "ok" { 0 } else { 1 })
        }
    });
    let win = app.get_webview_window("main").ok_or("Missing main view")?;
    let control = app.handle().clone();
    let stale = data.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(1600));
        if let Some(port) = std::env::var("PANETIDE_RTC_PORT")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
        {
            let _ = win.eval(format!("window.panetideRtcCheck = {port}"));
        }
        if let Some(port) = std::env::var("PANETIDE_QA_PORT")
            .ok()
            .and_then(|s| s.parse::<u16>().ok())
        {
            let _ = win.eval(format!("window.testAuthPort={port}"));
        }
        if std::env::var("PANETIDE_OFFLINE_QA").as_deref() == Ok("settings") {
            let _ = win.eval("window.qaSettings=true");
        }
        if std::env::var("PANETIDE_OFFLINE_QA").as_deref() == Ok("studio") {
            let _ = win.eval("window.qaStudio=true");
        }
        if measure {
            let cycles = std::env::var("PANETIDE_IMAGE_LOOPS")
                .ok()
                .and_then(|s| s.parse::<u32>().ok())
                .unwrap_or(24)
                .clamp(1, 96);
            let _ = win.eval(format!("window.measureImages = {cycles}"));
        }
        let _ = win.eval(include_str!("../qa/offline.js"));
        thread::sleep(Duration::from_secs(if measure { 300 } else { 90 }));
        let _ = std::fs::remove_dir_all(stale);
        control.exit(1)
    });
    Ok(data)
}
