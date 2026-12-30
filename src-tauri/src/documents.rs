//! macOS file associations. Opening an executable link always requires an editor.
use std::path::{Path, PathBuf};
use uuid::Uuid;

fn document(path: &str, cwd: Option<&Path>, reveal: bool) -> Result<PathBuf, String> {
    if path.is_empty()
        || path.len() > 8192
        || path.starts_with("//")
        || path.chars().any(char::is_control)
    {
        return Err("文件路径无效".into());
    }
    let path = if let Some(rest) = path.strip_prefix("~/") {
        dirs::home_dir().ok_or("找不到个人目录")?.join(rest)
    } else if Path::new(path).is_absolute() {
        PathBuf::from(path)
    } else {
        cwd.filter(|p| p.is_absolute())
            .ok_or("无法确定工作目录")?
            .join(path)
    };
    let real = path
        .canonicalize()
        .map_err(|_| "文件不存在或没有访问权限")?;
    let meta = real.metadata().map_err(|_| "无法读取文件信息")?;
    if !(meta.is_dir() || meta.is_file()) {
        return Err("仅支持文件和目录".into());
    }
    let extension = real
        .extension()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    let safe = matches!(
        extension.as_str(),
        "txt"
            | "md"
            | "markdown"
            | "rst"
            | "pdf"
            | "rtf"
            | "csv"
            | "tsv"
            | "json"
            | "toml"
            | "yaml"
            | "yml"
            | "doc"
            | "docx"
            | "xls"
            | "xlsx"
            | "ppt"
            | "pptx"
            | "pages"
            | "numbers"
            | "key"
            | "jpg"
            | "jpeg"
            | "png"
            | "gif"
            | "heic"
            | "tif"
            | "tiff"
            | "webp"
            | "avif"
            | "bmp"
            | "mp3"
            | "wav"
            | "mp4"
            | "mov"
            | "m4a"
            | "rs"
            | "swift"
            | "tsx"
            | "ts"
            | "c"
            | "cpp"
            | "h"
            | "java"
            | "go"
            | "css"
            | "log"
            | "tex"
    );
    #[cfg(unix)]
    let executable = {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    };
    #[cfg(not(unix))]
    let executable = false;
    if !reveal && meta.is_file() && (!safe || executable) {
        return Err("请在 Finder 中查看此类文件".into());
    }
    Ok(real)
}

