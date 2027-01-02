//! Authenticated, device-local retention. The SQL index contains only an
//! opaque plugin scope, insertion order and expiry times. No full-text index
//! or decrypted command log is written to disk.
use super::{now, ResultItem, Summary};
use crate::{
    blocking,
    bridge::{catalog::Plugin, Bridge},
};
use chacha20poly1305::{
    aead::{Aead, AeadCore, KeyInit, OsRng, Payload},
    XChaCha20Poly1305, XNonce,
};
use rusqlite::{params, Connection, OpenFlags};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

use uuid::Uuid;

const PERIOD: u64 = 72 * 60 * 60 * 1000;
const FILE: &str = "activity-v2.sqlite3";
const FAIL: &str = "本机操作记录暂不可用";
const SCHEMA: &str = "
  PRAGMA auto_vacuum=FULL;
  CREATE TABLE IF NOT EXISTS events(
    n INTEGER PRIMARY KEY AUTOINCREMENT,
    slot BLOB NOT NULL, stamp INTEGER NOT NULL, sealed BLOB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS by_plugin ON events(slot,n);
  CREATE INDEX IF NOT EXISTS by_time ON events(stamp);
";

fn open(path: &Path) -> Result<Connection, String> {
    // Only an actual operation creates a database, never opening settings.
    match path.symlink_metadata() {
        Ok(m) if m.is_file() => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut options = fs::OpenOptions::new();
            options.create_new(true).write(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            if let Err(e) = options.open(path) {
                if e.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(FAIL.into());
                }
            }
        }
        _ => return Err(FAIL.into()),
    }
    // macOS temporary directories start under /var, a system symlink to
    // /private/var. Resolve only the parent, never follow a replaced DB.
    let parent = path
        .parent()
        .ok_or(FAIL)?
        .canonicalize()
        .map_err(|_| FAIL)?;
    let db = Connection::open_with_flags(
        parent.join(FILE),
        OpenFlags::SQLITE_OPEN_READ_WRITE
            | OpenFlags::SQLITE_OPEN_NO_MUTEX
            | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .map_err(|_| FAIL)?;
    db.busy_timeout(Duration::from_secs(2)).map_err(|_| FAIL)?;
    db.execute_batch(
        "PRAGMA trusted_schema=OFF; PRAGMA secure_delete=FAST; PRAGMA synchronous=NORMAL;",
    )
    .map_err(|_| FAIL)?;
    if db
        .pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))
        .map_err(|_| FAIL)?
        == 0
    {
        db.execute_batch(SCHEMA).map_err(|_| FAIL)?;
        db.pragma_update(None, "user_version", 1)
            .map_err(|_| FAIL)?;
    }
    Ok(db)
}
fn prune(db: &Connection, at: u64) -> Result<(), String> {
    db.execute(
        "DELETE FROM events WHERE stamp <= ?1",
        [at.saturating_sub(PERIOD)],
    )
    .map_err(|_| FAIL)?;
    Ok(())
}
fn next_cleanup(file: &Path, at: u64) -> Result<u64, String> {
    if !file.try_exists().map_err(|_| FAIL)? {
        return Ok(PERIOD);
    }
    let db = open(file)?;
    prune(&db, at)?;
    let earliest: Option<u64> = db
        .query_row("SELECT min(stamp) FROM events", [], |r| r.get(0))
        .map_err(|_| FAIL)?;
    Ok(earliest
        .unwrap_or(at)
        .saturating_add(PERIOD)
        .saturating_sub(at)
        .clamp(1, PERIOD))
}
// One application data root per process. An empty account costs no timer.
// Wake at the first possible expiry even if the history page stays closed.
fn schedule(file: &Path) {
    use std::sync::atomic::{AtomicBool, Ordering};
    static ACTIVE: AtomicBool = AtomicBool::new(false);
    if ACTIVE.swap(true, Ordering::Relaxed) {
        return;
    }
    let file = file.to_owned();
    tauri::async_runtime::spawn(async move {
        loop {
            let path = file.clone();
            let delay = blocking(move || next_cleanup(&path, now()))
                .await
                .unwrap_or(3_600_000);
            tokio::time::sleep(Duration::from_millis(delay)).await;
        }
    });
}

