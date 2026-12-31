//! GNOME resolves Wayland and X11 dock icons by application ID. Supply a
//! per-user desktop entry for this run only. The portable folder stays movable.
use std::{
    fs,
    io::{self, Write},
    path::{Path, PathBuf},
    sync::OnceLock,
};

struct Entry {
    path: PathBuf,
    contents: String,
}
static OWNED: OnceLock<Entry> = OnceLock::new();

fn write(dir: &Path, program: &Path, icon: &Path) -> io::Result<Entry> {
    let path = dir.join("dev.panetide.desktop.desktop");
    let exec = program
        .to_str()
        .filter(|p| !p.chars().any(char::is_control))
        .ok_or(io::ErrorKind::InvalidInput)?;
    let art = icon.to_str().ok_or(io::ErrorKind::InvalidInput)?;
    if !program.is_absolute() || !program.is_file() || !icon.is_file() || !icon.is_absolute() {
        return Err(io::ErrorKind::NotFound.into());
    }
    // Entries use desktop-file argument quoting, not a shell command.
    let exec = exec
        .replace('\\', r"\\\\")
        .replace('"', r#"\\""#)
        .replace('$', r"\\$")
        .replace('`', r"\\`")
        .replace('%', "%%");
    let art = art.replace('\\', r"\\");
    let contents=format!("[Desktop Entry]\nType=Application\nName=PaneTide\nExec=\"{exec}\"\nIcon={art}\nStartupWMClass=PaneTide\nTerminal=false\nNoDisplay=true\n");
    fs::create_dir_all(dir)?;
    let mut writer = fs::File::create_new(&path)?;
    if let Err(e) = writer.write_all(contents.as_bytes()) {
        let _ = fs::remove_file(&path);
        return Err(e);
    }
    Ok(Entry { path, contents })
}
pub fn register() {
    // On desktops without a DRM render node, setting up DMA-BUF only causes
    // an EGL fallback and a blank first frame. Leave hardware and user
    // overrides alone. Set this before GTK starts any worker threads.
    if std::env::var_os("WEBKIT_DISABLE_DMABUF_RENDERER").is_none()
        && !std::fs::read_dir("/dev/dri").is_ok_and(|nodes| {
            nodes
                .flatten()
                .any(|e| e.file_name().as_encoded_bytes().starts_with(b"renderD"))
        })
    {
        std::env::set_var("WEBKIT_DISABLE_DMABUF_RENDERER", "1");
    }
    let Some(dir) = dirs::data_dir() else { return };
    let root = super::root();
    if let Ok(entry) = write(
        &dir.join("applications"),
        &root.join("PaneTide"),
        &root.join("resources/icon.png"),
    ) {
        let _ = OWNED.set(entry);
    }
}
impl Entry {
    fn remove(&self) {
        if self
            .path
            .symlink_metadata()
            .is_ok_and(|m| m.is_file() && m.len() == self.contents.len() as u64)
            && fs::read_to_string(&self.path).as_deref().ok() == Some(&self.contents)
        {
            let _ = fs::remove_file(&self.path);
        }
    }
}
pub fn unregister() {
    if let Some(entry) = OWNED.get() {
        entry.remove()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn preserve_other_and_edited_launchers() {
        let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir(&dir).unwrap();
        let exe = dir.join("a program");
        let icon = dir.join("icon.png");
        for p in [&exe, &icon] {
            fs::write(p, b"fixture").unwrap()
        }
        let one = write(&dir, &exe, &icon).unwrap();
        assert!(write(&dir, &exe, &icon).is_err());
        one.remove();
        assert!(!one.path.exists());
        let two = write(&dir, &exe, &icon).unwrap();
        fs::write(&two.path, "edited").unwrap();
        two.remove();
        assert_eq!(fs::read_to_string(&two.path).unwrap(), "edited");
        fs::remove_dir_all(dir).unwrap();
    }
}
