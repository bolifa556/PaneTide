//! Reference projection and temporary, user-invited exchanges. A cursor is a position, never a capability.
//! Recheck the caller, peer and upper bound for every page, including partial messages.
use super::*;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};

pub(super) fn grant(db: &mut Connection, q: &Query) -> rusqlite::Result<Value> {
    let tx = db.transaction()?;
    for id in &q.chats {
        let exists = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM turns WHERE chat=?1 AND room='' AND (?2 IS NULL OR turn=?2))",
            params![id,q.through], |r| r.get::<_,bool>(0),
        )?;
        if !exists {
            return Ok(json!(false));
        }
        if !q.request_id.is_empty() {
            tx.execute(
                "DELETE FROM live_refs WHERE created < unixepoch()-86400",
                [],
            )?;
            tx.execute(
                "DELETE FROM consultations WHERE created < unixepoch()-86400",
                [],
            )?;
            tx.execute("INSERT OR IGNORE INTO live_refs(source,target,peer,attempt,send) VALUES(?,?,?,?,?)",
              params![q.chat,id,q.peer,q.request_id,q.send_to.contains(id) && id != &q.chat])?;
            continue;
        }
        tx.execute(
            "INSERT OR IGNORE INTO grants(source,target,peer) VALUES(?,?,?)",
            params![q.chat, id, q.peer],
        )?;
        if let Some(end) = &q.through {
            tx.execute(
                "INSERT OR REPLACE INTO grant_limits VALUES(?,?,?,?)",
                params![q.chat, id, q.peer, end],
            )?;
        } else {
            // Only an explicit @ mention can make a reference follow the live thread.
            tx.execute(
                "DELETE FROM grant_limits WHERE source=? AND target=? AND peer=?",
                params![q.chat, id, q.peer],
            )?;
        }
    }
    tx.commit()?;
    Ok(json!(true))
}

#[derive(Clone, Serialize, Deserialize)]
struct Position {
    scope: String,
    seq: i64,
    index: usize,
    offset: usize,
    query: String,
    single: bool,
    #[serde(default)]
    tools: bool,
}

impl Position {
    fn encode(&self) -> String {
        URL_SAFE_NO_PAD.encode(serde_json::to_vec(self).unwrap())
    }
}

// The opt-in projection exposes only finished operations. Never serialize
// raw protocol arguments, approval forms, captures or other chat lookups.
fn visible_item(e: &Value, tools: bool) -> Option<(&'static str, std::borrow::Cow<'_, str>)> {
    let kind = e["kind"].as_str()?;
    if let Some(body) = msgtext(e) {
        return Some((
            if kind == "userMessage" {
                "user"
            } else {
                "assistant"
            },
            body.into(),
        ));
    }
    if !tools || !matches!(e["status"].as_str(), Some("completed" | "failed")) {
        return None;
    }
    let summary = kind == "contextCompaction";
    if !summary
        && !matches!(
            kind,
            "commandExecution"
                | "fileChange"
                | "turnDiff"
                | "webSearch"
                | "plan"
                | "dynamicToolCall"
                | "mcpToolCall"
        )
    {
        return None;
    }
    let label = e["text"].as_str().unwrap_or("");
    let clean = |raw: &str| {
        if raw.contains("-----BEGIN ") || raw.contains("<panetide-context>") {
            return String::new();
        }
        raw.lines()
            .filter(|line| {
                let line = line.to_lowercase();
                ![
                    "bearer ",
                    "authorization:",
                    "authorization=",
                    "cookie:",
                    "password",
                    "passwd",
                    "token=",
                    "token:",
                    "token\"",
                    "token ",
                    "secret",
                    "api_key",
                    "api-key",
                    "apikey",
                    "sk-",
                    "github_pat_",
                    "ghp_",
                    ";base64,",
                    "密码",
                    "密钥",
                    "令牌",
                    "access_key",
                    "://",
                ]
                .iter()
                .any(|key| line.contains(key))
            })
            .collect::<Vec<_>>()
            .join("\n")
    };
    if summary {
        if e["truncated"] == true {
            return None;
        }
        let text = clean(e["output"].as_str()?);
        return (!text.trim().is_empty()).then_some(("summary", text.into()));
    }
    let mut text = format!("{} · {}", kind, e["status"].as_str()?);
    let lower = label.to_lowercase();
    if !matches!(kind, "dynamicToolCall" | "mcpToolCall")
        && !lower
            .split(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '_' | '-' | '.'))
            .any(|word| matches!(word, "pt" | "pt.exe"))
        && !matches!(
            e["action"].as_str(),
            Some("chat" | "chat_send" | "chat_wait" | "browser" | "desktop")
        )
    {
        for part in [Some(label), e["output"].as_str()].into_iter().flatten() {
            let part = clean(part);
            if !part.is_empty() {
                text.push('\n');
                text.push_str(&part)
            }
        }
        if let Some(changes) = e["changes"].as_array() {
            for c in changes {
                for part in ["path", "diff"] {
                    if let Some(s) = c[part].as_str() {
                        text.push('\n');
                        text.push_str(&clean(s))
                    }
                }
            }
        }
    }
    Some(("tool", text.into()))
}

