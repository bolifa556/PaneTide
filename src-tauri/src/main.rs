#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
// Send a self-contained script. This header is part of the versioned
// runtime hash, so targets never need a registry file on their PATH.
macro_rules! agent_script {
    ($($source:literal),+)=> {
        concat!(
            "PT_APP_VERSION = '", env!("CARGO_PKG_VERSION"), "'\nPT_AGENTS = ",
            include_str!(concat!(env!("CARGO_MANIFEST_DIR"), "/src/agent-registry.json")),
            "\n", $(include_str!($source), "\n",)+
        )
    };
}
mod accounts;
mod agent_setup;
mod background;
mod bridge;
mod choices;
mod claude;
mod desktop_store;
mod direct;
mod endpoint;
mod environment;
mod folder_reader;
mod ipc;
mod library;
mod local_tools;
#[cfg(unix)]
mod multiplex;
#[cfg(windows)]
#[path = "platform/mux.rs"]
mod multiplex;
mod network;
mod platform;
mod preview;
mod profile;
#[cfg(all(debug_assertions, feature = "ui-tests", target_os = "macos"))]
mod qa;
mod quota;
#[cfg(unix)]
mod readiness;
#[cfg(windows)]
#[path = "platform/readiness.rs"]
mod readiness;
mod updater;
#[cfg(all(test, unix))]
#[allow(dead_code)]
#[path = "platform/mux.rs"]
mod windows_mux_test;

mod documents;
mod file_access;
mod native;
mod runtime;
mod server_sync;
mod servers;
mod shell;
mod ssh;
mod ssh_prompt;
mod station;
mod station_index;
mod storage;
mod terminal;
mod upload;
use profile::{Account, Auth, Change, Login};
use std::{
    path::PathBuf,
    sync::{Arc, Mutex},
};
use tauri::Manager;

static APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();

