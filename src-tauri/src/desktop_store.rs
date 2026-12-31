// Only PaneTide's own preferences, offline navigation and pending editor state.
// The identifier is a SQLite key. It is never interpreted as a file path.
use crate::{blocking, Desktop};
use rusqlite::{params, Connection, OptionalExtension};
use std::{
    path::Path,
    sync::{Arc, Mutex},
};
use tauri::ipc::{InvokeBody, Request, Response};

#[derive(Clone, Default)]
pub struct Store(Arc<Mutex<Option<Connection>>>);
impl Store {
    pub fn preview_bytes(&self, root: &Path, clean: bool) -> Result<u64, String> {
        self.access(root, |db| {
            if clean {
                db.execute("DELETE FROM desktop WHERE key GLOB 'r:draft.*'", [])?;
                return Ok(0);
            }
            db.query_row(
                "SELECT coalesce(sum(length(value)),0) FROM desktop WHERE key GLOB 'r:draft.*'",
                [],
                |row| row.get(0),
            )
        })
    }
    fn access<T>(
        &self,
        root: &Path,
        f: impl FnOnce(&Connection) -> rusqlite::Result<T>,
    ) -> Result<T, String> {
        let mut lock = self.0.lock().map_err(|_| "本机数据不可用")?;
        if lock.is_none() {
            let path = root.join("index.db");
            if path.is_symlink() {
                return Err("数据路径不可用".into());
            }
            std::fs::create_dir_all(root).map_err(|e| e.to_string())?;
            let db = Connection::open(path).map_err(|e| e.to_string())?;
            db.execute_batch("PRAGMA busy_timeout=2500; PRAGMA auto_vacuum=FULL; PRAGMA secure_delete=FAST; CREATE TABLE IF NOT EXISTS desktop(key TEXT PRIMARY KEY,value BLOB NOT NULL) WITHOUT ROWID;").map_err(|e|e.to_string())?;
            *lock = Some(db)
        }
        f(lock.as_ref().unwrap()).map_err(|e| e.to_string())
    }
}
#[tauri::command]
pub async fn store_read(state: tauri::State<'_, Desktop>, key: String) -> Result<Response, String> {
    let dir = state.data.clone();
    let store = state.store.clone();
    blocking(move || {
        store.access(&dir, |db| {
            if key == "r:keys" {
                let mut stmt =
                    db.prepare("SELECT substr(key,3) FROM desktop WHERE key GLOB 'r:draft.*'")?;
                let names = stmt
                    .query_map([], |row| row.get::<_, String>(0))?
                    .collect::<rusqlite::Result<Vec<_>>>()?;
                return Ok(Response::new(serde_json::to_vec(&names).unwrap()));
            }
            if key.is_empty() {
                let mut items = std::collections::BTreeMap::new();
                let mut stmt =
                    db.prepare("SELECT substr(key,3),value FROM desktop WHERE key GLOB 'p:*'")?;
                let mut rows = stmt.query([])?;
                while let Some(row) = rows.next()? {
                    let name: String = row.get(0)?;
                    let value: Vec<u8> = row.get(1)?;
                    items.insert(name, String::from_utf8_lossy(&value).into_owned());
                }
                return Ok(Response::new(serde_json::to_vec(&items).unwrap()));
            }
            let value: Option<Vec<u8>> = db
                .query_row("SELECT value FROM desktop WHERE key=?", [key], |row| {
                    row.get(0)
                })
                .optional()?;
            Ok(Response::new(value.unwrap_or_default()))
        })
    })
    .await
}
#[tauri::command]
pub async fn store_write(
    state: tauri::State<'_, Desktop>,
    request: Request<'_>,
) -> Result<(), String> {
    let InvokeBody::Raw(buf) = request.body() else {
        return Err("数据格式无效".into());
    };
    let end = buf
        .iter()
        .position(|b| *b == 0)
        .filter(|n| *n <= 16384)
        .ok_or("无效记录")?;
    let key = std::str::from_utf8(&buf[..end])
        .map_err(|_| "无效记录")?
        .to_owned();
    if !["p:", "d:", "i:", "w:", "r:draft."]
        .iter()
        .any(|p| key.starts_with(p))
    {
        return Err("未知记录".into());
    }
    let bytes = buf[end + 1..].to_vec();
    let dir = state.data.clone();
    let store = state.store.clone();
    blocking(move || {
        store.access(&dir, |db| {
            if let Some(from) = key.strip_suffix(".outbox.move") {
                return move_outbox(db, from, &bytes);
            }
            if key.starts_with("d:draft.") && key.ends_with(".outbox") {
                return save_outbox(db, &key, &bytes);
            }
            if bytes.is_empty()
                && (key.starts_with("d:draft.") || key.starts_with("r:draft."))
                && key.ends_with('.')
            {
                db.execute(
                    "DELETE FROM desktop WHERE substr(key,1,length(?1))=?1",
                    [key],
                )?;
                return Ok(());
            }
            put(db, &key, &bytes)
        })
    })
    .await
}