pub(super) fn dialogue(
    db: &Connection,
    source: &str,
    peer: &str,
    args: &Value,
) -> rusqlite::Result<Value> {
    let target = args["id"].as_str().unwrap_or("");
    let scope = db
        .query_row(
            "SELECT r.complete,CASE WHEN l.through_turn IS NULL THEN ?4 ELSE t.seq END,
                coalesce(t.digest,CAST(r.revision AS TEXT))
         FROM (SELECT source,target,peer FROM grants UNION SELECT source,target,peer FROM live_refs
                WHERE created>=unixepoch()-86400) g JOIN rooms r ON r.chat=g.target AND r.room=''
         LEFT JOIN grant_limits l ON l.source=g.source AND l.target=g.target AND l.peer=g.peer
           AND NOT EXISTS(SELECT 1 FROM live_refs WHERE source=g.source AND target=g.target AND peer=g.peer
                 AND created>=unixepoch()-86400)
         LEFT JOIN turns t ON t.chat=g.target AND t.room='' AND t.turn=l.through_turn
         WHERE g.source=?1 AND g.target=?2 AND g.peer=?3",
            params![source, target, peer, i64::MAX],
            |r| {
                Ok((
                    r.get::<_, bool>(0)?,
                    r.get::<_, Option<i64>>(1)?,
                    r.get::<_, String>(2)?,
                ))
            },
        )
        .optional()?;
    let Some((complete, Some(end), version)) = scope else {
        return Ok(Value::Null);
    };
    let limit = args["last"].as_u64().unwrap_or(10).clamp(1, 100) as usize;
    // A continuation can query the same journal while writing new tool
    // rows. Changes beyond its immutable cutoff must not break pagination.
    let scope =
        replica::digest(&serde_json::to_vec(&(source, peer, target, end, version)).unwrap());
    // A manual compaction or a tool-only block occupies a storage sequence
    // but has no public exchange. Reuse the text index, including after a
    // prepend or rollback. Never parse every past tool result to number a page.
    let numbers = db
        .prepare_cached(
            "SELECT t.seq FROM turns t WHERE t.chat=? AND t.room='' AND t.seq<=?
         AND EXISTS(SELECT 1 FROM words WHERE rowid=t.rowid) ORDER BY t.seq",
        )?
        .query_map(params![target, end], |row| row.get::<_, i64>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    if args["meta"] == true {
        return Ok(json!({"id":target,"complete":complete,"turns":numbers.len(),"revision":scope}));
    }
    let locate = |turn: i64| {
        usize::try_from(turn.checked_sub(1)?)
            .ok()
            .and_then(|i| numbers.get(i).copied())
    };
    let mut pos = Position {
        scope,
        seq: end,
        index: 0,
        offset: 0,
        query: args["query"].as_str().unwrap_or("").trim().to_lowercase(),
        single: false,
        tools: args["tools"] == true,
    };
    if let Some(cursor) = args["cursor"].as_str() {
        let parsed = URL_SAFE_NO_PAD
            .decode(cursor)
            .ok()
            .and_then(|bytes| serde_json::from_slice::<Position>(&bytes).ok());
        let Some(saved) = parsed.filter(|p| p.scope == pos.scope && p.seq <= end) else {
            return Ok(json!({"error":"续读位置已失效，请重新查阅对话"}));
        };
        pos = saved;
    } else if let Some(turn) = args["turn"].as_i64() {
        let Some(seq) = locate(turn) else {
            return Ok(json!({"error":"未找到该轮对话"}));
        };
        pos.seq = seq;
        pos.single = true;
    } else if let Some(before) = args["before"].as_i64() {
        // Turns prepended during native paging can have zero or negative
        // storage sequences. Public turn numbers always start at one.
        pos.seq = if before <= 0 || args["legacySeq"] == true {
            end.min(before.saturating_sub(1))
        } else {
            locate(before).map(|s| s.saturating_sub(1)).unwrap_or(end)
        };
    }
    if pos.query.len() > 4096 {
        return Ok(json!({"error":"关键词过长"}));
    }
    // Reuse the existing trigram index for longer literals. Always
    // recheck each visible message; FTS also includes commentary.
    let indexed =
        pos.query.chars().count() >= 3 && !pos.query.contains('\0') && !pos.single && !pos.tools;
    let mut stmt = db.prepare_cached(if indexed {
        "SELECT t.seq,t.data FROM words JOIN turns t ON t.rowid=words.rowid
        WHERE t.chat=?1 AND t.room='' AND t.seq<=?2 AND words MATCH ?3 ORDER BY t.seq DESC"
    } else {
        "SELECT seq,data FROM turns WHERE chat=?1 AND room='' AND seq<=?2 AND (?3 IS NULL OR seq=?2) ORDER BY seq DESC"
    })?;
    let filter = if indexed {
        Some(format!("\"{}\"", pos.query.replace('"', "\"\"")))
    } else {
        pos.single.then(String::new)
    };
    let mut rows = stmt.query(params![target, pos.seq, filter])?;
    let mut turns = vec![];
    let mut before = None;
    let mut next = None;
    let mut budget: usize = 96_000;
    while let Some(row) = rows.next()? {
        let seq: i64 = row.get(0)?;
        if pos.single && seq != pos.seq {
            break;
        }
        let turn = match numbers.binary_search(&seq) {
            Ok(index) => Some(index as i64 + 1),
            Err(_) if pos.tools => None,
            _ => continue,
        };
        let items: Vec<Value> = serde_json::from_str(&row.get::<_, String>(1)?)
            .map_err(|_| rusqlite::Error::InvalidQuery)?;
        let visible: Vec<_> = items
            .iter()
            .filter(|e| e["phase"] != "commentary")
            .filter_map(|e| visible_item(e, pos.tools))
            .map(|(role, text)| {
                let matched = !pos.query.is_empty() && text.to_lowercase().contains(&pos.query);
                (role, text, matched)
            })
            .collect();
        if visible.is_empty() || (!pos.query.is_empty() && !visible.iter().any(|m| m.2)) {
            continue;
        }
        if turns.len() >= limit || budget < 256 {
            next = Some(
                Position {
                    seq,
                    index: 0,
                    offset: 0,
                    ..pos.clone()
                }
                .encode(),
            );
            break;
        }
        let mut messages = vec![];
        let first = if seq == pos.seq { pos.index } else { 0 };
        for (i, (role, text, matched)) in visible.into_iter().enumerate().skip(first) {
            let start = if seq == pos.seq && i == first {
                pos.offset
            } else {
                0
            };
            if start >= text.len() || !text.is_char_boundary(start) {
                return Ok(json!({"error":"无效的续读位置"}));
            }
            if budget < 256 {
                next = Some(
                    Position {
                        seq,
                        index: i,
                        offset: start,
                        ..pos.clone()
                    }
                    .encode(),
                );
                break;
            }
            let mut stop = text.len().min(start + budget.min(48_000));
            while !text.is_char_boundary(stop) {
                stop -= 1
            }
            let mut message = json!({"role":role,"text":&text[start..stop],"turn":turn,"index":i});
            if matched {
                message["matched"] = json!(true)
            }
            if start > 0 {
                message["offset"] = json!(start)
            }
            if stop < text.len() {
                message["truncated"] = json!(true);
                next = Some(
                    Position {
                        seq,
                        index: i,
                        offset: stop,
                        ..pos.clone()
                    }
                    .encode(),
                );
            }
            budget = budget.saturating_sub(stop - start + 128);
            messages.push(message);
            if next.is_some() {
                break;
            }
        }
        turns.push(messages);
        if next.is_some() || pos.single {
            before = None;
            break;
        }
        before = if args["legacySeq"] == true {
            Some(seq)
        } else {
            turn
        };
    }
    if next.is_none() {
        before = None
    }
    turns.reverse();
    Ok(
        json!({"messages":turns.into_iter().flatten().collect::<Vec<_>>(),
        "before":before,"nextCursor":next,"complete":complete}),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn search_uses_public_numbers_after_prepend() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(SCHEMA).unwrap();
        let query = |v| serde_json::from_value::<Query>(v).unwrap();
        let row = |n| json!({"id":format!("turn-{n}"),"items":[{"kind":"userMessage","text":format!("你好第{n}轮")},{"kind":"agentMessage","text":"已完成"}]});
        apply(&mut db, &query(json!({"chat":"a","turns":[row(3),row(4)]}))).unwrap();
        apply(
            &mut db,
            &query(json!({"chat":"a","turns":[row(1),row(2)],"prepend":true})),
        )
        .unwrap();
        grant(&mut db, &query(json!({"chat":"b","chats":["a"]}))).unwrap();
        let page = dialogue(
            &db,
            "b",
            "",
            &json!({"id":"a","query":"你好第","before":3,"last":1}),
        )
        .unwrap();
        assert_eq!(page["messages"][0]["text"], "你好第2轮");
        assert_eq!(page["messages"][0]["turn"], 2);
        assert_eq!(page["messages"][0]["matched"], true);
        assert_eq!(page["messages"][1]["text"], "已完成");
        assert_eq!(page["before"], 2);
        let older = dialogue(&db, "b", "", &json!({"id":"a","cursor":page["nextCursor"]})).unwrap();
        assert_eq!(older["messages"][0]["turn"], 1);
        assert_eq!(older["nextCursor"], Value::Null);
    }
    #[test]
    fn public_numbers_skip_independent_compaction_and_tool_events() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(SCHEMA).unwrap();
        let q = |v| serde_json::from_value::<Query>(v).unwrap();
        apply(&mut db, &q(json!({"chat":"a","turns":[
            {"id":"start","items":[{"kind":"userMessage","text":"第一问"}]},
            {"id":"compact","items":[{"kind":"contextCompaction","text":"压缩","output":"原生摘要","status":"completed"}]},
            {"id":"task","items":[{"kind":"commandExecution","text":"echo"},
                {"kind":"agentMessage","phase":"commentary","text":"查阅资料"}]},
            {"id":"end","items":[{"kind":"userMessage","text":"第二问"},{"kind":"agentMessage","text":"第二答"}]}
        ]}))).unwrap();
        grant(&mut db, &q(json!({"chat":"b","chats":["a"]}))).unwrap();
        let read = |args: Value| dialogue(&db, "b", "", &args).unwrap();
        let second = read(json!({"id":"a","turn":2}));
        assert_eq!(second["messages"][1]["text"], "第二答");
        assert_eq!(
            read(json!({"id":"a","before":2}))["messages"][0]["text"],
            "第一问"
        );
        assert_eq!(
            read(json!({"id":"a","query":"第二问"}))["messages"][1]["turn"],
            2
        );
        assert_eq!(read(json!({"id":"a","last":1}))["before"], 2);
        assert!(read(json!({"id":"a","turn":3}))["error"].is_string());
        assert_eq!(read(json!({"id":"a","meta":true}))["turns"], 2);
        let details = read(json!({"id":"a","tools":true}));
        assert_eq!(details["messages"][1]["role"], "summary");
        assert_eq!(details["messages"][1]["turn"], Value::Null);
        assert!(details.to_string().contains("原生摘要"));
        assert!(!read(json!({"id":"a"})).to_string().contains("原生摘要"));
        let command = json!({"kind":"commandExecution","text":"npm test","status":"completed","output":"ok\npassword=private\ndone"});
        let result = visible_item(&command, true).unwrap().1;
        assert!(result.contains("ok\ndone") && !result.contains("private"));
        let nested = json!({"kind":"commandExecution","text":"'/bin/pt'\nchat abc","status":"completed","output":"other chat"});
        assert!(!visible_item(&nested, true)
            .unwrap()
            .1
            .contains("other chat"));
    }
    #[test]
    fn continuous_turns_include_answer_and_obey_cut() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(SCHEMA).unwrap();
        let query = |v| serde_json::from_value::<Query>(v).unwrap();
        let long = "标记🙂".repeat(21000);
        let turn = |id: &str, q: &str, a: &str| {
            json!({"id":id,"items":[
            {"kind":"userMessage","text":q},
            {"kind":"commandExecution","text":"private"},
            {"kind":"agentMessage","text":a}]})
        };
        apply(&mut db,&query(json!({"chat":"a","turns":[turn("a","first","ok"),turn("b",&long,"answer"),turn("c","future","more")],"complete":true}))).unwrap();
        let request = |args: Value| {
            let mut args = args;
            args["id"] = json!("a");
            args
        };
        grant(
            &mut db,
            &query(json!({"chat":"b","chats":["a"],"through":"b"})),
        )
        .unwrap();
        let mut page = dialogue(&db, "b", "", &request(json!({"query":"标记"}))).unwrap();
        let first = page["nextCursor"].clone();
        apply(
            &mut db,
            &query(json!({"chat":"a","turns":[turn("d","later","tool")]})),
        )
        .unwrap();
        let mut text = String::new();
        for _ in 0..8 {
            for msg in page["messages"].as_array().unwrap() {
                assert_eq!(msg["turn"], 2);
                text.push_str(msg["text"].as_str().unwrap());
            }
            if page["nextCursor"].is_null() {
                break;
            }
            page = dialogue(&db, "b", "", &request(json!({"cursor":page["nextCursor"]}))).unwrap();
        }
        assert_eq!(text, format!("{long}answer"));
        assert!(dialogue(&db, "b", "", &request(json!({"turn":3}))).unwrap()["error"].is_string());
        assert_eq!(
            dialogue(&db, "b", "", &request(json!({"turn":1}))).unwrap()["messages"][1]["text"],
            "ok"
        );
        assert!(
            dialogue(&db, "b", "other", &request(json!({"cursor":first})))
                .unwrap()
                .is_null()
        );
        apply(
            &mut db,
            &query(json!({"chat":"a","until":"b","turns":[turn("new","changed","reply")]})),
        )
        .unwrap();
        assert!(dialogue(&db, "b", "", &request(json!({"cursor":first})))
            .unwrap()
            .is_null());
        grant(&mut db, &query(json!({"chat":"b","chats":["a"]}))).unwrap();
        assert!(
            dialogue(&db, "b", "", &request(json!({"cursor":first}))).unwrap()["error"].is_string()
        );
        assert_eq!(
            dialogue(&db, "b", "", &request(json!({"turn":2}))).unwrap()["messages"][0]["text"],
            "changed"
        );
    }
}

