//! Platform-specific launch paths. Only child environments are changed.
#[cfg(not(target_os = "macos"))]
pub mod alerts;
#[cfg(not(target_os = "macos"))]
pub mod bundle;
#[cfg(not(target_os = "macos"))]
pub mod desktop;
#[cfg(any(windows, test))]
mod display;
#[cfg(windows)]
pub mod dpapi;
#[cfg(target_os = "linux")]
pub mod launcher;
#[cfg(not(target_os = "macos"))]
pub mod removal;
#[cfg(not(target_os = "macos"))]
pub mod updates;
pub mod vault;
#[cfg(windows)]
pub mod webview;
use std::{path::PathBuf, process::Command};
#[cfg(not(target_os = "macos"))]
pub fn root() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|p| p.to_owned()))
        .unwrap_or_default()
}
pub fn python() -> PathBuf {
    #[cfg(windows)]
    return root().join("runtime/python/python.exe");
    #[cfg(unix)]
    PathBuf::from("python3")
}
pub fn hidden(cmd: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    #[cfg(unix)]
    let _ = cmd;
}
pub fn python_command() -> Command {
    let mut cmd = Command::new(python());
    hidden(&mut cmd);
    #[cfg(windows)]
    cmd.args(["-B", "-X", "utf8"]);
    cmd
}
#[cfg(windows)]
pub fn private_file(file: &std::fs::File) -> bool {
    use std::os::windows::io::AsRawHandle;
    use windows_sys::Win32::Storage::FileSystem::*;
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: the borrowed file and output buffer live through this synchronous call.
    let ok = unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) };
    ok != 0 && info.nNumberOfLinks == 1 && info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT == 0
}

// CreateProcessW limits the command line. Linux also limits each
// individual argument to 32 pages. Bound each part separately and remove
// it from the environment before starting any provider.
fn put_script(cmd: &mut Command, encoded: &str) -> usize {
    let chunks = encoded.as_bytes().chunks(12000);
    let count = chunks.len();
    for (i, piece) in chunks.enumerate() {
        cmd.env(
            format!("PANETIDE_BUNDLE_{i}"),
            std::str::from_utf8(piece).unwrap(),
        );
    }
    count
}
pub(crate) fn script(cmd: &mut Command, code: &str) {
    let limit = if cfg!(windows) { 20_000 } else { 96 * 1024 };
    if code.len() > limit {
        use base64::{engine::general_purpose::STANDARD, Engine};
        use std::io::Write;
        let mut archive = flate2::write::ZlibEncoder::new(Vec::new(), flate2::Compression::fast());
        archive.write_all(code.as_bytes()).unwrap();
        let count = put_script(cmd, &STANDARD.encode(archive.finish().unwrap()));
        cmd.args(["-I","-c",&format!("import os,zlib,base64;exec(zlib.decompress(base64.b64decode(''.join(os.environ.pop('PANETIDE_BUNDLE_'+str(i)) for i in range({count})))))")]);
        return;
    }
    cmd.args(["-I", "-c", code]);
}
pub(crate) fn session(cmd: &mut Command) {
    use base64::{engine::general_purpose::STANDARD, Engine};
    static DATA: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
        STANDARD.encode(include_bytes!(concat!(env!("OUT_DIR"), "/session.cjs.gz")))
    });
    #[cfg(windows)]
    let payload = {
        let n = put_script(cmd, &DATA);
        format!("Array.from({{length:{n}}},(_,i)=>{{const k='PANETIDE_BUNDLE_'+i,v=process.env[k];delete process.env[k];return v}}).join('')")
    };
    #[cfg(unix)]
    let payload = format!("'{}'", *DATA);
    cmd.args([
        "--input-type=commonjs",
        "-e",
        &format!(
            "eval(require('node:zlib').gunzipSync(Buffer.from({payload},'base64')).toString())"
        ),
        "panetide-station",
    ]);
}
pub(crate) fn node() -> PathBuf {
    #[cfg(windows)]
    return root().join("runtime/node/node.exe");
    #[cfg(target_os = "linux")]
    {
        let exe = root().join("runtime/node/node");
        if exe.is_file() {
            return exe;
        }
    }
    #[cfg(unix)]
    PathBuf::from("node")
}

// A device reference can originate on another OS. Keep the wire path intact;
// use the current OS's path API only at the device executing the operation.
pub fn absolute(path: &str) -> bool {
    if path.starts_with('/') {
        return !path.split('/').any(|p| p == "..");
    }
    matches!(path.as_bytes(), [letter,b':', b'/'|b'\\', ..] if letter.is_ascii_alphabetic())
        && !path[3..].contains(':')
        && !path[3..].split(['\\', '/']).any(|part| part == "..")
}
// SSH programs and launchers are POSIX paths even when the client runs
// on Windows. Only a local program should use the local filesystem parser.
pub fn program_path(path: &str, ssh: bool) -> bool {
    absolute(path)
        && if ssh {
            path.starts_with('/')
        } else {
            std::path::Path::new(path).is_absolute()
        }
}
pub fn create_private(path: &std::path::Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new().mode(0o700).create(path)
    }
    #[cfg(windows)]
    std::fs::create_dir(path)
}
// Match Explorer's hidden/system attributes and the dotfile convention of
// other devices. A visible-only listing never opens a file to decide this.
pub fn hidden_entry(entry: &std::fs::DirEntry, name: &str) -> bool {
    if name.starts_with('.') {
        return true;
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_ATTRIBUTE_HIDDEN, FILE_ATTRIBUTE_SYSTEM,
        };
        entry.metadata().is_ok_and(|m| {
            m.file_attributes() & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM) != 0
        })
    }
    #[cfg(unix)]
    {
        let _ = entry;
        false
    }
}