pub(crate) fn purge_expired(data: &Path) {
    let file = data.join(FILE);
    if file.is_file() {
        schedule(&file)
    }
}

#[derive(serde::Deserialize)]
struct Record(
    Uuid,
    Uuid,
    String,
    String,
    Option<String>,
    Option<String>,
    String,
    Option<String>,
    #[serde(default)] Option<u64>,
    #[serde(default)] Option<serde_json::Value>,
);

pub(crate) struct History {
    path: PathBuf,
    scope: Vec<u8>,
    cipher: OnceLock<XChaCha20Poly1305>,
    node: Option<Arc<crate::network::Node>>,
    writer: Mutex<()>,
}

#[derive(Default, Deserialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Query {
    text: String,
    status: String,
    before: Option<i64>,
    limit: Option<usize>,
    tools: Vec<String>,
}
#[derive(Serialize)]
pub(crate) struct Page {
    items: Vec<ResultItem>,
    next: Option<i64>,
}

impl History {
    pub(crate) fn new(data: &Path, dir: &Path, key: &[u8; 32]) -> Self {
        Self {
            path: data.join(FILE),
            scope: dir
                .file_name()
                .unwrap_or_default()
                .as_encoded_bytes()
                .to_vec(),
            cipher: OnceLock::from(XChaCha20Poly1305::new(key.into())),
            node: None,
            writer: Mutex::new(()),
        }
    }
    pub(crate) fn local(data: &Path, node: Arc<crate::network::Node>) -> Self {
        // Separate scope from pre-0.28 encrypted rows. They share the same
        // expiry index and age out without requesting a legacy key.
        Self {
            path: data.join(FILE),
            scope: format!("device-v2/{}", node.station.id).into_bytes(),
            cipher: OnceLock::new(),
            node: Some(node),
            writer: Mutex::new(()),
        }
    }
    fn cipher(&self) -> Result<&XChaCha20Poly1305, String> {
        if let Some(cipher) = self.cipher.get() {
            return Ok(cipher);
        }
        let key = self.node.as_ref().ok_or(FAIL)?.activity_key()?;
        Ok(self
            .cipher
            .get_or_init(|| XChaCha20Poly1305::new((&*key).into())))
    }
    fn slot(&self, kind: Plugin) -> [u8; 16] {
        Self::index(&self.scope, kind)
    }
    fn index(scope: &[u8], kind: Plugin) -> [u8; 16] {
        let mut h = Sha256::new();
        h.update(b"PaneTide/activity/v1");
        h.update(scope);
        h.update(kind.name().as_bytes());
        h.finalize()[..16].try_into().unwrap()
    }
    fn aad(slot: &[u8; 16], stamp: u64) -> [u8; 24] {
        let mut out = [0; 24];
        out[..16].copy_from_slice(slot);
        out[16..].copy_from_slice(&stamp.to_le_bytes());
        out
    }
    fn seal(&self, slot: &[u8; 16], item: &ResultItem) -> Result<Vec<u8>, String> {
        let s = &item.summary;
        // Append new optional fields so existing encrypted tuples remain readable.
        let data = serde_json::to_vec(&(
            s.id,
            s.chat_id,
            &s.tool,
            &s.title,
            &s.project,
            &s.from,
            &item.status,
            &item.reason,
            item.duration,
            &s.args,
        ))
        .map_err(|_| FAIL)?;
        let nonce = XChaCha20Poly1305::generate_nonce(&mut OsRng);
        let ciphertext = self
            .cipher()?
            .encrypt(
                &nonce,
                Payload {
                    msg: &data,
                    aad: &Self::aad(slot, item.time),
                },
            )
            .map_err(|_| FAIL)?;
        let mut out = Vec::with_capacity(24 + ciphertext.len());
        out.extend_from_slice(&nonce);
        out.extend_from_slice(&ciphertext);
        Ok(out)
    }
    fn read(&self, slot: &[u8; 16], time: u64, raw: &[u8]) -> Result<ResultItem, String> {
        if !(40..=1_048_576).contains(&raw.len()) {
            return Err(FAIL.into());
        }
        let (nonce, msg) = raw.split_at(24);
        let data = self
            .cipher()?
            .decrypt(
                XNonce::from_slice(nonce),
                Payload {
                    msg,
                    aad: &Self::aad(slot, time),
                },
            )
            .map_err(|_| FAIL)?;
        let Record(id, chat_id, tool, title, project, from, status, reason, duration, args) =
            serde_json::from_slice(&data).map_err(|_| FAIL)?;
        Ok(ResultItem {
            summary: Summary {
                id,
                chat_id,
                tool,
                title,
                args,
                project,
                from,
                started_at: None,
                check: false,
                interactive: false,
            },
            duration,
            status,
            reason,
            time,
        })
    }
    pub(super) fn append_if_active(
        &self,
        bridge: &Bridge,
        route: Uuid,
        item: &ResultItem,
    ) -> Result<(), String> {
        let Some(plugin) = Plugin::from_op(&item.summary.tool) else {
            return Ok(());
        };
        let _guard = self.writer.lock().unwrap();
        {
            // A pending approval may finish after logout or uninstall. Never
            // recreate a removed history or borrow a different login's key.
            let inner = bridge.0.lock().unwrap();
            if inner.route != route
                || !inner.preferences.packages.contains_key(&plugin)
                || !inner
                    .history
                    .as_ref()
                    .is_some_and(|h| std::ptr::eq(h.as_ref(), self))
            {
                return Ok(());
            }
        }
        self.cipher()?;
        let mut db = open(&self.path)?;
        let tx = db.transaction().map_err(|_| FAIL)?;
        prune(&tx, item.time)?;
        self.insert(&tx, plugin, item)?;
        tx.commit().map_err(|_| FAIL)?;
        schedule(&self.path);
        Ok(())
    }
    fn insert(&self, db: &Connection, plugin: Plugin, item: &ResultItem) -> Result<(), String> {
        let slot = self.slot(plugin);
        let bytes = self.seal(&slot, item)?;
        db.execute(
            "INSERT INTO events(slot,stamp,sealed) VALUES(?1,?2,?3)",
            params![slot, item.time, bytes],
        )
        .map_err(|_| FAIL)?;
        Ok(())
    }
    pub(crate) fn remove(&self, plugin: Plugin) -> Result<(), String> {
        let _guard = self.writer.lock().unwrap();
        if self.path.exists() {
            let current = self.slot(plugin);
            let previous = if self.node.is_some() {
                Self::index(b"device-packages", plugin)
            } else {
                current
            };
            open(&self.path)?
                .execute(
                    "DELETE FROM events WHERE slot IN (?1, ?2)",
                    [current, previous],
                )
                .map_err(|_| FAIL)?;
        }
        Ok(())
    }
    fn query(&self, plugin: Plugin, q: &Query, local: &str, at: u64) -> Result<Page, String> {
        if q.text.len() > 1024 || q.tools.len() > 64 || q.status.len() > 24 {
            return Err("请缩短查询条件".into());
        }
        let mut page = Page {
            items: Vec::new(),
            next: None,
        };
        if !self.path.try_exists().map_err(|_| FAIL)? {
            return Ok(page);
        }
        let db = open(&self.path)?;
        prune(&db, at)?;
        let limit = q.limit.unwrap_or(30).clamp(1, 50);
        let slot = self.slot(plugin);
        let mut stmt = db
            .prepare(
                "SELECT n, stamp, sealed FROM events
              WHERE slot=?1 AND n<?2 AND stamp>?3 AND stamp<=?4 ORDER BY n DESC",
            )
            .map_err(|_| FAIL)?;
        let mut rows = stmt
            .query(params![
                slot,
                q.before.unwrap_or(i64::MAX),
                at.saturating_sub(PERIOD),
                at
            ])
            .map_err(|_| FAIL)?;
        let text = q.text.trim().to_lowercase();
        let mut last = None;
        while let Some(row) = rows.next().map_err(|_| FAIL)? {
            let (n, stamp, raw) = (
                row.get::<_, i64>(0).map_err(|_| FAIL)?,
                row.get::<_, u64>(1).map_err(|_| FAIL)?,
                row.get_ref(2)
                    .map_err(|_| FAIL)?
                    .as_blob()
                    .map_err(|_| FAIL)?,
            );
            let entry = self.read(&slot, stamp, raw)?;
            let s = &entry.summary;
            if !q.status.is_empty() && q.status != entry.status {
                continue;
            }
            if !text.is_empty()
                && (!s.title.is_empty() || !q.tools.contains(&s.tool))
                && !s.args.as_ref().is_some_and(|v| {
                    v.as_object().is_some_and(|a| {
                        a.values()
                            .any(|x| x.as_str().is_some_and(|v| v.to_lowercase().contains(&text)))
                    })
                })
                && ![
                    s.title.as_str(),
                    s.from.as_deref().unwrap_or(local),
                    s.project.as_deref().unwrap_or_default(),
                    entry.reason.as_deref().unwrap_or_default(),
                ]
                .iter()
                .any(|s| s.to_lowercase().contains(&text))
            {
                continue;
            }
            if page.items.len() == limit {
                page.next = last;
                break;
            }
            last = Some(n);
            page.items.push(entry);
        }
        Ok(page)
    }
}