// These updates are accepted only through the app IPC. A pt caller can
// neither claim a different chat's input nor manufacture its completion.
pub(super) fn update(db: &mut Connection, q: &Query) -> rusqlite::Result<Value> {
    let tx = db.transaction()?;
    let result = match q.op.as_str() {
        "finishReference" => {
            if q.status == "accepted" {
                tx.execute("INSERT OR IGNORE INTO grants(source,target,peer)
                   SELECT source,target,peer FROM live_refs WHERE source=? AND peer=? AND attempt=?",
                   params![q.chat,q.peer,q.request_id])?;
                tx.execute(
                    "DELETE FROM grant_limits WHERE source=? AND peer=? AND target IN
                   (SELECT target FROM live_refs WHERE source=?1 AND peer=?2 AND attempt=?3)",
                    params![q.chat, q.peer, q.request_id],
                )?;
            } else {
                if q.status == "closed" {
                    tx.execute("UPDATE consultations SET stopped=1 WHERE source=? AND peer=? AND attempt=? AND state IN ('pending','queued','working')",
                        params![q.chat,q.peer,q.request_id])?;
                }
                tx.execute(
                    "DELETE FROM live_refs WHERE source=? AND peer=? AND attempt=?",
                    params![q.chat, q.peer, q.request_id],
                )?;
            }
            Value::Null
        }
        "cancelWait" => {
            tx.execute("UPDATE consultations SET stopped=1 WHERE source=? AND peer=? AND (?3='' OR attempt=?3) AND state IN ('pending','queued','working','approval','question')",
              params![q.chat,q.peer,q.request_id])?;
            Value::Null
        }
        "claimMessage" => {
            let item=tx.query_row("SELECT source,target,body FROM consultations WHERE id=? AND state='pending' AND created>unixepoch()-30", [&q.request_id],
               |r|Ok(json!({"id":q.request_id,"source":r.get::<_,String>(0)?,"target":r.get::<_,String>(1)?,"text":r.get::<_,String>(2)?}))).optional()?;
            if item.is_some() {
                tx.execute(
                    "UPDATE consultations SET state='queued' WHERE id=?",
                    [&q.request_id],
                )?;
            }
            item.unwrap_or(Value::Null)
        }
        "reportMessage" => {
            if !matches!(
                &*q.status,
                "queued"
                    | "mixed"
                    | "no_reply"
                    | "working"
                    | "approval"
                    | "question"
                    | "completed"
                    | "interrupted"
                    | "failed"
                    | "unavailable"
                    | "uncertain"
            ) {
                return Err(rusqlite::Error::InvalidQuery);
            }
            let reply = if q.status == "completed" {
                q.query.chars().take(96001).collect::<String>()
            } else {
                String::new()
            };
            let count = tx.execute(
                "UPDATE consultations SET state=?1,reply=?2,revision=revision+1 WHERE id=?3 AND target=?4
              AND state IN ('queued','working','approval','question')",
                params![q.status, reply, q.request_id, q.chat],
            )?;
            json!(count == 1)
        }
        _ => return Err(rusqlite::Error::InvalidQuery),
    };
    tx.commit()?;
    Ok(result)
}

