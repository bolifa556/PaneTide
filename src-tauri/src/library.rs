//! Account-local conversation history. Paths never come from chat/agent IDs.
//! One transactional file keeps messages, the search index and deduplicated files
//! together, so moving history cannot strand an attachment in the previous folder.
use crate::{blocking, station, Desktop};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};
use tauri::ipc::{InvokeBody, Request, Response};

#[derive(Clone, Default)]
pub struct Library {
    handle: Arc<Mutex<Option<Open>>>,
    changed: Arc<Condvar>,
}
struct Open {
    dir: PathBuf,
    db: Connection,
}
pub(crate) mod replica;
const FILE: &str = "history.sqlite";
const CONFIG: &str = "history-location.json";
const SCHEMA: &str = r#"
PRAGMA foreign_keys=ON;
PRAGMA busy_timeout=4000;
PRAGMA trusted_schema=OFF;
PRAGMA secure_delete=FAST;
CREATE TABLE IF NOT EXISTS rooms(
  chat TEXT NOT NULL, room TEXT NOT NULL, complete INTEGER NOT NULL DEFAULT 0,
  meta TEXT, revision INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY(chat,room)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS turns(
  rowid INTEGER PRIMARY KEY,
  chat TEXT NOT NULL,room TEXT NOT NULL,seq INTEGER NOT NULL,
  turn TEXT NOT NULL, data TEXT NOT NULL, digest TEXT NOT NULL,
  UNIQUE(chat,room,turn), UNIQUE(chat,room,seq),
  FOREIGN KEY(chat,room) REFERENCES rooms(chat,room) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS turn_hash ON turns(chat,digest);
CREATE TABLE IF NOT EXISTS bookmarks(
    chat TEXT PRIMARY KEY, version TEXT NOT NULL, head TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS mirror(
    chat TEXT NOT NULL,key TEXT NOT NULL,data TEXT NOT NULL,
    PRIMARY KEY(chat,key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS grants(
  source TEXT NOT NULL, target TEXT NOT NULL, peer TEXT NOT NULL,
  PRIMARY KEY(source,target,peer)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS grant_limits(
  source TEXT NOT NULL, target TEXT NOT NULL, peer TEXT NOT NULL,
  through_turn TEXT NOT NULL,
  PRIMARY KEY(source,target,peer),
  FOREIGN KEY(source,target,peer) REFERENCES grants(source,target,peer) ON DELETE CASCADE
) WITHOUT ROWID;
-- Live turn authorizations and receipts never leave this application process.
-- Ignore late writer flushes and in-flight replica downloads after removal.
CREATE TEMP TABLE IF NOT EXISTS removed_here(chat TEXT PRIMARY KEY) WITHOUT ROWID;
CREATE TEMP TABLE IF NOT EXISTS retired_rooms(chat TEXT NOT NULL,room TEXT NOT NULL,PRIMARY KEY(chat,room)) WITHOUT ROWID;
CREATE TEMP TABLE IF NOT EXISTS live_refs(
  source TEXT NOT NULL,target TEXT NOT NULL,peer TEXT NOT NULL,attempt TEXT NOT NULL,
  send INTEGER NOT NULL,created INTEGER NOT NULL DEFAULT(unixepoch()),
  PRIMARY KEY(source,target,peer,attempt)
) WITHOUT ROWID;
CREATE TEMP TABLE IF NOT EXISTS consultations(
  id TEXT PRIMARY KEY, source TEXT NOT NULL, target TEXT NOT NULL, peer TEXT NOT NULL,
  attempt TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL, reply TEXT,
  created INTEGER NOT NULL DEFAULT(unixepoch()), stopped INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS library_files(hash BLOB PRIMARY KEY, bytes BLOB NOT NULL);
CREATE TABLE IF NOT EXISTS links(
  chat TEXT NOT NULL, name TEXT NOT NULL, hash BLOB NOT NULL REFERENCES library_files(hash),
  PRIMARY KEY(chat,name)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS linked ON links(hash);
CREATE TABLE IF NOT EXISTS file_refs(
  chat TEXT NOT NULL, room TEXT NOT NULL, turn TEXT NOT NULL, name TEXT NOT NULL,
  PRIMARY KEY(chat,room,turn,name),
  FOREIGN KEY(chat,room,turn) REFERENCES turns(chat,room,turn) ON DELETE CASCADE
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS file_by_chat ON file_refs(chat,name);
CREATE TRIGGER IF NOT EXISTS release_file AFTER DELETE ON links BEGIN
  DELETE FROM library_files WHERE hash=OLD.hash AND NOT EXISTS (SELECT 1 FROM links WHERE hash=OLD.hash);
END;
CREATE VIRTUAL TABLE IF NOT EXISTS words USING fts5(body,tokenize='trigram');
PRAGMA user_version=1;
"#;

fn reason(e: impl std::fmt::Display) -> String {
    format!("聊天记录读写失败 · {e}")
}
fn pointer(base: &Path) -> Result<PathBuf, String> {
    let cfg = base.join(CONFIG);
    if cfg.is_symlink() {
        return Err("聊天记录位置无效".into());
    }
    let selected: Option<PathBuf> = station::read(&cfg)?;
    let dir = selected
        .clone()
        .unwrap_or_else(|| base.join("conversations"));
    if !dir.is_absolute() || dir.is_symlink() || dir.join(FILE).is_symlink() {
        return Err("聊天记录位置不可用，请检查目录".into());
    }
    if selected.is_some() && !dir.join(FILE).is_file() {
        return Err("找不到聊天记录，请检查存储设备是否已连接".into());
    }
    Ok(dir)
}
fn connect(dir: PathBuf) -> Result<Open, String> {
    if !dir.exists() {
        crate::platform::create_private(&dir).map_err(reason)?
    }
    let db = Connection::open(dir.join(FILE)).map_err(reason)?;
    // Set before the first table. Existing databases keep their format until
    // a deletion makes a one-time rebuild worthwhile.
    if db
        .pragma_query_value(None, "page_count", |r| r.get::<_, u64>(0))
        .map_err(reason)?
        == 0
    {
        db.pragma_update(None, "auto_vacuum", "FULL")
            .map_err(reason)?;
    }
    db.execute_batch(SCHEMA).map_err(reason)?;
    Ok(Open { dir, db })
}
impl Library {
    fn open<'a>(
        &self,
        slot: &'a mut Option<Open>,
        base: &Path,
    ) -> Result<&'a mut Connection, String> {
        if slot.is_none() {
            *slot = Some(connect(pointer(base)?)?);
        }
        let opened = slot.as_mut().unwrap();
        if !opened.dir.join(FILE).is_file() {
            return Err("聊天记录所在磁盘已断开".into());
        }
        Ok(&mut opened.db)
    }

    // Check and sleep under the same mutex as reportMessage. Waiting releases
    // the library entirely, including for history reads and unrelated writers.
    fn wait_for_reply(
        &self,
        base: &Path,
        source: &str,
        peer: &str,
        args: Value,
    ) -> Result<Value, String> {
        let duration = Duration::from_secs(args["timeout"].as_u64().unwrap_or(120).min(120));
        let mut targets = vec![args.clone()];
        if let Some(extra) = args["also"].as_array() {
            for id in extra {
                if targets.len() >= 8
                    || id.as_str().is_none()
                    || targets.iter().any(|q| q["id"] == *id)
                {
                    return Err("请选择最多 8 条不同的对话".into());
                }
                targets.push(json!({"id":id,"wait":true}));
            }
        }
        let multiple = targets.len() > 1;
        let deadline = Instant::now() + duration;
        let mut slot = self.handle.lock().map_err(|_| "聊天记录暂时不可用")?;
        loop {
            let db = self.open(&mut slot, base)?;
            let mut pending = vec![];
            let mut remaining = deadline.saturating_duration_since(Instant::now());
            for target in &mut targets {
                let mut status = dialogue::consult(db, source, peer, target).map_err(reason)?;
                status["target"] = target["id"].clone();
                if status["error"].is_string() {
                    return Ok(status);
                }
                // Pin the receipt even if another request arrives before we wake.
                target["request"] = status["request"].clone();
                let state = status["state"].as_str().unwrap_or("");
                let waiting = matches!(state, "pending" | "queued" | "working");
                let changed = target["after"].is_u64() && target["after"] != status["cursor"];
                let acknowledged =
                    matches!(state, "approval" | "question") && target["after"] == status["cursor"];
                if changed || (!waiting && !acknowledged) {
                    return Ok(status);
                }
                if state == "pending" {
                    remaining = remaining.min(Duration::from_secs(30))
                }
                pending.push(status);
            }
            if remaining.is_zero() {
                let mut status = if multiple {
                    json!({"state":"waiting","targets":pending})
                } else {
                    pending.remove(0)
                };
                if !duration.is_zero() {
                    status["timeout"] = json!(true);
                }
                return Ok(status);
            }
            slot = self
                .changed
                .wait_timeout(slot, remaining)
                .map_err(|_| "聊天记录暂时不可用")?
                .0;
        }
    }
    fn access<T>(
        &self,
        base: &Path,
        action: impl FnOnce(&mut Connection) -> rusqlite::Result<T>,
    ) -> Result<T, String> {
        let mut handle = self.handle.lock().map_err(|_| "聊天记录暂时不可用")?;
        action(self.open(&mut handle, base)?).map_err(reason)
    }
    pub fn info(&self, base: &Path) -> Result<(PathBuf, u64), String> {
        let handle = self.handle.lock().map_err(|_| "聊天记录暂时不可用")?;
        let path = if let Some(o) = handle.as_ref() {
            o.dir.clone()
        } else {
            pointer(base)?
        };
        let mut size = 0;
        for suffix in ["", "-journal", "-wal", "-shm"] {
            match fs::symlink_metadata(path.join(format!("{FILE}{suffix}"))) {
                Ok(m) if m.is_file() => size += m.len(),
                Ok(_) => continue,
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e) => return Err(reason(e)),
            }
        }
        Ok((path, size))
    }
    fn relocate(&self, base: &Path, folder: &Path) -> Result<PathBuf, String> {
        if !folder.is_absolute() || folder.is_symlink() || !folder.is_dir() {
            return Err("请选择可写入的本机文件夹".into());
        }
        let folder = folder.canonicalize().map_err(reason)?;
        let mut handle = self.handle.lock().map_err(|_| "聊天记录暂时不可用")?;
        let current = pointer(base)?;
        let dest = folder.join("conversations");
        if folder == current || dest == current {
            return Ok(current);
        }
        if dest.starts_with(&current) {
            return Err("请选择当前聊天记录目录以外的位置".into());
        }
        if dest.exists() || dest.is_symlink() {
            return Err("此位置已有 conversations 文件夹，请选择其他位置".into());
        }
        let required = fs::metadata(current.join(FILE))
            .map(|m| m.len())
            .unwrap_or(0);
        if fs2_space(&folder).is_some_and(|n| n < required) {
            return Err("目标磁盘空间不足".into());
        }
        if handle.is_none() {
            *handle = Some(connect(current.clone())?)
        }
        let src = &handle.as_ref().unwrap().db;
        crate::platform::create_private(&dest).map_err(reason)?;
        let file = dest.join(FILE);
        let result = (|| {
            src.execute("VACUUM INTO ?1", [file.to_str().ok_or("目录名称无效")?])
                .map_err(reason)?;
            let next = connect(dest.clone())?;
            let check: String = next
                .db
                .query_row("PRAGMA quick_check", [], |r| r.get(0))
                .map_err(reason)?;
            if check != "ok" {
                return Err("聊天记录校验失败，已保留原位置".into());
            }
            for table in [
                "turns",
                "rooms",
                "links",
                "file_refs",
                "library_files",
                "grants",
                "mirror",
                "bookmarks",
            ] {
                let count = |c: &Connection| {
                    c.query_row(&format!("SELECT count(*) FROM {table}"), [], |r| {
                        r.get::<_, i64>(0)
                    })
                    .map_err(reason)
                };
                if count(src)? != count(&next.db)? {
                    return Err("聊天记录不完整，已保留原位置".into());
                }
            }
            fs::OpenOptions::new()
                .write(true)
                .open(&file)
                .map_err(reason)?
                .sync_all()
                .map_err(reason)?;
            station::save(&base.join(CONFIG), &dest)?;
            Ok(next)
        })();
        match result {
            Ok(next) => {
                *handle = Some(next);
                self.changed.notify_all();
                let _ = fs::remove_file(current.join(FILE));
                let _ = fs::remove_dir(current);
                Ok(dest)
            }
            Err(e) => {
                let _ = fs::remove_file(file);
                let _ = fs::remove_dir(&dest);
                Err(e)
            }
        }
    }
}
#[cfg(unix)]
fn fs2_space(path: &Path) -> Option<u64> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    let p = CString::new(path.as_os_str().as_bytes()).ok()?;
    let mut info = std::mem::MaybeUninit::uninit();
    // statvfs writes the complete struct on success.
    if unsafe { libc::statvfs(p.as_ptr(), info.as_mut_ptr()) } != 0 {
        return None;
    }
    let info = unsafe { info.assume_init() };
    Some((info.f_bavail as u64).saturating_mul(info.f_frsize as u64))
}
#[cfg(not(unix))]
fn fs2_space(_: &Path) -> Option<u64> {
    None
}

#[derive(Deserialize, Serialize, Debug)]
pub struct Turn {
    pub id: String,
    pub items: Vec<Value>,
}
#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct Query {
    op: String,
    chat: String,
    room: String,
    before: Option<i64>,
    limit: Option<usize>,
    turns: Vec<Turn>,
    replace: bool,
    prepend: bool,
    before_turn: Option<String>,
    through: Option<String>,
    request_id: String,
    send_to: Vec<String>,
    include_complete: bool,
    status: String,
    head: bool,
    complete: Option<bool>,
    meta: Option<Value>,
    from: Option<String>,
    until: Option<String>,
    query: String,
    chats: Vec<String>,
    peer: String,
    name: String,
    files: Vec<String>,
}
fn msgtext(e: &Value) -> Option<&str> {
    match e["kind"].as_str()? {
        "userMessage" | "agentMessage" => e["text"].as_str().filter(|t| !t.is_empty()),
        _ => None,
    }
}
fn remove_range(db: &Connection, chat: &str, room: &str, start: i64) -> rusqlite::Result<()> {
    db.execute("DELETE FROM words WHERE rowid IN (SELECT rowid FROM turns WHERE chat=? AND room=? AND seq>=?)",params![chat,room,start])?;
    db.execute(
        "DELETE FROM turns WHERE chat=? AND room=? AND seq>=?",
        params![chat, room, start],
    )?;
    Ok(())
}
// Keep a file only while some message references it. A link may arrive
// before the corresponding message (upload), or afterwards (image preview).
// Only retire previously referenced names, never another pending upload.
fn file_keys(items: &[Value]) -> impl Iterator<Item = String> + '_ {
    items.iter().flat_map(|msg| {
        let files = msg["attachments"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|file| file["key"].as_str().map(str::to_owned));
        let pictures = msg["images"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|file| file["id"].as_str())
            .map(|id| {
                if id.starts_with("upload:") {
                    id.to_owned()
                } else {
                    format!("pic:{id}")
                }
            });
        files.chain(pictures)
    })
}
fn unlink_unused(
    tx: &Connection,
    chat: &str,
    names: impl IntoIterator<Item = String>,
) -> rusqlite::Result<()> {
    let mut remove = tx.prepare_cached(
        "DELETE FROM links WHERE chat=?1 AND name=?2
         AND NOT EXISTS (SELECT 1 FROM file_refs WHERE chat=?1 AND name=?2)",
    )?;
    for name in names {
        remove.execute(params![chat, name])?;
    }
    Ok(())
}
fn compact_legacy(db: &Connection) -> rusqlite::Result<()> {
    let pragma = |key: &str| db.pragma_query_value(None, key, |row| row.get::<_, u64>(0));
    if pragma("auto_vacuum")? != 0 {
        return Ok(());
    }
    let free = pragma("freelist_count")?;
    // Reuse small gaps. Avoid rebuilding a large file on ordinary edits.
    if free * pragma("page_size")? >= 1024 * 1024 && free * 5 >= pragma("page_count")? {
        db.execute_batch("PRAGMA auto_vacuum=FULL; VACUUM;")?;
    }
    Ok(())
}
fn apply(db: &mut Connection, q: &Query) -> rusqlite::Result<Value> {
    let tx = db.transaction()?;
    if q.op == "discardUploads" {
        unlink_unused(
            &tx,
            &q.chat,
            q.files
                .iter()
                .filter(|name| name.starts_with("upload:"))
                .cloned(),
        )?;
    } else {
        let mut retired = vec![];
        if q.op == "removeRoom" || q.replace || q.until.is_some() {
            let mut refs =
                tx.prepare_cached("SELECT DISTINCT name FROM file_refs WHERE chat=? AND room=?")?;
            retired = refs
                .query_map(params![q.chat, q.room], |r| r.get::<_, String>(0))?
                .collect::<Result<Vec<_>, _>>()?;
        } else if !q.turns.is_empty() {
            let mut refs =
                tx.prepare_cached("SELECT name FROM file_refs WHERE chat=? AND room=? AND turn=?")?;
            for block in &q.turns {
                for name in
                    refs.query_map(params![q.chat, q.room, block.id], |r| r.get::<_, String>(0))?
                {
                    retired.push(name?)
                }
            }
        }
        if q.op == "removeRoom" {
            if q.room.is_empty() {
                return Err(rusqlite::Error::InvalidQuery);
            }
            tx.execute(
                "INSERT OR IGNORE INTO retired_rooms VALUES(?,?)",
                params![q.chat, q.room],
            )?;
        }
        apply_tx(&tx, q)?;
        if !retired.is_empty() {
            unlink_unused(&tx, &q.chat, retired)?;
        }
    }
    tx.commit()?;
    if matches!(q.op.as_str(), "delete" | "removeRoom" | "discardUploads")
        || q.replace
        || q.until.is_some()
    {
        // A failed compaction (e.g. out of space) cannot undo a committed deletion.
        let _ = compact_legacy(db);
    }
    Ok(Value::Null)
}
fn removed_here(db: &Connection, chat: &str) -> rusqlite::Result<bool> {
    db.prepare_cached("SELECT 1 FROM removed_here WHERE chat=?")?
        .exists([chat])
}
fn apply_tx(tx: &Connection, q: &Query) -> rusqlite::Result<()> {
    let chat = &q.chat;
    let room = &q.room;
    if q.op == "write"
        && !room.is_empty()
        && tx
            .prepare_cached("SELECT 1 FROM retired_rooms WHERE chat=? AND room=?")?
            .exists(params![chat, room])?
    {
        return Ok(());
    }
    if q.op != "delete" && removed_here(tx, chat)? {
        return Ok(());
    }
    if q.op == "delete" || q.op == "removeRoom" {
        let all = q.op == "delete";
        tx.execute("DELETE FROM words WHERE rowid IN (SELECT rowid FROM turns WHERE chat=? AND (? OR room=?))",params![chat,all,room])?;
        tx.execute(
            "DELETE FROM rooms WHERE chat=? AND (? OR room=?)",
            params![chat, all, room],
        )?;
        if all {
            tx.execute("INSERT OR IGNORE INTO removed_here VALUES(?)", [chat])?;
            tx.execute("DELETE FROM retired_rooms WHERE chat=?", [chat])?;
            tx.execute("DELETE FROM bookmarks WHERE chat=?", [chat])?;
            tx.execute("DELETE FROM mirror WHERE chat=?", [chat])?;
            tx.execute(
                "DELETE FROM grants WHERE source=? OR target=?",
                params![chat, chat],
            )?;
            tx.execute("DELETE FROM live_refs WHERE source=?1 OR target=?1", [chat])?;
            tx.execute(
                "DELETE FROM consultations WHERE source=?1 OR target=?1",
                [chat],
            )?;
            tx.execute("DELETE FROM links WHERE chat=?", [chat])?;
        }
        return Ok(());
    }
    tx.execute(
        "INSERT OR IGNORE INTO rooms(chat,room) VALUES(?,?)",
        params![chat, room],
    )?;
    let read_turn = |id: &str| {
        tx.prepare_cached("SELECT rowid,data FROM turns WHERE chat=? AND room=? AND turn=?")?
            .query_row(params![chat, room, id], |r| {
                Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?))
            })
            .optional()
    };
    let replacing = q.replace && q.until.is_none();
    let mut replay = std::collections::HashMap::new();
    if let Some(cut) = &q.until {
        let from: i64 = tx.query_row(
            "SELECT seq FROM turns WHERE chat=? AND room=? AND turn=?",
            params![chat, room, cut],
            |r| r.get(0),
        )?;
        remove_range(&tx, chat, room, from)?;
    } else if replacing {
        // A one-page replay replaces the visible range. Hold only matching
        // tool turns until they have gone through the same merge as a page.
        // A fork/import instead owns the exact source snapshot.
        if q.from.is_none() {
            for block in &q.turns {
                if block.items.iter().any(|e| {
                    matches!(
                        e["kind"].as_str(),
                        Some("commandExecution" | "mcpToolCall" | "dynamicToolCall")
                    )
                }) {
                    if let Some((_, prior)) = read_turn(&block.id)? {
                        replay.insert(&block.id, prior);
                    }
                }
            }
        }
        remove_range(&tx, chat, room, i64::MIN)?
    }
    let mut next: i64 = tx.query_row(
        if q.prepend {
            "SELECT coalesce(min(seq),1) FROM turns WHERE chat=? AND room=?"
        } else {
            "SELECT coalesce(max(seq),0)+1 FROM turns WHERE chat=? AND room=?"
        },
        params![chat, room],
        |r| r.get(0),
    )?;

    // A device may have missed more than one native page while disconnected.
    // Keep the saved prefix in place and fill this gap before its newer page.
    let known_head = q.head
        && !q.turns.is_empty()
        && tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM turns WHERE chat=? AND room=? AND turn=?)",
            params![chat, room, q.turns[0].id],
            |r| r.get::<_, bool>(0),
        )?;
    if q.prepend {
        if let Some(anchor) = &q.before_turn {
            let seq = tx
                .query_row(
                    "SELECT seq FROM turns WHERE chat=? AND room=? AND turn=?",
                    params![chat, room, anchor],
                    |r| r.get::<_, i64>(0),
                )
                .optional()?;
            if let Some(anchor) = seq.filter(|s| *s > next) {
                // Move only the suffix, descending to keep the sequence unique.
                let mut newer = tx.prepare_cached(
                    "SELECT rowid FROM turns WHERE chat=? AND room=? AND seq>=? ORDER BY seq DESC",
                )?;
                let ids = newer
                    .query_map(params![chat, room, anchor], |r| r.get::<_, i64>(0))?
                    .collect::<Result<Vec<_>, _>>()?;
                let mut shift = tx.prepare_cached("UPDATE turns SET seq=seq+? WHERE rowid=?")?;
                for row in ids {
                    shift.execute(params![q.turns.len() as i64, row])?;
                }
                next = anchor
            } else {
                next -= q.turns.len() as i64;
            }
        } else {
            next -= q.turns.len() as i64;
        }
    }
    for block in &q.turns {
        let old = if replacing {
            None
        } else {
            read_turn(&block.id)?
        };
        // A native page need not include a command's output, typed references
        // or saved upload keys. Restore them only on the original item.
        let mut restored;
        let mut items = &block.items;
        let prior = replay.remove(&block.id);
        let data = prior
            .as_ref()
            .or_else(|| old.as_ref().filter(|_| q.prepend || q.head).map(|(_, v)| v));
        if let Some(data) = data {
            if [
                "\"attachments\":",
                "\"refs\":",
                "\"quote\":",
                "\"origin\":",
                "\"toolInput\":",
                "\"stdin\":",
                "\"output\":",
                "\"turnDiff\"",
                "\"modelRerouted\"",
            ]
            .iter()
            .any(|k| data.contains(k))
            {
                let prior: Vec<Value> =
                    serde_json::from_str(data).map_err(|_| rusqlite::Error::InvalidQuery)?;
                restored = block.items.clone();
                for msg in &mut restored {
                    if !msg["id"].is_string() {
                        continue;
                    }
                    let Some(saved) = prior
                        .iter()
                        .find(|e| e["kind"] == msg["kind"] && e["id"] == msg["id"])
                    else {
                        continue;
                    };
                    if msg["kind"] != "userMessage" {
                        // Terminal interactions arrive as live events. Native pages
                        // can omit them even for an otherwise identical tool.
                        if msg["text"] == saved["text"]
                            && ["runtime", "toolInput"].iter().all(|&key| {
                                msg[key].is_null() || saved[key].is_null() || msg[key] == saved[key]
                            })
                        {
                            if saved["status"] == msg["status"]
                                && matches!(
                                    msg["status"].as_str(),
                                    Some("completed" | "failed" | "interrupted")
                                )
                                && saved["truncated"] != true
                                && matches!(
                                    msg["kind"].as_str(),
                                    Some("commandExecution" | "mcpToolCall" | "dynamicToolCall")
                                )
                            {
                                if let Some(output) = saved["output"].as_str() {
                                    if msg["output"].as_str().is_none_or(|s| {
                                        s.len() < output.len()
                                            && s.contains("truncated for persistence ...")
                                    }) {
                                        msg["output"] = saved["output"].clone();
                                        msg["truncated"] = Value::Bool(false);
                                    }
                                }
                            }
                            for field in ["toolInput", "stdin"] {
                                if msg[field].is_null() && saved[field].is_string() {
                                    msg[field] = saved[field].clone()
                                }
                            }
                        }
                        continue;
                    }
                    if saved["attachments"]
                        .as_array()
                        .is_some_and(|v| !v.is_empty())
                        || saved["refs"].as_array().is_some_and(|v| !v.is_empty())
                        || saved["quote"].is_string()
                        || saved["origin"].is_object()
                    {
                        for field in [
                            "text",
                            "refs",
                            "images",
                            "attachments",
                            "quote",
                            "source",
                            "origin",
                        ] {
                            if let Some(value) = saved.get(field) {
                                msg[field] = value.clone();
                            }
                        }
                    }
                }
                // Background history pages have no renderer to merge transient
                // notifications. Preserve only facts belonging to this exact turn.
                if prior
                    .iter()
                    .any(|e| e["kind"] == "turnDiff" || e["kind"] == "modelRerouted")
                    && restored
                        .iter()
                        .any(|e| e["kind"] == "turnEnd" && e["status"] == "completed")
                {
                    let same = prior
                        .iter()
                        .filter(|e| {
                            e["kind"] == "userMessage"
                                || (e["kind"] == "agentMessage" && e["phase"] != "commentary")
                        })
                        .all(|e| {
                            restored.iter().any(|r| {
                                r["id"] == e["id"]
                                    && r["kind"] == e["kind"]
                                    && r["text"] == e["text"]
                            })
                        });
                    if same {
                        for entry in prior
                            .iter()
                            .filter(|e| e["kind"] == "turnDiff" || e["kind"] == "modelRerouted")
                        {
                            if !restored.iter().any(|r| r["id"] == entry["id"]) {
                                restored.push(entry.clone());
                            }
                        }
                    }
                }
                items = &restored;
            }
        }
        let encoded = serde_json::to_string(items).unwrap();
        let digest = replica::digest(encoded.as_bytes());
        let row = if let Some((id, prev)) = old {
            if prev == encoded {
                continue;
            }
            tx.execute(
                "UPDATE turns SET data=?,digest=? WHERE rowid=?",
                params![encoded, digest, id],
            )?;
            tx.execute("DELETE FROM words WHERE rowid=?", [id])?;
            tx.prepare_cached("DELETE FROM file_refs WHERE chat=? AND room=? AND turn=?")?
                .execute(params![chat, room, block.id])?;
            id
        } else {
            tx.prepare_cached(
                "INSERT INTO turns(chat,room,seq,turn,data,digest) VALUES(?,?,?,?,?,?)",
            )?
            .execute(params![chat, room, next, block.id, encoded, digest])?;
            next += 1;
            tx.last_insert_rowid()
        };
        for name in file_keys(items) {
            tx.prepare_cached(
                "INSERT OR IGNORE INTO file_refs(chat,room,turn,name) VALUES(?,?,?,?)",
            )?
            .execute(params![chat, room, block.id, name])?;
        }
        let body = items
            .iter()
            .filter_map(msgtext)
            .collect::<Vec<_>>()
            .join("\n")
            .to_lowercase();
        // A standalone progress notification has no question or answer.
        // Keep commentary searchable when it belongs to a public exchange.
        if !body.is_empty()
            && items
                .iter()
                .any(|e| e["phase"] != "commentary" && msgtext(e).is_some())
        {
            tx.prepare_cached("INSERT INTO words(rowid,body) VALUES(?,?)")?
                .execute(params![row, body])?;
        }
    }
    if let Some(source) = &q.from {
        tx.execute(
            "INSERT OR IGNORE INTO links(chat,name,hash)
             SELECT ?1,name,hash FROM links WHERE chat=?2
             AND EXISTS (SELECT 1 FROM file_refs f WHERE f.chat=?1 AND f.room=?3 AND f.name=links.name)",
            params![chat, source, room],
        )?;
    }
    let meta = q.meta.as_ref().map(Value::to_string);
    let complete = q.complete.or((q.head && !known_head).then_some(false));
    tx.execute(
        "UPDATE rooms SET complete=coalesce(?,complete),
         meta=json_patch(coalesce(meta,'{}'),coalesce(?,'{}')),
         revision=revision+1 WHERE chat=? AND room=?",
        params![complete, meta, chat, room],
    )?;
    Ok(())
}
fn page(db: &Connection, q: &Query) -> rusqlite::Result<Value> {
    let limit = q.limit.unwrap_or(30).clamp(1, 200);
    let mut stmt=db.prepare_cached("SELECT seq,turn,data FROM turns WHERE chat=? AND room=? AND seq<? ORDER BY seq DESC LIMIT ?")?;
    // A native reader and the disk journal can use different page sizes.
    // Anchor at the first *visible* stable turn, not the last disk cursor.
    let end = if let Some(anchor) = &q.before_turn {
        db.query_row(
            "SELECT seq FROM turns WHERE chat=? AND room=? AND turn=?",
            params![q.chat, q.room, anchor],
            |r| r.get::<_, i64>(0),
        )
        .optional()?
        .unwrap_or(i64::MIN)
    } else {
        q.before.unwrap_or(i64::MAX)
    };
    let mut rows = stmt.query(params![q.chat, q.room, end, limit + 1])?;
    let mut turns = vec![];
    let mut cursor = None;
    while turns.len() < limit {
        let Some(row) = rows.next()? else { break };
        cursor = Some(row.get::<_, i64>(0)?);
        let data = row.get::<_, String>(2)?;
        turns.push(Turn {
            id: row.get(1)?,
            items: serde_json::from_str(&data).map_err(|_| rusqlite::Error::InvalidQuery)?,
        });
    }
    if turns.len() < limit || rows.next()?.is_none() {
        cursor = None
    }
    turns.reverse();
    let state = db
        .query_row(
            "SELECT complete,meta,revision FROM rooms WHERE chat=? AND room=?",
            params![q.chat, q.room],
            |r| {
                Ok((
                    r.get::<_, bool>(0)?,
                    r.get::<_, Option<String>>(1)?,
                    r.get::<_, i64>(2)?,
                ))
            },
        )
        .optional()?
        .unwrap_or_default();
    let meta = state.1.and_then(|s| serde_json::from_str::<Value>(&s).ok());
    Ok(json!({"turns":turns,"before":cursor,"complete":state.0,"meta":meta,"revision":state.2}))
}
fn search(db: &Connection, q: &Query) -> rusqlite::Result<Value> {
    let mut out = json!({});
    let query = q.query.trim().to_lowercase();
    if query.is_empty() || q.chats.is_empty() {
        return Ok(out);
    }
    // Empty rows for complete histories distinguish an index miss from an
    // unindexed chat. Avoid opening all of their preview files on each keypress.
    let list = serde_json::to_string(&q.chats).unwrap();
    if q.include_complete {
        let mut complete=db.prepare_cached("SELECT chat FROM rooms WHERE room='' AND complete AND chat IN (SELECT value FROM json_each(?))")?;
        for id in complete.query_map([&list], |r| r.get::<_, String>(0))? {
            out[id?] = json!([]);
        }
    }
    let indexed = query.chars().count() >= 3 && !query.contains('\0');
    let filter = if indexed {
        "words MATCH ?1"
    } else {
        "instr(words.body,?1)>0"
    };
    let term = if indexed {
        format!("\"{}\"", query.replace('"', "\"\""))
    } else {
        query.clone()
    };
    let sql = format!(
        "SELECT t.chat,t.data,t.room FROM words JOIN turns t ON t.rowid=words.rowid
         WHERE {filter} AND t.room NOT LIKE 'worker:%' AND t.room NOT LIKE 'draft:%' AND t.chat IN (SELECT value FROM json_each(?2))
         ORDER BY t.chat,t.room DESC,t.seq DESC"
    );
    let mut stmt = db.prepare_cached(&sql)?;
    let mut rows = stmt.query(params![term, list])?;
    while let Some(row) = rows.next()? {
        let chat: String = row.get(0)?;
        let hits = out
            .as_object_mut()
            .unwrap()
            .entry(&chat)
            .or_insert(json!([]))
            .as_array_mut()
            .unwrap();
        let items: Vec<Value> = serde_json::from_str(&row.get::<_, String>(1)?).unwrap_or_default();
        for msg in items.iter().rev() {
            let Some(text) = msgtext(msg) else { continue };
            let lower = text.to_lowercase();
            let Some(i) = lower.find(&query) else {
                continue;
            };
            let start = lower[..i].chars().count().saturating_sub(13);
            let count = lower[..i + query.len()].chars().count() - start + 38;
            let mut chars = text.chars().skip(start);
            let snippet: String = chars.by_ref().take(count).collect();
            let room: String = row.get(2)?;
            hits.push(json!({"id":msg["id"],"room":room,"turn":msg["turnId"],"count":lower.matches(&query).count(),"user":msg["kind"]=="userMessage","snippet":snippet,"before":start>0,"after":chars.next().is_some()}));
        }
    }
    for list in out.as_object_mut().unwrap().values_mut() {
        list.as_array_mut().unwrap().reverse()
    }
    Ok(out)
}

