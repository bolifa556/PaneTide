//! Client-owned, content-addressed bootstrap. No server package install or background service.
use crate::{
    blocking,
    ssh::{check_path, quote, Target},
    Desktop,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

static BUNDLE: LazyLock<String> = LazyLock::new(|| {
    let starter = STANDARD.encode(include_bytes!(concat!(env!("OUT_DIR"), "/session.cjs.gz")));
    format!(
        "import sys,base64\nsys.argv.append('{starter}')\n{}\n{}\n{}\n{}\n{}",
        include_str!("catalog.py"),
        concat!(
            include_str!("history.py"),
            "\n",
            include_str!("server_scope.py"),
            "\n",
            include_str!("link_project.py")
        ),
        include_str!("prepare.py"),
        concat!(
            include_str!("search_dialogue.py"),
            "\n",
            include_str!("observe.py")
        ),
        agent_script!(
            "agent_session.py",
            "conversation.py",
            "acp_workspace.py",
            "acp_pool.py",
            "acp_history.py",
            "acp.py",
            "cleanup.py",
            "attach.py"
        )
    )
});
static HASH: LazyLock<String> = LazyLock::new(|| {
    Sha256::digest(BUNDLE.as_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
});

#[derive(Deserialize)]
pub struct Startup {
    pub personal: String,
    pub catalog: Option<Value>,
    ready: bool,
}

pub fn ensure(t: &Target, account: &str, codex: bool) -> Result<Startup, String> {
    // Piggyback on runtime setup. A valid catalog arrives with login, before
    // xterm attaches, even when the last session belonged to another profile.
    let script = concat!(
        include_str!("catalog.py"),
        "\n",
        include_str!("cleanup.py"),
        "\n",
        include_str!("runtime.py")
    );
    let cmd = |name: &str| {
        t.inside(&format!(
            "python3 -c {} {} {} {}",
            quote(script),
            *HASH,
            quote(name),
            quote(if codex { &t.codex } else { "" })
        ))
    };
    let output = t.run(&cmd(&format!("user-{account}")), vec![])?;
    let result: Startup = serde_json::from_str(output.lines().last().unwrap_or(""))
        .map_err(|_| "无法确认服务器工作区")?;
    if !result.ready {
        let reply = t.run(&cmd("install"), BUNDLE.as_bytes().to_vec())?;
        if reply.lines().last() != Some("ok") {
            return Err("服务器未确认启动文件".into());
        }
    }
    Ok(result)
}

const LOAD: &str = r#"import sys,hashlib,pathlib
p=pathlib.Path.home()/'.panetide/runtime'/(sys.argv.pop(1)+'.py')
data=p.read_bytes() if p.is_file() and not p.is_symlink() and p.stat().st_size<1048576 else b''
if hashlib.sha256(data).hexdigest()!=p.stem:sys.exit('启动文件已更改，请重新登录自动修复')
exec(compile(data,str(p),'exec'))"#;
pub fn command(t: &Target, payload: &str) -> String {
    t.inside(&format!("python3 -c {} {} {payload}", quote(LOAD), *HASH))
}

pub(crate) fn chat_channel(t: &Target) -> Result<std::process::Command, String> {
    let relay = concat!(
        include_str!("chat_bus.py"),
        "\nmain(sys.argv[1], sys.argv[2])"
    );
    t.command(&t.inside(&format!(
        "python3 -u -c {} {} {}",
        quote(relay),
        *HASH,
        quote(LOAD)
    )))
}

#[derive(Deserialize, serde::Serialize)]
pub struct Browse {
    #[serde(default)]
    pub(crate) initial: bool,
    pub(crate) path: String,
    pub(crate) create: Option<String>,
    project: Option<String>,
    #[serde(default)]
    pub(crate) hidden: bool,
    #[serde(default)]
    pub(crate) filter: String,
    #[serde(default)]
    pub(crate) offset: u32,
    #[serde(default)]
    find: bool,
    #[serde(default, rename = "includeFiles")]
    include_files: bool,
}
pub(crate) fn directories(t: &Target, body: Value) -> Result<Value, String> {
    let cmd = format!("python3 -c {}", quote(include_str!("directories.py")));
    let output = t.run(&cmd, body.to_string().into_bytes())?;
    serde_json::from_str(output.lines().last().unwrap_or(""))
        .map_err(|_| "无法读取服务器目录".into())
}
pub fn verify(t: &Target, path: &str) -> Result<String, String> {
    check_path(path)?;
    let canonical = directories(t, json!({"path":path,"verify":true}))?["path"]
        .as_str()
        .map(str::to_owned)
        .ok_or("服务器工作目录不可用")?;

    Ok(canonical)
}
#[tauri::command]
pub async fn close_directory(
    state: crate::servers::Scope,
    picker: uuid::Uuid,
) -> Result<(), String> {
    let folders = state.folders.clone();
    blocking(move || {
        folders.close(picker);
        Ok(())
    })
    .await
}
#[tauri::command]
pub async fn browse_directory(
    state: crate::servers::Scope,
    request: Browse,
    route: uuid::Uuid,
    picker: uuid::Uuid,
) -> Result<Value, String> {
    let session = state.session.clone();
    let folders = state.folders.clone();
    blocking(move||{
        let (t,account)=session.lock().unwrap().as_ref().filter(|a|a.conn.device.route==route).map(|a|(a.conn.target.clone(),a.conn.profile.account.clone())).ok_or("入口已切换")?;
        if let Some(name)=request.project{return directories(&t,json!({"project":name,"account":account}))}
        check_path(&request.path)?;
        if let Some(name)=request.create.as_ref(){if name.len()>255 || name.contains('/') || name.chars().any(char::is_control){return Err("文件夹名称无效".into())}}
        if request.filter.len()>1024{return Err("请缩短搜索条件".into())}
        let body=json!({"path":request.path,"initial":request.initial,"includeFiles":request.include_files,"hidden":request.hidden,"filter":request.filter,"offset":request.offset,"create":request.create});
        let result=folders.read(&t,(route,picker),body)?;
        if !session.lock().unwrap().as_ref().is_some_and(|a|a.conn.device.route==route){return Err("入口已切换".into())}
        Ok(result)
    }).await
}
// An older private launcher may still put the Agent in a container. Keep
// workspace paths on the SSH host and use the same pt route as any peer.
pub fn personal(t: &Target, name: &str, default: String) -> Result<String, String> {
    if t.runtime != crate::ssh::RuntimeKind::Managed {
        return Ok(default);
    }
    let code = r#"import os,sys,pathlib
home=pathlib.Path.home()
name=sys.argv[1]
if not name or not all(c.isalnum() or c in "-_" for c in name):sys.exit("无效的账户")
p=home
for part in ("PaneTide",name,"workspace"):
    p=p/part
    p.mkdir(mode=0o700,exist_ok=True)
    if p.is_symlink() or p.stat().st_uid!=os.getuid() or not p.is_dir():sys.exit("无法确认工作区归属")
print(p)"#;
    let cmd = format!("python3 -I -c {} {}", quote(code), quote(name));
    t.run(&cmd, vec![])?
        .lines()
        .last()
        .map(str::to_owned)
        .ok_or("工作区未就绪".into())
}
#[cfg(any(test, all(debug_assertions, feature = "ui-tests", target_os = "macos")))]
pub fn cleanup(c: &crate::profile::Connection) {
    let account = &c.profile.account;
    assert!(account.starts_with("panetideqa-") && account.len() == 43);
    let cmd=c.target.inside(&format!("python3 -c {} {}",quote("from pathlib import Path;import sys;d=Path.home()/'PaneTide'/sys.argv[1];(d/'workspace').rmdir();d.rmdir()"),quote(account)));
    if c.target.runtime == crate::ssh::RuntimeKind::Managed {
        let path = format!("{}/PaneTide/{}", c.host_home, account);
        let _ = c.target.run(
            &format!("rmdir -- {}/workspace {}", quote(&path), quote(&path)),
            vec![],
        );
    }
    if let Err(e) = c.target.run(&cmd, vec![]) {
        eprintln!("Retained nonempty QA folder: {e}")
    }
}

#[tauri::command]
pub async fn upload_attachment(
    state: crate::servers::Scope,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("文件内容无效".into());
    };
    if bytes.len() > crate::upload::CHUNK {
        return Err("附件分块过大".into());
    }
    let header = |key: &str| {
        request
            .headers()
            .get(key)
            .and_then(|h| h.to_str().ok())
            .ok_or("缺少附件信息")
    };
    let id: uuid::Uuid = header("x-chat")?.parse().map_err(|_| "对话编号无效")?;
    let size = |key: &str| header(key)?.parse::<usize>().map_err(|_| "附件长度无效");
    let total = size("x-length")?;
    let offset = size("x-offset")?;
    let channel = header("x-channel")?.parse().map_err(|_| "终端编号无效")?;
    let token = header("x-upload")?.parse().map_err(|_| "附件编号无效")?;
    let name = String::from_utf8(
        STANDARD
            .decode(header("x-filename")?)
            .map_err(|_| "文件名无效")?,
    )
    .map_err(|_| "文件名无效")?;
    let name: String = name
        .chars()
        .map(|c| {
            if c.is_alphanumeric() || ".-_".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    let part = crate::upload::Part {
        token,
        name,
        offset,
        length: total,
        data: bytes.clone(),
    };
    if part.data.len() != part.expected()? {
        return Err("附件分块或大小无效".into());
    }
    let desktop = state.inner().clone();
    blocking(move || {
        if let Some(binding) = &desktop.station {
            let node = desktop.node()?;
            if binding.node != node.station.id {
                return node.upload_part(desktop.pool.owner(), binding, id, channel, part);
            }
        }
        write_attachment(&desktop, id, channel, part)
    })
    .await
}

pub(crate) fn write_attachment(
    desktop: &Desktop,
    id: uuid::Uuid,
    channel: uuid::Uuid,
    part: crate::upload::Part,
) -> Result<String, String> {
    if let Some(root) = desktop.pool.local_uploads(id, channel) {
        return crate::upload::local_part(
            &root,
            part.token,
            &part.name,
            part.offset,
            part.length,
            &part.data,
        );
    }
    let target = attachment_target(desktop, id)?;
    let name = part.name.clone();
    let slot = desktop.pool.upload_slot(id, channel).ok_or("终端已切换")?;
    let cmd = target.inside(&format!(
        "python3 -c {} {} {} {}",
        quote(concat!(
            include_str!("cleanup.py"),
            "\nexpire_uploads()\n",
            include_str!("upload.py")
        )),
        id,
        quote(&name),
        part.length
    ));
    let out = if part.length <= crate::upload::CHUNK {
        target.run_bounded(&cmd, part.data, 120)?
    } else {
        let Some(reply) = part.write(slot, target, cmd)? else {
            return Ok(String::new());
        };
        reply
    };
    if !desktop.pool.owns_channel(id, channel) {
        return Err("终端已切换".into());
    }
    let path = out.lines().last().ok_or("附件上传失败")?;
    check_path(path)?;
    if !path.starts_with('/')
        || !path.contains(&format!("/.panetide/tmp/uploads/{id}/"))
        || !path.ends_with(&format!("/{name}"))
    {
        return Err("服务器附件路径异常".into());
    }
    Ok(path.to_owned())
}

fn attachment_target(desktop: &Desktop, id: uuid::Uuid) -> Result<Target, String> {
    let session = desktop.session.lock().unwrap();
    let c = &session.as_ref().ok_or("请重新登录")?.conn;
    let chat = c.chat(id)?;
    if chat.archived
        || (chat.agent != crate::profile::Agent::Codex
            && !(chat.structured && chat.agent.structured()))
        || !desktop.pool.connected(id)
    {
        return Err("当前对话未连接".into());
    }
    c.target_for(chat.instance)
}
fn composer_target(desktop: &Desktop, id: uuid::Uuid) -> Result<Target, String> {
    let session = desktop.session.lock().unwrap();
    let c = &session.as_ref().ok_or("请重新登录")?.conn;
    let chat = c.chat(id)?;
    if chat.archived || chat.agent != crate::profile::Agent::Codex || !desktop.pool.connected(id) {
        return Err("当前对话未连接".into());
    }
    c.target_for(chat.instance)
}

// Resolve both history reads against the active account and the exact live
// channel. Never accept a thread UUID, file path or socket from the WebView.
fn read_history(
    desktop: &Desktop,
    chat_id: uuid::Uuid,
    channel_id: uuid::Uuid,
    operation: &str,
    mut request: Value,
) -> Result<String, String> {
    let owner = desktop.pool.owner();
    let valid = || desktop.pool.owner() == owner && desktop.pool.owns_channel(chat_id, channel_id);
    if !valid() {
        return Err("终端已切换".into());
    }
    let (target, thread) = {
        let session = desktop.session.lock().unwrap();
        let c = &session
            .as_ref()
            .filter(|s| s.conn.device.route == owner)
            .ok_or("入口已切换")?
            .conn;
        let chat = c.chat(chat_id)?;
        if chat.agent != crate::profile::Agent::Codex || chat.archived {
            return Err("对话已关闭".into());
        }
        (c.target_for(chat.instance)?, chat.thread)
    };
    request["owner"] = json!(owner);
    request["chat"] = json!(chat_id);
    request["thread"] = json!(thread);
    let out = target.run_bounded(
        &command(&target, operation),
        request.to_string().into_bytes(),
        5,
    )?;
    if !valid() || composer_target(desktop, chat_id).is_err() {
        return Err("终端已切换".into());
    }
    Ok(out)
}

// Scrollback comes only from the attached tmux pane.
#[tauri::command]
pub async fn terminal_history(
    state: crate::servers::Scope,
    chat_id: uuid::Uuid,
    channel_id: uuid::Uuid,
    cols: u16,
) -> Result<Vec<String>, String> {
    let desktop = state.inner().clone();
    blocking(move || {
        if !(16..=800).contains(&cols) {
            return Err("无效的终端宽度".into());
        }
        let out = read_history(
            &desktop,
            chat_id,
            channel_id,
            "scrollback",
            json!({"cols":cols}),
        )?;
        let rows: Vec<String> = serde_json::from_str(out.lines().last().unwrap_or_default())
            .map_err(|_| "无法读取回滚区")?;
        if rows.len() > 5000 {
            return Err("回滚区过大".into());
        }
        Ok(rows)
    })
    .await
}

#[tauri::command]
pub async fn input_history(
    state: crate::servers::Scope,
    chat_id: uuid::Uuid,
    channel_id: uuid::Uuid,
) -> Result<Vec<String>, String> {
    let desktop = state.inner().clone();
    blocking(move || {
        let out = read_history(&desktop, chat_id, channel_id, "inputs", json!({}))?;
        serde_json::from_str(out.lines().last().unwrap_or_default())
            .map_err(|_| "无法读取此对话的输入历史".into())
    })
    .await
}

// Read the selected installation's menu only. No process start for the
// agent, no thread subscription, and no arbitrary path from the WebView.
pub(crate) fn draft_menu(target: Option<&Target>, exe: &str) -> Result<Value, String> {
    const READ: &str = concat!(
        include_str!("catalog.py"),
        "\nimport sys\nprint(json.dumps(draft_models(sys.argv[1])))"
    );
    let out = if let Some(t) = target {
        let cmd = t.inside(&format!("python3 -I -c {} {}", quote(READ), quote(exe)));
        t.run_bounded(&cmd, vec![], 6)?
    } else {
        let mut cmd = crate::platform::python_command();
        cmd.args(["-I", "-c", READ, exe]);
        crate::ssh::execute(cmd, |_| {}, 6)?
    };
    serde_json::from_str(out.lines().last().unwrap_or("[]"))
        .map_err(|_| "无法读取已有模型列表".into())
}

// The executable and runtime belong to the registered instance. The renderer
// supplies only its opaque ID, just as it does for the Codex model catalog.
pub(crate) fn program_menu(
    target: Option<&Target>,
    root: Option<&std::path::Path>,
    exe: &str,
    kind: crate::profile::Agent,
    workspace: Option<&str>,
    published: bool,
) -> Result<Value, String> {
    let codex = kind == crate::profile::Agent::Codex;
    if codex && workspace.is_none() {
        return draft_menu(target, exe);
    }
    if !kind.structured() {
        return Err("此程序不支持模型预览".into());
    }
    const ACP: &str = agent_script!("acp.py", "acp_menu.py");
    const CODEX: &str = concat!(
        include_str!("catalog.py"),
        "\n",
        include_str!("codex_menu.py")
    );
    let source = if codex {
        include_bytes!(concat!(env!("OUT_DIR"), "/codex-menu.cjs")).to_vec()
    } else {
        if kind == crate::profile::Agent::Claude {
            let adapter = crate::claude::adapter(target, root, published)?;
            format!("PT_CLAUDE = {adapter}\n{ACP}").into_bytes()
        } else {
            ACP.as_bytes().to_vec()
        }
    };
    let timeout = if codex { 35 } else { 99 };
    let name = format!("{kind:?}").to_ascii_lowercase();
    let folder = workspace.unwrap_or_default();
    let out = if let Some(t) = target {
        let cmd = if codex {
            format!(
                "python3 -I -c {} {} {}",
                quote(CODEX),
                quote(exe),
                quote(folder)
            )
        } else {
            format!("python3 -I - {} {} ''", quote(exe), quote(&name))
        };
        t.run_bounded(&t.inside(&cmd), source, timeout)?
    } else {
        use std::io::Write;
        let dir = root.ok_or("缺少本机环境")?;
        let mut cmd = crate::platform::python_command();
        if codex {
            cmd.args(["-I", "-c", CODEX, exe, folder]);
        } else {
            cmd.args(["-I", "-", exe, &name]).arg(dir);
        }
        cmd.env(
            "PATH",
            crate::station::tool_path(dir, Some(std::path::Path::new(exe))),
        );
        crate::ssh::execute(
            cmd,
            move |mut pipe| {
                let _ = pipe.write_all(&source);
            },
            timeout,
        )?
    };
    serde_json::from_str(out.lines().last().unwrap_or("")).map_err(|_| "无法读取 Agent 配置".into())
}

pub(crate) fn server_menu(
    c: &crate::profile::Connection,
    id: uuid::Uuid,
    inspect: bool,
    project: Option<uuid::Uuid>,
) -> Result<Value, String> {
    let (kind, _) = c.program(id)?;
    let target = c.target_for(id)?;
    let workspace = if let Some(pid) = project {
        c.profile
            .projects
            .iter()
            .find(|p| p.id == pid)
            .ok_or("项目不可用")?
            .path
            .as_str()
    } else {
        &c.profile.default_workspace
    };
    program_menu(
        Some(&target),
        None,
        &target.codex,
        kind,
        inspect.then_some(workspace),
        c.is_published(id),
    )
}
#[tauri::command]
pub async fn draft_models(
    state: crate::servers::Scope,
    route: uuid::Uuid,
    instance: Option<uuid::Uuid>,
    inspect: Option<bool>,
    project: Option<uuid::Uuid>,
) -> Result<Value, String> {
    let session = state.session.clone();
    blocking(move || {
        let c = session
            .lock()
            .unwrap()
            .as_ref()
            .filter(|a| a.conn.device.route == route)
            .ok_or("服务器连接已切换")?
            .conn
            .clone();
        let menu = server_menu(
            &c,
            instance.unwrap_or(c.instance),
            inspect.unwrap_or(false),
            project,
        )?;
        if !session
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|a| a.conn.device.route == route)
        {
            return Err("服务器连接已切换".into());
        }
        Ok(menu)
    })
    .await
}
#[tauri::command]
pub async fn model_catalog(
    state: crate::servers::Scope,
    chat_id: uuid::Uuid,
) -> Result<Value, String> {
    let desktop = state.inner().clone();
    blocking(move || {
        let target = composer_target(&desktop, chat_id)?;
        #[cfg(all(debug_assertions, feature = "ui-tests", target_os = "macos"))]
        crate::qa::MODEL_QUERIES.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let owner = desktop.pool.owner();
        let request = json!({"chat":chat_id,"owner":owner,"codex":target.codex});
        let out = target.run_bounded(
            &command(&target, "catalog"),
            request.to_string().into_bytes(),
            12,
        )?;
        let data: Value = serde_json::from_str(out.lines().last().unwrap_or(""))
            .map_err(|_| "无法解析可用模型")?;
        if owner != desktop.pool.owner() || !desktop.pool.connected(chat_id) {
            return Err("终端已切换".into());
        }
        if !data["models"]
            .as_array()
            .is_some_and(|rows| !rows.is_empty())
            || !data["scope"].is_string()
            || !data["revision"].is_string()
        {
            return Err("暂时无法读取模型列表".into());
        }
        let mut session = desktop.session.lock().unwrap();
        let auth = session
            .as_mut()
            .filter(|a| a.conn.device.route == owner)
            .ok_or("入口已切换")?;
        if auth.conn.target.codex == target.codex && auth.conn.target.launcher == target.launcher {
            auth.conn.catalog = Some(data.clone());
        }
        Ok(data)
    })
    .await
}

#[tauri::command]
pub async fn save_preview(
    app: tauri::AppHandle,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use tauri_plugin_dialog::DialogExt;
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else {
        return Err("图片无效".into());
    };
    if bytes.len() > 32 * 1024 * 1024 {
        return Err("图片过大".into());
    }
    let name = request
        .headers()
        .get("x-filename")
        .and_then(|v| STANDARD.decode(v.as_bytes()).ok())
        .and_then(|v| String::from_utf8(v).ok())
        .filter(|s| !s.contains(['/', '\\']) && s.len() < 256)
        .unwrap_or_else(|| "image.png".into());
    let data = bytes.clone();
    blocking(move || {
        if let Some(file) = app.dialog().file().set_file_name(name).blocking_save_file() {
            let path = file.into_path().map_err(|e| e.to_string())?;
            std::fs::write(path, data).map_err(|e| format!("保存失败 · {e}"))?;
        }
        Ok(())
    })
    .await
}

fn webpage(value: &str) -> Result<tauri::Url, String> {
    let invalid = "仅支持 HTTP 和 HTTPS 网页";
    if value.len() > 8192
        || value
            .chars()
            .any(|c| c.is_control() || c.is_whitespace() || c == '\\')
    {
        return Err(invalid.into());
    }
    let url = tauri::Url::parse(value).map_err(|_| invalid)?;
    if !matches!(url.scheme(), "http" | "https")
        || !url.has_host()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid.into());
    }
    Ok(url)
}