fn put(db: &Connection, key: &str, bytes: &[u8]) -> rusqlite::Result<()> {
    if bytes.is_empty() {
        db.execute("DELETE FROM desktop WHERE key=?", [key])?;
    } else {
        db.execute("INSERT INTO desktop VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value",params![key,bytes])?;
    }
    Ok(())
}

fn move_outbox(db: &Connection, from: &str, bytes: &[u8]) -> rusqlite::Result<()> {
    let invalid = || rusqlite::Error::InvalidParameterName("草稿已关闭或已提交".into());
    let from = from
        .strip_prefix("d:draft.\"compose\".[\"new-")
        .and_then(|k| k.strip_suffix("\"]"))
        .ok_or_else(invalid)?;
    let uuid = uuid::Uuid::parse_str(from).map_err(|_| invalid())?;
    let src = format!("d:draft.\"compose\".[\"new-{uuid}\"].outbox");
    let dest = std::str::from_utf8(bytes).map_err(|_| invalid())?;
    if !dest.starts_with("d:draft.")
        || !dest.ends_with(&format!("{uuid}\"].outbox"))
        || dest.len() > 16320
        || dest.starts_with("d:draft.\"compose\".")
    {
        return Err(invalid());
    }
    let tx = db.unchecked_transaction()?;
    // Never overwrite an existing conversation, even on a repeated submit.
    if tx.execute("UPDATE desktop SET key=?2 WHERE key=?1", params![src, dest])? != 1 {
        return Err(invalid());
    }
    tx.execute(
        "UPDATE desktop SET key=?2||substr(key,length(?1)+1) WHERE key>=?1||'.' AND key<?1||'/'",
        params![src, dest],
    )?;
    tx.commit()
}