pub(super) fn consult(
    db: &mut Connection,
    source: &str,
    peer: &str,
    args: &Value,
) -> rusqlite::Result<Value> {
    let target = args["id"].as_str().unwrap_or_default();
    let error = |s: &str| Ok(json!({"error":s}));
    if target == source || target.is_empty() {
        return error("请选择其他对话");
    }
    if let Some(body) = args["send"].as_str() {
        if args["wait"] == true {
            return error("发送和等待不能同时进行");
        }
        if body.trim().is_empty() || body.len() > 32768 || body.contains('\0') {
            return error("消息为空或过长");
        }
        let tx = db.transaction()?;
        let attempt = tx
            .query_row(
                "SELECT attempt FROM live_refs WHERE source=? AND target=? AND peer=? AND send=1
          AND created>=unixepoch()-86400 ORDER BY created DESC LIMIT 1",
                params![source, target, peer],
                |r| r.get::<_, String>(0),
            )
            .optional()?;
        let Some(attempt) = attempt else {
            return error("请在当前消息中用 @ 选择目标对话");
        };
        tx.execute(
            "DELETE FROM consultations WHERE created<unixepoch()-86400",
            [],
        )?;
        tx.execute("UPDATE consultations SET state='unavailable' WHERE state='pending' AND created<=unixepoch()-30",[])?;
        // A retry reuses its receipt. Text equality does not imply a retry.
        let id = if args["request"].is_null() {
            uuid::Uuid::new_v4().to_string()
        } else {
            let Some(ticket) = args["request"]
                .as_str()
                .and_then(|t| uuid::Uuid::parse_str(t).ok())
            else {
                return error("无效的消息请求");
            };
            let ticket = ticket.to_string();
            if let Some((same,state))=tx.query_row("SELECT source=? AND target=? AND peer=? AND attempt=? AND body=?,state FROM consultations WHERE id=?",
                params![source,target,peer,attempt,body,ticket],|r|Ok((r.get::<_,bool>(0)?,r.get::<_,String>(1)?))).optional()?{
                if !same {return error("消息请求编号已使用")}
                return Ok(json!({"request":ticket,"state":state}))
            }
            ticket
        };
        let blocked=tx.query_row("WITH RECURSIVE path(id) AS (SELECT ?1 UNION
          SELECT target FROM consultations JOIN path ON source=path.id WHERE state IN ('pending','queued','working','approval','question'))
          SELECT EXISTS(SELECT 1 FROM path WHERE id=?2)",params![target,source],|r|r.get::<_,bool>(0))?;
        if blocked {
            return error("对话正在等待当前请求，无法循环投递");
        }
        tx.execute("INSERT INTO consultations(id,source,target,peer,attempt,body,state) VALUES(?,?,?,?,?,?,'pending')",
            params![id,source,target,peer,attempt,body])?;
        tx.commit()?;
        return Ok(json!({"request":id,"state":"pending"}));
    }
    if args["wait"] != true {
        return error("无效的对话请求");
    }
    let ticket = args["request"].as_str();
    // A receipt is not a capability. Recheck both ends after every wake-up.
    if !args["request"].is_null() && ticket.is_none() {
        return error("无效的消息请求");
    }
    let row=db.query_row("SELECT id,state,reply,stopped,unixepoch()-created,revision FROM consultations
      WHERE source=? AND target=? AND peer=? AND (?4 IS NULL OR id=?4) AND created>=unixepoch()-86400 ORDER BY rowid DESC LIMIT 1",
      params![source,target,peer,ticket],|r|Ok((r.get::<_,String>(0)?,r.get::<_,String>(1)?,r.get::<_,Option<String>>(2)?,r.get::<_,bool>(3)?,r.get::<_,i64>(4)?,r.get::<_,u64>(5)?))).optional()?;
    let Some((id, mut state, reply, stopped, elapsed, cursor)) = row else {
        return error("没有找到对应的消息请求");
    };
    if state == "pending" && elapsed >= 30 {
        state = "unavailable".into();
        db.execute(
            "UPDATE consultations SET state='unavailable' WHERE id=?",
            [&id],
        )?;
    }
    if stopped {
        db.execute("UPDATE consultations SET stopped=0 WHERE id=?", [&id])?;
        if matches!(
            &*state,
            "pending" | "queued" | "working" | "approval" | "question"
        ) {
            state = "wait_interrupted".into();
        }
    }
    let mut value = json!({"request":id,"state":state,"cursor":cursor});
    if let Some(mut text) = reply.filter(|_| state == "completed") {
        if let Some((end, _)) = text.char_indices().nth(96000) {
            text.truncate(end);
            value["truncated"] = json!(true);
        }
        value["reply"] = json!(text);
    }
    Ok(value)
}