#[derive(Clone, Default)]
struct Desktop {
    store: desktop_store::Store,
    library: library::Library,
    servers: servers::Slots,
    network: network::Registry,
    station: Option<station::Binding>,
    local: Option<PathBuf>,
    direct: Arc<Mutex<Option<(ssh::Target, bool)>>>,
    setup: Arc<Mutex<()>>,
    ssh_handshake: Arc<Mutex<Option<ssh::Target>>>,
    quitting: Arc<std::sync::atomic::AtomicBool>,
    background: Arc<std::sync::atomic::AtomicU64>,
    pool: terminal::Pool,
    folders: folder_reader::Folders,
    searches: server_sync::Searches,
    bridge: bridge::Bridge,
    browser: local_tools::browser::Hub,
    controller: local_tools::desktop::Controller,
    preview: preview::Preview,
    data: PathBuf,
    session: Arc<Mutex<Option<Auth>>>,
}
// macOS can send Destroyed and Exit for the same quit. Never wait on a
// network-held lock on the event loop. All cleanup shares one time budget.
impl Desktop {
    fn tools(&self) -> &std::path::Path {
        self.local.as_deref().unwrap_or(&self.data)
    }
    fn login_path(&self, target: &mut ssh::Target) -> Result<(), String> {
        let Err(err) = target.start_login() else {
            return Ok(());
        };
        if err.contains("连接超时")
            || err.contains("无法解析服务器地址")
            || err.contains("服务器拒绝连接")
        {
            if let Some(node) = self.network.get() {
                if let Some(peer) = node.jump_peer(target) {
                    target.control = Some(Arc::new(multiplex::Control::connect_path(
                        target,
                        Some((node, peer)),
                    )?));
                    return Ok(());
                }
            }
        }
        Err(err)
    }
    fn prepare_ssh(&self, target: &mut ssh::Target) -> Result<(), String> {
        let mut cached = self.ssh_handshake.lock().unwrap();
        if let Some(old) = cached.as_ref() {
            if old.alias == target.alias
                && old.host == target.host
                && old.user == target.user
                && old.port == target.port
                && old.identity == target.identity
                && old.explicit_key == target.explicit_key
                && old.password_login == target.password_login
                && old.control.as_ref().is_some_and(|c| c.alive())
            {
                target.control.clone_from(&old.control);
                return Ok(());
            }
        }
        cached.take();
        self.login_path(target)?;
        if self.quitting.load(std::sync::atomic::Ordering::Acquire) {
            return Err("已取消连接".into());
        }
        *cached = Some(target.clone());
        Ok(())
    }
    fn quit(&self) {
        if self
            .quitting
            .swap(true, std::sync::atomic::Ordering::AcqRel)
        {
            return;
        }
        let (done, finished) = std::sync::mpsc::channel::<()>();
        let root = self.clone();
        let server_done = done.clone();
        let active = self.pool.may_be_active()
            || self.local.is_none()
                && (self.network.get().is_some()
                    || self.servers.try_lock().map_or(true, |s| !s.is_empty()));
        std::thread::spawn(move || {
            servers::drain(&root, &server_done);
            if root.local.is_none() {
                if let Some(node) = root.network.get() {
                    node.shutdown()
                }
            }
            crate::network::account::disconnect(&root);
            drop(server_done)
        });
        let pool = self.pool.clone();
        let bridge = self.bridge.clone();
        let browser = self.local.is_none().then(|| self.browser.clone());
        let preview = self.preview.clone();
        let links = done.clone();
        std::thread::spawn(move || {
            preview.close();
            bridge.quit();
            if let Some(browser) = browser {
                browser.shutdown(false);
            }
            drop(links);
        });
        let session = self.session.clone();
        let handshake = self.ssh_handshake.clone();
        let ssh = done.clone();
        std::thread::spawn(move || {
            pool.quit();
            // A pending/direct login can outlive its session or be held by a worker.
            if let Ok(mut saved) = handshake.try_lock() {
                if let Some(control) = saved.take().and_then(|t| t.control) {
                    control.close();
                }
            }
            if let Some(auth) = session.lock().unwrap().take() {
                // Other background tasks can still hold clones of this master.
                if let Some(control) = auth.conn.target.control.as_ref() {
                    control.close();
                }
                drop(auth);
            }
            handshake.lock().unwrap().take();
            drop(ssh);
        });
        drop(done);
        let _ = finished.recv_timeout(std::time::Duration::from_millis(if active {
            650
        } else {
            150
        }));
    }
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
async fn bootstrap(
    state: crate::servers::Scope,
    quiet: Option<bool>,
    form_only: Option<bool>,
) -> Result<serde_json::Value, String> {
    let desktop = state.inner().clone();
    blocking(move || {
        if !desktop.data.join("device-id").exists() {
            // Opening or cancelling the form and SSH-only PTYs need no keychain identity.
            return Ok(profile::new_server_form());
        }
        if form_only == Some(true) {
            return profile::boot(&desktop.data);
        }
        let mut boot = serde_json::json!({});
        let mut active = desktop.session.lock().map_err(|_| "登录状态不可用")?;
        if active.is_none() {
            match ssh_prompt::scoped(quiet.unwrap_or(false), None, || {
                profile::remember::restore(&desktop.data, Some(&desktop))
            }) {
                Ok(Some(auth)) => {
                    desktop.pool.bind(auth.conn.device.route);
                    if let Ok(n) = desktop.node() {
                        n.station.bind_identity(&auth.conn.profile)?;
                        n.register_jump(&auth.conn);
                        n.register_server(&auth.conn);
                    }
                    {
                        if let Err(e) = desktop.bridge.bind(&desktop.data, desktop.tools(), &auth) {
                            boot["pluginWarning"] = e.into();
                        }
                    }
                    *active = Some(auth);
                }
                Ok(None) => {}
                Err(reason) => boot["restoreError"] = reason.into(),
            }
        }
        if let Some(auth) = active.as_mut() {
            boot["connection"] = auth.connection_reply();
            if let Some(control) = auth.conn.target.control.as_ref() {
                boot["connection"]["viaDevice"] = serde_json::json!(control.via);
            }
            if let Some(warning) = boot.as_object_mut().unwrap().remove("pluginWarning") {
                boot["connection"]["loginWarning"] = warning;
            }
        }
        if active.is_none() {
            let mut form = profile::boot(&desktop.data)?;
            if let Some(reason) = boot.get("restoreError") {
                form["restoreError"] = reason.clone();
            }
            return Ok(form);
        }
        drop(active);
        if let Ok(n) = desktop.node() {
            n.broadcast_servers()
        }
        Ok(boot)
    })
    .await
}
#[tauri::command]
async fn login(
    state: crate::servers::Scope,
    mut request: Login,
) -> Result<serde_json::Value, String> {
    let desktop = state.inner().clone();
    blocking(move || {
        let mut active = desktop.session.lock().map_err(|_| "登录状态不可用")?;
        if active.is_some() || desktop.direct.lock().unwrap().is_some() {
            return Err("请先退出当前入口".into());
        }
        desktop.prepare_ssh(&mut request.target)?;
        request.account = desktop
            .node()?
            .station
            .config()
            .username
            .ok_or("请先登录本机账户")?;
        let options = profile::Options::server(&request.target);
        let server = profile::authenticate(request)?;
        profile::remember::provision(&desktop.data, desktop.tools())?;
        let mut auth = profile::activate(&desktop.data, server, options.clone())?;
        #[cfg(all(debug_assertions, feature = "ui-tests", target_os = "macos"))]
        {
            auth = qa::terminal_history(auth)?;
        }
        let mut conn = auth.connection_reply();
        if let Some(control) = auth.conn.target.control.as_ref() {
            conn["viaDevice"] = serde_json::json!(control.via);
        }
        #[cfg(all(debug_assertions, feature = "ui-tests", target_os = "macos"))]
        qa::CACHED_CHOICES.store(
            conn["catalog"]["models"].as_array().map_or(0, Vec::len),
            std::sync::atomic::Ordering::Relaxed,
        );
        if desktop.quitting.load(std::sync::atomic::Ordering::Acquire) {
            return Err("连接已取消".into());
        }
        if let Err(reason) = profile::remember::save(&desktop.data, &auth, options) {
            conn["loginWarning"] = reason.into();
        }
        desktop.pool.bind(auth.conn.device.route);
        if let Ok(n) = desktop.node() {
            n.station.bind_identity(&auth.conn.profile)?;
            n.register_jump(&auth.conn);
            n.register_server(&auth.conn);
        }
        {
            if let Err(reason) = desktop.bridge.bind(&desktop.data, desktop.tools(), &auth) {
                conn["loginWarning"] = reason.into();
            }
        }
        *active = Some(auth);
        drop(active);
        if let Ok(n) = desktop.node() {
            n.broadcast_servers()
        }
        Ok(conn)
    })
    .await
}
#[tauri::command]
async fn update_profile(state: crate::servers::Scope, change: Change) -> Result<Account, String> {
    blocking(move || {
        let mut session = state.session.lock().map_err(|_| "登录状态不可用")?;
        let auth = session.as_mut().ok_or("请重新登录")?;
        let account = auth.update(&change)?;
        // Publish the verified path, never the unchecked value from the view.
        if matches!(change, Change::Workspace { .. }) {
            if let Ok(node) = state.node() {
                node.register_server(&auth.conn);
                drop(session);
                node.broadcast_servers();
            }
        }
        Ok(account)
    })
    .await
}
#[tauri::command]
async fn logout(state: crate::servers::Scope) -> Result<(), String> {
    blocking(move || {
        if state.session.lock().unwrap().is_some() {
            return Err("请在服务器详情中断开连接".into());
        }
        state.ssh_handshake.lock().unwrap().take();
        Ok(())
    })
    .await
}
#[tauri::command]
async fn diagnose(state: crate::servers::Scope) -> Result<serde_json::Value, String> {
    blocking(move || {
        let conn = state
            .session
            .lock()
            .unwrap()
            .as_ref()
            .map(|a| a.conn.clone());
        let Some(t) = conn else {
            let (target, _) = state
                .direct
                .lock()
                .unwrap()
                .clone()
                .ok_or("请先连接服务器")?;
            return servers::program_check(&target, &target.root);
        };
        let folder = t.profile.default_workspace.clone();
        if t.instance.is_nil() || t.agent != profile::Agent::Codex {
            return servers::program_check(&t.target, &folder);
        }
        let cmd = t.target.inside(&format!(
            "python3 -I -c {} {} {} {}",
            ssh::quote(include_str!("diagnose.py")),
            ssh::quote(&t.target.codex),
            ssh::quote(&folder),
            if t.is_published(t.instance) {
                "published"
            } else {
                "private"
            }
        ));
        let text = t.target.run(&cmd, Vec::new())?;
        serde_json::from_str(text.lines().last().unwrap_or(""))
            .map_err(|_| "无法解析诊断结果".to_string())
    })
    .await
}
#[cfg(target_os = "macos")]
extern "C" {
    fn panetide_observe_resize(view: *mut std::ffi::c_void);
    fn panetide_request_quit();
    fn panetide_alpha(view: *mut std::ffi::c_void, alpha: f64);
    fn panetide_drag(view: *mut std::ffi::c_void) -> bool;
}

#[tauri::command]
fn drag_window(window: tauri::WebviewWindow) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        window
            .with_webview(|view| unsafe {
                let _accepted = panetide_drag(view.inner());
                #[cfg(all(debug_assertions, feature = "ui-tests"))]
                println!("QA native drag press matched={_accepted}");
            })
            .map_err(|_| "无法拖动窗口".into())
    }
    #[cfg(not(target_os = "macos"))]
    {
        window.start_dragging().map_err(|_| "无法拖动窗口".into())
    }
}