fn asset(db: &mut Connection, chat: &str, name: &str, data: &[u8]) -> rusqlite::Result<()> {
    if removed_here(db, chat)? {
        return Ok(());
    }
    let digest = Sha256::digest(data).to_vec();
    let tx = db.transaction()?;
    tx.execute(
        "INSERT OR IGNORE INTO library_files(hash,bytes) VALUES(?,?)",
        params![digest, data],
    )?;
    tx.execute(
        "DELETE FROM links WHERE chat=? AND name=? AND hash<>?",
        params![chat, name, digest],
    )?;
    tx.execute(
        "INSERT OR IGNORE INTO links(chat,name,hash) VALUES(?,?,?)",
        params![chat, name, digest],
    )?;
    tx.commit()
}
fn load_asset(db: &Connection, chat: &str, name: &str) -> rusqlite::Result<Option<Vec<u8>>> {
    db.query_row(
        "SELECT bytes FROM library_files JOIN links USING(hash) WHERE chat=? AND name=?",
        params![chat, name],
        |r| r.get(0),
    )
    .optional()
}

mod dialogue;
use dialogue::{dialogue, grant};
pub(crate) fn is_chat_tool(tool: &str) -> bool {
    matches!(tool, "chat" | "chat_read" | "chat_search")
}
pub(crate) fn read_reference(
    app: &tauri::AppHandle,
    call: &crate::bridge::Call,
    peer: &str,
) -> Result<String, String> {
    if !is_chat_tool(&call.tool) {
        return Err("不支持此操作".into());
    }
    use tauri::{Emitter, Manager};
    let d = app.state::<Desktop>();
    let id = uuid::Uuid::new_v4();
    let action = if call.args["send"].is_string() {
        "chat_send"
    } else if call.args["wait"] == true {
        "chat_wait"
    } else {
        "chat"
    };
    // Correlate the action, never broadcast search terms, output or target IDs.
    let notify = |state: &str, outcome: Option<&str>| {
        let _ = app.emit_to(
            "main",
            "panetide-tool",
            json!({
                "id":id,"chatId":call.chat_id,"tool":action,"state":state,"outcome":outcome
            }),
        );
    };
    notify("running", None);
    let source = call.chat_id.to_string();
    let result = match action {
        "chat" => d
            .library
            .access(&d.data, |db| dialogue(db, &source, peer, &call.args)),
        "chat_wait" => d
            .library
            .wait_for_reply(&d.data, &source, peer, call.args.clone()),
        _ => d
            .library
            .access(&d.data, |db| {
                dialogue::consult(db, &source, peer, &call.args)
            })
            .and_then(|v| {
                if v["state"] == "pending" {
                    app.emit_to("main", "panetide-dialogue", &v["request"])
                        .map_err(reason)?;
                }
                Ok(v)
            }),
    };
    notify(
        if result
            .as_ref()
            .is_ok_and(|v| !v.is_null() && v["error"].is_null())
        {
            "finished"
        } else {
            "failed"
        },
        result.as_ref().ok().and_then(|v| {
            if v["timeout"] == true {
                Some("timeout")
            } else {
                v["state"].as_str()
            }
        }),
    );
    let value = result?;
    if value.is_null() {
        return Err("请先在当前对话中使用 @ 引用这条对话".into());
    }
    if let Some(error) = value["error"].as_str() {
        return Err(error.into());
    }
    Ok(value.to_string())
}
#[tauri::command]
pub async fn library_query(
    app: tauri::AppHandle,
    state: tauri::State<'_, Desktop>,
    query: Query,
) -> Result<Value, String> {
    let root = state.data.clone();
    let lib = state.library.clone();
    blocking(move || {
        if query.op == "export" {
            use tauri_plugin_dialog::DialogExt;
            let name = query
                .name
                .rsplit(['/', '\\'])
                .next()
                .filter(|s| {
                    !s.is_empty() && !s.starts_with('.') && s.len() < 240 && !s.contains(':')
                })
                .unwrap_or("附件");
            if let Some(file) = app.dialog().file().set_file_name(name).blocking_save_file() {
                let path = file.into_path().map_err(reason)?;
                let bytes = lib
                    .access(&root, |db| load_asset(db, &query.chat, &query.room))?
                    .ok_or("本机尚未保存此附件")?;
                fs::write(path, bytes).map_err(reason)?;
            }
            return Ok(Value::Null);
        }
        if query.op == "move" {
            return lib
                .relocate(&root, Path::new(&query.name))
                .map(|dir| json!(dir));
        }
        let result = lib.access(&root, |db| match query.op.as_str() {
            "page" => page(db, &query),
            "reference" => grant(db, &query),
            "finishReference" | "claimMessage" | "reportMessage" | "cancelWait" => {
                dialogue::update(db, &query)
            }
            "search" => search(db, &query),
            "write" | "delete" | "removeRoom" | "discardUploads" => apply(db, &query),
            "rooms" => {
                let mut stmt =
                    db.prepare_cached("SELECT room,meta,complete FROM rooms WHERE chat=?")?;
                let mut rows = stmt.query([&query.chat])?;
                let mut out = Vec::new();
                while let Some(row) = rows.next()? {
                    let meta = row
                        .get::<_, Option<String>>(1)?
                        .and_then(|s| serde_json::from_str::<Value>(&s).ok());
                    out.push(json!({
                        "id": row.get::<_,String>(0)?,
                        "meta": meta,
                        "complete": row.get::<_,bool>(2)?
                    }));
                }
                Ok(Value::Array(out))
            }
            _ => Err(rusqlite::Error::InvalidQuery),
        });
        if result.is_ok()
            && (matches!(query.op.as_str(), "reportMessage" | "cancelWait" | "delete")
                || query.status == "closed")
        {
            lib.changed.notify_all();
        }
        result
    })
    .await
}