#[cfg(test)]
mod consultation_tests {
    use super::*;
    fn q(v: Value) -> Query {
        serde_json::from_value(v).unwrap()
    }
    #[test]
    fn collaboration_is_scoped_reversible_and_idempotent() {
        let mut db = Connection::open_in_memory().unwrap();
        db.execute_batch(SCHEMA).unwrap();
        for id in ["a", "b"] {
            apply(&mut db,&q(json!({"op":"write","chat":id,"turns":[{"id":"turn","items":[{"id":"1","kind":"userMessage","text":"ask"}]}]}))).unwrap();
        }
        let send = json!({"send":"hello","id":"b","request":uuid::Uuid::new_v4()});
        let mut grant_args = json!({"chat":"a","chats":["b"],"peer":"mac","requestId":"one"});
        grant(&mut db, &q(grant_args.clone())).unwrap();
        assert!(consult(&mut db, "a", "mac", &send).unwrap()["error"].is_string());
        update(&mut db,&q(json!({"op":"finishReference","chat":"a","requestId":"one","peer":"mac","status":"release"}))).unwrap();
        assert_eq!(
            dialogue(&db, "a", "mac", &json!({"id":"b"})).unwrap(),
            Value::Null
        );
        grant_args["sendTo"] = json!(["b"]);
        grant(&mut db, &q(grant_args)).unwrap();
        assert!(consult(&mut db, "a", "other", &send).unwrap()["error"].is_string());
        let order = consult(&mut db, "a", "mac", &send).unwrap();
        assert_eq!(order, consult(&mut db, "a", "mac", &send).unwrap());
        let id = &order["request"];
        let distinct = consult(&mut db, "a", "mac", &json!({"send":"hello","id":"b"})).unwrap();
        assert_ne!(&distinct["request"], id);
        let claim = q(json!({"op":"claimMessage","requestId":id}));
        assert_eq!(update(&mut db, &claim).unwrap()["text"], "hello");
        assert_eq!(update(&mut db, &claim).unwrap(), Value::Null);
        grant(
            &mut db,
            &q(json!({"chat":"b","chats":["a"],"sendTo":["a"],"requestId":"reverse"})),
        )
        .unwrap();
        assert!(
            consult(&mut db, "b", "", &json!({"send":"loop","id":"a"})).unwrap()["error"]
                .is_string()
        );
        let wait = json!({"wait":true,"id":"b","request":id});
        assert!(consult(&mut db, "a", "other", &wait).unwrap()["error"].is_string());
        for status in ["working", "approval", "working", "completed"] {
            update(&mut db,&q(json!({"op":"reportMessage","chat":"b","requestId":id,"status":status,"query":"answer"}))).unwrap();
            assert_eq!(
                consult(&mut db, "a", "mac", &wait).unwrap()["state"],
                status
            );
        }
        assert_eq!(
            consult(&mut db, "a", "mac", &wait).unwrap()["reply"],
            "answer"
        );
    }

