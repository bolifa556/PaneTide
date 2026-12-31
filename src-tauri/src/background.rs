//! Window visibility never changes the lifetime of a connected session.
use crate::Desktop;
use std::sync::atomic::Ordering;
use tauri::{tray::TrayIconBuilder, AppHandle, Emitter, Manager};

const TRAY: &str = "panetide";
static ACTIVE: std::sync::Mutex<Vec<uuid::Uuid>> = std::sync::Mutex::new(Vec::new());

pub(crate) fn has_jobs() -> bool {
    !ACTIVE.lock().unwrap().is_empty()
}
pub fn activity(app: &AppHandle, id: uuid::Uuid, started: bool) {
    let app = app.clone();
    let _ = app.clone().run_on_main_thread(move || {
        let mut jobs = ACTIVE.lock().unwrap();
        if started {
            jobs.push(id)
        } else {
            jobs.retain(|job| *job != id)
        }
        drop(jobs);
        let focused = app
            .get_webview_window("main")
            .is_some_and(|w| w.is_focused().unwrap_or(false));
        focus(&app, focused);
    });
}

pub fn focus(app: &AppHandle, focused: bool) {
    let n = ACTIVE.lock().unwrap().len();
    let Some(root) = app.try_state::<Desktop>() else {
        return;
    };
    let background = hidden(&root);
    let _ = visible(app, background || (!focused && n > 0));
    if let Some(tray) = app.tray_by_id(TRAY) {
        #[cfg(windows)]
        let _ = tray.set_tooltip(Some(if n > 0 {
            "PaneTide · 控制中"
        } else {
            "PaneTide"
        }));
        #[cfg(not(windows))]
        let _ = tray.set_title((n > 0).then(|| format!("控制中 · {n}")));
    }
}
pub fn show(app: &AppHandle) {
    if !crate::shell::ready(app) {
        return;
    }
    let Some(state) = app.try_state::<Desktop>() else {
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.unminimize();
            let _ = w.show();
            let _ = w.set_focus();
        }
        return;
    };
    // Guard against stale window events when WebKit resumes.
    if let Some(old) = resume_window(&state) {
        let _ = visible(app, false);
        let _ = app.emit_to(
            "main",
            "panetide-wake",
            serde_json::json!({"generation":wake(old)}),
        );
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}
#[cfg(windows)]
#[no_mangle]
extern "C" fn panetide_tray_exit() {
    if let Some(app) = crate::APP.get() {
        crate::shell::request_quit(app)
    }
}
#[cfg(windows)]
fn visible(app: &AppHandle, _: bool) -> tauri::Result<()> {
    install(app)
}
#[cfg(windows)]
pub fn install(app: &AppHandle) -> tauri::Result<()> {
    use tauri::tray::{MouseButton, MouseButtonState, TrayIconEvent};
    if app.tray_by_id(TRAY).is_some() {
        return Ok(());
    }
    TrayIconBuilder::with_id(TRAY)
        .icon(tauri::include_image!("icons/tray-color.png"))
        .tooltip("PaneTide")
        .show_menu_on_left_click(false)
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                let app = tray.app_handle();
                match button {
                    MouseButton::Left => show(app),
                    MouseButton::Right => {
                        extern "C" {
                            fn panetide_menu(index: i32);
                        }
                        unsafe { panetide_menu(crate::shell::tray_theme(app).into()) }
                    }
                    _ => (),
                }
            }
        })
        .build(app)?;
    Ok(())
}
#[cfg(not(windows))]
fn visible(app: &AppHandle, enabled: bool) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem};
    if let Some(tray) = app.tray_by_id(TRAY) {
        return tray.set_visible(enabled);
    }
    if !enabled {
        return Ok(());
    }
    let reveal = MenuItem::with_id(app, "show", "打开 PaneTide", true, None::<&str>)?;
    let stop = MenuItem::with_id(app, "stop-tools", "停止全部控制", true, None::<&str>)?;
    let exit = MenuItem::with_id(app, "exit", "退出 PaneTide", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&reveal, &stop, &exit])?;
    TrayIconBuilder::with_id(TRAY)
        .icon_templated(tauri::include_image!("icons/tray.png"))
        .tooltip("PaneTide")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => show(app),
            "stop-tools" => crate::bridge::stop_all(&app.state::<Desktop>()),
            "exit" => {
                #[cfg(target_os = "macos")]
                unsafe {
                    crate::panetide_request_quit();
                }
                #[cfg(not(target_os = "macos"))]
                crate::shell::request_quit(app)
            }
            _ => (),
        })
        .build(app)?;
    Ok(())
}