// The drive mask is cheap and does not probe removable media or attempt
// to reconnect mapped network drives. Never include it in a peer response.
pub fn local_page(page: serde_json::Value) -> serde_json::Value {
    #[cfg(windows)]
    {
        // SAFETY: GetLogicalDrives takes no pointers and returns a bit mask.
        let mask = unsafe { windows_sys::Win32::Storage::FileSystem::GetLogicalDrives() };
        let drives: Vec<_> = (0..26u8)
            .filter(|i| mask & (1u32 << i) != 0)
            .map(|i| format!("{}:\\", (b'A' + i) as char))
            .collect();
        let mut page = page;
        page["drives"] = serde_json::json!(drives);
        page
    }
    #[cfg(unix)]
    page
}
// Initial picker navigation only. Never recover an explicit open or a write.
pub(crate) fn initial_directory(
    root: &std::path::Path,
    home: &std::path::Path,
    confined: bool,
) -> std::path::PathBuf {
    for path in root.ancestors() {
        // Avoid jumping to the filesystem root of a missing mount.
        if path != root
            && (path.parent().is_none()
                || matches!(path.to_str(), Some("/Volumes" | "/mnt" | "/media")))
        {
            break;
        }
        if let Ok(dir) = path.canonicalize() {
            if confined && !dir.starts_with(home) {
                break;
            }
            if dir.read_dir().is_ok() {
                return dir;
            }
        }
    }
    home.to_owned()
}
pub fn display(path: &std::path::Path) -> String {
    let text = path.to_string_lossy();
    #[cfg(windows)]
    if let Some(drive) = text.strip_prefix(r"\\?\").filter(|p| absolute(p)) {
        return drive.replace('/', "\\");
    }
    #[cfg(windows)]
    return text.replace('/', "\\");
    #[cfg(not(windows))]
    text.into_owned()
}
#[cfg(test)]
mod path_tests {
    #[test]
    fn first_open_uses_nearest_existing_folder_without_creating_it() {
        let base = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let home = base.join("home");
        std::fs::create_dir_all(&home).unwrap();
        let home = home.canonicalize().unwrap();
        let missing = home.join("PaneTide").join("workspace");
        assert_eq!(super::initial_directory(&missing, &home, false), home);
        assert_eq!(super::initial_directory(&base, &home, true), home);
        assert!(!missing.exists());
        std::fs::remove_dir_all(base).unwrap();
    }
    #[test]
    fn long_acp_client_is_not_one_exec_argument() {
        let mut cmd = super::python_command();
        let code=format!("{}\nimport os\nassert not any(k.startswith('PANETIDE_BUNDLE_') for k in os.environ)\nprint('ok')", "# 传输\n".repeat(24000));
        super::script(&mut cmd, &code);
        assert!(cmd.get_args().all(|v| v.len() < 20_000));
        assert!(cmd
            .get_envs()
            .filter_map(|(_, v)| v)
            .all(|v| v.len() <= 12_000));
        #[cfg(unix)]
        {
            let output = cmd.output().unwrap();
            assert!(output.status.success());
            assert_eq!(output.stdout, b"ok\n");
        }
    }
    #[test]
    fn programs_belong_to_the_target_machine() {
        assert!(super::program_path("/home/test/.local/bin/opencode", true));
        assert!(!super::program_path(r"C:\Programs\codex.exe", true));
        assert!(!super::program_path("/home/test/../bad", true));
        assert_eq!(
            super::program_path(r"C:\Tools\node.exe", false),
            cfg!(windows)
        );
        assert_eq!(
            super::program_path("/usr/local/bin/claude", false),
            cfg!(unix)
        );
    }
    #[test]
    fn workspace_paths_from_other_devices() {
        for good in [
            r"D:\Projects\演示",
            "C:/Users/Test User/project",
            "/home/test/demo",
        ] {
            assert!(super::absolute(good))
        }
        for invalid in [
            r"D:foo",
            r"\\srv\shared",
            r"C:\x\..\y",
            "C:/x/../y",
            r"C:\x:stream",
            "/x/../y",
        ] {
            assert!(!super::absolute(invalid))
        }
    }
}

#[cfg(windows)]
pub fn windows_dir() -> PathBuf {
    std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
}
#[cfg(windows)]
pub fn system(name: &str) -> PathBuf {
    windows_dir().join("System32").join(name)
}