#[tauri::command]
pub(crate) async fn plugin_history(
    state: crate::servers::Scope,
    route: Uuid,
    plugin: Plugin,
    query: Query,
) -> Result<Page, String> {
    let d = state.inner().clone();
    blocking(move || {
        crate::bridge::ensure_history(&d)?;
        let active = || {
            let inner = d.bridge.0.lock().unwrap();
            if inner.route != route || !inner.preferences.packages.contains_key(&plugin) {
                return Err("插件或登录已变化".to_owned());
            }
            inner.history.clone().ok_or_else(|| FAIL.to_owned())
        };
        let log = active()?;
        let local = if d.local.is_none() {
            d.node()?.station.info(false).name
        } else if query.text.is_empty() {
            String::new()
        } else {
            let session = d.session.lock().unwrap();
            let auth = session
                .as_ref()
                .filter(|a| a.conn.device.route == route)
                .ok_or("登录已变化")?;
            super::super::peers::label(&auth.conn.device).to_owned()
        };
        let page = log.query(plugin, &query, &local, now())?;
        if !std::sync::Arc::ptr_eq(&active()?, &log) {
            return Err("登录已变化".into());
        }
        Ok(page)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    struct Root(PathBuf);
    impl Root {
        fn new() -> Self {
            let p = std::env::temp_dir().join(format!("panetide-log-{}", Uuid::new_v4()));
            fs::create_dir(&p).unwrap();
            Self(p)
        }
        fn log(&self, scope: &str) -> History {
            History::new(&self.0, Path::new(scope), &[5; 32])
        }
    }
    impl Drop for Root {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn entry(time: u64, title: &str) -> ResultItem {
        ResultItem {
            time,
            duration: Some(310),
            status: "success".into(),
            reason: None,
            summary: Summary {
                id: Uuid::new_v4(),
                chat_id: Uuid::new_v4(),
                tool: "terminal_connect".into(),
                title: title.into(),
                args: None,
                project: Some("ExampleApp".into()),
                from: None,
                started_at: None,
                check: false,
                interactive: false,
            },
        }
    }
    #[test]
    fn previous_record_versions_and_full_arguments_are_readable() {
        let at = now();
        let mut value = entry(at, &"z".repeat(32768));
        let mut previous = vec![
            serde_json::json!(value.summary.id),
            serde_json::json!(value.summary.chat_id),
            "terminal_connect".into(),
            "git status".into(),
            None::<String>.into(),
            None::<String>.into(),
            "success".into(),
            None::<String>.into(),
        ];
        for duration in [None, Some(123u64)] {
            if let Some(ms) = duration {
                previous.push(ms.into());
            }
            let Record(_, _, _, title, _, _, _, _, elapsed, args) =
                serde_json::from_value(serde_json::Value::Array(previous.clone())).unwrap();
            assert_eq!(title, "git status");
            assert_eq!(elapsed, duration);
            assert!(args.is_none());
        }
        value.summary.args = Some(serde_json::json!({"cwd":"/tmp/private-test"}));
        let root = Root::new();
        let log = root.log("example");
        let slot = log.slot(Plugin::Terminal);
        let restored = log
            .read(&slot, at, &log.seal(&slot, &value).unwrap())
            .unwrap();
        assert_eq!(restored.summary.args, value.summary.args);
        assert_eq!(restored.summary.title, value.summary.title);
    }
    #[test]
    fn local_history_reuses_identity_only_on_real_data() {
        let root = Root::new();
        let node = crate::network::Node::open(root.0.clone()).unwrap();
        let log = History::local(&root.0, node.clone());
        let p = Plugin::Terminal;
        let at = now();
        let q = Query::default();
        let key = root.0.join("node-key.json");
        assert!(log.query(p, &q, "", at).unwrap().items.is_empty());
        assert!(!log.path.exists() && !key.exists());
        let legacy = root.log("device-packages");
        let db = open(&log.path).unwrap();
        legacy.insert(&db, p, &entry(at, "old")).unwrap();
        assert!(log.query(p, &q, "", at).unwrap().items.is_empty());
        assert!(!key.exists());
        log.insert(&db, p, &entry(at, "current")).unwrap();
        assert!(key.exists() && !root.0.join("activity-key.json").exists());
        let reopened = History::local(&root.0, crate::network::Node::open(root.0.clone()).unwrap());
        assert_eq!(reopened.query(p, &q, "", at).unwrap().items.len(), 1);
        let cached = History::local(&root.0, node);
        fs::remove_file(&key).unwrap();
        assert_eq!(
            cached.query(p, &q, "", at).unwrap().items[0].summary.title,
            "current"
        );
        assert!(!key.exists());
        cached.remove(p).unwrap();
        assert!(legacy.query(p, &q, "", at).unwrap().items.is_empty());
    }
    #[test]
    fn history_expiry_reopen_pagination_and_uninstall() {
        let root = Root::new();
        let at = now();
        let log = root.log("account_a");
        let other = root.log("account_b");
        let q = Query::default();
        let p = Plugin::Terminal;
        assert!(log.query(p, &q, "", at).unwrap().items.is_empty());
        assert!(!log.path.exists());
        let mut db = open(&log.path).unwrap();
        let tx = db.transaction().unwrap();
        log.insert(&tx, p, &entry(at - PERIOD, "expired")).unwrap();
        log.insert(&tx, p, &entry(at - PERIOD + 1, "keep")).unwrap();
        for k in 0..55 {
            log.insert(&tx, p, &entry(at, "git status --short"))
                .unwrap();
            if k == 6 {
                let mut failed = entry(at, "npm test --verbose");
                failed.status = "failed".into();
                failed.reason = Some("命令退出码 1".into());
                failed.summary.from = Some("书房 Mac".into());
                log.insert(&tx, p, &failed).unwrap();
            }
        }
        let mut browser = entry(at, "");
        browser.summary.tool = "browser_read".into();
        log.insert(&tx, Plugin::Browser, &browser).unwrap();
        other.insert(&tx, p, &entry(at, "different")).unwrap();
        tx.commit().unwrap();
        drop(db);
        let disk = fs::read(&log.path).unwrap();
        assert!(!String::from_utf8_lossy(&disk).contains("git status"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&log.path).unwrap().permissions().mode() & 0o777,
                0o600
            )
        }
        let log = root.log("account_a");
        let first = log.query(p, &q, "本地", at).unwrap();
        assert_eq!(first.items.len(), 30);
        let cursor = first.next.unwrap();
        let older = log
            .query(
                p,
                &Query {
                    before: Some(cursor),
                    ..Query::default()
                },
                "本地",
                at,
            )
            .unwrap();
        assert_eq!(older.items.len(), 27);
        assert_eq!(older.items.last().unwrap().summary.title, "keep");
        assert!(older.next.is_none());
        assert!(!older
            .items
            .iter()
            .any(|v| v.summary.id == first.items.last().unwrap().summary.id));
        for text in ["书房", "mac", "TEST", "退出码", "example"] {
            let filter = Query {
                text: text.into(),
                status: "failed".into(),
                ..Query::default()
            };
            let page = log.query(p, &filter, "本地", at).unwrap();
            assert_eq!(page.items.len(), 1);
            assert_eq!(page.items[0].summary.title, "npm test --verbose");
        }
        let page = log
            .query(
                p,
                &Query {
                    text: "本地".into(),
                    limit: Some(50),
                    ..Query::default()
                },
                "本地",
                at,
            )
            .unwrap();
        assert_eq!(page.items.len(), 50);
        assert!(log
            .query(
                p,
                &Query {
                    text: "different".into(),
                    ..Query::default()
                },
                "",
                at
            )
            .unwrap()
            .items
            .is_empty());
        let count = || {
            open(&log.path)
                .unwrap()
                .query_row("SELECT count(*) FROM events", [], |r| r.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(count(), 59);
        assert_eq!(next_cleanup(&log.path, at).unwrap(), 1);
        assert_eq!(next_cleanup(&log.path, at + 1).unwrap(), PERIOD - 1);
        assert_eq!(count(), 58);
        log.remove(p).unwrap();
        assert_eq!(count(), 2);
        assert_eq!(
            other.query(p, &q, "", at).unwrap().items[0].summary.title,
            "different"
        );
        assert_eq!(
            log.query(Plugin::Browser, &q, "", at).unwrap().items.len(),
            1
        );
        assert!(log
            .query(Plugin::Browser, &q, "", at + PERIOD)
            .unwrap()
            .items
            .is_empty());
        assert_eq!(count(), 0);
    }
    #[test]
    fn history_fails_closed_on_modified_rows_and_never_follows_symlinks() {
        let root = Root::new();
        let log = root.log("example");
        let at = now();
        let slot = log.slot(Plugin::Terminal);
        let mut bytes = log.seal(&slot, &entry(at, "npm run build")).unwrap();
        assert!(log.read(&slot, at + 1, &bytes).is_err());
        assert!(log.read(&log.slot(Plugin::Desktop), at, &bytes).is_err());
        bytes[30] ^= 1;
        assert!(log.read(&slot, at, &bytes).is_err());
        #[cfg(unix)]
        {
            let target = root.0.join("target");
            fs::write(&target, "keep").unwrap();
            std::os::unix::fs::symlink(&target, &log.path).unwrap();
            assert!(open(&log.path).is_err());
            assert_eq!(fs::read(&target).unwrap(), b"keep");
        }
    }
    #[test]
    #[ignore = "measure release storage costs for a private temporary operation log"]
    fn history_size() {
        let root = Root::new();
        let log = root.log("example");
        let at = now();
        let mut db = open(&log.path).unwrap();
        let tx = db.transaction().unwrap();
        for i in 0..10_000 {
            log.insert(
                &tx,
                Plugin::Terminal,
                &entry(at - i, "git diff --stat && npm run build"),
            )
            .unwrap();
        }
        tx.commit().unwrap();
        drop(db);
        let size = fs::metadata(&log.path).unwrap().len();
        let start = std::time::Instant::now();
        assert!(log
            .query(
                Plugin::Terminal,
                &Query {
                    text: "missing".into(),
                    ..Query::default()
                },
                "Mac",
                at
            )
            .unwrap()
            .items
            .is_empty());
        println!(
            "10000 operations: {size} bytes. Full local scan: {:?}",
            start.elapsed()
        );
        log.query(Plugin::Terminal, &Query::default(), "Mac", at + PERIOD + 1)
            .unwrap();
        println!(
            "After expiry: {} bytes",
            fs::metadata(&log.path).unwrap().len()
        );
    }
}