#[tauri::command]
pub async fn open_web_link(url: String) -> Result<(), String> {
    let url = webpage(&url)?;
    blocking(move || {
        #[cfg(target_os = "macos")]
        let mut launcher = std::process::Command::new("/usr/bin/open");
        #[cfg(target_os = "windows")]
        let mut launcher = std::process::Command::new("explorer.exe");
        #[cfg(not(any(target_os = "macos", target_os = "windows")))]
        let mut launcher = std::process::Command::new("xdg-open");
        if launcher
            .arg(url.as_str())
            .status()
            .map_err(|e| e.to_string())?
            .success()
        {
            Ok(())
        } else {
            Err("无法打开默认浏览器".into())
        }
    })
    .await
}
#[cfg(test)]
#[test]
fn web_links_only() {
    for bad in [
        "javascript:alert(1)",
        "file:///tmp/file",
        "https://name:pw@example.org/",
        "https://example.org/\n",
        "data:text/plain,a",
    ] {
        assert!(webpage(bad).is_err())
    }
    assert!(webpage("https://example.org/path?q=1#link").is_ok());
}

#[tauri::command]
pub async fn browse_program(
    state: crate::servers::Scope,
    route: uuid::Uuid,
    request: Browse,
    kind: crate::profile::Agent,
    choose: bool,
    launcher: Option<String>,
    native: Option<bool>,
) -> Result<Value, String> {
    blocking(move || {
        let location = crate::agent_setup::Destination {
            route,
            launcher,
            host: false,
            native: native.unwrap_or_default(),
        };
        let find = request.find;
        let Some(target) = location.resolve(&state)? else {
            if find {
                return Ok(crate::station::find_installed(state.tools()));
            }
            return crate::station::browse(
                &request.path,
                kind,
                choose,
                &request.filter,
                request.hidden,
                request.offset,
                request.initial,
            );
        };
        check_path(&request.path)?;
        if request.create.is_some() || request.filter.len() > 1024 {
            return Err("程序选择器仅支持浏览".into());
        }
        let body = json!({"kind":kind,"choose":choose,"find":find,"request":request});
        let cmd = target.inside(&format!(
            "python3 -I -c {}",
            quote(agent_script!("publications.py", "programs.py"))
        ));
        let out = target.run_bounded(&cmd, body.to_string().into_bytes(), 10)?;
        serde_json::from_str(out.lines().last().unwrap_or("")).map_err(|_| "程序列表不可用".into())
    })
    .await
}