#[tauri::command]
fn window_opacity(window: tauri::WebviewWindow, percent: u8) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let alpha = f64::from(percent.clamp(50, 100)) / 100.0;
        window
            .with_webview(move |view| unsafe { panetide_alpha(view.inner(), alpha) })
            .map_err(|_| "无法调整窗口不透明度".into())
    }
    #[cfg(target_os = "linux")]
    {
        use gtk::prelude::WidgetExt;
        let view = window.clone();
        window
            .run_on_main_thread(move || {
                if let Ok(native) = view.gtk_window() {
                    native.set_opacity(f64::from(percent.clamp(50, 100)) / 100.0)
                }
            })
            .map_err(|_| "无法调整窗口不透明度".into())
    }
    #[cfg(windows)]
    {
        use windows_sys::Win32::UI::WindowsAndMessaging::*;
        let hwnd = window.hwnd().map_err(|_| "无法访问主窗口")?.0;
        let alpha = ((u16::from(percent.clamp(50, 100)) * 255 + 50) / 100) as u8;
        // SAFETY: this HWND belongs to the invoking Tauri webview. Change
        // only the layered bit, keeping all the other extended styles.
        unsafe {
            let style = GetWindowLongW(hwnd, GWL_EXSTYLE);
            if style & WS_EX_LAYERED as i32 == 0 {
                if alpha == 255 {
                    return Ok(());
                }
                SetWindowLongW(hwnd, GWL_EXSTYLE, style | WS_EX_LAYERED as i32);
            }
            if SetLayeredWindowAttributes(hwnd, 0, alpha, LWA_ALPHA) == 0 {
                SetWindowLongW(hwnd, GWL_EXSTYLE, style);
                return Err("无法调整窗口不透明度".into());
            }
        }
        Ok(())
    }
}

