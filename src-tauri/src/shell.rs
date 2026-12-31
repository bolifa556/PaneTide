//! Only the first rendered surface opens the window. Geometry is independent
//! of any SSH connection and contains no account data.
use serde::{Deserialize, Serialize};
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
    time::Duration,
};
use tauri::{AppHandle, Manager, PhysicalPosition, PhysicalSize, WebviewWindow};

#[derive(Default, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default)]
struct Frame {
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    scale: f64,
    maximized: bool,
    theme: u8,
}
pub struct Shell {
    path: PathBuf,
    ready: AtomicBool,
    queued: AtomicBool,
    frame: Mutex<Frame>,
    writing: Mutex<()>,
}

fn valid(x: i32, y: i32, w: u32, h: u32, px: i32, py: i32) -> bool {
    // The left end of the title bar must remain reachable after undocking.
    let dx = i64::from(px) - i64::from(x);
    let dy = i64::from(py) - i64::from(y);
    dx >= 0 && dy >= 0 && dx + 100 < i64::from(w) && dy + 48 < i64::from(h)
}
fn restore(w: &WebviewWindow, f: Frame) {
    let has_size = (0.5..=8.0).contains(&f.scale) && f.width > 0 && f.height > 0;
    let area = has_size
        .then(|| w.available_monitors())
        .and_then(Result::ok)
        .and_then(|screens| {
            screens.into_iter().find(|s| {
                let r = s.work_area();
                valid(
                    r.position.x,
                    r.position.y,
                    r.size.width,
                    r.size.height,
                    f.x,
                    f.y,
                )
            })
        });
    let placed = area.is_some();
    let Some(screen) = area.or_else(|| w.current_monitor().ok().flatten()) else {
        return;
    };
    let r = screen.work_area();
    let scale = screen.scale_factor();
    if has_size {
        let size = PhysicalSize::new(
            ((f.width as f64 * scale / f.scale).round() as u32).min(r.size.width),
            ((f.height as f64 * scale / f.scale).round() as u32).min(r.size.height),
        );
        let _ = w.set_size(size);
        if placed && std::env::var_os("WAYLAND_DISPLAY").is_none() {
            let x = f.x.min(
                r.position
                    .x
                    .saturating_add((r.size.width - size.width) as i32),
            );
            let y = f.y.min(
                r.position
                    .y
                    .saturating_add((r.size.height - size.height) as i32),
            );
            let _ = w.set_position(PhysicalPosition::new(x, y));
        } else {
            let _ = w.center();
        }
    }
    if f.maximized
        || w.outer_size()
            .is_ok_and(|s| s.width > r.size.width || s.height > r.size.height)
    {
        let _ = w.maximize();
    }
}
pub fn install(app: &AppHandle, root: &std::path::Path) {
    let path = root.join("window.json");
    let frame: Frame = if root.is_absolute()
        && !root.is_symlink()
        && path
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() < 1024)
    {
        crate::station::read(&path).unwrap_or_default()
    } else {
        Frame::default()
    };
    if let Some(w) = app.get_webview_window("main") {
        restore(&w, frame);
    }
    app.manage(Shell {
        path,
        ready: AtomicBool::new(false),
        queued: AtomicBool::new(false),
        frame: Mutex::new(frame),
        writing: Mutex::new(()),
    });
}
pub fn ready(app: &AppHandle) -> bool {
    app.try_state::<Shell>()
        .is_some_and(|s| s.ready.load(Ordering::Acquire))
}
#[tauri::command]
pub fn window_ready(window: WebviewWindow) -> Result<(), String> {
    let state = window.state::<Shell>();
    if !state.ready.swap(true, Ordering::AcqRel) {
        if let Err(e) = window.show() {
            state.ready.store(false, Ordering::Release);
            return Err(e.to_string());
        }
        let _ = window.set_focus();
        changed(window.app_handle());
    }
    Ok(())
}
fn current(w: &WebviewWindow, mut f: Frame) -> Option<Frame> {
    if w.is_minimized().ok()? || w.is_fullscreen().ok()? {
        return None;
    }
    f.maximized = w.is_maximized().ok()?;
    if !f.maximized {
        let p = w.outer_position().ok()?;
        let s = w.inner_size().ok()?;
        if p.x <= -30000 || p.y <= -30000 || s.width < 200 || s.height < 150 {
            return None;
        }
        f.x = p.x;
        f.y = p.y;
        f.width = s.width;
        f.height = s.height;
        f.scale = w.scale_factor().ok()?;
    }
    Some(f)
}
pub fn changed(app: &AppHandle) {
    let Some(s) = app.try_state::<Shell>() else {
        return;
    };
    if !s.ready.load(Ordering::Acquire) || s.queued.swap(true, Ordering::AcqRel) {
        return;
    }
    let h = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(420)).await;
        let app = h.clone();
        let _ = h.run_on_main_thread(move || {
            let state = app.state::<Shell>();
            if !state.queued.swap(false, Ordering::AcqRel) {
                return;
            }
            let Some(w) = app.get_webview_window("main") else {
                return;
            };
            if record(&w, &state) {
                let h = app.clone();
                tauri::async_runtime::spawn_blocking(move || persist(&h));
            }
        });
    });
}
fn record(w: &WebviewWindow, s: &Shell) -> bool {
    let before = *s.frame.lock().unwrap();
    let Some(mut next) = current(w, before) else {
        return false;
    };
    let mut state = s.frame.lock().unwrap();
    next.theme = state.theme;
    if *state == next {
        return false;
    }
    *state = next;
    true
}
// Typical exit has no work here. A quit during an active resize should
// preserve the last position without waiting for a pending debounce timer.
pub fn finishing(app: &AppHandle) {
    let Some(s) = app.try_state::<Shell>() else {
        return;
    };
    if s.queued.swap(false, Ordering::AcqRel) {
        if let Some(window) = app.get_webview_window("main") {
            if record(&window, &s) {
                persist(app)
            }
        }
    }
}
fn persist(app: &AppHandle) {
    let state = app.state::<Shell>();
    if !state.path.is_absolute()
        || state
            .path
            .parent()
            .is_none_or(|p| !p.is_dir() || p.is_symlink())
    {
        return;
    }
    // Serialize writes without holding the frame lock across fsync.
    let _write = state.writing.lock().unwrap();
    let frame = *state.frame.lock().unwrap();
    let _ = crate::station::save(&state.path, &frame);
}
#[tauri::command]
pub async fn remember_theme(app: AppHandle, theme: u8) {
    let s = app.state::<Shell>();
    if theme > 4 {
        return;
    }
    {
        let mut f = s.frame.lock().unwrap();
        if f.theme == theme && s.path.exists() {
            return;
        }
        f.theme = theme;
    }
    tauri::async_runtime::spawn_blocking(move || persist(&app));
}
#[cfg(windows)]
pub fn tray_theme(app: &AppHandle) -> u8 {
    app.state::<Shell>().frame.lock().unwrap().theme
}
// The tray lives outside the DOM. Acknowledge pending writes before exit.
// Each timeout belongs to its own request. An earlier cancellation must never
// terminate a later confirmation, even if the user retries within 1.5 seconds.
#[cfg(not(target_os = "macos"))]
static QUIT: Mutex<Option<uuid::Uuid>> = Mutex::new(None);

