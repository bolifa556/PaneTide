// The host owns the mapping from caller and program to a native thread.
// A remote request cannot supply a native UUID, command, filename or SQL.
use crate::{profile, station::Station, Desktop};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::path::PathBuf;
use uuid::Uuid;
pub(crate) fn db(st: &Station) -> Result<Connection, String> {
    let path = st.dir.join("index.db");
    if path.is_symlink() {
        return Err("设备索引路径无效".into());
    }
    let c = Connection::open(path).map_err(|e| e.to_string())?;
    c.execute_batch("PRAGMA busy_timeout=2500; PRAGMA secure_delete=FAST;
 CREATE TABLE IF NOT EXISTS removed_chats(owner TEXT,program TEXT,id TEXT,native INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(owner,program,id)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS transfers(owner TEXT,program TEXT,id TEXT,body TEXT,PRIMARY KEY(owner,program,id)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS branches(owner TEXT,program TEXT,id TEXT,source TEXT,turn TEXT,PRIMARY KEY(owner,program,id)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS sessions(owner TEXT,program TEXT,id TEXT,title TEXT,created INTEGER,updated INTEGER,pinned INTEGER,archived INTEGER,native TEXT UNIQUE,started INTEGER DEFAULT 0,custom_title INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(owner,program,id)) WITHOUT ROWID;").map_err(|e|e.to_string())?;
    if c.prepare("SELECT native FROM removed_chats LIMIT 0")
        .is_err()
    {
        c.execute_batch("ALTER TABLE removed_chats ADD COLUMN native INTEGER NOT NULL DEFAULT 0")
            .map_err(|e| e.to_string())?;
    }
    if c.prepare("SELECT custom_title FROM sessions LIMIT 0")
        .is_err()
    {
        c.execute_batch("ALTER TABLE sessions ADD COLUMN custom_title INTEGER NOT NULL DEFAULT 0")
            .or_else(|err| {
                c.prepare("SELECT custom_title FROM sessions LIMIT 0")
                    .map(|_| ())
                    .map_err(|_| err)
            })
            .map_err(|e| e.to_string())?;
    }
    crate::native::schema(&c).map_err(|e| e.to_string())?;
    Ok(c)
}
fn index_owner<'a>(st: &'a Station, caller: &'a str) -> &'a str {
    let cfg = st.config();
    if cfg.username.is_some() && cfg.members.iter().any(|id| id == caller) {
        &st.id
    } else {
        caller
    }
}
// Use the same native working directory on this device and its peers.
// An unrecognised conversation must never fall back to a different program.
pub(crate) fn chat_directory(
    st: &Station,
    caller: &str,
    program: &str,
    chat: Uuid,
) -> Result<PathBuf, String> {
    if !st
        .info(caller != st.id)
        .agents
        .iter()
        .any(|p| p.key == program && p.problem.is_empty())
    {
        return Err("程序不可用".into());
    }
    let cwd=db(st)?.query_row(
        "SELECT o.cwd FROM sessions s LEFT JOIN origins o ON o.owner=s.owner AND o.native=s.native WHERE s.owner=? AND s.program=? AND s.id=? AND s.archived=0",
        params![index_owner(st,caller),program,chat.to_string()],|r|r.get::<_,Option<String>>(0)
    ).map_err(|_|"对话不可用")?;
    Ok(cwd
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| st.directory()))
}
pub(crate) fn query(st: &Station, owner: &str, input: Value) -> Result<Value, String> {
    let program = input["program"].as_str().ok_or("未指定程序")?;
    let remote = owner != st.id;
    if remote && !st.config().share_agents {
        return Err("设备已停止共享".into());
    }
    let op = input["op"].as_str().unwrap_or("");
    let _lock = matches!(
        op,
        "sync" | "nativeWrite" | "projects" | "remove" | "checkRemove" | "journal"
    )
    .then(|| st.history_lock.lock().unwrap());
    let info = st.info(remote);
    let p = info
        .agents
        .iter()
        .find(|p| {
            p.key == program
                && (p.problem.is_empty()
                    || (matches!(op, "remove" | "checkRemove" | "removedChats")
                        && input["native"] != true))
        })
        .ok_or("程序不可用")?;
    if op == "models" {
        let agent = st
            .info(false)
            .agents
            .into_iter()
            .find(|a| a.key == program && a.problem.is_empty() && a.kind == p.kind)
            .ok_or("程序不可用")?;
        let kind = profile::Agent::from_id(&agent.kind).ok_or("未知的 Agent")?;
        // The client supplies an ID only. Resolve the same registered or
        // imported workspace that a new session on this device would use.
        let workspace = if input["inspect"] != true || kind != profile::Agent::Codex {
            None
        } else if let Some(project) = input["project"].as_str() {
            if index_owner(st, owner) != st.id {
                return Err("项目不可用".into());
            }
            let id = project.strip_prefix("local-").ok_or("项目不可用")?;
            Uuid::parse_str(id).map_err(|_| "项目不可用")?;
            let config = st.config();
            let folder = if let Some(path) = config
                .references
                .get(project)
                .and_then(|r| r.path_on(&st.id))
            {
                PathBuf::from(path)
            } else {
                let path = db(st)?.query_row(
                    "SELECT min(path) FROM roots JOIN imports USING(owner) WHERE owner=? AND program=? AND project=? AND NOT EXISTS (SELECT 1 FROM hidden WHERE owner=? AND native='project:'||?)",
                    params![st.id,program,id,st.id,id], |r|r.get::<_,String>(0)
                ).map_err(|_|"项目不可用")?;
                PathBuf::from(path)
            };
            let path = folder.canonicalize().map_err(|_| "工作区不可用")?;
            if !path.is_dir()
                || (remote && !path.starts_with(dirs::home_dir().ok_or("用户目录不可用")?))
            {
                return Err("工作区不可用".into());
            }
            Some(path)
        } else {
            Some(st.directory())
        };
        return crate::runtime::program_menu(
            None,
            Some(&st.dir),
            &agent.path,
            kind,
            workspace.as_ref().and_then(|p| p.to_str()),
            false,
        );
    }
    let owner = index_owner(st, owner);
    let mut conn = db(st)?;
    if op == "removedChats" {
        let ids = input["ids"]
            .as_array()
            .filter(|r| r.len() <= 128)
            .ok_or("无效的对话列表")?;
        let native = input["nativeOnly"] == true;
        let mut check=conn.prepare("SELECT 1 FROM removed_chats WHERE owner=?1 AND program=?2 AND id=?3 AND native>=?4 AND NOT EXISTS (SELECT 1 FROM sessions WHERE owner=?1 AND program=?2 AND id=?3)").map_err(|e|e.to_string())?;
        let mut result = Vec::new();
        for item in ids {
            let id = item.as_str().ok_or("无效的对话编号")?;
            if check
                .exists(params![owner, program, id, native])
                .map_err(|e| e.to_string())?
            {
                result.push(id)
            }
        }
        return Ok(if native {
            json!({"purged":result})
        } else {
            json!(result)
        });
    }
    if op == "nativeWrite" {
        if owner != st.id {
            return Err("仅允许已关联的个人设备同步".into());
        }
        let local = st
            .info(false)
            .agents
            .into_iter()
            .find(|a| a.key == program && a.problem.is_empty())
            .ok_or("程序不可用")?;
        return crate::native::write(st, &mut conn, &local, &input, remote);
    }
    if op == "sync" && !remote {
        return crate::native::sync(
            st,
            &mut conn,
            program,
            &p.kind,
            input["mode"].as_str().unwrap_or(""),
        );
    }
    if op == "list" {
        let mut query=conn.prepare("SELECT s.id,s.title,s.created,s.updated,s.pinned,s.archived,o.cwd,CASE WHEN i.program IS NOT NULL THEN coalesce(o.project,(SELECT min(project) FROM roots WHERE owner=s.owner AND path=o.cwd HAVING count(*)=1)) END,o.imported,b.source,b.turn,x.body,s.custom_title FROM sessions s LEFT JOIN transfers x ON x.owner=s.owner AND x.program=s.program AND x.id=s.id LEFT JOIN branches b ON b.owner=s.owner AND b.program=s.program AND b.id=s.id LEFT JOIN origins o ON o.owner=s.owner AND o.native=s.native LEFT JOIN imports i ON i.owner=s.owner AND i.program=s.program WHERE s.owner=? AND s.program=? AND s.id>? AND (coalesce(o.imported,0)=0 OR i.program IS NOT NULL) ORDER BY s.id LIMIT 200").map_err(|e|e.to_string())?;
        let rows=query.query_map(params![owner,program,input["after"].as_str().unwrap_or("")],|r|Ok(json!({
      "id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"customName":r.get::<_,bool>(12)?,"created":r.get::<_,u64>(2)?,"updated":r.get::<_,u64>(3)?,"pinned":r.get::<_,bool>(4)?,"archived":r.get::<_,bool>(5)?,"agent":p.kind,"direct":true,"projectId":null,"cwd":r.get::<_,Option<String>>(6)?,"sourceProject":r.get::<_,Option<String>>(7)?,"imported":r.get::<_,Option<bool>>(8)?.unwrap_or_default(),"transfer":r.get::<_,Option<String>>(11)?.and_then(|v|serde_json::from_str::<Value>(&v).ok()),"branch":r.get::<_,Option<String>>(9)?.map(|source|json!({"source":source,"turn":r.get::<_,Option<String>>(10).unwrap_or_default()}))
    }))).map_err(|e|e.to_string())?.collect::<Result<Vec<_>,_>>().map_err(|e|e.to_string())?;
        return Ok(Value::Array(rows));
    }
    if op == "projects" {
        if input["poll"] == true && owner == st.id && p.kind == "codex" {
            crate::native::sync(st, &mut conn, program, &p.kind, "poll")?;
        }
        let mut q=conn.prepare("SELECT project,name,min(path) FROM roots JOIN imports USING(owner) WHERE owner=? AND program=? AND NOT EXISTS (SELECT 1 FROM hidden h WHERE h.owner=roots.owner AND h.native='project:'||roots.project) GROUP BY project LIMIT 2000").map_err(|e|e.to_string())?;
        let rows=q.query_map(params![owner,program],|r|Ok(json!({"id":r.get::<_,String>(0)?,"name":r.get::<_,String>(1)?,"path":r.get::<_,String>(2)?,"device":st.id}))).map_err(|e|e.to_string())?.collect::<Result<Vec<_>,_>>().map_err(|e|e.to_string())?;
        if input["details"] == true {
            let enabled = conn
                .prepare("SELECT 1 FROM imports WHERE owner=? AND program=?")
                .and_then(|mut s| s.exists(params![owner, program]))
                .map_err(|e| e.to_string())?;
            return Ok(json!({"enabled":enabled,"projects":rows}));
        }
        return Ok(Value::Array(rows));
    }
    let id = Uuid::parse_str(input["id"].as_str().unwrap_or(""))
        .map_err(|_| "无效的聊天编号")?
        .to_string();
    let now = profile::now();
    if op == "journal" || op == "lease" {
        if owner != st.id
            || !conn
                .prepare("SELECT 1 FROM sessions WHERE owner=? AND program=? AND id=?")
                .and_then(|mut q| q.exists(params![owner, program, id]))
                .map_err(|e| e.to_string())?
        {
            return Err("对话不属于此账号".into());
        }
        if op == "lease" {
            return handoff(
                Uuid::parse_str(&id).unwrap(),
                program,
                input["generation"].as_str(),
            );
        }
        return crate::library::replica::station(st, &id, &input["journal"]);
    }
    if op == "removeCompanion" {
        if p.kind != "codex" || owner != st.id {
            return Err("无法确认侧聊归属".into());
        }
        let child =
            Uuid::parse_str(input["child"].as_str().unwrap_or("")).map_err(|_| "侧聊编号无效")?;
        let native: String = conn
            .query_row(
                "SELECT native FROM sessions WHERE owner=? AND program=? AND id=?",
                params![owner, program, id],
                |r| r.get(0),
            )
            .map_err(|_| "对话不存在")?;
        let parent = resolve_title(&crate::native::home()?, &native)?;
        let exe = st
            .info(false)
            .agents
            .into_iter()
            .find(|a| a.key == program && a.kind == "codex" && a.problem.is_empty())
            .ok_or("程序不可用")?;
        crate::native::provider("codex").unwrap().apply(
            &st.dir,
            &exe.path,
            &parent,
            &json!({"action":"delete","child":child}),
        )?;
        return Ok(json!({"removed":child}));
    }
    if op == "busy" {
        if p.kind != "codex"
            || !conn
                .prepare("SELECT 1 FROM sessions WHERE owner=? AND program=? AND id=?")
                .map_err(|e| e.to_string())?
                .exists(params![owner, program, id])
                .map_err(|e| e.to_string())?
        {
            return Ok(json!(false));
        }
        return crate::native::busy(st, Uuid::parse_str(&id).unwrap(), None).map(Value::Bool);
    }
    if op == "remove" || op == "checkRemove" {
        // A just-detached reader can still own the writer guard while its
        // process drains. Reserve it across both deletion and index removal.
        let chat = Uuid::parse_str(&id).unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(2);
        while !WRITERS.lock().unwrap().insert(chat) {
            if std::time::Instant::now() >= deadline {
                return Err("对话正在使用，请稍后重试".into());
            }
            std::thread::sleep(std::time::Duration::from_millis(30))
        }
        let _writer = Writer(chat);
        let native = conn
            .query_row(
                "SELECT native FROM sessions WHERE owner=? AND program=? AND id=?",
                params![owner, program, id],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()
            .map_err(|e| e.to_string())?
            .ok_or("对话已移除或不属于当前用户")?;
        if !input["transfer"].is_null() || op == "checkRemove" {
            let transfer = conn
                .query_row(
                    "SELECT body FROM transfers WHERE owner=? AND program=? AND id=?",
                    params![owner, program, id],
                    |r| r.get::<_, String>(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if transfer
                .as_deref()
                .and_then(|s| serde_json::from_str::<Value>(s).ok())
                .unwrap_or(Value::Null)
                != input["transfer"]
            {
                return Err("对话关联已变化，请重新确认".into());
            }
        }
        let full = if p.kind == "codex" {
            native
                .as_deref()
                .and_then(|v| resolve_title(&crate::native::home().ok()?, v).ok())
        } else {
            None
        };
        if input["native"] == true {
            if owner != st.id {
                return Err("无法确认原生记录归属".into());
            }
            if conn.prepare("SELECT 1 FROM branches WHERE owner=? AND program=? AND source=? AND turn IS NOT NULL").and_then(|mut q|q.exists(params![owner,program,id])).map_err(|e|e.to_string())? {
                return Err("独立分支仍在使用原记录".into())
            }

            let exe = st
                .info(false)
                .agents
                .into_iter()
                .find(|a| a.key == program && a.problem.is_empty())
                .ok_or("程序不可用")?;
            if p.kind == "codex" {
                if crate::native::busy(st, chat, None)? {
                    return Err("对话正在使用，请稍后重试".into());
                }
                let thread = full.as_deref().ok_or("未找到唯一的 Codex 原生记录")?;
                crate::native::provider("codex").unwrap().apply(
                    &st.dir,
                    &exe.path,
                    thread,
                    &json!({"action":"delete","checkOnly":op=="checkRemove"}),
                )?;
            } else {
                let thread = native.as_deref().ok_or("缺少原生记录")?;
                let cwd = st.directory();
                let mut args = json!({"agent":p.kind,"thread":thread,"id":chat,"executable":exe.path,"cwd":cwd,"checkRemoval":op=="checkRemove"});
                if p.kind == "claude" {
                    args["adapter"] = crate::claude::adapter(None, Some(&st.dir), false)?;
                }
                let mut cmd = crate::platform::python_command();
                crate::platform::script(&mut cmd, agent_script!("acp.py"));
                cmd.arg("panetide-erase").env(
                    "PATH",
                    crate::station::tool_path(&st.dir, Some(std::path::Path::new(&exe.path))),
                );
                let answer = crate::ssh::execute(
                    cmd,
                    move |mut pipe| {
                        use std::io::Write;
                        let _ = pipe.write_all(args.to_string().as_bytes());
                    },
                    55,
                )?;
                if op == "checkRemove" && answer.trim() == "ready" {
                    return Ok(Value::Null);
                }
                if answer.trim() != "deleted" {
                    return Err("未收到原生删除确认".into());
                }
            }
        }
        if op == "checkRemove" {
            return Ok(Value::Null);
        }
        let conn = conn.transaction().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT OR REPLACE INTO removed_chats(owner,program,id,native) VALUES(?,?,?,?)",
            params![owner, program, id, input["native"] == true],
        )
        .map_err(|e| e.to_string())?;
        if let Some(thread) = full {
            if input["native"] != true {
                // Only a retained provider history can return on a later sync.
                // No tombstone for purged records or non-importable ACP sessions.
                conn.execute(
                    "INSERT OR IGNORE INTO hidden VALUES(?,?)",
                    params![owner, thread],
                )
                .map_err(|e| e.to_string())?;
            }
            conn.execute(
                "DELETE FROM origins WHERE owner=? AND native=?",
                params![owner, thread],
            )
            .map_err(|e| e.to_string())?;
        }
        conn.execute("DELETE FROM hints WHERE chat=?", [&id])
            .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM transfers WHERE owner=? AND program=? AND id=?",
            params![owner, program, id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM branches WHERE owner=? AND program=? AND id=?",
            params![owner, program, id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "DELETE FROM sessions WHERE owner=? AND program=? AND id=?",
            params![owner, program, id],
        )
        .map_err(|e| e.to_string())?;
        conn.commit().map_err(|e| e.to_string())?;
        if owner == st.id && remote {
            crate::library::replica::remove_host_copy(st, &id)?;
        }
    } else if op == "save" {
        let title = input["name"]
            .as_str()
            .filter(|v| !v.trim().is_empty() && v.len() <= 512 && !v.chars().any(char::is_control))
            .ok_or("标题无效")?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        if tx
            .prepare("SELECT 1 FROM removed_chats WHERE owner=? AND program=? AND id=?")
            .and_then(|mut q| q.exists(params![owner, program, id]))
            .map_err(|e| e.to_string())?
        {
            return Err("对话已移除".into());
        }
        if !input["transfer"].is_null() {
            let data = &input["transfer"];
            profile::validate_transfer(Uuid::parse_str(&id).unwrap(), data)?;
            let old: Option<String> = tx
                .query_row(
                    "SELECT body FROM transfers WHERE owner=? AND program=? AND id=?",
                    params![owner, program, id],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            if let Some(prev) = old {
                let old: Value = serde_json::from_str(&prev).map_err(|_| "对话索引异常")?;
                if old["root"] != data["root"]
                    || old != *data
                        && data["revision"].as_u64()
                            != Some(old["revision"].as_u64().unwrap_or_default() + 1)
                {
                    return Err("对话已在另一台设备切换，请刷新".into());
                }
            }
            tx.execute(
                "INSERT OR REPLACE INTO transfers VALUES(?,?,?,?)",
                params![owner, program, id, data.to_string()],
            )
            .map_err(|e| e.to_string())?;
        }
        if !input["branch"].is_null()
            && !tx
                .prepare("SELECT 1 FROM sessions WHERE owner=? AND program=? AND id=?")
                .and_then(|mut stmt| stmt.exists(params![owner, program, id]))
                .map_err(|e| e.to_string())?
        {
            let branch: profile::Branch =
                serde_json::from_value(input["branch"].clone()).map_err(|_| "无效分支")?;
            branch.validate()?;
            let source = branch.source.to_string();
            let origin = tx.query_row(
                "SELECT native FROM sessions WHERE owner=? AND program=? AND id=? AND archived=0",
                params![owner, program, source], |r| r.get::<_,Option<String>>(0)
            ).optional().map_err(|e|e.to_string())?.flatten();
            let valid = match p.kind.as_str() {
                "codex" => origin.as_deref().is_some_and(valid_title),
                "claude" | "antigravity" => {
                    origin.is_some()
                        && branch
                            .turn
                            .as_deref()
                            .is_some_and(|t| t.starts_with("acp:"))
                }
                _ => false,
            };
            if !valid {
                return Err("来源对话不可用".into());
            }
            tx.execute(
                "INSERT INTO branches VALUES(?,?,?,?,?)",
                params![owner, program, id, source, branch.turn],
            )
            .map_err(|e| e.to_string())?;
        }
        tx.execute(
            "INSERT INTO sessions(owner,program,id,title,created,updated,pinned,archived,custom_title)
             VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(owner,program,id) DO UPDATE SET
             title=CASE WHEN sessions.custom_title AND NOT excluded.custom_title THEN sessions.title ELSE excluded.title END,
             custom_title=sessions.custom_title OR excluded.custom_title,
             updated=excluded.updated,pinned=excluded.pinned,archived=excluded.archived",
            params![owner,program,id,title,now,now,input["pinned"]==true,input["archived"]==true,input["customName"]==true]
        ).map_err(|e|e.to_string())?;
        tx.commit().map_err(|e| e.to_string())?;
    } else {
        return Err("无效的索引操作".into());
    }
    Ok(Value::Null)
}
#[tauri::command]
pub async fn station_index(
    state: tauri::State<'_, Desktop>,
    device: String,
    input: Value,
) -> Result<Value, String> {
    let node = state.node()?;
    crate::blocking(move || {
        if device == node.station.id {
            return query(&node.station, &node.station.id, input);
        }
        let response = node.request(
            Uuid::nil(),
            &device,
            crate::bridge::Call {
                tool: "station_index".into(),
                args: input,
                chat_id: Uuid::nil(),
            },
        )?;
        serde_json::from_str(&response.text).map_err(|_| "设备索引不可用".into())
    })
    .await
}
// The local window and connected peers must not open two writers for the
// same station row. The guard lives as long as the protocol output reader.
#[derive(Clone)]
struct Lease {
    caller: String,
    generation: Uuid,
    path: PathBuf,
    program: String,
}
static LEASES: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<Uuid, Lease>>> =
    std::sync::LazyLock::new(Default::default);

fn handoff(id: Uuid, program: &str, expected: Option<&str>) -> Result<Value, String> {
    use std::io::{Read, Write};
    use std::time::Duration;
    let Some(lease) = LEASES
        .lock()
        .unwrap()
        .get(&id)
        .filter(|l| l.program == program)
        .cloned()
    else {
        return Ok(json!({"state":"closed"}));
    };
    if expected.is_some_and(|s| s != lease.generation.to_string()) {
        return Err("设备状态已改变，请重试".into());
    }
    let Ok(mut stream) = crate::ipc::connect(&lease.path) else {
        return Ok(json!({"state":"unsupported"}));
    };
    stream
        .set_read_timeout(Some(Duration::from_secs(2)))
        .map_err(|e| e.to_string())?;
    stream
        .write_all(if expected.is_some() { b"c" } else { b"s" })
        .map_err(|e| e.to_string())?;
    let mut response = [0u8];
    stream
        .read_exact(&mut response)
        .map_err(|_| "未能确认接管，请重试")?;
    let state = match response[0] {
        b'b' => "busy",
        b'i' => "idle",
        b'y' if expected.is_some() => {
            let until = std::time::Instant::now() + Duration::from_secs(4);
            while LEASES
                .lock()
                .unwrap()
                .get(&id)
                .is_some_and(|l| l.generation == lease.generation)
            {
                if std::time::Instant::now() > until {
                    return Err("设备正在释放会话，请重试".into());
                }
                std::thread::sleep(Duration::from_millis(40))
            }
            "released"
        }
        _ => "unsupported",
    };
    Ok(json!({"state":state,"generation":lease.generation,"ownerDevice":lease.caller}))
}
struct Writer(Uuid);
static WRITERS: std::sync::LazyLock<std::sync::Mutex<std::collections::HashSet<Uuid>>> =
    std::sync::LazyLock::new(Default::default);
impl Drop for Writer {
    fn drop(&mut self) {
        if let Some(lease) = LEASES.lock().unwrap().remove(&self.0) {
            let _ = std::fs::remove_file(&lease.path);
            if let Some(dir) = lease.path.parent() {
                let _ = std::fs::remove_dir(dir);
            }
        }
        WRITERS.lock().unwrap().remove(&self.0);
    }
}

pub fn transport(
    st: &Station,
    caller: &str,
    program: &str,
    chat: Uuid,
    mut cmd: portable_pty::CommandBuilder,
    structured: bool,
) -> Result<(crate::terminal::Transport, Option<Capture>), String> {
    use crate::terminal::Transport;
    if !structured {
        let capture = resume(st, caller, program, chat, &mut cmd)?;
        return Ok((Transport::Terminal(cmd, None), capture));
    }
    if !WRITERS.lock().unwrap().insert(chat) {
        return Err("对话正在另一台设备上使用".into());
    }
    let writer = Writer(chat);
    let owner = index_owner(st, caller);
    let row = st
        .info(false)
        .agents
        .into_iter()
        .find(|p| p.key == program && p.problem.is_empty())
        .ok_or("此程序不可用")?;
    let kind = crate::profile::Agent::from_id(&row.kind).ok_or("未知的 Agent")?;
    if !kind.structured() || cmd.get_argv().first().and_then(|a| a.to_str()) != Some(&row.path) {
        return Err("此程序需要原生终端".into());
    }
    let conn = db(st)?;
    let (mut native,started)=conn.query_row("SELECT native,started FROM sessions WHERE owner=? AND program=? AND id=? AND archived=0",params![owner,program,chat.to_string()],|r|Ok((r.get::<_,Option<String>>(0)?,r.get::<_,bool>(1)?))).map_err(|_|"对话不属于此设备或已归档")?;
    if native.is_none() && started {
        return Err("缺少可验证的原生会话编号，请新建对话".into());
    }
    let codex = kind == crate::profile::Agent::Codex;
    if codex {
        if let Some(old) = native.as_deref().filter(|id| id.ends_with("...")) {
            let full = resolve_title(&crate::native::home()?, old)?;
            if conn.execute("UPDATE sessions SET native=? WHERE owner=? AND program=? AND id=? AND native=?",params![full,owner,program,chat.to_string(),old]).map_err(|_|"无法补全原生编号")?!=1{return Err("会话索引已变化".into())}
            native = Some(full)
        }
        if let Some(thread) = native.as_ref() {
            Uuid::parse_str(thread).map_err(|_| "原生编号无效")?;
            if cmd.get_env("PANETIDE_WORKSPACE").is_none() {
                if let Ok(p) = conn.query_row(
                    "SELECT cwd FROM origins WHERE owner=? AND native=?",
                    params![owner, thread],
                    |r| r.get::<_, String>(0),
                ) {
                    if !std::path::Path::new(&p).is_dir() {
                        return Err("原生工作目录不可用，请先恢复该目录".into());
                    }
                    cmd.cwd(p);
                }
            }
        }
    }
    let cwd = cmd
        .get_cwd()
        .and_then(|v| v.to_str())
        .ok_or("工作目录不可用")?;
    let workspace = cmd.get_env("PANETIDE_WORKSPACE").and_then(|v| v.to_str());
    let mut options = json!({"id":chat,"chat":chat,"agent":kind,"executable":row.path,"cwd":cwd,"thread":native,"owner":owner});
    if kind == crate::profile::Agent::Claude {
        options["adapter"] = crate::claude::adapter(None, Some(&st.dir), false)?;
    }
    if let Some(folder) = cmd
        .get_env("PANETIDE_CLI")
        .and_then(|s| std::path::Path::new(s).parent())
    {
        let path = folder.join("handoff");
        options["transferPath"] = json!(path);
        LEASES.lock().unwrap().insert(
            chat,
            Lease {
                caller: caller.into(),
                path,
                generation: Uuid::new_v4(),
                program: program.into(),
            },
        );
    }
    if native.is_none() {
        let fork=conn.query_row("SELECT s.native,b.turn FROM branches b LEFT JOIN sessions s ON s.owner=b.owner AND s.program=b.program AND s.id=b.source WHERE b.owner=? AND b.program=? AND b.id=? AND b.turn IS NOT NULL",params![owner,program,chat.to_string()],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?))).optional().map_err(|_|"无法定位原生分支来源")?;
        if let Some((source, turn)) = fork {
            if codex {
                let source = if source.ends_with("...") {
                    resolve_title(&crate::native::home()?, &source)?
                } else {
                    Uuid::parse_str(&source).map_err(|_| "分支来源已失效")?;
                    source
                };
                options["fork"] = json!({"threadId":source,"lastTurnId":turn});
            } else {
                options["branch"] = json!({"native":source,"turn":turn});
            }
        }
    }
    let mut launcher = if codex {
        options["context"] = json!(crate::native::context(
            st,
            &conn,
            chat,
            workspace.unwrap_or("")
        )?);
        if let Some(ws) = workspace.and_then(|v| serde_json::from_str::<Value>(v).ok()) {
            if let Some(p) = ws.get("project").filter(|p| p.is_object()) {
                options["project"] = json!({"id":p["id"],"name":p["name"],"remote":ws["kind"]!="device"||ws["id"]!=st.id});
            }
        }
        let node = std::path::Path::new(&row.path)
            .parent()
            .unwrap_or_else(|| std::path::Path::new("/"))
            .join(".panetide-node");
        let mut launcher = std::process::Command::new(if node.is_file() {
            node
        } else {
            crate::platform::node()
        });
        crate::platform::hidden(&mut launcher);
        launcher
    } else {
        let remote = workspace
            .and_then(|v| serde_json::from_str::<Value>(v).ok())
            .is_some_and(|ws| ws["kind"] != "device" || ws["id"] != st.id);
        static APP_POOL: std::sync::LazyLock<Uuid> = std::sync::LazyLock::new(Uuid::new_v4);
        options["pool"] = json!([*APP_POOL, program, caller, st.config().username]);
        options["remoteWorkspace"] = json!(remote);
        let mut prompt = st.config().instructions.unwrap_or_default();
        if !prompt.is_empty() {
            prompt.push('\n')
        }
        prompt.push_str(&crate::native::pt_hint());
        if remote {
            prompt.push_str(crate::native::BOUND_WORKSPACE);
        }
        options["context"] = json!(prompt);
        crate::platform::python_command()
    };
    launcher
        .current_dir(cwd)
        .env_clear()
        .envs(
            cmd.iter_full_env_as_str()
                .filter(|(k, _)| !k.starts_with("NODE_")),
        )
        .env("PANETIDE_BOOT", options.to_string());
    if codex {
        crate::platform::session(&mut launcher);
    } else {
        #[cfg(windows)]
        let code = agent_script!("acp_workspace.py", "acp_history.py", "acp.py");
        #[cfg(unix)]
        let code = agent_script!(
            "acp_workspace.py",
            "acp_pool.py",
            "acp_history.py",
            "acp.py"
        );
        crate::platform::script(&mut launcher, code);
        launcher.arg("panetide-station");
    }
    let capture = Capture {
        protocol: Some(writer),
        link: None,
        path: st.dir.join("index.db"),
        owner: owner.to_owned(),
        program: program.to_owned(),
        id: chat.to_string(),
        tail: vec![],
        remaining: if native.is_some() { 0 } else { 4096 },
    };
    Ok((Transport::Protocol(launcher), Some(capture)))
}

pub struct Capture {
    protocol: Option<Writer>,
    link: Option<(String, Value)>,
    path: PathBuf,
    id: String,
    owner: String,
    program: String,
    tail: Vec<u8>,
    remaining: usize,
}
impl Capture {
    pub fn consume(&mut self, data: &[u8]) -> bool {
        if self.protocol.is_none() {
            self.feed(data);
            return true;
        }
        if self.remaining == 0 {
            return true;
        }
        let n = self.remaining.min(data.len());
        self.tail.extend_from_slice(&data[..n]);
        self.remaining -= n;
        let msg = loop {
            let Some(end) = self.tail.iter().position(|&b| b == b'\n') else {
                return self.remaining != 0;
            };
            let Ok(msg) = serde_json::from_slice::<Value>(&self.tail[..end]) else {
                return false;
            };
            if msg["type"] == "startupFailure" {
                return true;
            }
            if msg["type"] != "notice" {
                break msg;
            }
            self.tail.drain(..=end);
        };
        if msg["type"] != "ready" {
            return false;
        }
        let Some(thread) = msg["thread"].as_str().filter(|s| {
            !s.is_empty()
                && s.len() <= 160
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-_:.@".contains(c))
        }) else {
            return false;
        };
        let Ok(db) =
            Connection::open_with_flags(&self.path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
        else {
            return false;
        };
        self.tail.clear();
        self.remaining = 0;
        db.execute("UPDATE sessions SET started=1,native=? WHERE owner=? AND program=? AND id=? AND native IS NULL AND started=0",params![thread,self.owner,self.program,self.id])==Ok(1)
    }

    pub fn feed(&mut self, data: &[u8]) {
        if self.remaining == 0 {
            return;
        }
        let n = data.len().min(self.remaining);
        self.remaining -= n;
        self.tail.extend_from_slice(&data[..n]);
        for (offset, marker) in self.tail.windows(4).enumerate() {
            if !matches!(marker, b"\x1b]0;" | b"\x1b]2;") {
                continue;
            }
            let rest = &self.tail[offset + 4..];
            let Some(n) = rest.iter().take(37).position(|b| matches!(b, 7 | 27)) else {
                continue;
            };
            let Ok(thread) = std::str::from_utf8(&rest[..n]) else {
                continue;
            };
            if !valid_title(thread) {
                continue;
            }
            if let Ok(c) =
                Connection::open_with_flags(&self.path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)
            {
                if c.execute("UPDATE sessions SET native=? WHERE owner=? AND program=? AND id=? AND native IS NULL",params![thread.to_string(),self.owner,self.program,self.id])==Ok(1){
                    if let Some((exe,project))=self.link.take(){
                        let title=thread.to_owned();
                        let tools=self.path.parent().unwrap().to_path_buf();
                        std::thread::spawn(move||link_native(tools,exe,title,project));
                    }
                }
            }
            self.remaining = 0;
            break;
        }
        if self.remaining == 0 {
            self.tail = Vec::new()
        } else if self.tail.len() > 40 {
            self.tail.drain(..self.tail.len() - 40);
        }
    }
}
fn link_native(tools: PathBuf, exe: String, title: String, project: Value) {
    let Some(provider) = crate::native::provider("codex") else {
        return;
    };
    let Ok(root) = crate::native::home() else {
        return;
    };
    for delay in [150, 350, 800, 1600, 3000] {
        std::thread::sleep(std::time::Duration::from_millis(delay));
        let Ok(thread) = resolve_title(&root, &title) else {
            continue;
        };
        if provider.apply(&tools, &exe, &thread, &project).is_ok() {
            return;
        }
        break;
    }
    eprintln!("PaneTide: 无法关联原生项目，已保留工作区和原生对话");
}
fn valid_title(value: &str) -> bool {
    if let Some(s) = value.strip_suffix("...") {
        return (26..=32).contains(&s.len())
            && s.bytes().enumerate().all(|(i, b)| {
                if matches!(i, 8 | 13 | 18 | 23) {
                    b == b'-'
                } else {
                    b.is_ascii_hexdigit()
                }
            });
    }
    value.len() == 36 && Uuid::parse_str(value).is_ok()
}
// The native title is capped at 32 characters on some Codex versions.
// Never guess from mtime, the latest chat, or text in the transcript.
pub(crate) fn resolve_title(root: &std::path::Path, title: &str) -> Result<String, String> {
    if !valid_title(title) {
        return Err("原生对话编号无效".into());
    }
    let Some(prefix) = title.strip_suffix("...") else {
        return Ok(title.into());
    };
    let error = "没有唯一匹配的 Codex 原生记录，未打开其他对话";
    let index = crate::native::latest(root).map_err(|_| error)?;
    let c = Connection::open_with_flags(index, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
        .map_err(|_| error)?;
    let mut stmt = c
        .prepare("SELECT id FROM threads WHERE id GLOB ? LIMIT 2")
        .map_err(|_| error)?;
    let ids = stmt
        .query_map([format!("{prefix}*")], |row| row.get::<_, String>(0))
        .map_err(|_| error)?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| error)?;
    match ids.as_slice() {
        [id] if Uuid::parse_str(id).is_ok() && id.starts_with(prefix) => Ok(id.clone()),
        _ => Err(error.into()),
    }
}
pub fn resume(
    st: &Station,
    owner: &str,
    program: &str,
    chat: Uuid,
    cmd: &mut portable_pty::CommandBuilder,
) -> Result<Option<Capture>, String> {
    let id = chat.to_string();
    let owner = index_owner(st, owner);
    let conn = db(st)?;
    let row = conn
        .query_row(
            "SELECT native,started FROM sessions WHERE owner=? AND program=? AND id=?",
            params![owner, program, id],
            |r| Ok((r.get::<_, Option<String>>(0)?, r.get::<_, bool>(1)?)),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let Some((native, started)) = row else {
        return Ok(None);
    };
    let info = st.info(false);
    let kind = info
        .agents
        .iter()
        .find(|p| p.key == program)
        .ok_or("程序已移除")?
        .kind
        .as_str();
    if kind == "codex" {
        crate::native::configure(st, &conn, chat, cmd)?;
    }
    if let Some(thread) = native {
        let thread = if kind == "codex" && thread.ends_with("...") {
            let home = crate::native::home()?;
            let id_full = resolve_title(&home, &thread)?;
            if conn.execute("UPDATE sessions SET native=? WHERE owner=? AND program=? AND id=? AND native=?",params![id_full,owner,program,id,thread]).map_err(|_|"对话编号已关联其他会话")?!=1{return Err("设备索引已变化".into())}
            id_full
        } else {
            thread
        };
        let thread = Uuid::parse_str(&thread)
            .map_err(|_| "原生对话编号无效")?
            .to_string();
        if cmd.get_env("PANETIDE_WORKSPACE").is_none() {
            if let Ok(path) = conn.query_row(
                "SELECT cwd FROM origins WHERE owner=? AND native=?",
                params![owner, thread],
                |r| r.get::<_, String>(0),
            ) {
                let path = PathBuf::from(path);
                if !path.is_dir() {
                    return Err("原生工作目录不可用，请先恢复该目录".into());
                }
                cmd.cwd(path);
            }
        }
        match kind {
            "codex" => cmd.args(["resume", &thread]),
            "claude" => cmd.args(["--resume", &thread]),
            _ => return Err("此程序不支持恢复".into()),
        }
        return Ok(None);
    }
    if started {
        return Err("没有可验证的原生对话编号，请新建对话".into());
    }
    let thread = (kind == "claude").then(|| Uuid::new_v4().to_string());
    if conn.execute("UPDATE sessions SET started=1,native=? WHERE owner=? AND program=? AND id=? AND started=0",params![thread,owner,program,id]).map_err(|e|e.to_string())?!=1{return Err("对话已在使用".into())}
    if let Some(thread) = thread {
        cmd.args(["--session-id", &thread]);
    }
    if kind != "codex" {
        return Ok(None);
    }
    cmd.args(["-c", "tui.terminal_title=[\"thread-id\"]"]);
    let link = cmd
        .get_env("PANETIDE_WORKSPACE")
        .and_then(|s| serde_json::from_str::<Value>(s.to_str()?).ok())
        .and_then(|ws| {
            let mut project = ws.get("project")?.clone();
            if ws["kind"] == "device" && ws["id"] == st.id {
                project["path"] = ws["path"].clone()
            }
            Some((cmd.get_argv().first()?.to_str()?.to_string(), project))
        });
    Ok(Some(Capture {
        protocol: None,
        link,
        path: st.dir.join("index.db"),
        id,
        owner: owner.into(),
        program: program.into(),
        tail: vec![],
        remaining: 256 * 1024,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn lease_matches_program_owner_and_current_writer() {
        use std::io::{Read, Write};
        let path = crate::ipc::private_dir("test-").unwrap().join("handoff");
        let server = crate::ipc::Listener::bind(&path).unwrap();
        let id = Uuid::new_v4();
        let generation = Uuid::new_v4();
        let program = "test-program";
        assert!(WRITERS.lock().unwrap().insert(id));
        LEASES.lock().unwrap().insert(
            id,
            Lease {
                caller: "local".into(),
                generation,
                path: path.clone(),
                program: program.into(),
            },
        );
        let task = std::thread::spawn(move || {
            let _writer = Writer(id);
            for (op, out) in [(b's', b'i'), (b'c', b'b'), (b'c', b'y')] {
                let (mut endpoint, _) = server.accept().unwrap();
                let mut command = [0];
                endpoint.read_exact(&mut command).unwrap();
                assert_eq!(command, [op]);
                endpoint.write_all(&[out]).unwrap();
            }
        });
        assert_eq!(handoff(id, "wrong", None).unwrap()["state"], "closed");
        assert!(handoff(id, program, Some("stale")).is_err());
        let current = handoff(id, program, None).unwrap();
        assert_eq!(current["state"], "idle");
        assert_eq!(current["generation"], json!(generation));
        let proof = current["generation"].as_str();
        assert_eq!(handoff(id, program, proof).unwrap()["state"], "busy");
        assert_eq!(handoff(id, program, proof).unwrap()["state"], "released");
        task.join().unwrap();
        assert_eq!(handoff(id, program, None).unwrap()["state"], "closed");
        assert!(!path.exists());
    }

    #[test]
    fn real_cli_short_title_needs_unique_match() {
        let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
        std::fs::create_dir(&path).unwrap();
        let index = Connection::open(path.join("state_5.sqlite")).unwrap();
        let id = "01a2b883-cb0b-73d0-9ce4-9a4a62e86743";
        let title = "01a2b883-cb0b-73d0-9ce4-9a4a6...";
        index
            .execute_batch("CREATE TABLE threads(id TEXT PRIMARY KEY)")
            .unwrap();
        assert!(resolve_title(&path, title).is_err());
        index
            .execute("INSERT INTO threads VALUES(?)", [id])
            .unwrap();
        assert_eq!(resolve_title(&path, title).unwrap(), id);
        index
            .execute("INSERT INTO threads VALUES(?)", [format!("{}f", &id[..35])])
            .unwrap();
        assert!(resolve_title(&path, title).is_err());
        assert!(resolve_title(&path, "*...").is_err());
        drop(index);
        std::fs::remove_dir_all(path).unwrap();
    }
    #[test]
    fn legacy_titles_migrate_and_an_automatic_label_cannot_overwrite_a_rename() {
        let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let st = Station::load(path.clone()).unwrap();
        let key = st.test_program();
        let id = Uuid::new_v4().to_string();
        {
            let old = Connection::open(path.join("index.db")).unwrap();
            old.execute_batch("CREATE TABLE sessions(owner TEXT,program TEXT,id TEXT,title TEXT,created INTEGER,updated INTEGER,pinned INTEGER,archived INTEGER,native TEXT UNIQUE,started INTEGER DEFAULT 0,PRIMARY KEY(owner,program,id)) WITHOUT ROWID;").unwrap();
            old.execute(
                "INSERT INTO sessions VALUES(?,?,?,'original',20,21,0,0,NULL,0)",
                params![st.id, key, id],
            )
            .unwrap();
        }
        let list = || query(&st, &st.id, json!({"op":"list","program":key})).unwrap();
        assert_eq!(list()[0]["name"], "original");
        for (title, manual) in [("renamed", true), ("stale title", false)] {
            query(
                &st,
                &st.id,
                json!({"op":"save","program":key,"id":id,"name":title,"customName":manual}),
            )
            .unwrap();
        }
        let rows = list();
        assert_eq!(rows[0]["name"], "renamed");
        assert_eq!(rows[0]["customName"], true);
        std::fs::remove_dir_all(path).unwrap()
    }
    #[test]
    fn verified_members_see_the_host_index_only_while_linked() {
        let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let st = Station::load(path.clone()).unwrap();
        let key = st.test_program();
        let list = json!({"op":"list","program":key});
        query(
            &st,
            &st.id,
            json!({"op":"save","program":key,"id":Uuid::new_v4(),"name":"mine"}),
        )
        .unwrap();
        st.update(|s| {
            s.share_agents = true;
            s.username = Some("fixture".into());
            s.members.push("second".into());
            Ok(())
        })
        .unwrap();
        assert_eq!(
            query(&st, "second", list.clone()).unwrap()[0]["name"],
            "mine"
        );
        assert_eq!(query(&st, "other", list.clone()).unwrap(), json!([]));
        st.update(|s| {
            s.members.clear();
            Ok(())
        })
        .unwrap();
        assert_eq!(query(&st, "second", list).unwrap(), json!([]));
        std::fs::remove_dir_all(path).unwrap()
    }
    #[test]
    fn owner_scoped_index_and_fragmented_native_title() {
        let path = std::env::temp_dir().join(Uuid::new_v4().to_string());
        let st = Station::load(path.clone()).unwrap();
        let key = st.test_program();
        let chat = Uuid::new_v4();
        let native = Uuid::new_v4();
        let save = json!({"op":"save","program":key,"id":chat,"name":"my chat"});
        let list = json!({"op":"list","program":key});
        assert!(query(&st, "other", list.clone()).is_err());
        st.update(|s| {
            s.share_agents = true;
            Ok(())
        })
        .unwrap();
        query(&st, "first", save).unwrap();
        assert_eq!(query(&st, "second", list.clone()).unwrap(), json!([]));
        let mut command = st.command(&key, true).unwrap();
        let mut capture = resume(&st, "first", &key, chat, &mut command)
            .unwrap()
            .unwrap();
        for b in format!("before\x1b]0;{native}\x07after")
            .as_bytes()
            .chunks(3)
        {
            capture.feed(b)
        }
        let mut next = st.command(&key, true).unwrap();
        resume(&st, "first", &key, chat, &mut next).unwrap();
        assert_eq!(
            next.get_argv().last().unwrap().to_str().unwrap(),
            native.to_string()
        );
        query(
            &st,
            "first",
            json!({"op":"checkRemove","program":key,"id":chat}),
        )
        .unwrap();
        assert_eq!(
            query(&st, "first", list.clone())
                .unwrap()
                .as_array()
                .unwrap()
                .len(),
            1
        );
        query(&st, "first", json!({"op":"remove","program":key,"id":chat})).unwrap();
        let check = json!({"op":"removedChats","program":key,"ids":[chat,Uuid::new_v4()]});
        assert_eq!(query(&st, "first", check.clone()).unwrap(), json!([chat]));
        assert_eq!(query(&st, "second", check).unwrap(), json!([]));
        let native = json!({"op":"removedChats","program":key,"ids":[chat],"nativeOnly":true});
        assert_eq!(query(&st, "first", native).unwrap(), json!({"purged":[]}));
        assert!(query(
            &st,
            "first",
            json!({"op":"save","program":key,"id":chat,"name":"late"})
        )
        .is_err());
        assert_eq!(query(&st, "first", list).unwrap(), json!([]));
        std::fs::remove_dir_all(path).unwrap();
    }
}