pub(crate) fn resolve_local(
    state: &crate::Desktop,
    chat: Uuid,
    workspace: Option<crate::bridge::Workspace>,
    path: &str,
) -> Result<PathBuf, String> {
    let station = state.station.as_ref().ok_or("仅支持本机文件")?;
    let node = state.node()?;
    let st = &node.station;
    if station.node != st.id
        || station.program.starts_with("ssh:")
        || workspace
            .as_ref()
            .is_some_and(|w| w.kind != "device" || w.id != st.id)
    {
        return Err("请复制路径后在原设备查看".into());
    }
    if let Some(w) = workspace.as_ref() {
        w.validate()?
    }
    let cwd = crate::station_index::chat_directory(st, &st.id, &station.program, chat)?;
    let dir = workspace
        .as_ref()
        .map(|w| Path::new(&w.path))
        .unwrap_or(&cwd);
    document(path, Some(dir), true)
}
const EDITORS: [(&str, &str, &str); 3] = [
    ("VS Code", "Visual Studio Code", "code"),
    ("Cursor", "Cursor", "cursor"),
    ("Zed", "Zed", "zed"),
];
fn editor_path(name: &str) -> Option<(PathBuf, &'static str)> {
    let (_, app, cli) = EDITORS.iter().find(|x| x.0 == name)?;
    let found = [
        PathBuf::from("/Applications"),
        dirs::home_dir()?.join("Applications"),
    ]
    .into_iter()
    .map(|d| d.join(format!("{app}.app")))
    .find(|p| p.is_dir())?;
    Some((found, cli))
}
#[tauri::command]
pub fn document_editors() -> Vec<String> {
    EDITORS
        .iter()
        .filter_map(|(k, _, _)| editor_path(k).map(|_| k.to_string()))
        .collect()
}
pub(crate) fn open_local(
    path: &Path,
    action: &str,
    editor: Option<&str>,
    line: Option<u32>,
    column: Option<u32>,
) -> Result<(), String> {
    let path_str = path.to_str().ok_or("路径不可用")?;
    let target = document(path_str, None, true)?;
    #[cfg(target_os = "macos")]
    {
        use std::process::{Command, Stdio};
        let mut cmd = Command::new("/usr/bin/open");
        let ext = target
            .extension()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_ascii_lowercase();
        let source = matches!(
            ext.as_str(),
            "py" | "pyi"
                | "sh"
                | "bash"
                | "zsh"
                | "js"
                | "ts"
                | "tsx"
                | "jsx"
                | "mjs"
                | "cjs"
                | "rs"
                | "go"
                | "java"
                | "cpp"
                | "h"
                | "c"
                | "swift"
                | "css"
                | "html"
                | "xml"
                | "toml"
                | "yaml"
                | "json"
                | "ipynb"
                | "sql"
                | "rb"
                | "php"
                | "lua"
        );
        let mut arg = target.clone();
        match action {
            "reveal" => {
                cmd.arg("-R");
            }
            "terminal" => {
                cmd.args(["-b", "com.apple.Terminal"]);
                if !target.is_dir() {
                    arg = target.parent().ok_or("找不到目录")?.into();
                }
            }
            "editor" if target.is_file() => {
                let (application, bin) =
                    editor_path(editor.unwrap_or("VS Code")).ok_or("本机未安装对应编辑器")?;
                let cli = application.join("Contents/Resources/app/bin").join(bin);
                if let Some(row) = line.filter(|_| cli.is_file()) {
                    cmd = Command::new(cli);
                    cmd.arg("--goto");
                    arg = PathBuf::from(format!(
                        "{}:{}:{}",
                        target.display(),
                        row,
                        column.unwrap_or(1)
                    ));
                } else {
                    cmd.arg("-a").arg(application);
                }
            }
            "preview" if target.is_file() => {
                if !source {
                    document(path_str, None, false)?;
                }
                cmd = Command::new("/usr/bin/qlmanage");
                cmd.arg("-p");
            }
            "open" if target.is_dir() => {
                if ext == "app" || target.join("Contents/Info.plist").is_file() {
                    cmd.arg("-R");
                } else {
                    cmd.args(["-b", "com.apple.finder"]);
                }
            }
            "open" if source => {
                cmd.arg("-t");
            }
            "open" => {
                document(path_str, None, false)?;
            }
            _ => return Err("此操作不可用".into()),
        }
        if cmd
            .arg(arg)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
        {
            Ok(())
        } else {
            Err("无法打开，请在 Finder 中查看".into())
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (target, action, editor, line, column);
        Err("请复制路径后打开".into())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn never_launch_executable_aliases() {
        let dir = std::env::temp_dir().join(Uuid::new_v4().to_string());
        std::fs::create_dir(&dir).unwrap();
        let p = dir.join("笔记 1.pdf");
        std::fs::write(&p, b"fixture").unwrap();
        assert_eq!(
            document("笔记 1.pdf", Some(&dir), false).unwrap(),
            p.canonicalize().unwrap()
        );
        assert!(document("//host/share", Some(&dir), true).is_err());
        assert!(document("no-cwd.pdf", None, false).is_err());
        let cmd = dir.join("skip.command");
        std::fs::write(&cmd, b"").unwrap();
        assert!(document("skip.command", Some(&dir), false).is_err());
        assert!(document("skip.command", Some(&dir), true).is_ok());
        #[cfg(unix)]
        {
            use std::os::unix::fs::{symlink, PermissionsExt};
            symlink(&cmd, dir.join("alias.pdf")).unwrap();
            assert!(document("alias.pdf", Some(&dir), false).is_err());
            std::fs::set_permissions(&p, std::fs::Permissions::from_mode(0o700)).unwrap();
            assert!(document("笔记 1.pdf", Some(&dir), false).is_err());
        }
        std::fs::remove_dir_all(dir).unwrap()
    }
}
