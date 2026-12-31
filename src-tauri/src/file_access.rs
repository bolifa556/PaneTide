//! On-demand file operations for explicit clicks. Link rendering never contacts a device.
use crate::{
    bridge::{Call, Workspace},
    servers, ssh, Desktop,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs::{self, File},
    io::{Read, Seek, Write},
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, LazyLock, Mutex,
    },
};
use tauri::{ipc::Response, Manager};
use uuid::Uuid;
const BLOCK: usize = 524288;
const INLINE: u64 = 32 * 1024 * 1024;
const QUICK_LOOK: u64 = 64 * 1024 * 1024;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Request {
    chat: Uuid,
    workspace: Option<Workspace>,
    path: String,
    action: String,
    transfer: Uuid,
    offset: Option<u64>,
    stamp: Option<String>,
    line: Option<u32>,
    column: Option<u32>,
    editor: Option<String>,
}

enum Source {
    Local(PathBuf),
    Ssh(ssh::Target, String),
    Peer(Arc<crate::network::Node>, String, PeerScope),
}
enum PeerScope {
    Workspace(String),
    Program(String),
}
#[derive(Serialize, Deserialize)]
pub(crate) struct Part {
    size: u64,
    stamp: String,
    data: String,
}
impl Part {
    fn response(&self) -> Result<Response, String> {
        serde_json::to_string(self)
            .map(Response::new)
            .map_err(|e| e.to_string())
    }
}