// Odd generations are hidden.
// Every transition is monotonic, including repeated close/reopen cycles.
fn wake(value: u64) -> Option<u64> {
    (value & 1 != 0).then(|| value + 1)
}
fn resume_window(d: &Desktop) -> Option<u64> {
    let mut old = d.background.load(Ordering::Acquire);
    loop {
        match d
            .background
            .compare_exchange(old, wake(old)?, Ordering::AcqRel, Ordering::Acquire)
        {
            Ok(_) => return Some(old),
            Err(value) => old = value,
        }
    }
}
pub fn hidden(d: &Desktop) -> bool {
    d.background.load(Ordering::Acquire) & 1 != 0
}
pub fn hide(app: &AppHandle) -> bool {
    let d = app.state::<Desktop>();
    if hidden(&d) {
        return true;
    }
    let Some(window) = app.get_webview_window("main") else {
        return false;
    };
    if d.quitting.load(Ordering::Acquire) || visible(app, true).is_err() {
        return false;
    }
    let generation = d.background.fetch_add(1, Ordering::AcqRel) + 1;
    if window.hide().is_err() {
        let _ = d.background.compare_exchange(
            generation,
            wake(generation).unwrap(),
            Ordering::AcqRel,
            Ordering::Acquire,
        );
        let _ = visible(app, false);
        return false;
    }
    let _ = app.emit_to("main", "panetide-park", generation);
    true
}

#[cfg(target_os = "macos")]
extern "C" fn open_task(key: *const std::ffi::c_char) {
    if key.is_null() {
        return;
    }
    let key = unsafe { std::ffi::CStr::from_ptr(key) };
    let Ok(id) = uuid::Uuid::try_parse_ascii(key.to_bytes()) else {
        return;
    };
    if let Some(app) = crate::APP.get() {
        reveal(app, id);
    }
}
pub fn reveal(app: &AppHandle, id: uuid::Uuid) {
    show(app);
    let _ = app.emit_to("main", "panetide-open-task", id);
}

#[tauri::command]
pub fn task_alert(key: uuid::Uuid, agent: String, event: String) -> bool {
    if cfg!(feature = "ui-tests") {
        return false;
    }
    let item = if event == "dismiss" {
        None
    } else {
        let Some((_, name)) = crate::profile::PROGRAMS.iter().find(|(id, _)| *id == agent) else {
            return false;
        };
        let message = match event.as_str() {
            "approve" => "有一项操作等待批准",
            "answer" => "等待你的回复",
            "done" => "任务已完成",
            "failed" => "任务未完成，点击查看原因",
            _ => return false,
        };
        Some((*name, message))
    };
    #[cfg(target_os = "macos")]
    {
        use std::ffi::{c_char, CString};
        extern "C" {
            fn panetide_task_alert(
                key: *const c_char,
                title: *const c_char,
                text: *const c_char,
                open: extern "C" fn(*const c_char),
            ) -> bool;
        }
        let key = CString::new(key.to_string()).unwrap();
        let Some((title, message)) = item else {
            return unsafe {
                panetide_task_alert(key.as_ptr(), std::ptr::null(), std::ptr::null(), open_task)
            };
        };
        let title = CString::new(title).unwrap();
        let message = CString::new(message).unwrap();
        unsafe { panetide_task_alert(key.as_ptr(), title.as_ptr(), message.as_ptr(), open_task) }
    }
    #[cfg(not(target_os = "macos"))]
    crate::platform::alerts::send((key, item))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reopen_only_changes_visibility() {
        let d = Desktop::default();
        for generation in [1, 3, 5] {
            d.background.fetch_add(1, Ordering::AcqRel);
            assert!(hidden(&d));
            assert_eq!(resume_window(&d), Some(generation));
            assert!(!hidden(&d));
            assert_eq!(resume_window(&d), None);
        }
    }
}