    #[test]
    fn waiting_releases_storage_and_only_interrupts_the_waiter() {
        let lib = Library::default();
        let root = super::super::tests::root();
        lib.access(&root,|db|db.execute("INSERT INTO consultations(id,source,target,peer,attempt,body,state) VALUES('one','a','b','','x','hello','working')",[])).unwrap();
        let args = json!({"id":"b","wait":true,"timeout":2,"request":"one"});
        std::thread::scope(|scope| {
            let waiter = scope.spawn(|| lib.wait_for_reply(&root, "a", "", args.clone()).unwrap());
            lib.access(&root, |db| {
                update(db, &q(json!({"op":"cancelWait","chat":"a"})))
            })
            .unwrap();
            lib.changed.notify_all();
            assert_eq!(waiter.join().unwrap()["state"], "wait_interrupted");
        });
        let result = lib
            .wait_for_reply(&root, "a", "", json!({"id":"b","wait":true,"timeout":1}))
            .unwrap();
        assert_eq!(result["timeout"], true);
        assert_eq!(result["state"], "working");
        lib.access(&root,|db|update(db,&q(json!({"op":"reportMessage","chat":"b","requestId":"one","status":"completed","query":"字".repeat(96001)})))).unwrap();
        let response = lib.wait_for_reply(&root, "a", "", args).unwrap();
        assert_eq!(response["truncated"], true);
        assert_eq!(response["reply"].as_str().unwrap().chars().count(), 96000);
        lib.access(&root,|db|db.execute("INSERT INTO consultations(id,source,target,peer,attempt,body,state) VALUES('two','a','c','','z','hello','working')",[])).unwrap();
        let poll = lib
            .wait_for_reply(&root, "a", "", json!({"id":"c","wait":true,"timeout":0}))
            .unwrap();
        assert_eq!(poll["state"], "working");
        assert!(poll["timeout"].is_null());
        let multi = lib
            .wait_for_reply(
                &root,
                "a",
                "",
                json!({"id":"c","also":["b"],"wait":true,"timeout":0}),
            )
            .unwrap();
        assert_eq!(multi["target"], "b");
        assert_eq!(multi["state"], "completed");
        assert!(lib
            .wait_for_reply(
                &root,
                "a",
                "",
                json!({"id":"c","also":["c"],"wait":true,"timeout":0})
            )
            .is_err());
        lib.access(&root, |db| {
            update(
                db,
                &q(json!({"op":"reportMessage","chat":"c","requestId":"two","status":"approval"})),
            )
        })
        .unwrap();
        let approval = lib
            .wait_for_reply(
                &root,
                "a",
                "",
                json!({"id":"c","wait":true,"timeout":0,"request":"two","after":poll["cursor"]}),
            )
            .unwrap();
        assert_eq!(approval["state"], "approval");
        assert_ne!(approval["cursor"], poll["cursor"]);
        lib.access(&root, |db| {
            update(
                db,
                &q(json!({"op":"reportMessage","chat":"c","requestId":"two","status":"working"})),
            )
        })
        .unwrap();
        let change=lib.wait_for_reply(&root,"a","",json!({"id":"c","wait":true,"timeout":1,"request":"two","after":approval["cursor"]})).unwrap();
        assert_eq!(change["state"], "working");
        assert!(change["timeout"].is_null());
        drop(lib);
        std::fs::remove_dir_all(root).unwrap();
    }
}
