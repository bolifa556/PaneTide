//! Uninstall only a complete, signed portable folder. Refuse any extra file
//! or directory, including junctions and user workspaces in the install tree.
use super::bundle;
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const EXTRA: &str = "程序目录中还有其他文件，请先将它们移出后再卸载。";
const FAILED: &str = "无法移到回收站，请检查文件夹权限。";

fn ordinary(path: &Path) -> bool {
    path.symlink_metadata().is_ok_and(|m| {
        #[cfg(windows)]
        {
            use std::os::windows::fs::MetadataExt;
            if m.file_attributes()
                & windows_sys::Win32::Storage::FileSystem::FILE_ATTRIBUTE_REPARSE_POINT
                != 0
            {
                return false;
            }
        }
        m.is_file() || m.is_dir()
    })
}

fn only_owned(root: &Path, files: &[String]) -> Result<(), String> {
    let mut owned = BTreeSet::new();
    for name in files {
        for part in Path::new(name)
            .ancestors()
            .filter(|p| !p.as_os_str().is_empty())
        {
            owned.insert(root.join(part));
        }
    }
    let mut dirs = vec![root.to_path_buf()];
    while let Some(dir) = dirs.pop() {
        if !ordinary(&dir) {
            return Err(EXTRA.into());
        }
        for item in fs::read_dir(dir).map_err(|_| EXTRA)? {
            let p = item.map_err(|_| EXTRA)?.path();
            if !owned.remove(&p) || !ordinary(&p) {
                return Err(EXTRA.into());
            }
            if p.is_dir() {
                dirs.push(p)
            }
        }
    }
    if !owned.is_empty() {
        return Err("程序文件不完整，请重新解压后再试。".into());
    }
    Ok(())
}

pub fn inspect() -> Result<PathBuf, String> {
    let root = super::updates::base()?;
    let doc = bundle::load(&root, env!("CARGO_PKG_VERSION"))?;
    for name in doc.files.keys() {
        bundle::check_file(&root, &doc, name)?
    }
    let mut files: Vec<_> = doc.files.into_keys().collect();
    files.extend([bundle::INDEX.into(), bundle::SIG.into()]);
    #[cfg(windows)]
    {
        let path = super::display::default_path(&root);
        if super::display::marker(&path).as_ref() == Some(&super::display::PIN.sha256) {
            files.push(format!("runtime/WebView2/{}", super::display::MARK));
            for name in super::display::PIN.files.keys() {
                if path.join(name).exists() {
                    files.push(format!("runtime/WebView2/{name}"));
                }
            }
        }
    }
    only_owned(&root, &files)?;
    Ok(root)
}

pub fn trash(root: PathBuf, purge: Option<&Path>) -> Result<(), String> {
    let mut items = vec![root];
    if let Some(data) = purge {
        if !ordinary(data) {
            return Err(EXTRA.into());
        }
        items.push(data.to_owned());
        #[cfg(target_os = "linux")]
        if let Some(profile) = dirs::data_local_dir().map(|base| base.join("dev.panetide.desktop"))
        {
            if ordinary(&profile) && profile.join("WebKitCache").is_dir() {
                items.push(profile)
            }
        }
        #[cfg(windows)]
        if let Some(profile) = data.parent().map(|p| p.join("webview")) {
            if ordinary(&profile) && profile.join("EBWebView").is_dir() {
                items.push(profile)
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        let done = Command::new("/usr/bin/gio")
            .arg("trash")
            .args(items)
            .current_dir("/")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
        if !done.is_ok_and(|s| s.success()) {
            return Err(FAILED.into());
        }
    }
    #[cfg(windows)]
    {
        use std::io::{BufRead, BufReader, Write};
        // Use an inbox helper outside the bundle. No administrator, permanent
        // delete fallback or executable left in the user's temporary folder.
        let mut cmd = Command::new(super::system("WindowsPowerShell/v1.0/powershell.exe"));
        super::hidden(&mut cmd);
        let mut job = cmd
            .current_dir(super::windows_dir())
            .args([
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                include_str!("recycle.ps1"),
            ])
            .env("PANETIDE_REMOVE_PID", std::process::id().to_string())
            .env(
                "PANETIDE_REMOVE_PATHS",
                serde_json::to_string(&items).map_err(|_| FAILED)?,
            )
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| FAILED)?;
        let (tx, rx) = std::sync::mpsc::channel();
        let output = job.stdout.take().unwrap();
        std::thread::spawn(move || {
            let mut line = String::new();
            let _ = BufReader::new(output).read_line(&mut line);
            let _ = tx.send(line);
        });
        if !rx
            .recv_timeout(std::time::Duration::from_secs(10))
            .is_ok_and(|s| s.trim() == "ready")
            || job.stdin.take().unwrap().write_all(b"commit\n").is_err()
        {
            let _ = job.kill();
            let _ = job.wait();
            return Err(FAILED.into());
        }
        std::thread::spawn(move || {
            let _ = job.wait();
        });
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn user_files_never_go_to_trash_with_the_program() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        fs::create_dir_all(root.join("runtime")).unwrap();
        fs::write(root.join("runtime/node"), b"binary").unwrap();
        let files = ["runtime/node".to_string()];
        only_owned(&root, &files).unwrap();
        fs::create_dir(root.join("work")).unwrap();
        assert!(only_owned(&root, &files).is_err());
        fs::remove_dir(root.join("work")).unwrap();
        fs::write(root.join("runtime/notes"), b"my data").unwrap();
        assert!(only_owned(&root, &files).is_err());
        fs::remove_dir_all(root).unwrap();
    }
}