#[tauri::command]
fn window_material(window: tauri::WebviewWindow, glass: bool) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        use tauri::window::{Effect, EffectState, EffectsBuilder};
        let effect = glass.then(|| {
            EffectsBuilder::new()
                .effect(Effect::Sidebar)
                .state(EffectState::Active)
                .build()
        });
        window
            .set_effects(effect)
            .map_err(|_| "无法切换系统毛玻璃效果".into())
    }
    #[cfg(windows)]
    {
        use tauri::window::{Effect, EffectsBuilder};
        let effect = glass.then(|| EffectsBuilder::new().effect(Effect::Acrylic).build());
        window
            .set_effects(effect)
            .map_err(|_| "无法切换系统毛玻璃效果".into())
    }
    #[cfg(target_os = "linux")]
    {
        // GTK has no portable way to blur other windows. The WebView uses
        // a translucent, theme-coloured backdrop, without capturing the screen.
        let _ = (window, glass);
        Ok(())
    }
}
fn main() {
    if let Some(path) = std::env::var_os("PANETIDE_ASK_SOCKET") {
        std::process::exit(if ssh_prompt::helper(path).is_ok() {
            0
        } else {
            1
        });
    }
    if local_tools::browser::host::as_native_host() {
        return;
    }
    updater::starting();
    #[cfg(windows)]
    let display = match platform::webview::initialize() {
        Ok(Some(display)) => display,
        Ok(None) => return,
        Err(reason) => {
            platform::webview::error(&reason);
            return;
        }
    };
    #[cfg(target_os = "linux")]
    platform::launcher::register();
    let builder = tauri::Builder::default();
    // Native Messaging and SSH prompts above must remain separate, short-lived
    // helpers. Only normal launches bring the existing workspace forward.
    #[cfg(not(target_os = "macos"))]
    let builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
        let ui = app.clone();
        let _ = app.run_on_main_thread(move || background::show(&ui));
    }));
    let context = tauri::generate_context!();
    #[cfg(not(target_os = "macos"))]
    let context = {
        // The local webview owns the controls on Windows and Linux. Keep
        // AppKit's native buttons on macOS and avoid a second title bar.
        let mut context = context;
        let main = &mut context.config_mut().app.windows[0];
        main.decorations = false;
        // Build during setup on Windows so a stale WebView2 can be repaired.
        #[cfg(windows)]
        {
            main.create = false;
        }
        context
    };
    let app = builder
        .plugin(tauri_plugin_dialog::init())
        .setup(move |app| {
            #[cfg(windows)]
            if !display.open(app.handle()) {
                app.handle().exit(1);
                return Ok(());
            }
            #[cfg(all(debug_assertions, feature = "ui-tests", target_os = "macos"))]
            let data = qa::install(app)?;
            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                window.with_webview(|view| unsafe { panetide_observe_resize(view.inner()) })?;
            }
            let _ = APP.set(app.handle().clone());
            #[cfg(not(all(debug_assertions, feature = "ui-tests", target_os = "macos")))]
            {
                let root = storage::location().unwrap_or_default();
                // A bad local profile must still have a visible retry path.
                shell::install(app.handle(), &root);
                #[cfg(windows)]
                let _ = background::install(app.handle());
                accounts::prepare(app.handle());
            }
            #[cfg(all(debug_assertions, feature = "ui-tests", target_os = "macos"))]
            shell::install(app.handle(), &data);
            #[cfg(all(debug_assertions, feature = "ui-tests", target_os = "macos"))]
            app.manage(Desktop {
                data,
                ..Default::default()
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() == "main"
                && matches!(
                    event,
                    tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_)
                )
            {
                shell::changed(window.app_handle());
            }
            if window.try_state::<Desktop>().is_none() {
                #[cfg(windows)]
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    if window.label() == "main"
                        && background::install(window.app_handle()).is_ok()
                        && window.hide().is_ok()
                    {
                        api.prevent_close();
                    }
                }
                return;
            }
            if let tauri::WindowEvent::Focused(focused) = event {
                if window.label() == "main" {
                    background::focus(window.app_handle(), *focused)
                }
            }
            if window.label() == "main" {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    if background::hide(window.app_handle()) {
                        api.prevent_close();
                    }
                }
            }
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                let state = window.state::<Desktop>();
                state.quit();
                local_tools::close_browser(window.app_handle());
            }
        })
        .invoke_handler({
            let handler: fn(tauri::ipc::Invoke<tauri::Wry>) -> bool = tauri::generate_handler![
                preview::open_preview,
                runtime::open_web_link,
                documents::document_editors,
                file_access::document_action,
                file_access::cancel_document,
                bridge::terminal_control,
                bridge::device_folders,
                runtime::save_preview,
                local_tools::browser::browser_control,
                local_tools::desktop::desktop_control,
                local_tools::desktop::control_appearance,
                bridge::plugin_inventory,
                bridge::receipt::log::plugin_history,
                bridge::plugin_stop,
                bridge::visual::control_frame,
                bridge::visual::control_badge,
                updater::update_health,
                #[cfg(windows)]
                platform::webview::check_component,
                updater::update_check,
                updater::update_download,
                updater::update_restart,
                updater::update_cancel,
                bridge::plugin_state,
                bridge::plugin_connect,
                diagnose,
                network::pair::station_pair,
                network::direct::rtc_open,
                network::direct::rtc_data,
                network::direct::rtc_close,
                network::internet::network_relay,
                network::stream::network_check,
                shell::window_ready,
                shell::remember_theme,
                #[cfg(not(target_os = "macos"))]
                shell::quit_after_save,
                accounts::local_status,
                accounts::local_account,
                server_sync::search_dialogue,
                quota::server_quota,
                quota::device_quota,
                storage::usage_local,
                library::library_query,
                library::replica::removed_chats,
                library::replica::sync_history,
                library::library_file,
                storage::usage_remote,
                storage::check_local_cleanup,
                storage::uninstall_desktop,
                native::native_busy,
                station::station_snapshot,
                station::station_edit,
                station_index::station_index,
                station::station_open,
                background::task_alert,
                servers::available_agents,
                profile::change_ssh_key,
                profile::server_launcher,
                profile::remove_program,
                bootstrap,
                ssh_prompt::ssh_reply,
                ssh_prompt::dropped_key,
                direct::direct_open,
                environment::environment_setup,
                environment::program_environment,
                agent_setup::agent_setup,
                agent_setup::agent_updates,
                agent_setup::managed_agent,
                agent_setup::installation_folders,
                agent_setup::agent_authorize,
                agent_setup::agent_account,
                desktop_store::store_read,
                desktop_store::store_write,
                servers::desktop_info,
                servers::inspect_host,
                profile::register_program,
                servers::reserve_server,
                servers::close_server,
                servers::ssh_alive,
                servers::server_ping,
                window_material,
                window_opacity,
                drag_window,
                login,
                logout,
                update_profile,
                runtime::browse_directory,
                runtime::browse_program,
                runtime::close_directory,
                runtime::upload_attachment,
                runtime::draft_models,
                runtime::model_catalog,
                runtime::terminal_history,
                runtime::input_history,
                terminal::attach,
                terminal::recover_terminal,
                terminal::detach,
                terminal::resume_transport,
                terminal::write_terminal,
                terminal::resize_terminal,
                terminal::ack_terminal,
                terminal::stop_terminal,
                terminal::check_removal,
                terminal::delete_chat,
                terminal::delete_companion,
                terminal::terminal_status,
                terminal::sync_threads
            ];
            move |invoke: tauri::ipc::Invoke<tauri::Wry>| {
                if invoke.message.webview_ref().label() != "main" {
                    invoke
                        .resolver
                        .reject("Only the PaneTide window can issue local commands");
                    return true;
                }
                if !matches!(
                    invoke.message.command(),
                    "window_ready"
                        | "local_status"
                        | "local_account"
                        | "update_health"
                        | "quit_after_save"
                        | "remember_theme"
                ) && invoke
                    .message
                    .webview_ref()
                    .try_state::<Desktop>()
                    .is_none()
                {
                    invoke.resolver.reject("请先登录 PaneTide");
                    return true;
                }
                handler(invoke)
            }
        })
        .build(context);
    #[cfg(windows)]
    let Ok(app) = app
    else {
        platform::webview::error("无法启动 PaneTide，请重新打开或重新解压完整程序。");
        return;
    };
    #[cfg(not(windows))]
    let app = app.expect("PaneTide could not start");
    app.run(|app, event| {
        #[cfg(target_os = "macos")]
        if matches!(event, tauri::RunEvent::Reopen { .. }) {
            background::show(app);
        }
        if matches!(event, tauri::RunEvent::ExitRequested { .. }) {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.hide();
            }
            shell::finishing(app);
        }
        if matches!(event, tauri::RunEvent::Exit) {
            #[cfg(not(target_os = "macos"))]
            crate::platform::desktop::close();
            #[cfg(target_os = "linux")]
            crate::platform::launcher::unregister();
            updater::update_cancel();
            if let Some(state) = app.try_state::<Desktop>() {
                state.quit();
            }
        }
    });
}

#[cfg(test)]
mod quit_tests {
    use super::*;
    use std::time::Duration;

    #[test]
    fn quit_does_not_wait_for_an_inflight_ssh_request() {
        let desktop = Desktop::default();
        let session = desktop.session.lock().unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        let app = desktop.clone();
        std::thread::spawn(move || {
            app.quit();
            app.quit();
            let _ = tx.send(());
        });
        let result = rx.recv_timeout(Duration::from_millis(300));
        drop(session);
        assert!(result.is_ok());
    }
    #[test]
    fn stalled_server_registry_cannot_block_exit_indefinitely() {
        let d = Desktop::default();
        let list = d.servers.lock().unwrap();
        let copy = d.clone();
        let (done, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            copy.quit();
            let _ = done.send(());
        });
        let result = rx.recv_timeout(Duration::from_millis(1000));
        drop(list);
        assert!(result.is_ok());
    }
}
