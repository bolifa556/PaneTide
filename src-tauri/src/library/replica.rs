//! The account index holds a revision and immutable, compressed chunks.
//! References are scoped to one Chat ID. Neither file paths nor vendor logs
//! cross this interface. A complete manifest is published only after its data.
use super::*;
use base64::{engine::general_purpose::STANDARD, Engine};
use std::{
    collections::{BTreeMap, HashMap},
    io::Read,
};
use tauri::Manager;
use uuid::Uuid;

const SIZE: usize = 256 * 1024;
const LIMIT: usize = 512 * 1024;
const CHANGED: &str = "另一台设备已更新这条对话，请重新载入后再继续";
#[derive(Default, Serialize, Deserialize, Debug, PartialEq)]
struct Index {
    rooms: Vec<Room>,
    files: BTreeMap<String, String>,
    lengths: BTreeMap<String, usize>,
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
struct Room {
    id: String,
    complete: bool,
    meta: Option<Value>,
    turns: Vec<(String, String)>,
}
pub(super) fn digest(data: &[u8]) -> String {
    Sha256::digest(data)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}
fn pack(data: &[u8]) -> Result<String, String> {
    let mut zip = Vec::new();
    flate2::read::ZlibEncoder::new(data, flate2::Compression::fast())
        .read_to_end(&mut zip)
        .map_err(reason)?;
    Ok(STANDARD.encode(zip))
}
fn unpack(encoded: &str) -> Result<Vec<u8>, String> {
    let data = STANDARD.decode(encoded).map_err(reason)?;
    let mut bytes = Vec::new();
    // Protect against a malformed compressed reply, independent of history size.
    let max = 134_217_728.max(data.len().saturating_mul(64));
    flate2::read::ZlibDecoder::new(data.as_slice())
        .take(max as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(reason)?;
    if bytes.len() > max {
        return Err("单项记录解压异常".into());
    }
    Ok(bytes)
}
impl Index {
    fn load(db: &Connection, chat: &str) -> rusqlite::Result<Self> {
        let mut room_query =
            db.prepare_cached("SELECT room,complete,meta FROM rooms WHERE chat=? ORDER BY room")?;
        let mut query = db
            .prepare_cached("SELECT turn,digest FROM turns WHERE chat=? AND room=? ORDER BY seq")?;
        let rooms = room_query
            .query_map([chat], |row| {
                let id: String = row.get(0)?;
                let turns = query
                    .query_map(params![chat, id], |r| Ok((r.get(0)?, r.get(1)?)))?
                    .collect::<Result<Vec<_>, _>>()?;
                let meta = row
                    .get::<_, Option<String>>(2)?
                    .and_then(|s| serde_json::from_str(&s).ok());
                Ok(Room {
                    id,
                    complete: row.get(1)?,
                    meta,
                    turns,
                })
            })?
            .collect::<Result<Vec<_>, _>>()?;
        let mut assets = db.prepare_cached(
            "SELECT name, lower(hex(hash)) FROM links WHERE chat=?
             AND EXISTS (SELECT 1 FROM file_refs f WHERE f.chat=links.chat AND f.name=links.name)",
        )?;
        let files = assets
            .query_map([chat], |r| Ok((r.get(0)?, r.get(1)?)))?
            .collect::<Result<_, _>>()?;
        Ok(Self {
            rooms,
            files,
            lengths: BTreeMap::new(),
        })
    }
    fn same(&self, other: &Index) -> bool {
        self.rooms == other.rooms && self.files == other.files
    }
    // A lost acknowledgement can leave our local journal ahead of the
    // bookmark. Accept an extension only if it also contains every local
    // attachment, deletion and change to the delivery metadata.
    fn accepts(&self, base: &Index, next: &Index) -> bool {
        if self.same(base) || self.same(next) {
            return true;
        }
        let room = |index: &Index, id: &str| index.rooms.iter().position(|r| r.id == id);
        self.rooms.iter().all(|r| {
            let old = room(base, &r.id).map(|i| &base.rooms[i]);
            if old == Some(r) {
                return true;
            }
            let Some(n) = room(next, &r.id).map(|i| &next.rooms[i]) else {
                return false;
            };
            if !n.turns.starts_with(&r.turns) || r.complete && !n.complete {
                return false;
            }
            let prev = old.and_then(|o| o.meta.as_ref()).and_then(Value::as_object);
            let fields = r.meta.as_ref().and_then(Value::as_object);
            let incoming = n.meta.as_ref().and_then(Value::as_object);
            prev.into_iter()
                .chain(fields)
                .flat_map(|o| o.keys())
                .all(|k| {
                    let field = fields.and_then(|m| m.get(k));
                    field == prev.and_then(|m| m.get(k)) || field == incoming.and_then(|m| m.get(k))
                })
        }) && base
            .rooms
            .iter()
            .all(|r| room(self, &r.id).is_some() || room(next, &r.id).is_none())
            && self.files.keys().chain(base.files.keys()).all(|k| {
                let f = self.files.get(k);
                f == base.files.get(k) || f == next.files.get(k)
            })
    }
    fn keys(&self) -> impl Iterator<Item = &String> {
        self.rooms
            .iter()
            .flat_map(|r| r.turns.iter().map(|(_, h)| h))
            .chain(self.files.values())
    }
    fn encoded(&self) -> Result<String, String> {
        pack(&serde_json::to_vec(self).map_err(reason)?)
    }
    fn decode(v: &str, head: &str) -> Result<Self, String> {
        if digest(head.as_bytes()) != v {
            return Err("聊天记录版本不匹配".into());
        }
        let index: Index = serde_json::from_slice(&unpack(head)?).map_err(reason)?;
        let keys = index.keys().collect::<std::collections::HashSet<_>>();
        if keys.len() != index.lengths.len()
            || keys.iter().any(|h| {
                h.len() != 64
                    || !h.bytes().all(|c| matches!(c,b'0'..=b'9'|b'a'..=b'f'))
                    || !matches!(index.lengths.get(*h), Some(1..=1073741824))
            })
        {
            return Err("聊天记录目录不完整".into());
        }
        let mut rooms = std::collections::HashSet::new();
        for room in &index.rooms {
            let mut ids = std::collections::HashSet::new();
            if !rooms.insert(&room.id)
                || room
                    .turns
                    .iter()
                    .any(|(id, _)| id.is_empty() || !ids.insert(id))
            {
                return Err("聊天记录包含重复或无效的编号".into());
            }
        }
        Ok(index)
    }
}
fn content(db: &Connection, chat: &str, h: &str) -> rusqlite::Result<Vec<u8>> {
    if let Some(bytes) = db
        .query_row(
            "SELECT CAST(data AS BLOB) FROM turns WHERE chat=? AND digest=? LIMIT 1",
            params![chat, h],
            |r| r.get(0),
        )
        .optional()?
    {
        return Ok(bytes);
    }
    db.query_row(
        "SELECT bytes FROM library_files JOIN links USING(hash)
         WHERE chat=? AND hash=unhex(?) LIMIT 1",
        params![chat, h],
        |row| row.get(0),
    )
}
fn remember(db: &Connection, chat: &str, version: &str, head: &str) -> rusqlite::Result<()> {
    db.execute(
        "INSERT OR REPLACE INTO bookmarks(chat,version,head) VALUES(?,?,?)",
        params![chat, version, head],
    )?;
    Ok(())
}
fn install(
    db: &mut Connection,
    chat: &str,
    previous: &Index,
    next: &Index,
    incoming: &HashMap<String, Vec<u8>>,
    v: &str,
    head: &str,
) -> rusqlite::Result<bool> {
    let tx = db.transaction()?;
    if removed_here(&tx, chat)? || !Index::load(&tx, chat)?.same(previous) {
        return Ok(false);
    }
    let mut changes = vec![];
    for room in &next.rooms {
        let prior = previous.rooms.iter().find(|p| p.id == room.id);
        if prior == Some(room) {
            continue;
        }
        let append = prior.is_some_and(|p| room.turns.starts_with(&p.turns));
        let offset = if append {
            prior.unwrap().turns.len()
        } else {
            0
        };
        let mut turns = vec![];
        for (id, h) in room.turns.iter().skip(offset) {
            let data = if let Some(bytes) = incoming.get(h) {
                serde_json::from_slice(bytes)
            } else {
                serde_json::from_slice(&content(&tx, chat, h)?)
            };
            let items: Vec<Value> = data.map_err(|_| rusqlite::Error::InvalidQuery)?;
            if items.iter().any(|msg| {
                !msg["id"].is_string()
                    || !msg["kind"].is_string()
                    || !msg["text"].is_string()
                    || msg.get("control").is_some()
            }) {
                return Err(rusqlite::Error::InvalidQuery);
            }
            turns.push(Turn {
                id: id.clone(),
                items,
            });
        }
        changes.push(Query {
            chat: chat.into(),
            room: room.id.clone(),
            turns,
            replace: !append,
            complete: Some(room.complete),
            meta: room.meta.clone(),
            ..Default::default()
        });
    }
    for (name, h) in &next.files {
        if previous.files.get(name) == Some(h) {
            continue;
        }
        if let Some(bytes) = incoming.get(h) {
            tx.execute(
                "INSERT OR IGNORE INTO library_files(hash,bytes) VALUES(?,?)",
                params![Sha256::digest(bytes).as_slice(), bytes],
            )?;
        }
        // Update all links before reclaiming old data. Two names can swap
        // payloads in the same revision, or still be used by another branch.
        tx.execute(
            "INSERT INTO links(chat,name,hash) VALUES(?,?,unhex(?))
             ON CONFLICT(chat,name) DO UPDATE SET hash=excluded.hash",
            params![chat, name, h],
        )?;
    }
    for (name, old) in &previous.files {
        match next.files.get(name) {
            None => {
                tx.execute(
                    "DELETE FROM links WHERE chat=? AND name=?",
                    params![chat, name],
                )?;
            }
            Some(new) if old != new => {
                tx.execute(
                    "DELETE FROM library_files WHERE hash=unhex(?1)
                     AND NOT EXISTS (SELECT 1 FROM links WHERE hash=unhex(?1))",
                    [old],
                )?;
            }
            _ => {}
        }
    }
    for old in previous
        .rooms
        .iter()
        .filter(|r| !next.rooms.iter().any(|n| n.id == r.id))
    {
        apply_tx(
            &tx,
            &Query {
                op: "removeRoom".into(),
                chat: chat.into(),
                room: old.id.clone(),
                ..Default::default()
            },
        )?;
    }
    for change in changes {
        tx.execute(
            "UPDATE rooms SET meta=NULL WHERE chat=? AND room=?",
            params![chat, change.room],
        )?;
        apply_tx(&tx, &change)?;
    }
    if !Index::load(&tx, chat)?.same(next) {
        return Err(rusqlite::Error::InvalidQuery);
    }
    remember(&tx, chat, v, head)?;
    tx.commit()?;
    Ok(true)
}

fn part(h: &str, n: usize) -> String {
    format!("{h}-{n}")
}
type SendRequest<'a> = dyn Fn(Value) -> Result<Value, String> + 'a;
fn publish(
    index: &Index,
    previous: &Index,
    known: Option<&str>,
    batch: BTreeMap<String, String>,
    send: &SendRequest,
) -> Result<(String, String), String> {
    let remove: Vec<_> = previous
        .lengths
        .iter()
        .filter(|(k, _)| !index.lengths.contains_key(*k))
        .flat_map(|(k, n)| (0..n.div_ceil(SIZE)).map(move |i| part(k, i)))
        .collect();

    let head = index.encoded()?;
    let version = digest(head.as_bytes());
    let reply =
        send(json!({"v":version,"head":head,"put":batch,"remove":remove,"expected":known}))?;
    if reply["ok"] != true {
        return Err(CHANGED.into());
    }
    Ok((version, head))
}
fn fetch_missing(
    index: &Index,
    next: &Index,
    v: &str,
    send: &SendRequest,
) -> Result<HashMap<String, Vec<u8>>, String> {
    let mut incoming = HashMap::new();
    let local = index.keys().collect::<std::collections::HashSet<_>>();
    let mut parts = Vec::new();
    let mut length = 0;
    let fetch = |keys: &[String], out: &mut HashMap<String, Vec<u8>>| -> Result<(), String> {
        let data = send(json!({"get":keys,"expected":v}))?;
        let values = data["data"]
            .as_array()
            .filter(|r| r.len() == keys.len())
            .ok_or(CHANGED)?;
        for (k, encoded) in keys.iter().zip(values) {
            let chunk = encoded
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= SIZE)
                .ok_or("缺少部分聊天记录")?;
            out.entry(k[..64].to_string())
                .or_default()
                .extend_from_slice(chunk.as_bytes());
        }
        Ok(())
    };
    for (h, n) in &next.lengths {
        if local.contains(h) {
            continue;
        }
        for i in 0..n.div_ceil(SIZE) {
            let part_len = SIZE.min(n - i * SIZE);
            if length + part_len > LIMIT || parts.len() >= 512 {
                fetch(&parts, &mut incoming)?;
                parts.clear();
                length = 0;
            }
            parts.push(part(h, i));
            length += part_len;
        }
    }
    if !parts.is_empty() {
        fetch(&parts, &mut incoming)?
    }
    for (h, bytes) in &mut incoming {
        if next.lengths.get(h) != Some(&bytes.len()) {
            return Err("聊天记录分块不完整".into());
        }
        *bytes = unpack(std::str::from_utf8(bytes).map_err(reason)?)?;
        if digest(bytes) != *h {
            return Err("记录校验失败，已保留本机数据".into());
        }
    }
    Ok(incoming)
}

// Remove only the selected companion from the latest remote snapshot. A
// concurrent writer may have appended unrelated turns since we went offline.
// Do not advance its bookmark or publish a stale copy of the main chat.
fn retire_room(
    lib: &Library,
    path: &Path,
    chat: &str,
    room: &str,
    send: &SendRequest,
) -> Result<bool, String> {
    if room.is_empty() {
        return Err("缺少侧聊编号".into());
    }
    let current = send(json!({"inspect":true,"known":null}))?;
    if current["current"] == true {
        return Ok(false);
    }
    let version = current["v"].as_str().ok_or(CHANGED)?;
    let head = current["head"].as_str().ok_or(CHANGED)?;
    let previous = Index::decode(version, head)?;
    if !previous.rooms.iter().any(|r| r.id == room) {
        return Ok(false);
    }
    let mut next = Index {
        rooms: previous
            .rooms
            .iter()
            .filter(|r| r.id != room)
            .cloned()
            .collect(),
        ..Default::default()
    };
    for (_, hash) in next.rooms.iter().flat_map(|r| &r.turns) {
        next.lengths.insert(hash.clone(), previous.lengths[hash]);
    }
    if !previous.files.is_empty() {
        // Only read missing turn metadata, never attachment bytes.
        let local = lib.access(path, |db| Index::load(db, chat))?;
        let incoming = fetch_missing(&local, &next, version, send)?;
        let names=lib.access(path,|db|{
            let mut names=std::collections::HashSet::new();
            let mut refs=db.prepare_cached("SELECT f.name,t.digest FROM file_refs f JOIN turns t USING(chat,room,turn) WHERE f.chat=?")?;
            for row in refs.query_map([chat],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?)))?{
                let (name,hash)=row?;
                if next.lengths.contains_key(&hash){names.insert(name);}
            }
            for bytes in incoming.values(){
                let items:Vec<Value>=serde_json::from_slice(bytes).map_err(|_|rusqlite::Error::InvalidQuery)?;
                names.extend(file_keys(&items));
            }
            Ok(names)
        })?;
        for (name, hash) in &previous.files {
            if names.contains(name) {
                next.files.insert(name.clone(), hash.clone());
                next.lengths.insert(hash.clone(), previous.lengths[hash]);
            }
        }
    }
    let (v, updated) = publish(&next, &previous, Some(version), BTreeMap::new(), send)?;
    lib.access(path, |db| {
        db.execute(
            "UPDATE bookmarks SET version=?,head=? WHERE chat=? AND version=?",
            params![v, updated, chat, version],
        )?;
        Ok(())
    })?;
    Ok(true)
}
fn run(
    lib: &Library,
    path: &Path,
    chat: &str,
    push: bool,
    send: &SendRequest,
) -> Result<bool, String> {
    let (mut index, book) = lib.access(path, |db| {
        let book: Option<(String, String)> = db
            .query_row(
                "SELECT version,head FROM bookmarks WHERE chat=?",
                [chat],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .optional()?;
        Ok((Index::load(db, chat)?, book))
    })?;
    let known = book.as_ref().map(|(v, _)| v);
    let previous = if let Some((v, head)) = &book {
        Index::decode(v, head)?
    } else {
        Index::default()
    };
    if push {
        if index.rooms.is_empty() || index.same(&previous) {
            return Ok(false);
        }
        let mut batch = BTreeMap::new();
        let mut bytes = 0;
        let mut lengths = BTreeMap::new();
        let store = |batch: BTreeMap<String, String>| -> Result<(), String> {
            let reply = send(json!({"put":batch,"expected":known}))?;
            if reply["ok"] != true {
                return Err(CHANGED.into());
            }
            Ok(())
        };
        for h in index.keys() {
            if lengths.contains_key(h) {
                continue;
            }
            if let Some(n) = previous.lengths.get(h) {
                lengths.insert(h.clone(), *n);
                continue;
            }
            let data = lib.access(path, |db| content(db, chat, h))?;
            let encoded = pack(&data)?;
            lengths.insert(h.clone(), encoded.len());
            for (i, chunk) in encoded.as_bytes().chunks(SIZE).enumerate() {
                if bytes + chunk.len() > LIMIT {
                    store(std::mem::take(&mut batch))?;
                    bytes = 0;
                }
                batch.insert(part(h, i), std::str::from_utf8(chunk).unwrap().to_owned());
                bytes += chunk.len()
            }
        }
        index.lengths = lengths;
        let (version, head) = publish(&index, &previous, known.map(String::as_str), batch, send)?;
        lib.access(path, |db| remember(db, chat, &version, &head))?;
        return Ok(true);
    }
    let current = send(json!({"inspect":true,"known":known}))?;
    if current["current"] == true {
        return Ok(false);
    }
    let (Some(v), Some(head)) = (current["v"].as_str(), current["head"].as_str()) else {
        return Err("同步记录不完整，已保留本机数据".into());
    };
    let next = Index::decode(v, head)?;
    if !index.accepts(&previous, &next) {
        return Err(CHANGED.into());
    }
    let incoming = fetch_missing(&index, &next, v, send)?;
    if !lib.access(path, |db| {
        install(db, chat, &index, &next, &incoming, v, head)
    })? {
        return Err(CHANGED.into());
    }
    Ok(true)
}
fn exchange(db: &mut Connection, chat: &str, msg: &Value) -> rusqlite::Result<Value> {
    let tx = db.transaction()?;
    let lookup = |k: &str| {
        tx.query_row(
            "SELECT data FROM mirror WHERE chat=? AND key=?",
            params![chat, k],
            |r| r.get::<_, String>(0),
        )
        .optional()
    };
    let version = json!(lookup("v")?);
    if msg["inspect"] == true {
        return if version == msg["known"] {
            Ok(json!({"current":true}))
        } else {
            Ok(json!({"v":version,"head":lookup("head")?}))
        };
    }
    if version != msg["expected"] {
        return Ok(json!({"conflict":true}));
    }
    if let Some(get) = msg["get"].as_array() {
        let values = get
            .iter()
            .map(|k| lookup(k.as_str().ok_or(rusqlite::Error::InvalidQuery)?))
            .collect::<Result<Vec<_>, _>>()?;
        return Ok(json!({"data":values}));
    }
    let put = |k: &str, value: &Value| -> rusqlite::Result<()> {
        tx.execute(
            "INSERT OR REPLACE INTO mirror(chat,key,data) VALUES(?,?,?)",
            params![
                chat,
                k,
                value.as_str().ok_or(rusqlite::Error::InvalidQuery)?
            ],
        )?;
        Ok(())
    };
    if let Some(obj) = msg["put"].as_object() {
        for (k, v) in obj {
            if k.len() < 66 || k.len() > 84 || v.as_str().is_none_or(|s| s.len() > SIZE) {
                return Err(rusqlite::Error::InvalidQuery);
            }
            put(k, v)?;
        }
    }
    if !msg["head"].is_null() {
        if let Some(list) = msg["remove"].as_array() {
            for k in list {
                tx.execute(
                    "DELETE FROM mirror WHERE chat=? AND key=?",
                    params![chat, k.as_str()],
                )?;
            }
        }
        put("head", &msg["head"])?;
        put("v", &msg["v"])?;
    }
    tx.commit()?;
    Ok(json!({"ok":true}))
}
pub(crate) fn remove_host_copy(st: &station::Station, id: &str) -> Result<(), String> {
    let Some(app) = crate::APP.get() else {
        return Ok(());
    };
    let root = app.state::<Desktop>();
    if root.data != st.dir {
        return Err("设备账号已改变".into());
    }
    root.library.access(&root.data, |db| {
        apply(
            db,
            &Query {
                op: "delete".into(),
                chat: id.into(),
                ..Default::default()
            },
        )
    })?;
    root.library.changed.notify_all();
    Ok(())
}
pub(crate) fn station(st: &station::Station, chat: &str, msg: &Value) -> Result<Value, String> {
    let app = crate::APP.get().ok_or("设备尚未就绪")?;
    let root = app.state::<Desktop>();
    if root.data != st.dir {
        return Err("设备账号已改变".into());
    }
    let result = root
        .library
        .access(&root.data, |db| exchange(db, chat, msg))?;
    if result["ok"] == true && !msg["head"].is_null() {
        if let (Some(node), Ok(id)) = (root.network.get(), Uuid::parse_str(chat)) {
            node.journal_changed(id);
        }
    }
    Ok(result)
}
pub(crate) fn ssh(auth: &crate::profile::Auth, id: Uuid, msg: Value) -> Result<Value, String> {
    let c = &auth.conn;
    if !c.chat(id)?.structured {
        return Err("本对话没有结构化历史".into());
    }
    let out = crate::profile::data_cmd(
        &auth.storage,
        json!({"chat":id,"launcher":auth.storage.launcher,
        "account":c.profile.account,"device":c.device.id,"route":c.device.route,
        "linkKey":*auth.peer_key,"journal":msg}),
    )?;
    serde_json::from_str(out.trim()).map_err(|_| "服务器没有返回有效聊天记录".into())
}
pub(crate) fn removed(
    auth: &crate::profile::Auth,
    ids: Vec<Uuid>,
    native: bool,
) -> Result<Value, String> {
    if ids.len() > 128 {
        return Err("无效的对话列表".into());
    }
    let c = &auth.conn;
    let out = crate::profile::data_cmd(
        &auth.storage,
        json!({"launcher":auth.storage.launcher,
        "account":c.profile.account,"device":c.device.id,"route":c.device.route,
        "linkKey":*auth.peer_key,"removedChats":ids,"nativeOnly":native}),
    )?;
    serde_json::from_str(out.trim()).map_err(|_| "无法核对已移除的对话".into())
}
#[tauri::command]
pub async fn removed_chats(
    state: crate::servers::Scope,
    ids: Vec<Uuid>,
    native_only: Option<bool>,
) -> Result<Value, String> {
    let session = state.session.clone();
    blocking(move || {
        let auth = session.lock().unwrap().clone().ok_or("服务器已断开")?;
        removed(&auth, ids, native_only == Some(true))
    })
    .await
}
#[tauri::command]
pub async fn sync_history(
    state: crate::servers::Scope,
    root: tauri::State<'_, Desktop>,
    chat: Uuid,
    push: bool,
    remove_room: Option<Uuid>,
) -> Result<bool, String> {
    let path = root.data.clone();
    let lib = root.library.clone();
    let source = state.inner().clone();
    let network = root.network.clone();
    blocking(move || {
        let id = chat.to_string();
        let synchronize = |send: &SendRequest| {
            if let Some(room) = remove_room {
                if room.is_nil() || room == chat || !push {
                    return Err("无效的侧聊编号".into());
                }
                retire_room(&lib, &path, &id, &room.to_string(), send)
            } else {
                run(&lib, &path, &id, push, send)
            }
        };
        if let Some(s) = &source.station {
            let node = source.node()?;
            if s.node == node.station.id
                && (!node.station.config().share_agents || node.station.config().members.is_empty())
            {
                return Ok(false);
            }
            let send = |msg| {
                let input = json!({"op":"journal","id":chat,"program":s.program,"journal":msg});
                if s.node == node.station.id {
                    return crate::station_index::query(&node.station, &node.station.id, input);
                }
                let response = node.request(
                    Uuid::nil(),
                    &s.node,
                    crate::bridge::Call {
                        tool: "station_index".into(),
                        args: input,
                        chat_id: Uuid::nil(),
                    },
                )?;
                serde_json::from_str(&response.text).map_err(|_| "设备记录不完整".into())
            };
            return synchronize(&send);
        }
        let auth = source
            .session
            .lock()
            .unwrap()
            .clone()
            .ok_or("服务器已断开")?;
        let changed = synchronize(&|msg| ssh(&auth, chat, msg))?;
        if push && changed {
            if let Some(node) = network.get() {
                node.journal_changed(chat);
            }
        }
        Ok(changed)
    })
    .await
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::Cell;
    #[test]
    fn invalid_replicas_and_racing_local_changes_are_rejected() {
        let h = digest(b"entry");
        let new = || Index {
            rooms: vec![Room {
                id: String::new(),
                complete: true,
                meta: Some(json!({"consumed":"a"})),
                turns: vec![("a".to_string(), h.clone())],
            }],
            files: BTreeMap::new(),
            lengths: BTreeMap::from([(h.clone(), 10)]),
        };
        let base = new();
        let mut ahead = new();
        ahead.rooms[0].turns.push(("b".to_string(), h.clone()));
        assert!(base.accepts(&base, &ahead));
        let mut local = new();
        local.rooms[0].meta = Some(json!({"dispatching":"b"}));
        assert!(!local.accepts(&base, &ahead));
        local = new();
        local.files.insert("pic:x".into(), h.clone());
        assert!(!local.accepts(&base, &ahead));
        assert!(!Index::default().accepts(&base, &ahead));
        let check = |v: &Index| {
            let raw = v.encoded().unwrap();
            Index::decode(&digest(raw.as_bytes()), &raw)
        };
        assert!(check(&ahead).is_ok());
        ahead.lengths.insert("x".into(), 100);
        assert!(check(&ahead).is_err());
        ahead.lengths.remove("x");
        ahead.rooms[0].turns.push(("a".to_string(), h));
        assert!(check(&ahead).is_err());
    }
    #[test]
    fn deleting_one_room_preserves_new_remote_turns_and_shared_files() {
        let a = super::super::tests::root();
        let b = super::super::tests::root();
        let host = super::super::tests::root();
        let origin = Library::default();
        let reader = Library::default();
        let mirror = Library::default();
        let send = |msg: Value| mirror.access(&host, |db| exchange(db, "chat", &msg));
        let add = |room: &str, id: &str, image: &str| {
            let query = Query {
                op: "write".into(),
                chat: "chat".into(),
                room: room.into(),
                turns: vec![Turn {
                    id: id.into(),
                    items: vec![
                        json!({"kind":"userMessage","id":id,"text":id,"images":[{"id":image}]}),
                    ],
                }],
                complete: Some(true),
                ..Default::default()
            };
            origin.access(&a, |db| apply(db, &query)).unwrap();
            origin
                .access(&a, |db| {
                    asset(db, "chat", &format!("pic:{image}"), image.as_bytes())
                })
                .unwrap();
        };
        add("", "first", "both");
        add("side", "question", "both");
        add("side", "answer", "exclusive");
        assert!(run(&origin, &a, "chat", true, &send).unwrap());
        assert!(run(&reader, &b, "chat", false, &send).unwrap());
        let deletion = Query {
            op: "removeRoom".into(),
            chat: "chat".into(),
            room: "side".into(),
            ..Default::default()
        };
        reader.access(&b, |db| apply(db, &deletion)).unwrap();
        // The stale native page cannot write a deleted companion back.
        let late = Query {
            op: "write".into(),
            ..deletion
        };
        reader.access(&b, |db| apply(db, &late)).unwrap();
        assert_eq!(
            reader
                .access(&b, |db| Index::load(db, "chat"))
                .unwrap()
                .rooms
                .len(),
            1
        );
        add("", "second", "new");
        assert!(run(&origin, &a, "chat", true, &send).unwrap());
        let conflict = |msg: Value| {
            if msg.get("head").is_some() {
                Ok(json!({"conflict":true}))
            } else {
                send(msg)
            }
        };
        assert!(retire_room(&reader, &b, "chat", "side", &conflict).is_err());
        assert!(retire_room(&reader, &b, "chat", "side", &send).unwrap());
        assert!(!retire_room(&reader, &b, "chat", "side", &send).unwrap());
        assert!(run(&reader, &b, "chat", false, &send).unwrap());
        let kept = reader.access(&b, |db| Index::load(db, "chat")).unwrap();
        assert_eq!(kept.rooms.len(), 1);
        assert_eq!(kept.rooms[0].turns[1].0, "second");
        assert_eq!(
            kept.files.keys().map(String::as_str).collect::<Vec<_>>(),
            vec!["pic:both", "pic:new"]
        );
        assert!(run(&origin, &a, "chat", false, &send).unwrap());
        assert!(origin
            .access(&a, |db| load_asset(db, "chat", "pic:exclusive"))
            .unwrap()
            .is_none());
        drop((origin, reader, mirror));
        for dir in [a, b, host] {
            fs::remove_dir_all(dir).unwrap();
        }
    }
    #[test]
    fn sync_is_incremental_checks_conflicts_and_never_installs_partial_files() {
        let a = super::super::tests::root();
        let b = super::super::tests::root();
        let host = super::super::tests::root();
        let l = Library::default();
        let r = Library::default();
        let m = Library::default();
        let n = Cell::new(0);
        let send = |msg: Value| {
            if let Some(obj) = msg["put"].as_object() {
                n.set(n.get() + obj.len())
            }
            m.access(&host, |db| exchange(db, "chat", &msg))
        };
        let add = |lib: &Library, dir: &Path, id: &str| {
            let item = json!({
                "id": id, "kind": "userMessage", "text": "内容",
                "images": [{"id": "picture"}]
            });
            let query = Query {
                op: "write".into(),
                chat: "chat".into(),
                turns: vec![Turn {
                    id: id.into(),
                    items: vec![item],
                }],
                complete: Some(true),
                ..Default::default()
            };
            lib.access(dir, |db| apply(db, &query)).unwrap();
        };
        add(&l, &a, "one");
        l.access(&a, |db| asset(db, "chat", "pic:picture", b"image"))
            .unwrap();
        assert!(run(&l, &a, "chat", true, &send).unwrap());
        assert_eq!(n.get(), 2);
        let broken = |msg: Value| {
            if msg["get"].is_array() {
                Ok(json!({"data":["bad","bad"]}))
            } else {
                send(msg)
            }
        };
        assert!(run(&r, &b, "chat", false, &broken).is_err());
        assert!(r
            .access(&b, |db| Index::load(db, "chat"))
            .unwrap()
            .rooms
            .is_empty());
        assert!(run(&r, &b, "chat", false, &send).unwrap());
        assert_eq!(
            r.access(&b, |db| load_asset(db, "chat", "pic:picture"))
                .unwrap()
                .unwrap(),
            b"image"
        );
        assert!(!run(&r, &b, "chat", false, &send).unwrap());
        add(&l, &a, "two");
        assert!(run(&l, &a, "chat", true, &send).unwrap());
        assert_eq!(n.get(), 3);
        assert!(run(&r, &b, "chat", false, &send).unwrap());
        assert_eq!(
            r.access(&b, |db| Index::load(db, "chat")).unwrap().rooms[0]
                .turns
                .len(),
            2
        );
        // An image can be reloaded under the same logical ID. The new
        // journal must not keep an unreachable old payload on the peer.
        l.access(&a, |db| asset(db, "chat", "pic:picture", b"replacement"))
            .unwrap();
        assert!(run(&l, &a, "chat", true, &send).unwrap());
        assert!(run(&r, &b, "chat", false, &send).unwrap());
        r.access(&b, |db| {
            assert_eq!(
                load_asset(db, "chat", "pic:picture")?.unwrap(),
                b"replacement"
            );
            let count: i64 =
                db.query_row("SELECT count(*) FROM library_files", [], |row| row.get(0))?;
            assert_eq!(count, 1);
            Ok(())
        })
        .unwrap();
        add(&l, &a, "new-on-A");
        add(&r, &b, "new-on-B");
        run(&l, &a, "chat", true, &send).unwrap();
        assert!(run(&r, &b, "chat", true, &send).is_err());
        assert!(run(&r, &b, "chat", false, &send).is_err());
        assert_eq!(
            r.access(&b, |db| Index::load(db, "chat")).unwrap().rooms[0].turns[2].0,
            "new-on-B"
        );
        drop((l, r, m));
        for dir in [a, b, host] {
            fs::remove_dir_all(dir).unwrap()
        }
    }
}