fn regular(path: &Path) -> Result<File, String> {
    let mut open = fs::OpenOptions::new();
    open.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        open.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    open.open(path)
        .ok()
        .filter(|f| f.metadata().is_ok_and(|m| m.is_file()))
        .ok_or_else(|| "文件不存在或无法读取".into())
}
fn file_stamp(meta: &fs::Metadata) -> String {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        format!(
            "{}/{}/{}/{}/{}",
            meta.dev(),
            meta.ino(),
            meta.len(),
            meta.mtime(),
            meta.mtime_nsec()
        )
    }
    #[cfg(not(unix))]
    format!("{}-{:?}", meta.len(), meta.modified().ok())
}
fn range(path: &Path, offset: u64, length: usize) -> Result<Part, String> {
    let mut file = regular(path)?;
    let meta = file.metadata().map_err(|e| e.to_string())?;
    let stamp = file_stamp(&meta);
    file.seek(std::io::SeekFrom::Start(offset))
        .map_err(|e| e.to_string())?;
    let mut bytes = vec![];
    (&mut file)
        .take(length.min(BLOCK) as u64)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if stamp != file_stamp(&file.metadata().map_err(|e| e.to_string())?) {
        return Err("文件已变化，请重新打开".into());
    }
    Ok(Part {
        size: meta.len(),
        stamp,
        data: STANDARD.encode(bytes),
    })
}
fn combined(path: &str, cwd: &str) -> Result<PathBuf, String> {
    ssh::check_path(path)?;
    if path.is_empty() || path.starts_with("//") || path.starts_with('~') && !path.starts_with("~/")
    {
        return Err("文件路径无效".into());
    }
    if let Some(s) = path.strip_prefix("~/") {
        return Ok(dirs::home_dir().ok_or("找不到个人目录")?.join(s));
    }
    let x = PathBuf::from(cwd).join(path);
    if !x.is_absolute() {
        return Err("无法确定工作目录".into());
    }
    Ok(x)
}
pub(crate) fn peer_path(args: &Value) -> Result<PathBuf, String> {
    let path = combined(
        args["path"].as_str().ok_or("未指定路径")?,
        args["cwd"].as_str().unwrap_or(""),
    )?
    .canonicalize()
    .map_err(|_| "文件不存在")?;
    let home = dirs::home_dir()
        .ok_or("找不到个人目录")?
        .canonicalize()
        .map_err(|_| "找不到个人目录")?;
    let rel = path
        .strip_prefix(&home)
        .map_err(|_| "请使用目标设备个人目录内的文件")?;
    if rel
        .components()
        .any(|p| p.as_os_str().to_string_lossy().starts_with('.'))
        || rel.starts_with("Library")
        || path.file_name().is_some_and(|s| s == "auth.json")
    {
        return Err("此类文件请在原设备查看".into());
    }
    Ok(path)
}
pub(crate) fn peer_part(path: &Path, args: &Value) -> Result<String, String> {
    let offset = args["offset"].as_u64().ok_or("无效偏移量")?;
    let length = args["length"].as_u64().ok_or("无效长度")?.min(BLOCK as u64);
    let part = range(path, offset, length as usize)?;
    serde_json::to_string(&part).map_err(|e| e.to_string())
}
// A private managed launcher runs the Agent in a container, while pt and
// the actual project remain on the SSH host. Keep one authenticated master.
fn workspace_target(t: ssh::Target) -> Result<ssh::Target, String> {
    if t.runtime == ssh::RuntimeKind::Managed {
        t.host_runtime()
    } else {
        Ok(t)
    }
}
fn ssh_part(target: &ssh::Target, args: Value) -> Result<Part, String> {
    let program = format!(
        "python3 -I -c {}",
        ssh::quote(include_str!("document_read.py"))
    );
    let out = target.run_bounded(&target.inside(&program), args.to_string().into_bytes(), 35)?;
    serde_json::from_str(out.lines().last().unwrap_or("")).map_err(|_| "远程文件响应无效".into())
}
pub(crate) fn shared_part(target: ssh::Target, cwd: &str, args: &Value) -> Result<String, String> {
    let path = args["path"].as_str().ok_or("未指定路径")?;
    ssh::check_path(path)?;
    if path.is_empty()
        || path.starts_with("//")
        || path.split('/').any(|s| s == "..")
        || (path.starts_with('~') && !path.starts_with("~/"))
        || !cwd.starts_with('/')
        || cwd == "/"
    {
        return Err("无法确认共享文件路径".into());
    }
    let offset = args["offset"].as_u64().ok_or("无效偏移量")?;
    let length = args["length"].as_u64().ok_or("无效长度")?.min(BLOCK as u64);
    // Never forward a caller-supplied working directory, stream flag or program.
    let part = ssh_part(
        &workspace_target(target)?,
        json!({
           "cwd":cwd,"path":path,"offset":offset,"length":length,
           "projectOnly":true,"stamp":args["stamp"].as_str()
        }),
    )?;
    serde_json::to_string(&part).map_err(|e| e.to_string())
}
impl Source {
    fn resolve(app: &tauri::AppHandle, state: &Desktop, r: &Request) -> Result<Self, String> {
        ssh::check_path(&r.path)?;
        if r.path.is_empty()
            || r.path.starts_with("//")
            || r.path.starts_with('\\')
            || r.path.split(['/', '\\']).any(|v| v == "..")
        {
            return Err("无法确认文件路径".into());
        }
        let node = state.node()?;
        if let Some(w) = &r.workspace {
            w.validate()?;
            if state.station.is_none() {
                let auth = state.session.lock().unwrap();
                let conn = &auth.as_ref().ok_or("对话未连接")?.conn;
                let entry = conn.chat(r.chat)?;
                if entry.archived || !state.bridge.match_workspace(r.chat, w) {
                    return Err("请在原对话中查看此文件".into());
                }
            }
            if w.kind == "device" {
                if w.id == node.station.id {
                    return Ok(Self::Local(combined(&r.path, &w.path)?));
                }
                return Ok(Self::Peer(
                    node,
                    w.id.clone(),
                    PeerScope::Workspace(w.path.clone()),
                ));
            }
            let d = servers::resolve(&app.state::<Desktop>(), Some(&w.id))?;
            let auth = d.session.lock().unwrap();
            let conn = &auth.as_ref().ok_or("请重新连接工作区")?.conn;
            if w.identity
                != format!(
                    "{}@{}:{}#{}",
                    conn.workspace, conn.target.host, conn.target.port, conn.profile.account
                )
            {
                return Err("工作区登录身份已变化".into());
            }
            return Ok(Self::Ssh(
                workspace_target(conn.target.clone())?,
                w.path.clone(),
            ));
        }
        if let Some(st) = &state.station {
            if node.station.id != st.node {
                return Ok(Self::Peer(
                    node,
                    st.node.clone(),
                    PeerScope::Program(st.program.clone()),
                ));
            }
            return Ok(Self::Local(crate::documents::resolve_local(
                state, r.chat, None, &r.path,
            )?));
        }
        let auth = state.session.lock().unwrap();
        let c = &auth.as_ref().ok_or("设备未连接")?.conn;
        let chat = c.chat(r.chat)?;
        if chat.linked_workspace {
            return Err("需要原对话绑定的工作区".into());
        }
        Ok(Self::Ssh(
            workspace_target(c.target_for(chat.instance)?)?,
            chat.cwd.clone(),
        ))
    }
    fn part(
        &self,
        r: &Request,
        offset: u64,
        length: usize,
        stamp: Option<&str>,
    ) -> Result<Part, String> {
        let args = |cwd: &str| json!({"cwd":cwd,"path":r.path,"offset":offset,"length":length,"stamp":stamp});
        let part = match self {
            Self::Local(path) => range(path, offset, length)?,
            Self::Ssh(target, cwd) => ssh_part(target, args(cwd))?,
            Self::Peer(node, id, scope) => {
                let request = match scope {
                    PeerScope::Workspace(cwd) => args(cwd),
                    PeerScope::Program(program) => {
                        json!({"program":program,"chat":r.chat,"path":r.path,"offset":offset,"length":length,"stamp":stamp})
                    }
                };
                let response = node.request(
                    Uuid::nil(),
                    id,
                    Call {
                        chat_id: r.transfer,
                        tool: "document_read".into(),
                        args: request,
                    },
                )?;
                serde_json::from_str(&response.text).map_err(|_| "设备文件响应无效")?
            }
        };
        if stamp.is_some_and(|s| s != part.stamp) || part.data.len() > BLOCK * 2 {
            return Err("文件已变化，请重新打开".into());
        }
        Ok(part)
    }
}
// A download uses a single binary SSH channel. Limit buffering and avoid
// blocking the UI or waiting for another remote read on cancellation.
fn stream_ssh(
    mut cmd: std::process::Command,
    input: &[u8],
    cancel: &AtomicBool,
    mut consume: impl FnMut(&[u8]) -> Result<(), String>,
) -> Result<(), String> {
    use std::{
        process::Stdio,
        sync::mpsc::{sync_channel, RecvTimeoutError},
        thread,
        time::{Duration, Instant},
    };
    use wait_timeout::ChildExt;
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("无法打开文件通道 · {e}"))?;
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let mut stderr = child.stderr.take().unwrap();
    thread::scope(|scope| {
        let (tx, rx) = sync_channel(2);
        scope.spawn(move || {
            let _ = stdin.write_all(input);
            drop(stdin);
            let mut magic = [0; 8];
            if stdout.read_exact(&mut magic).is_err() || &magic != b"PTFILE1\n" {
                let _ = tx.send(Err("远程文件响应无效"));
                return;
            }
            loop {
                let mut buf = vec![0u8; 256 * 1024];
                match stdout.read(&mut buf) {
                    Ok(0) => break,
                    Ok(n) => {
                        buf.truncate(n);
                        if tx.send(Ok(buf)).is_err() {
                            break;
                        }
                    }
                    Err(ref e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(_) => {
                        let _ = tx.send(Err("文件传输中断"));
                        break;
                    }
                }
            }
        });
        let err = scope.spawn(move || {
            let mut note = Vec::new();
            let _ = (&mut stderr).take(2048).read_to_end(&mut note);
            let _ = std::io::copy(&mut stderr, &mut std::io::sink());
            String::from_utf8_lossy(&note)
                .trim()
                .chars()
                .filter(|c| !c.is_control())
                .take(150)
                .collect::<String>()
        });
        let mut last = Instant::now();
        let result = (|| -> Result<(), String> {
            loop {
                if cancel.load(Ordering::Relaxed) {
                    return Err("已取消".into());
                }
                match rx.recv_timeout(Duration::from_millis(140)) {
                    Ok(block) => {
                        consume(&block?)?;
                        last = Instant::now()
                    }
                    Err(RecvTimeoutError::Disconnected) => return Ok(()),
                    Err(RecvTimeoutError::Timeout) if last.elapsed() > Duration::from_secs(45) => {
                        return Err("文件传输超时".into())
                    }
                    Err(_) => (),
                }
            }
        })();
        drop(rx);
        if result.is_err() {
            let _ = child.kill();
        }
        let status = child.wait_timeout(Duration::from_secs(5)).ok().flatten();
        if status.is_none() {
            let _ = child.kill();
            let _ = child.wait();
        }
        let note = err.join().unwrap_or_default();
        if result.as_ref().is_err_and(|e| e != "远程文件响应无效") {
            return result;
        }
        if !status.is_some_and(|v| v.success()) {
            return Err(if note.is_empty() {
                "文件传输中断，请重新打开".into()
            } else {
                note
            });
        }
        result
    })
}
impl Source {
    fn copy(
        &self,
        r: &Request,
        meta: &Part,
        out: &mut impl Write,
        cancel: &AtomicBool,
        notify: impl Fn(u64),
    ) -> Result<(), String> {
        let mut offset = 0u64;
        let mut last = std::time::Instant::now();
        let consume =
            |offset: &mut u64, last: &mut std::time::Instant, block: &[u8]| -> Result<(), String> {
                if cancel.load(Ordering::Relaxed) {
                    return Err("已取消".into());
                }
                if block.is_empty()
                    || block.len() > BLOCK
                    || block.len() as u64 > meta.size.saturating_sub(*offset)
                {
                    return Err("文件传输中断".into());
                }
                out.write_all(block)
                    .map_err(|e| format!("无法写入 · {e}"))?;
                *offset += block.len() as u64;
                if *offset == meta.size || last.elapsed().as_millis() >= 100 {
                    notify(*offset);
                    *last = std::time::Instant::now();
                }
                Ok(())
            };
        let mut consume = consume;
        match self {
            Self::Ssh(target, cwd) => {
                let program = format!(
                    "python3 -I -c {}",
                    ssh::quote(include_str!("document_read.py"))
                );
                let input =
                    json!({"path":r.path,"cwd":cwd,"stamp":meta.stamp,"stream":true}).to_string();
                stream_ssh(
                    target.command(&target.inside(&program))?,
                    input.as_bytes(),
                    cancel,
                    |chunk| consume(&mut offset, &mut last, chunk),
                )?
            }
            Self::Local(path) => {
                let mut reader = regular(path)?;
                let check = |f: &File| -> Result<(), String> {
                    if file_stamp(&f.metadata().map_err(|e| e.to_string())?) != meta.stamp {
                        return Err("文件已变化，请重新打开".into());
                    }
                    Ok(())
                };
                check(&reader)?;
                let mut buf = vec![0; BLOCK];
                while offset < meta.size {
                    let count = reader.read(&mut buf).map_err(|e| e.to_string())?;
                    consume(&mut offset, &mut last, &buf[..count])?
                }
                check(&reader)?
            }
            Self::Peer(..) => {
                while offset < meta.size {
                    if cancel.load(Ordering::Relaxed) {
                        return Err("已取消".into());
                    }
                    let next = self.part(r, offset, BLOCK, Some(&meta.stamp))?;
                    let block = STANDARD.decode(next.data).map_err(|_| "文件数据损坏")?;
                    consume(&mut offset, &mut last, &block)?
                }
            }
        }
        if cancel.load(Ordering::Relaxed) {
            return Err("已取消".into());
        }
        if offset != meta.size {
            return Err("文件传输中断".into());
        }
        Ok(())
    }
}
// Whole-file preview and clipboard reads use the same transfer as Save.
impl Source {
    fn contents(
        &self,
        r: &Request,
        meta: &Part,
        cancel: &AtomicBool,
        notify: impl Fn(u64),
    ) -> Result<Vec<u8>, String> {
        if meta.size > INLINE {
            return Err("文件过大，请另存为".into());
        }
        let mut data = Vec::with_capacity(meta.size as usize);
        self.copy(r, meta, &mut data, cancel, notify)?;
        if r.action == "contents" && (data.contains(&0) || std::str::from_utf8(&data).is_err()) {
            return Err("仅支持复制 UTF-8 纯文本".into());
        }
        Ok(data)
    }
}
struct Pending(PathBuf);
impl Drop for Pending {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}
static JOBS: LazyLock<Mutex<HashMap<Uuid, Arc<AtomicBool>>>> = LazyLock::new(Default::default);
struct Active(Uuid);
impl Drop for Active {
    fn drop(&mut self) {
        JOBS.lock().unwrap().remove(&self.0);
    }
}
#[tauri::command]
pub fn cancel_document(transfer: Uuid) {
    if let Some(cancel) = JOBS.lock().unwrap().get(&transfer) {
        cancel.store(true, Ordering::Relaxed)
    }
}
#[tauri::command]
pub async fn document_action(
    state: servers::Scope,
    app: tauri::AppHandle,
    request: Request,
    progress: tauri::ipc::Channel<Value>,
) -> Result<Response, String> {
    use tauri_plugin_dialog::DialogExt;
    crate::blocking(move || {
        let r = request;
        let cancel = Arc::new(AtomicBool::new(false));
        if let std::collections::hash_map::Entry::Vacant(slot) =
            JOBS.lock().unwrap().entry(r.transfer)
        {
            slot.insert(cancel.clone());
        } else {
            return Err("正在处理此文件".into());
        }
        let _active = Active(r.transfer);
        let empty = || Response::new(String::from("null"));
        let src = Source::resolve(&app, &state, &r)?;
        let path = Path::new(&r.path);
        if let Source::Local(p) = &src {
            if matches!(
                r.action.as_str(),
                "open" | "preview" | "reveal" | "editor" | "terminal"
            ) {
                crate::documents::open_local(p, &r.action, r.editor.as_deref(), r.line, r.column)?;
                return Ok(empty());
            }
        }
        if matches!(r.action.as_str(), "read" | "stat") {
            let len = if r.action == "stat" { 0 } else { BLOCK };
            return src
                .part(&r, r.offset.unwrap_or_default(), len, r.stamp.as_deref())?
                .response();
        }
        if !matches!(
            r.action.as_str(),
            "image" | "contents" | "save" | "quicklook"
        ) {
            return Err("不支持此文件操作".into());
        }
        let meta = src.part(&r, 0, 0, r.stamp.as_deref())?;
        if cancel.load(Ordering::Relaxed) {
            return Err("已取消".into());
        }
        if r.action == "image" && meta.size > INLINE
            || r.action == "quicklook" && meta.size > QUICK_LOOK
        {
            return meta.response();
        }
        let notify = |sent| {
            let _ = progress.send(json!({"bytes":sent,"total":meta.size}));
        };
        if matches!(r.action.as_str(), "image" | "contents") {
            return src.contents(&r, &meta, &cancel, notify).map(Response::new);
        }
        let name = path
            .file_name()
            .and_then(|v| v.to_str())
            .filter(|s| !s.starts_with('.') && s.len() < 240)
            .ok_or("文件名不可用")?;
        let save = r.action == "save";
        let (dest, tmp) = if save {
            let Some(file) = app.dialog().file().set_file_name(name).blocking_save_file() else {
                return Ok(empty());
            };
            let dst = file.into_path().map_err(|e| e.to_string())?;
            let tmp = dst.with_file_name(format!(".pt-{}.part", Uuid::new_v4()));
            (dst, tmp)
        } else if r.action == "quicklook" {
            let ext = path
                .extension()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_ascii_lowercase();
            if !matches!(
                ext.as_str(),
                "pdf"
                    | "rtf"
                    | "docx"
                    | "xlsx"
                    | "pptx"
                    | "doc"
                    | "xls"
                    | "ppt"
                    | "pages"
                    | "numbers"
                    | "key"
                    | "heic"
            ) {
                return Err("请另存到本机后查看此文件".into());
            }
            let folder = state.tools().join("previews");
            fs::create_dir_all(&folder).map_err(|e| e.to_string())?;
            if folder.is_symlink() {
                return Err("无效的预览目录".into());
            }
            let file = folder.join(format!("pt-{}.{}", Uuid::new_v4(), ext));
            (file.clone(), file)
        } else {
            return Err("请下载到本机后查看此文件".into());
        };
        let mut opts = fs::OpenOptions::new();
        opts.create_new(true).write(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut out = opts.open(&tmp).map_err(|e| format!("无法准备文件 · {e}"))?;
        let _temp = Pending(tmp.clone());
        src.copy(&r, &meta, &mut out, &cancel, notify)?;
        out.flush().map_err(|e| e.to_string())?;
        drop(out);
        if cancel.load(Ordering::Relaxed) {
            return Err("已取消".into());
        }
        if save {
            fs::rename(&tmp, &dest).map_err(|e| format!("无法保存 · {e}"))?;
            return Ok(Response::new(String::from("true")));
        }
        crate::documents::open_local(&dest, "preview", None, None, None)?;
        Ok(empty())
    })
    .await
}

pub(crate) fn sweep(root: &Path, before: std::time::SystemTime) {
    let folder = root.join("previews");
    if folder.is_symlink() {
        return;
    }
    let Ok(entries) = folder.read_dir() else {
        return;
    };
    for e in entries.flatten() {
        let p = e.path();
        if p.file_stem()
            .and_then(|s| s.to_str())
            .and_then(|s| s.strip_prefix("pt-"))
            .is_some_and(|s| Uuid::parse_str(s).is_ok())
            && e.metadata()
                .is_ok_and(|m| m.is_file() && m.modified().is_ok_and(|t| t < before))
        {
            let _ = fs::remove_file(p);
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;
    fn remote(base: &Path) -> Command {
        let mut cmd = crate::platform::python_command();
        cmd.env("HOME", base)
            .args(["-I", "-c", include_str!("document_read.py")]);
        cmd
    }
    #[test]
    #[ignore = "explicitly selected SSH host, private temporary fixture"]
    fn ssh_document_round_trip() {
        let mut t = crate::profile::live::request("ignored", "unused", false).target;
        t.launcher = std::env::var("PANETIDE_TEST_LAUNCHER").expect("absolute launcher or empty");
        let data = "预览行 🍎\n".repeat(210000).into_bytes();
        let create = r#"import os, sys, tempfile
from pathlib import Path
with tempfile.NamedTemporaryFile(mode='wb', prefix='pt-doc-', dir=Path.home(), delete=False) as f:
 f.write(sys.stdin.buffer.read())
 print(f.name)
"#;
        let path = t
            .run(
                &t.inside(&format!("python3 -I -c {}", ssh::quote(create))),
                data.clone(),
            )
            .unwrap();
        let path = PathBuf::from(path.trim());
        assert!(path.is_absolute());
        let leaf = path.file_name().unwrap().to_str().unwrap();
        assert!(leaf.starts_with("pt-doc-"));
        let src = Source::Ssh(
            t.clone(),
            path.parent().unwrap().to_str().unwrap().to_string(),
        );
        let r:Request=serde_json::from_value(json!({"path":leaf,"transfer":Uuid::new_v4(),"chat":Uuid::new_v4(),"action":"contents"})).unwrap();
        let start = std::time::Instant::now();
        let result = src
            .part(&r, 0, 0, None)
            .and_then(|m| src.contents(&r, &m, &AtomicBool::new(false), |_| {}));
        let elapsed = start.elapsed();
        t.run(&t.inside(&format!("python3 -I -c {} {}",ssh::quote("import sys; from pathlib import Path; p=Path(sys.argv[1]); assert p.parent == Path.home() and p.name.startswith('pt-doc-'); p.unlink()"),ssh::quote(path.to_str().unwrap()))),vec![]).unwrap();
        let got = result.unwrap();
        assert_eq!(got.len(), data.len());
        assert!(got == data);
        println!(
            "Verified {} bytes via SSH stat + single stream in {elapsed:?}",
            got.len()
        )
    }
    #[test]
    fn document_transfer_checks_origin_revision_and_cleanup() {
        let root = std::env::temp_dir().join(format!("pt-doc-{}", Uuid::new_v4()));
        fs::create_dir(&root).unwrap();
        let path = root.join("研究 资料.md");
        let bytes: Vec<_> = (0..BLOCK * 5 + 7).map(|i| (i % 251) as u8).collect();
        fs::write(&path, &bytes).unwrap();
        let check = |s: &str| json!({"path":s,"cwd":root,"stream":true});
        let input = check("研究 资料.md");
        let cancel = AtomicBool::new(false);
        let mut dest = vec![];
        let mut stream = |p: Value| {
            stream_ssh(remote(&root), p.to_string().as_bytes(), &cancel, |chunk| {
                dest.extend_from_slice(chunk);
                Ok(())
            })
        };
        let mut stale = input.clone();
        stale["stamp"] = json!("stale");
        assert!(stream(stale).is_err());
        fs::write(root.join(".env.local"), b"fixture").unwrap();
        assert!(stream(check(".env.local")).is_err());
        assert!(stream(input.clone()).is_ok());
        assert_eq!(dest, bytes);
        cancel.store(true, Ordering::Relaxed);
        assert_eq!(
            stream_ssh(
                remote(&root),
                input.to_string().as_bytes(),
                &cancel,
                |_| Ok(())
            )
            .unwrap_err(),
            "已取消"
        );
        let args = json!({"chat":Uuid::new_v4(),"transfer":Uuid::new_v4(),"action":"save","path":"研究 资料.md"});
        let r: Request = serde_json::from_value(args).unwrap();
        let src = Source::Local(path.clone());
        let meta = src.part(&r, 0, 0, None).unwrap();
        cancel.store(false, Ordering::Relaxed);
        let mut local = vec![];
        src.copy(&r, &meta, &mut local, &cancel, |_| {}).unwrap();
        assert_eq!(local, bytes);
        let mut r = r;
        r.action = "image".into();
        assert_eq!(src.contents(&r, &meta, &cancel, |_| {}).unwrap(), bytes);
        r.action = "contents".into();
        assert!(src
            .contents(&r, &meta, &cancel, |_| {})
            .unwrap_err()
            .contains("纯文本"));
        let huge = Part {
            size: INLINE + 1,
            stamp: meta.stamp.clone(),
            data: String::new(),
        };
        assert!(src
            .contents(&r, &huge, &cancel, |_| {})
            .unwrap_err()
            .contains("文件过大"));
        fs::write(path, b"changed").unwrap();
        assert!(src.copy(&r, &meta, &mut local, &cancel, |_| {}).is_err());
        let dir = root.join("previews");
        fs::create_dir(&dir).unwrap();
        let scratch = dir.join(format!("pt-{}.pdf", Uuid::new_v4()));
        fs::write(&scratch, b"preview").unwrap();
        let original = dir.join("pt-archive.pdf");
        fs::write(&original, b"keep").unwrap();
        sweep(&root, std::time::SystemTime::UNIX_EPOCH);
        assert!(
            scratch.exists(),
            "a new preview must outlive the startup sweep"
        );
        sweep(
            &root,
            std::time::SystemTime::now() + std::time::Duration::from_secs(1),
        );
        assert!(!scratch.exists() && original.exists());
        fs::remove_dir_all(root).unwrap()
    }
}