// One transaction for the structured editor, its queue and the changed binary
// parts. No attachment is copied for typing, moving a row or recording a receipt.
// The webview can only address UUIDs below this exact draft.
fn save_outbox(db: &Connection, key: &str, bytes: &[u8]) -> rusqlite::Result<()> {
    use rusqlite::Error::InvalidParameterName;
    let invalid = || InvalidParameterName("待发送数据不完整".into());
    let base = key
        .strip_suffix(".outbox")
        .filter(|s| s.ends_with(']'))
        .ok_or_else(invalid)?;
    let tx = db.unchecked_transaction()?;
    if bytes.is_empty() {
        tx.execute(
            "DELETE FROM desktop WHERE key=?1 OR (key>=?1||'.' AND key<?1||'/')",
            [base],
        )?;
    } else {
        // First entry is the JSON record. Remaining entries are new files
        // (a length including zero) or deleted files (null).
        let end = bytes.iter().position(|b| *b == b'\n').ok_or_else(invalid)?;
        let changes: Vec<(String, Option<usize>)> =
            serde_json::from_slice(&bytes[..end]).map_err(|_| invalid())?;
        if !matches!(changes.first(),Some((k,Some(n))) if k.is_empty() && *n>0) {
            return Err(invalid());
        }
        let mut data = &bytes[end + 1..];
        for (i, (id, len)) in changes.into_iter().enumerate() {
            let address = if i == 0 {
                key.to_owned()
            } else {
                let id = uuid::Uuid::parse_str(&id).map_err(|_| invalid())?;
                format!("{key}.{id}")
            };
            if let Some(len) = len {
                let (part, tail) = data.split_at_checked(len).ok_or_else(invalid)?;
                if i == 0 {
                    std::str::from_utf8(part).map_err(|_| invalid())?;
                }
                tx.prepare_cached("INSERT INTO desktop VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value")?.execute(params![address,part])?;
                data = tail;
            } else {
                put(&tx, &address, &[])?;
            }
        }
        if !data.is_empty() {
            return Err(invalid());
        }
        tx.prepare_cached(
            "DELETE FROM desktop WHERE key IN (?1,?1||'.files',?1||'.side',?1||'.side.files')",
        )?
        .execute([base])?;
    }
    tx.commit()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn first_submit_moves_only_its_files_once() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE desktop(key TEXT PRIMARY KEY,value BLOB NOT NULL) WITHOUT ROWID",
        )
        .unwrap();
        let chat = uuid::Uuid::new_v4();
        let page = format!("d:draft.\"compose\".[\"new-{chat}\"]");
        let queue = format!("{page}.outbox");
        let dest = format!(
            "d:draft.\"server\".[\"example\",22,\"home\",\"user\",\"server_{chat}\"].outbox"
        );
        let file = uuid::Uuid::new_v4();
        save_outbox(
            &db,
            &queue,
            format!("[[\"\",2],[\"{file}\",3]]\n[]png").as_bytes(),
        )
        .unwrap();
        let extra = format!("{queue}2");
        put(&db, &extra, b"extra").unwrap();
        let exists = |key: &str| {
            db.query_row("SELECT COUNT(*) FROM desktop WHERE key=?1", [key], |r| {
                r.get::<_, i32>(0)
            })
            .unwrap()
                == 1
        };
        assert!(move_outbox(&db, &page, b"p:layout").is_err());
        put(&db, &dest, b"existing").unwrap();
        assert!(move_outbox(&db, &page, dest.as_bytes()).is_err());
        assert!(exists(&queue));
        put(&db, &dest, b"").unwrap();
        move_outbox(&db, &page, dest.as_bytes()).unwrap();
        assert!(!exists(&queue) && exists(&dest) && exists(&extra));
        assert!(exists(&format!("{dest}.{file}")));
        assert!(!exists(&format!("{queue}.{file}")));
        assert!(move_outbox(&db, &page, dest.as_bytes()).is_err());
    }

    #[test]
    fn outbox_delta_is_atomic_and_scoped() {
        let db = Connection::open_in_memory().unwrap();
        db.execute_batch(
            "CREATE TABLE desktop(key TEXT PRIMARY KEY,value BLOB NOT NULL) WITHOUT ROWID",
        )
        .unwrap();
        let key = "d:draft.\"fixture\".[]";
        let queue = format!("{key}.outbox");
        let file = uuid::Uuid::new_v4();
        let other = format!("{key}2.outbox");
        put(&db, &other, b"unrelated").unwrap();
        put(&db, key, b"old").unwrap();
        let change = |len: &str, data: &str| format!("[[\"\",2],[\"{file}\",{len}]]\n{data}");
        save_outbox(&db, &queue, change("3", "[]png").as_bytes()).unwrap();
        let read = |k: &str| {
            db.query_row("SELECT value FROM desktop WHERE key=?", [k], |r| {
                r.get::<_, Vec<u8>>(0)
            })
            .optional()
            .unwrap()
        };
        let blob = format!("{queue}.{file}");
        assert_eq!(read(&blob).unwrap(), b"png");
        assert!(read(key).is_none());
        let writes = db.total_changes();
        save_outbox(&db, &queue, b"[[\"\",2]]\n{}").unwrap();
        assert_eq!(db.total_changes(), writes + 1);
        assert!(save_outbox(&db, &queue, change("200", "[]bad").as_bytes()).is_err());
        assert_eq!(read(&queue).unwrap(), b"{}");
        assert_eq!(read(&blob).unwrap(), b"png");
        save_outbox(&db, &queue, change("null", "[]").as_bytes()).unwrap();
        assert!(read(&blob).is_none());
        save_outbox(&db, &queue, change("3", "[]png").as_bytes()).unwrap();
        save_outbox(&db, &queue, &[]).unwrap();
        assert!(read(&queue).is_none() && read(&blob).is_none());
        assert_eq!(read(&other).unwrap(), b"unrelated");
    }
}