#[cfg(not(target_os = "macos"))]
pub fn request_quit(app: &AppHandle) {
    let ticket = uuid::Uuid::new_v4();
    {
        let mut pending = QUIT.lock().unwrap();
        if pending.is_some() {
            return;
        }
        *pending = Some(ticket);
    }
    let Some(w) = app.get_webview_window("main") else {
        app.exit(0);
        return;
    };
    let _ = w.eval(format!(
        r#"Promise.resolve(window.panetideFlush?.()).then(saved =>
          window.__TAURI_INTERNALS__.invoke('quit_after_save', {{
            ticket: '{ticket}', saved: saved !== false, jobs: window.panetideJobs || 0
          }}))"#
    ));
    let h = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(1500)).await;
        // A lost web process cannot hold up quitting. The nil ticket marks
        // a dialog, where only the user can decide.
        if *QUIT.lock().unwrap() == Some(ticket) {
            h.exit(0);
        }
    });
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
pub fn quit_after_save(app: AppHandle, ticket: uuid::Uuid, saved: bool, jobs: u32) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
    {
        let mut pending = QUIT.lock().unwrap();
        if ticket.is_nil() || *pending != Some(ticket) {
            return;
        }
        *pending = saved.then_some(uuid::Uuid::nil());
    }
    if !saved {
        crate::background::show(&app);
    } else if jobs == 0 && !crate::background::has_jobs() {
        app.exit(0);
    } else {
        let note = if jobs == 0 {
            "退出会停止当前的设备控制。".to_owned()
        } else {
            format!("还有 {jobs} 个对话正在执行任务或等待确认，退出可能中断任务。")
        };
        let mut dialog = app.dialog().message(note).title("退出 PaneTide？").buttons(
            MessageDialogButtons::OkCancelCustom("退出 PaneTide".into(), "取消".into()),
        );
        if let Some(w) = app
            .get_webview_window("main")
            .filter(|w| w.is_visible().unwrap_or(false))
        {
            dialog = dialog.parent(&w);
        }
        dialog.show(move |exit| {
            if exit {
                app.exit(0)
            } else {
                *QUIT.lock().unwrap() = None;
                crate::background::show(&app);
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn restore_on_a_connected_monitor_only() {
        assert!(valid(-1920, 0, 1920, 1080, -1830, 18));
        assert!(!valid(0, 0, 1920, 1080, -1830, 18));
        assert!(!valid(0, 0, 1920, 1080, 1890, 20));
        assert!(!valid(0, 0, 1920, 1080, 10, i32::MIN));
    }
}