#[tauri::command]
pub async fn library_file(
    state: tauri::State<'_, Desktop>,
    request: Request<'_>,
) -> Result<Response, String> {
    let root = state.data.clone();
    let lib = state.library.clone();
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("无效附件".into());
    };
    let n = bytes
        .iter()
        .take(8192)
        .position(|b| *b == 0)
        .ok_or("无效附件标识")?;
    let (chat, key, save): (String, String, bool) =
        serde_json::from_slice(&bytes[..n]).map_err(|_| "无效附件标识")?;
    let data = bytes[n + 1..].to_vec();
    blocking(move || {
        lib.access(&root, |db| {
            if save {
                asset(db, &chat, &key, &data)?;
                Ok(Response::new(vec![]))
            } else {
                Ok(Response::new(
                    load_asset(db, &chat, &key)?.ok_or(rusqlite::Error::QueryReturnedNoRows)?,
                ))
            }
        })
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    pub(super) fn root() -> PathBuf {
        let path = std::env::temp_dir().join(format!("pt-library-{}", uuid::Uuid::new_v4()));
        fs::create_dir(&path).unwrap();
        path
    }
    fn query(value: Value) -> Query {
        serde_json::from_value(value).unwrap()
    }
    #[test]
    fn history_size_counts_only_sqlite_files() {
        let root = root();
        let dir = root.join("conversations");
        fs::create_dir(&dir).unwrap();
        let lib = Library::default();
        for name in [
            FILE,
            "history.sqlite-wal",
            "history.sqlite-shm",
            "history.sqlite-journal",
            "other",
        ] {
            fs::write(dir.join(name), b"123").unwrap();
        }
        assert_eq!(lib.info(&root).unwrap().1, 12);
        fs::remove_file(dir.join("history.sqlite-journal")).unwrap();
        assert_eq!(lib.info(&root).unwrap().1, 9);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn releases_disk_pages_on_new_and_existing_databases() {
        for legacy in [false, true] {
            let root = root();
            let dir = root.join("conversations");
            if legacy {
                fs::create_dir(&dir).unwrap();
                let db = Connection::open(dir.join(FILE)).unwrap();
                db.execute_batch("PRAGMA auto_vacuum=NONE;").unwrap();
                db.execute_batch(SCHEMA).unwrap();
            }
            let mut db = connect(dir.clone()).unwrap().db;
            let size = || fs::metadata(dir.join(FILE)).unwrap().len();
            asset(&mut db, "keep", "pic:keep", b"safe").unwrap();
            let turn = json!({"id":"t","items":[{"id":"q","kind":"userMessage","text":"still searchable","images":[{"id":"keep"}]}]});
            apply(
                &mut db,
                &query(json!({"op":"write","chat":"keep","turns":[turn]})),
            )
            .unwrap();
            for removed in ["remove", "another"] {
                asset(&mut db, removed, "upload:big", &vec![3; 2 * 1024 * 1024]).unwrap();
                let before = size();
                apply(&mut db, &query(json!({"op":"delete","chat":removed}))).unwrap();
                assert!(before - size() > 1024 * 1024);
                // A delayed mount teardown cannot bring back the removed turn or its image.
                apply(
                    &mut db,
                    &query(json!({"op":"write","chat":removed,"turns":[turn]})),
                )
                .unwrap();
                asset(&mut db, removed, "pic:late", b"late").unwrap();
                assert!(load_asset(&db, removed, "pic:late").unwrap().is_none());
                assert!(page(&db, &query(json!({"chat":removed}))).unwrap()["turns"]
                    .as_array()
                    .unwrap()
                    .is_empty());
                assert_eq!(
                    load_asset(&db, "keep", "pic:keep").unwrap().unwrap(),
                    b"safe"
                );
                assert_eq!(db.query_row("SELECT count(*) FROM words JOIN turns ON turns.rowid=words.rowid WHERE words MATCH 'searchable'",[],|r|r.get::<_,i32>(0)).unwrap(),1);
                assert_eq!(
                    db.query_row("PRAGMA integrity_check", [], |r| r.get::<_, String>(0))
                        .unwrap(),
                    "ok"
                );
            }
            drop(db);
            fs::remove_dir_all(root).unwrap();
        }
    }
    #[test]
    fn native_replay_keeps_the_full_command_only_for_the_matching_turn() {
        let root = root();
        let mut db = connect(root.clone()).unwrap().db;
        let result = "first\n".to_owned() + &"长输出\n".repeat(13000) + "last";
        let mut event = json!({"id":"a","kind":"commandExecution","status":"completed","text":"cat log","output":result,"stdin":"next\n"});
        let write = |db: &mut Connection, item: &Value, head: bool| {
            apply(db,&query(json!({"op":"write","chat":"a","head":head,"turns":[{"id":"t","items":[item]}]}))).unwrap();
        };
        let read = |db: &Connection| {
            page(db, &query(json!({"chat":"a"}))).unwrap()["turns"][0]["items"][0].clone()
        };
        write(&mut db, &event, false);
        event.as_object_mut().unwrap().remove("stdin");
        event["output"] = Value::Null;
        write(&mut db, &event, true);
        assert_eq!(read(&db)["output"], result);
        assert_eq!(read(&db)["stdin"], "next\n");
        event["output"] = json!("first\n... command output truncated for persistence ...\nlast");
        write(&mut db, &event, true);
        assert_eq!(read(&db)["output"], result);
        let replace = |db: &mut Connection, item: &Value| {
            apply(db,&query(json!({"op":"write","chat":"a","replace":true,"turns":[{"id":"t","items":[item]}]}))).unwrap()
        };
        replace(&mut db, &event);
        assert_eq!(read(&db)["output"], result);
        assert_eq!(read(&db)["stdin"], "next\n");
        event["text"] = json!("cat another.log");
        write(&mut db, &event, true);
        assert_ne!(read(&db)["output"], result);
        assert!(read(&db)["stdin"].is_null());
        let mut mcp = json!({"kind":"mcpToolCall","status":"completed","id":"d","text":"server · read", "toolInput":"path-a", "output":"from A"});
        write(&mut db, &mcp, false);
        mcp["toolInput"] = json!("path-b");
        mcp["output"] = Value::Null;
        replace(&mut db, &mcp);
        assert!(read(&db)["output"].is_null());
        drop(db);
        fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn revisions_pagination_unicode_search_and_branch() {
        let root = root();
        let lib = Library::default();
        let run = |value: Value| {
            let q = query(value);
            lib.access(&root, |db| match q.op.as_str() {
                "page" => page(db, &q),
                "search" => search(db, &q),
                _ => apply(db, &q),
            })
            .unwrap()
        };
        let turn = |id: &str, text: &str| json!({"id":id,"items":[{"kind":"userMessage","id":id,"text":text},{"kind":"commandExecution","text":"not-indexed"}]});
        run(json!({"chat":"a","turns":[turn("2","查找服务器 QoderCN"),turn("3","结束")]}));
        run(json!({"chat":"a","turns":[turn("1","开始")],"prepend":true,"complete":true}));
        run(json!({"chat":"a","turns":[turn("3","结束。")]}));
        run(json!({"chat":"a","room":"side","turns":[turn("1","侧聊专属 侧聊专属")]}));
        run(json!({"chat":"a","room":"worker:private","turns":[turn("1","侧聊专属")]}));
        let result = run(json!({"op":"search","chats":["a"],"query":"侧聊专属"}));
        assert_eq!(result["a"].as_array().unwrap().len(), 1);
        assert_eq!(result["a"][0]["room"], "side");
        assert_eq!(result["a"][0]["count"], 2);
        let r = run(json!({"chat":"a","op":"page","limit":2}));
        assert_eq!(r["turns"][0]["id"], "2");
        assert_eq!(r["complete"], true);
        assert!(r["before"].is_number());
        assert_eq!(
            run(json!({"chat":"a","op":"page","limit":3}))["before"],
            Value::Null
        );
        assert_eq!(
            run(json!({"chat":"a","op":"page","before":r["before"]}))["turns"][0]["id"],
            "1"
        );
        assert_eq!(
            run(json!({"op":"search","query":"not-indexed","chats":["a"],"includeComplete":true})),
            json!({"a":[]})
        );
        for word in ["QODER", "服务", "服务器"] {
            assert_eq!(
                run(json!({"op":"search","query":word,"chats":["a"]}))["a"][0]["id"],
                "2"
            );
        }
        assert_eq!(
            run(json!({"op":"search","query":"not-indexed","chats":["a"]})),
            json!({})
        );
        run(json!({"chat":"a","until":"2","turns":[turn("4","新问题")]}));
        assert_eq!(
            run(json!({"op":"search","query":"服务器","chats":["a"]})),
            json!({})
        );
        assert_eq!(
            run(json!({"op":"page","chat":"a"}))["turns"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
        lib.access(&root, |db| asset(db, "a", "file", b"abc"))
            .unwrap();
        let mut first = turn("1", "开始");
        first["items"][0]["attachments"] = json!([{"key":"file"}]);
        run(json!({"chat":"b","from":"a","turns":[first]}));
        run(json!({"chat":"a","op":"delete"}));
        assert_eq!(
            lib.access(&root, |db| load_asset(db, "b", "file"))
                .unwrap()
                .unwrap(),
            b"abc"
        );
        drop(lib);
        fs::remove_dir_all(root).unwrap()
    }
    #[test]
    fn branches_only_keep_selected_files_while_side_deletion_and_rollback_collect_orphans() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(SCHEMA).unwrap();
        let first = json!({"id":"1","items":[{"id":"u","kind":"userMessage","text":"第一条","attachments":[{"key":"upload:1"}],"images":[{"id":"upload:1"}]}]});
        let later = json!({"id":"2","items":[{"kind":"agentMessage","images":[{"id":"late"}]}]});
        let side = json!({"id":"1","items":[{"kind":"agentMessage","images":[{"id":"side"},{"id":"late"}]}]});
        for key in ["upload:1", "pic:late", "pic:side", "upload:pending"] {
            asset(&mut db, "a", key, key.as_bytes()).unwrap();
        }
        let write = |db: &mut Connection, q| apply(db, &query(q)).unwrap();
        write(&mut db, json!({"chat":"a","turns":[first,later]}));
        write(
            &mut db,
            json!({"chat":"a","prepend":true,"beforeTurn":"2","turns":[{"id":"1","items":[{"id":"u","kind":"userMessage","text":"/remote/upload/path"}]}]}),
        );
        let earlier = page(&db, &query(json!({"chat":"a","beforeTurn":"2"}))).unwrap();
        assert_eq!(earlier["turns"][0], first);
        assert_eq!(earlier["turns"].as_array().unwrap().len(), 1);
        assert_eq!(
            page(&db, &query(json!({"chat":"a","beforeTurn":"missing"}))).unwrap()["turns"],
            json!([])
        );
        write(&mut db, json!({"chat":"a","room":"side","turns":[side]}));
        write(&mut db, json!({"chat":"b","from":"a","turns":[first]}));
        let count = |db: &Connection| {
            db.query_row("SELECT count(*) FROM library_files", [], |r| {
                r.get::<_, i64>(0)
            })
            .unwrap()
        };
        assert_eq!(count(&db), 4);
        for key in ["pic:late", "pic:side", "upload:pending"] {
            assert!(load_asset(&db, "b", key).unwrap().is_none());
        }
        write(&mut db, json!({"chat":"a","op":"removeRoom","room":"side"}));
        assert_eq!(count(&db), 3);
        assert!(load_asset(&db, "a", "pic:side").unwrap().is_none());
        assert_eq!(
            load_asset(&db, "a", "pic:late").unwrap().unwrap(),
            b"pic:late"
        );
        write(&mut db, json!({"chat":"a","until":"2"}));
        assert_eq!(count(&db), 2);
        write(
            &mut db,
            json!({"op":"discardUploads","chat":"a","files":["upload:pending","upload:1"]}),
        );
        assert_eq!(count(&db), 1);
        write(&mut db, json!({"chat":"a","op":"delete"}));
        assert_eq!(
            load_asset(&db, "b", "upload:1").unwrap().unwrap(),
            b"upload:1"
        );
        write(&mut db, json!({"chat":"b","replace":true,"turns":[]}));
        assert_eq!(count(&db), 0);
        asset(&mut db, "b", "empty", &[]).unwrap();
        assert_eq!(load_asset(&db, "b", "empty").unwrap(), Some(vec![]));
    }
    #[test]
    fn pt_chat_is_scoped_to_pair_and_filters_non_dialogue() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(SCHEMA).unwrap();
        let turns=(0..4).map(|n|json!({"id":n.to_string(),"items":[{"kind":"userMessage","text":format!("第{n}个问题")},{"kind":"commandExecution","text":"Private"},{"kind":"agentMessage","phase":"commentary","text":"Private"},{"kind":"agentMessage","text":"可以"}]})).collect::<Vec<_>>();
        apply(&mut db, &query(json!({"chat":"target","turns":turns}))).unwrap();
        let args = json!({"id":"target","last":2});
        assert_eq!(dialogue(&db, "x", "", &args).unwrap(), Value::Null);
        grant(
            &mut db,
            &query(json!({"chat":"x","chats":["target"],"peer":"paired"})),
        )
        .unwrap();
        assert_eq!(dialogue(&db, "y", "paired", &args).unwrap(), Value::Null);
        assert_eq!(dialogue(&db, "x", "", &args).unwrap(), Value::Null);
        let recent = dialogue(&db, "x", "paired", &args).unwrap();
        assert_eq!(recent["messages"].as_array().unwrap().len(), 4);
        assert!(!recent.to_string().contains("Private"));
        assert_eq!(recent["messages"][0]["text"], "第2个问题");
        let older = dialogue(
            &db,
            "x",
            "paired",
            &json!({"id":"target","before":recent["before"],"query":"问题"}),
        )
        .unwrap();
        assert_eq!(older["messages"].as_array().unwrap().len(), 4);
        apply(&mut db, &query(json!({"op":"delete","chat":"x"}))).unwrap();
        assert_eq!(dialogue(&db, "x", "paired", &args).unwrap(), Value::Null)
    }
    #[test]
    fn missed_more_than_one_page_and_older_cursor() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(SCHEMA).unwrap();
        let turns = |ids: &[i32]| {
            ids.iter()
                .map(|v| json!({"id":v.to_string(),"items":[]}))
                .collect::<Vec<_>>()
        };
        apply(
            &mut db,
            &query(
                json!({"chat":"c","turns":turns(&[1,2]),"complete":true,"meta":{"name":"保留"}}),
            ),
        )
        .unwrap();
        apply(
            &mut db,
            &query(json!({"chat":"c","turns":turns(&[5,6]),"head":true,"meta":{"goal":"目标"}})),
        )
        .unwrap();
        let p = query(json!({"chat":"c"}));
        let row = page(&db, &p).unwrap();
        assert_eq!(row["complete"], false);
        assert_eq!(row["meta"]["name"], "保留");
        apply(
            &mut db,
            &query(json!({"chat":"c","turns":turns(&[3,4]),"prepend":true,"beforeTurn":"5"})),
        )
        .unwrap();
        apply(&mut db,&query(json!({"chat":"c","turns":turns(&[1,2]),"prepend":true,"beforeTurn":"3","complete":true}))).unwrap();
        assert_eq!(
            page(&db, &p).unwrap()["turns"],
            json!(turns(&[1, 2, 3, 4, 5, 6]))
        );
    }
    #[test]
    fn move_preserves_content_and_never_merges_or_recreates_missing_directory() {
        let root = root();
        let target = self::root();
        let lib = Library::default();
        lib.access(&root, |db| asset(db, "a", "f", b"hello"))
            .unwrap();
        fs::create_dir(target.join("conversations")).unwrap();
        assert!(lib.relocate(&root, &target).is_err());
        fs::remove_dir(target.join("conversations")).unwrap();
        let dir = lib.relocate(&root, &target).unwrap();
        drop(lib);
        let lib = Library::default();
        assert_eq!(
            lib.access(&root, |db| load_asset(db, "a", "f"))
                .unwrap()
                .unwrap(),
            b"hello"
        );
        assert!(!root.join("conversations").exists());
        drop(lib);
        fs::remove_dir_all(&dir).unwrap();
        assert!(pointer(&root).is_err());
        fs::remove_dir_all(root).unwrap();
        fs::remove_dir_all(target).unwrap()
    }
}
