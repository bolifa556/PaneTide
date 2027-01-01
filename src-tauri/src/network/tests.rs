use super::*;
use crate::terminal::Open;
use tokio::{
    net::{TcpListener, TcpStream},
    time::timeout,
};
pub(super) struct Temp(Arc<Node>);
impl Temp {
    pub(super) fn new() -> Self {
        let node = Node::open(std::env::temp_dir().join(Uuid::new_v4().to_string())).unwrap();
        // Loopback only. Never advertise the disposable identities on a real LAN.
        node.lan_running.store(true, Ordering::Relaxed);
        node.internet.worker.store(true, Ordering::Relaxed);
        Self(node)
    }
}
impl std::ops::Deref for Temp {
    type Target = Arc<Node>;
    fn deref(&self) -> &Self::Target {
        &self.0
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        self.shutdown();
        let _ = std::fs::remove_dir_all(&self.station.dir);
    }
}
fn pair(a: &Temp, b: &Temp) {
    for n in [a, b] {
        n.station
            .update(|s| {
                s.username.get_or_insert_with(|| "fixture".into());
                Ok(())
            })
            .unwrap();
    }
    let offer = pair::Pair::new(None).unwrap();
    let code = offer.code.to_string();
    *a.pair.lock().unwrap() = Some(pair::Pair::new(Some(code)).unwrap());
    *b.pair.lock().unwrap() = Some(offer);
}
async fn pipe() -> (TcpStream, TcpStream) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let (a, b) = tokio::join!(
        TcpStream::connect(listener.local_addr().unwrap()),
        listener.accept()
    );
    (a.unwrap(), b.unwrap().0)
}
pub(super) async fn connect(
    a: &Arc<Node>,
    b: &Arc<Node>,
    kind: PathKind,
    auth: bool,
) -> (Result<(), String>, Result<(), String>) {
    let (c, s) = pipe().await;
    let (r, w) = c.into_split();
    let (rr, ww) = s.into_split();
    let first = if auth {
        a.pairing(true).unwrap()
    } else {
        secure::Auth::Known
    };
    let second = if auth {
        b.pairing(false).unwrap()
    } else {
        secure::Auth::Known
    };
    tokio::join!(
        a.link(r, w, true, kind, first, None),
        b.link(rr, ww, false, kind, second, None)
    )
}
async fn wait(ok: impl Fn() -> bool) {
    timeout(Duration::from_secs(5), async {
        while !ok() {
            tokio::time::sleep(Duration::from_millis(20)).await
        }
    })
    .await
    .expect("state transition timed out")
}
pub(super) async fn establish(a: &Temp, b: &Temp) {
    pair(a, b);
    let (left, right) = connect(a, b, PathKind::Lan, true).await;
    left.unwrap();
    right.unwrap();
}
#[tokio::test]
async fn wrong_code_expiry_identity_change_and_revoke_fail_closed() {
    let a = Temp::new();
    let b = Temp::new();
    pair(&a, &b);
    let mut old = b.pair.lock().unwrap().take().unwrap();
    old.deadline = Instant::now();
    assert!(!old.valid());
    *b.pair.lock().unwrap() = Some(pair::Pair::new(None).unwrap());
    let (left, right) = connect(&a, &b, PathKind::Lan, true).await;
    assert!(left.is_err() && right.is_err());
    assert!(a.book.lock().unwrap().peers.is_empty());
    establish(&a, &b).await;
    assert!(a.pairing(true).is_err());
    let stranger = Temp::new();
    let (left, right) = connect(&a, &stranger, PathKind::Lan, false).await;
    assert!(left.is_err() && right.is_err());
    a.forget(&b.station.id).unwrap();
    let (left, right) = connect(&a, &b, PathKind::Lan, false).await;
    assert!(left.is_err() && right.is_err());
    assert!(a.book.lock().unwrap().peers.is_empty());
}
#[tokio::test]
async fn two_devices_can_use_real_native_pty_and_revoke_sharing() {
    let a = Temp::new();
    let b = Temp::new();
    let key = b.station.test_program();
    establish(&a, &b).await;
    assert!(a.lookup(&b.station.id).unwrap().agents.is_empty());
    b.station
        .update(|c| {
            c.share_agents = true;
            c.instructions = Some("中文".into());
            c.modified = profile::now();
            Ok(())
        })
        .unwrap();
    b.publish();
    b.publish_prompt();
    wait(|| {
        a.lookup(&b.station.id)
            .is_some_and(|i| !i.agents.is_empty())
            && a.station.config().instructions.as_deref() == Some("中文")
    })
    .await;
    let binding = station::Binding {
        node: b.station.id.clone(),
        program: key,
    };
    let req = Open {
        chat_id: Uuid::new_v4(),
        channel_id: Uuid::new_v4(),
        rows: 28,
        cols: 88,
        takeover: false,
        fresh: true,
        restore_only: false,
    };
    let owner = Uuid::new_v4();
    let output = Arc::new(Mutex::new(Vec::new()));
    let target = output.clone();
    let closed = Arc::new(AtomicBool::new(false));
    let exit = closed.clone();
    a.attach_remote(
        owner,
        &binding,
        req,
        move |bytes| {
            target.lock().unwrap().extend(bytes);
            true
        },
        move |_| exit.store(true, Ordering::Release),
    )
    .unwrap();
    wait(|| String::from_utf8_lossy(&output.lock().unwrap()).contains("READY")).await;
    assert!(a.input(Uuid::new_v4(), req.channel_id, b"oops").is_none());
    a.resize(owner, req.channel_id, 35, 110).unwrap().unwrap();
    a.input(owner, req.channel_id, "你好\r".as_bytes())
        .unwrap()
        .unwrap();
    wait(|| String::from_utf8_lossy(&output.lock().unwrap()).contains("HOST:你好")).await;
    // Disconnect both paths while an independent host process is producing
    // output. Leave a portion in the client renderer's pending queue.
    let take = || String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
    a.ack(owner, req.channel_id, take().len().saturating_sub(4));
    a.input(owner, req.channel_id, b"delayed\r")
        .unwrap()
        .unwrap();
    wait(|| take().contains("STARTED")).await;
    a.best(&b.station.id).unwrap().close();
    wait(|| a.best(&b.station.id).is_none() && b.best(&a.station.id).is_none()).await;
    assert!(a
        .input(owner, req.channel_id, b"discard-me\r")
        .unwrap()
        .is_err());
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert!(!closed.load(Ordering::Acquire));
    assert!(!take().contains("FINISHED"));
    let (l, r) = connect(&a, &b, PathKind::Direct, false).await;
    l.unwrap();
    r.unwrap();
    wait(|| take().contains("FINISHED")).await;
    a.input(owner, req.channel_id, b"resumed\r")
        .unwrap()
        .unwrap();
    wait(|| take().contains("HOST:resumed")).await;
    for fragment in ["READY", "STARTED", "FINISHED", "HOST:你好", "HOST:resumed"] {
        assert_eq!(take().matches(fragment).count(), 1)
    }
    assert!(!take().contains("discard-me"));
    // Losing a primary with an already established alternate is immediate.
    let (l, r) = connect(&a, &b, PathKind::Lan, false).await;
    l.unwrap();
    r.unwrap();
    let current = a.best(&b.station.id).unwrap();
    current.close();
    wait(|| a.best(&b.station.id).is_some_and(|l| l.id != current.id)).await;
    wait(|| {
        a.input(owner, req.channel_id, b"other\r")
            .is_some_and(|r| r.is_ok())
    })
    .await;
    wait(|| take().contains("HOST:other")).await;
    assert_eq!(take().matches("HOST:other").count(), 1);
    b.station
        .update(|c| {
            c.share_agents = false;
            Ok(())
        })
        .unwrap();
    b.stop_shared();
    wait(|| closed.load(Ordering::Acquire)).await;
    assert!(a.input(owner, req.channel_id, b"late").is_none());
}
#[tokio::test]
async fn verified_server_credentials_pair_without_codes_and_reject_a_different_account() {
    let a = Temp::new();
    let b = Temp::new();
    async fn account(a: &Temp, b: &Temp, same: bool) -> (Result<(), String>, Result<(), String>) {
        let (c, s) = pipe().await;
        let (r, w) = c.into_split();
        let (rr, ww) = s.into_split();
        let aa = Uuid::new_v4();
        let bb = Uuid::new_v4();
        let client = secure::Auth::Account {
            key: zeroize::Zeroizing::new([42; 32]),
            device: b.station.id.clone(),
            owner: aa,
        };
        let server = secure::Auth::Account {
            key: zeroize::Zeroizing::new([if same { 42 } else { 36 }; 32]),
            device: a.station.id.clone(),
            owner: bb,
        };
        tokio::join!(
            a.link(
                r,
                w,
                true,
                PathKind::Server(aa),
                client,
                Some(b.station.id.clone())
            ),
            b.link(
                rr,
                ww,
                false,
                PathKind::Server(bb),
                server,
                Some(a.station.id.clone())
            )
        )
    }
    let (l, r) = account(&a, &b, false).await;
    assert!(l.is_err() && r.is_err());
    assert!(a.devices().is_empty() && b.devices().is_empty());
    let (l, r) = account(&a, &b, true).await;
    l.unwrap();
    r.unwrap();
    assert_eq!(a.devices().len(), 1);
    assert_eq!(a.best(&b.station.id).unwrap().kind.label(), "SSH 中转");
    a.forget(&b.station.id).unwrap();
    wait(|| b.best(&a.station.id).is_none()).await;
    let (l, _) = account(&a, &b, true).await;
    assert!(l.is_err());
    assert!(a.devices().is_empty());
}

#[tokio::test]
async fn native_cli_scoped_to_live_pty_lists_the_requester_but_not_unrelated_devices() {
    let a = Temp::new();
    let b = Temp::new();
    let c = Temp::new();
    let key = b.station.test_program();
    for (n, name) in [(&a, "desk-a"), (&b, "studio-b"), (&c, "lab-c")] {
        n.station
            .update(|s| {
                s.name = name.into();
                s.share_agents = true;
                Ok(())
            })
            .unwrap();
    }
    establish(&a, &b).await;
    establish(&c, &b).await;
    let bind = station::Binding {
        node: b.station.id.clone(),
        program: key,
    };
    let open = Open {
        chat_id: Uuid::new_v4(),
        channel_id: Uuid::new_v4(),
        rows: 22,
        cols: 88,
        takeover: false,
        fresh: true,
        restore_only: false,
    };
    let owner = Uuid::new_v4();
    let output = Arc::new(Mutex::new(String::new()));
    let buf = output.clone();
    a.attach_remote(
        owner,
        &bind,
        open,
        move |bytes| {
            buf.lock()
                .unwrap()
                .push_str(&String::from_utf8_lossy(&bytes));
            true
        },
        |_| {},
    )
    .unwrap();
    wait(|| output.lock().unwrap().contains("READY")).await;
    a.input(owner, open.channel_id, b"devices\r")
        .unwrap()
        .unwrap();
    timeout(Duration::from_secs(4), async {
        while !output.lock().unwrap().contains("desk-a") {
            tokio::time::sleep(Duration::from_millis(25)).await
        }
    })
    .await
    .unwrap_or_else(|_| panic!("test CLI did not respond: {}", output.lock().unwrap()));
    assert!(output.lock().unwrap().contains("studio-b"));
    assert!(!output.lock().unwrap().contains("lab-c"));
    a.forget(&b.station.id).unwrap();
    assert!(a.input(owner, open.channel_id, b"late").is_none());
}

#[tokio::test]
async fn authenticated_tool_request_rejects_unshared_plugins_and_no_arbitrary_command() {
    use crate::bridge::Call;
    let a = Temp::new();
    let b = Temp::new();
    b.station
        .update(|cfg| {
            cfg.name = "computer-b".into();
            Ok(())
        })
        .unwrap();
    establish(&a, &b).await;
    for tool in [
        "device_info",
        "terminal_connect",
        "server_ssh",
        "host",
        "devices",
        "desktop_apps",
    ] {
        let node = a.0.clone();
        let peer = b.station.id.clone();
        let response = tokio::task::spawn_blocking(move || {
            node.request(
                Uuid::new_v4(),
                &peer,
                Call {
                    tool: tool.into(),
                    args: json!({}),
                    chat_id: Uuid::new_v4(),
                },
            )
        })
        .await
        .unwrap();
        if tool == "device_info" {
            assert!(response.unwrap().text.contains("computer-b"))
        } else {
            assert!(response.is_err())
        }
    }
    assert!(a.resolve("computer-b").unwrap().is_some());
    a.station
        .update(|cfg| {
            cfg.name = "computer-b".into();
            Ok(())
        })
        .unwrap();
    assert!(a.resolve("computer-b").is_err());
    assert_eq!(a.resolve(&b.station.id).unwrap().unwrap().id, b.station.id);
}

#[test]
fn late_pair_failure_cannot_cancel_enrollment() {
    let a = Temp::new();
    let mut pair = pair::Pair::new(None).unwrap();
    let primary = Uuid::new_v4();
    let token = pair.token;
    pair.active = Some(primary);
    pair.name = Some("expected".into());
    *a.pair.lock().unwrap() = Some(pair);
    a.failed(token, Uuid::new_v4(), "late");
    assert!(a.pair.lock().unwrap().as_ref().unwrap().name.is_some());
    a.failed(token, primary, "connection closed");
    assert!(a.pair.lock().unwrap().as_ref().unwrap().name.is_none());
}

#[tokio::test]
async fn authorized_route_toggle_survives_restart_and_closes_only_the_selected_path() {
    let a = Temp::new();
    let b = Temp::new();
    establish(&a, &b).await;
    let (l, r) = connect(&a, &b, PathKind::Direct, false).await;
    assert!(l.is_err() && r.is_err());
    a.station
        .update(|s| {
            s.private_network = true;
            Ok(())
        })
        .unwrap();
    a.apply_policy();
    assert!(a.connected(&b.station.id, PathKind::Lan));
    let reopened = Node::open(a.station.dir.clone()).unwrap();
    assert!(reopened.direct_plans().is_empty());
    assert!(reopened.station.config().private_network);
    reopened.shutdown();
    let mut record = a.book.lock().unwrap().peers[&b.station.id].clone();
    a.forget(&b.station.id).unwrap();
    record.pin = [97u8; 32];
    assert!(a.remember(record, false).is_err());
}

#[tokio::test]
async fn prompt_ties_converge_without_overriding_newer_changes() {
    let a = Temp::new();
    let b = Temp::new();
    let now = profile::now();
    for (node, text) in [(&a, "one"), (&b, "two")] {
        node.station
            .update(|s| {
                s.modified = now;
                s.instructions = Some(text.into());
                Ok(())
            })
            .unwrap();
    }
    establish(&a, &b).await;
    wait(|| {
        a.station.config().instructions.as_deref() == Some("two")
            && a.station.config().modified == b.station.config().modified
    })
    .await;
    a.receive_prompt(now, "stale".into()).unwrap();
    assert_eq!(a.station.config().instructions.as_deref(), Some("two"));
    assert!(a.receive_prompt(now + 400_000, "future".into()).is_err());
    a.receive_prompt(now + 2, String::new()).unwrap();
    wait(|| b.station.config().instructions.as_deref() == Some("")).await;
}

#[tokio::test]
#[ignore = "two disposable endpoint identities through an explicitly selected SSH host"]
async fn live_ssh_relay() {
    use std::process::Stdio;
    let host = std::env::var("PANETIDE_TEST_HOST").unwrap();
    assert!(crate::ssh::safe_host(&host));
    let a = Temp::new();
    let b = Temp::new();
    let program = b.station.test_program();
    b.station
        .update(|s| {
            s.share_agents = true;
            Ok(())
        })
        .unwrap();
    establish(&a, &b).await;
    a.best(&b.station.id).unwrap().close();
    wait(|| a.best(&b.station.id).is_none() && b.best(&a.station.id).is_none()).await;
    let relay = || {
        tokio::process::Command::new("ssh")
            .args([
                "-T",
                "-oBatchMode=yes",
                "-oConnectTimeout=6",
                "-oStrictHostKeyChecking=yes",
                "--",
                &host,
                "cat",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap()
    };
    let mut ab = relay();
    let mut ba = relay();
    let kind = PathKind::Server(Uuid::new_v4());
    let (left, right) = tokio::join!(
        a.link(
            ba.stdout.take().unwrap(),
            ab.stdin.take().unwrap(),
            true,
            kind,
            secure::Auth::Known,
            None
        ),
        b.link(
            ab.stdout.take().unwrap(),
            ba.stdin.take().unwrap(),
            false,
            kind,
            secure::Auth::Known,
            None
        )
    );
    left.unwrap();
    right.unwrap();
    let owner = Uuid::new_v4();
    let req = Open {
        chat_id: Uuid::new_v4(),
        channel_id: Uuid::new_v4(),
        rows: 30,
        cols: 90,
        takeover: false,
        fresh: true,
        restore_only: false,
    };
    let output = Arc::new(Mutex::new(Vec::new()));
    let captured = output.clone();
    a.attach_remote(
        owner,
        &station::Binding {
            node: b.station.id.clone(),
            program,
        },
        req,
        move |bytes| {
            captured.lock().unwrap().extend(bytes);
            true
        },
        |_| {},
    )
    .unwrap();
    let text = || String::from_utf8_lossy(&output.lock().unwrap()).into_owned();
    wait(|| text().contains("READY")).await;
    a.input(owner, req.channel_id, "中转测试\r".as_bytes())
        .unwrap()
        .unwrap();
    wait(|| text().contains("HOST:中转测试")).await;
    ab.kill().await.unwrap();
    ba.kill().await.unwrap();
    wait(|| a.best(&b.station.id).is_none() && b.best(&a.station.id).is_none()).await;
    let (left, right) = connect(&a, &b, PathKind::Lan, false).await;
    left.unwrap();
    right.unwrap();
    wait(|| {
        a.input(owner, req.channel_id, b"")
            .is_some_and(|r| r.is_ok())
    })
    .await;
    a.input(owner, req.channel_id, b"recovered\r")
        .unwrap()
        .unwrap();
    wait(|| text().contains("HOST:recovered")).await;
    assert_eq!(text().matches("HOST:中转测试").count(), 1);
    assert_eq!(text().matches("READY").count(), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn restricted_mode_and_shared_program_history_are_scoped() {
    let a = Temp::new();
    let b = Temp::new();
    establish(&a, &b).await;
    let program = b.station.test_program();
    b.station
        .update(|s| {
            // A legacy peer may know the device but not belong to the signed-in account.
            s.members.clear();
            s.share_agents = true;
            Ok(())
        })
        .unwrap();
    b.publish();
    let owner = a.station.id.clone();
    let id = Uuid::new_v4();
    let client = Arc::clone(&a);
    let peer = b.station.id.clone();
    let p = program.clone();
    tokio::task::spawn_blocking(move || {
        let request = |args| {
            client.request(
                Uuid::nil(),
                &peer,
                crate::bridge::Call {
                    tool: "station_index".into(),
                    chat_id: Uuid::nil(),
                    args,
                },
            )
        };
        request(json!({"op":"save","id":id,"name":"only my title","program":p})).unwrap();
        let data = request(json!({"op":"list","program":p})).unwrap();
        assert!(data.text.contains("only my title"));
        assert!(!data.text.contains("native"));
    })
    .await
    .unwrap();
    let list = json!({"op":"list","program":program});
    assert_eq!(
        crate::station_index::query(&b.station, &owner, list.clone()).unwrap()[0]["id"],
        json!(id)
    );
    assert_eq!(
        crate::station_index::query(&b.station, &b.station.id, list.clone()).unwrap(),
        json!([])
    );
    b.station
        .update(|s| {
            s.share_agents = false;
            Ok(())
        })
        .unwrap();
    assert!(crate::station_index::query(&b.station, &owner, list).is_err());
    a.station
        .update(|s| {
            s.private_network = true;
            Ok(())
        })
        .unwrap();
    a.apply_policy();
    assert!(a.direct_plans().is_empty());
    assert!(a.connected(&b.station.id, PathKind::Lan));
    let (left, _) = connect(&a, &b, PathKind::Internet, false).await;
    assert!(left.is_err());
    assert!(!a.connected(&b.station.id, PathKind::Internet));
    let route = Uuid::new_v4();
    let (left, right) = connect(&a, &b, PathKind::Server(route), false).await;
    left.unwrap();
    right.unwrap();
    a.stop_relay(route);
    assert!(!a.connected(&b.station.id, PathKind::Server(route)));
    assert!(a.connected(&b.station.id, PathKind::Lan));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn personal_branch_uses_origin_on_the_host_and_survives_route_changes() {
    let a = Temp::new();
    let b = Temp::new();
    establish(&a, &b).await;
    let program = b.station.test_program();
    b.station
        .update(|s| {
            s.share_agents = true;
            s.username = Some("fixture".into());
            s.members.push(a.station.id.clone());
            Ok(())
        })
        .unwrap();
    let original = Uuid::new_v4();
    let other = Uuid::new_v4();
    let child = Uuid::new_v4();
    let native = Uuid::new_v4();
    let fork = Uuid::new_v4();
    let list = json!({"program":program,"op":"list"});
    for id in [original, other] {
        crate::station_index::query(
            &b.station,
            &b.station.id,
            json!({"op":"save","program":program,"id":id,"name":"source"}),
        )
        .unwrap();
    }
    let set_thread = |id: Uuid, thread: Uuid| {
        let db = crate::station_index::db(&b.station).unwrap();
        assert_eq!(
            db.execute(
                "UPDATE sessions SET native=? WHERE owner=? AND program=? AND id=?",
                rusqlite::params![thread.to_string(), b.station.id, program, id.to_string()]
            )
            .unwrap(),
            1
        );
    };
    set_thread(original, native);
    assert_eq!(
        crate::station_index::chat_directory(&b.station, &a.station.id, &program, original)
            .unwrap(),
        b.station.directory()
    );
    assert!(
        crate::station_index::chat_directory(&b.station, "unrelated", &program, original).is_err()
    );
    assert!(
        crate::station_index::chat_directory(&b.station, &a.station.id, "other", original).is_err()
    );
    let client = a.0.clone();
    let peer = b.station.id.clone();
    let p = program.clone();
    tokio::task::spawn_blocking(move||{
        let request=|args|client.request(Uuid::nil(),&peer,crate::bridge::Call{tool:"station_index".into(),chat_id:Uuid::nil(),args});
        for bad in [json!({"source":other,"turn":"one"}),json!({"source":original,"turn":"bad\nturn"}),json!({"source":native,"turn":"one"})] {
            assert!(request(json!({"op":"save","program":p,"id":child,"name":"invalid","branch":bad})).is_err());
        }
        request(json!({"op":"save","program":p,"id":child,"name":"branch","branch":{"source":original,"turn":"one"}})).unwrap();
        let rows=request(json!({"op":"list","program":p})).unwrap().text;
        assert!(!rows.contains(&native.to_string()));
        assert!(rows.contains(&child.to_string()));
    }).await.unwrap();
    let launch = || {
        let cmd = b.station.command(&program, true).unwrap();
        let (t, _guard) =
            crate::station_index::transport(&b.station, &a.station.id, &program, child, cmd, true)
                .unwrap();
        let crate::terminal::Transport::Protocol(cmd) = t else {
            panic!()
        };
        let data = cmd
            .get_envs()
            .find(|(k, _)| *k == "PANETIDE_BOOT")
            .unwrap()
            .1
            .unwrap()
            .to_str()
            .unwrap();
        serde_json::from_str::<Value>(data).unwrap()
    };
    assert_eq!(
        launch()["fork"],
        json!({"threadId":native,"lastTurnId":"one"})
    );
    set_thread(child, fork);
    let (l, r) = connect(&a, &b, PathKind::Server(Uuid::new_v4()), false).await;
    l.unwrap();
    r.unwrap();
    a.best(&b.station.id).unwrap().close();
    wait(|| {
        a.best(&b.station.id)
            .is_some_and(|l| l.kind != PathKind::Lan)
    })
    .await;
    crate::station_index::query(
        &b.station,
        &b.station.id,
        json!({"op":"remove","program":program,"id":original}),
    )
    .unwrap();
    let resumed = launch();
    assert_eq!(resumed["thread"], json!(fork));
    assert!(resumed["fork"].is_null());
    assert_eq!(
        crate::station_index::query(&b.station, &a.station.id, list.clone())
            .unwrap()
            .as_array()
            .unwrap()
            .len(),
        2
    );
    assert_eq!(
        crate::station_index::query(&b.station, "unrelated", list).unwrap(),
        json!([])
    );
    crate::station_index::query(
        &b.station,
        &a.station.id,
        json!({"op":"remove","program":program,"id":child}),
    )
    .unwrap();
    let db = crate::station_index::db(&b.station).unwrap();
    assert_eq!(
        db.query_row("SELECT count(*) FROM branches", [], |r| r
            .get::<_, usize>(0))
            .unwrap(),
        0
    );
}

#[tokio::test]
async fn connected_servers_reach_only_verified_members_and_stop_on_disconnect() {
    let a = Temp::new();
    let b = Temp::new();
    let other = Temp::new();
    establish(&a, &b).await;
    establish(&a, &other).await;
    // Retain a paired route but revoke the other device's account membership.
    a.station
        .update(|s| {
            s.members.retain(|p| p != &other.station.id);
            Ok(())
        })
        .unwrap();
    let id = Uuid::new_v4();

    for (me, peer) in [(&a, &b), (&b, &a)] {
        me.station
            .update(|s| {
                s.username = Some("fixture".into());
                s.members.push(peer.station.id.clone());
                Ok(())
            })
            .unwrap();
    }
    let key = format!("ssh:{id}");
    let owner = Uuid::new_v4();
    a.available.lock().unwrap().insert(
        (owner, id),
        station::Program {
            key: key.clone(),
            kind: "codex".into(),
            name: "Codex · test".into(),
            path: String::new(),
            version: String::new(),
            problem: String::new(),
        },
    );
    let sees = |client: &Temp| {
        client
            .lookup(&a.station.id)
            .is_some_and(|i| i.agents.iter().any(|x| x.key == key))
    };
    a.broadcast_servers();
    wait(|| sees(&b)).await;
    assert!(!sees(&other));
    a.unpublish_server(owner);
    wait(|| !sees(&b)).await;
    assert!(!sees(&other));
    assert!(a.server(&b.station.id, &key).is_err());
}
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
#[ignore = "local one-time-code SSH fixture"]
async fn shared_authenticated_master() {
    let a = Temp::new();
    let b = Temp::new();
    establish(&a, &b).await;

    for (me, peer) in [(&a, &b), (&b, &a)] {
        me.station
            .update(|s| {
                s.username = Some("fixture".into());
                s.members.push(peer.station.id.clone());
                Ok(())
            })
            .unwrap();
    }
    let target = tokio::task::spawn_blocking(|| {
        let mut t = crate::ssh::Target {
            host: "127.0.0.1".into(),
            port: std::env::var("PANETIDE_OTP_PORT").unwrap().parse().unwrap(),
            user: "fixture".into(),
            codex: "/usr/bin/codex".into(),
            ..Default::default()
        };
        t.control = Some(Arc::new(crate::multiplex::Control::connect(&t).unwrap()));
        assert_eq!(t.run("probe", vec![]).unwrap().trim(), "ok");
        t
    })
    .await
    .unwrap();
    let d = Desktop::default();
    let id = Uuid::new_v4();
    let chat = Uuid::new_v4();
    let mut auth = profile::Auth::shared_fixture(target.clone(), id, chat, d.pool.owner());
    let structured = std::env::var_os("PANETIDE_TEST_STRUCTURED").is_some();
    auth.conn.profile.chats[0].structured = structured;
    auth.conn.profile.chats[0].cwd = format!(
        "{}/workspace",
        std::env::var("PANETIDE_OTP_FIXTURE").unwrap()
    );
    let anchor = Uuid::new_v4();
    let mut other = auth.conn.profile.chats[0].clone();
    other.id = Uuid::new_v4();
    let unrelated = other.id;
    other.instance = anchor;
    auth.conn.profile.chats.push(other);
    auth.conn
        .profile
        .instances
        .insert(format!("host/Codex:{}", target.codex), id);
    auth.conn
        .profile
        .instances
        .insert("host/Codex:/opt/fixture/other-codex".into(), anchor);
    auth.conn.select_program(anchor).unwrap();
    a.register_server(&auth.conn);
    *d.session.lock().unwrap() = Some(auth);
    *a.fixture_server.lock().unwrap() = Some(d);
    let binding = station::Binding {
        node: a.station.id.clone(),
        program: format!("ssh:{id}"),
    };
    a.broadcast_servers();
    let rows = a
        .server_index(
            &b.station.id,
            json!({"program":binding.program,"op":"list"}),
        )
        .unwrap();
    assert_eq!(rows.as_array().unwrap().len(), 1);
    assert_eq!(rows[0]["id"], json!(chat));
    assert_eq!(rows[0]["structured"], structured);
    let allowance = |key: String| {
        let device = a.station.id.clone();
        let client = b.0.clone();
        tokio::task::spawn_blocking(move || {
            client.request(
                Uuid::nil(),
                &device,
                crate::bridge::Call {
                    tool: "station_index".into(),
                    args: json!({"op":"quota","program":key}),
                    chat_id: Uuid::nil(),
                },
            )
        })
    };
    let summary = allowance(binding.program.clone())
        .await
        .unwrap()
        .unwrap()
        .text;
    assert_eq!(
        serde_json::from_str::<Value>(&summary).unwrap(),
        json!({"email":"example@test.invalid","remaining":53,"meters":[{"period":"5h","remaining":57}]})
    );
    let missing = Uuid::new_v4();
    assert!(allowance(format!("ssh:{missing}")).await.unwrap().is_err());
    let other = allowance(format!("ssh:{anchor}"))
        .await
        .unwrap()
        .unwrap()
        .text;
    assert_eq!(
        serde_json::from_str::<Value>(&other).unwrap()["remaining"],
        47
    );
    let menus = a
        .server_index(
            &b.station.id,
            json!({"op":"models","program":binding.program}),
        )
        .unwrap();
    assert_eq!(menus[0]["id"], "fixture-one");
    let read = |id: Uuid, file: &'static str, offset: u64, stamp: Value| {
        let device = a.station.id.clone();
        let client = b.0.clone();
        let program = binding.program.clone();
        tokio::task::spawn_blocking(move || {
            client.request(Uuid::nil(),&device,crate::bridge::Call{
                tool:"document_read".into(),
                // The host must derive cwd and reject attempts to request a shell stream.
                args:json!({"program":program,"chat":id,"path":file,"offset":offset,"length":900000,"stamp":stamp,"cwd":"/","stream":true}),
                chat_id:Uuid::new_v4()
            }).and_then(|out|serde_json::from_str::<Value>(&out.text).map_err(|e|e.to_string()))
        })
    };
    let first = read(chat, "report.md", 0, Value::Null)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(first["size"], 524296);
    assert_eq!(first["data"].as_str().unwrap().len(), 699052);
    let tail = read(chat, "report.md", 524288, first["stamp"].clone())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(tail["data"], "dmVyaWZpZWQ=");
    assert!(read(unrelated, "report.md", 0, Value::Null)
        .await
        .unwrap()
        .is_err());
    assert!(read(chat, "other.md", 0, Value::Null)
        .await
        .unwrap()
        .is_err());
    let rejected = a
        .server_index(
            &b.station.id,
            json!({"program":binding.program,"op":"save","id":Uuid::new_v4(),"name":"outside",
        "branch":{"source":unrelated,"turn":"turn-1"}}),
        )
        .unwrap_err();
    assert!(rejected.contains("所属的 Agent"));
    let anchor_chats = a
        .server_index(
            &b.station.id,
            json!({"program":format!("ssh:{anchor}"),"op":"list"}),
        )
        .unwrap();
    assert_eq!(anchor_chats.as_array().unwrap().len(), 1);
    assert_eq!(anchor_chats[0]["id"], json!(unrelated));
    assert!(a
        .server_index(
            &b.station.id,
            json!({"program":format!("ssh:{missing}"),"op":"list"})
        )
        .is_err());
    wait(|| {
        b.lookup(&binding.node)
            .is_some_and(|i| i.agents.iter().any(|x| x.key == binding.program))
    })
    .await;
    let req = Open {
        chat_id: chat,
        channel_id: Uuid::new_v4(),
        rows: 24,
        cols: 80,
        takeover: false,
        fresh: false,
        restore_only: false,
    };
    let output = Arc::new(Mutex::new(Vec::new()));
    let data = output.clone();
    let ended = Arc::new(AtomicBool::new(false));
    let end = ended.clone();
    let owner = Uuid::new_v4();
    b.attach_project(
        owner,
        &binding,
        req,
        structured,
        None,
        move |v| {
            data.lock().unwrap().extend(v);
            true
        },
        move |_| end.store(true, Ordering::Release),
    )
    .unwrap();
    wait(|| String::from_utf8_lossy(&output.lock().unwrap()).contains("SHARED-CHANNEL")).await;
    if structured {
        let host_route = a
            .fixture_server
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .pool
            .owner();
        a.forward_transport(host_route, &[req.channel_id], 4);
        wait(|| b.sessions.transport_attempt(req.channel_id) == Some(4)).await;
        b.retry_carrier(owner, req.channel_id);
        a.forward_transport(host_route, &[req.channel_id], 0);
        wait(|| b.sessions.transport_attempt(req.channel_id) == Some(0)).await;
        let node = b.0.clone();
        let peer = binding.clone();
        tokio::task::spawn_blocking(move || {
            use crate::upload::{Part, CHUNK};
            let token = Uuid::new_v4();
            let bytes = include_bytes!("../../icons/icon.png");
            let length = bytes.len();
            let part = Part {
                token,
                name: "image.png".into(),
                length,
                offset: 0,
                data: bytes.to_vec(),
            };
            let path = node
                .upload_part(owner, &peer, chat, req.channel_id, part)
                .unwrap();
            assert_eq!(std::fs::read(&path).unwrap(), bytes);
            let token = Uuid::new_v4();
            let length = CHUNK + 15991;
            for offset in [0, CHUNK] {
                let part = Part {
                    token,
                    name: "large.bin".into(),
                    length,
                    offset,
                    data: vec![137; (length - offset).min(CHUNK)],
                };
                let path = node
                    .upload_part(owner, &peer, chat, req.channel_id, part)
                    .unwrap();
                if offset == 0 {
                    assert!(path.is_empty())
                } else {
                    assert_eq!(std::fs::read(path).unwrap(), vec![137; length]);
                }
            }
        })
        .await
        .unwrap();
    }

    assert!(a.serving_program(id));
    assert!(!a.serving_program(anchor));
    {
        let guard = a.fixture_server.lock().unwrap();
        let mut session = guard.as_ref().unwrap().session.lock().unwrap();
        let auth = session.as_mut().unwrap();
        auth.conn.profile.disabled.push(id);
        a.register_server(&auth.conn);
    }
    a.broadcast_servers();
    wait(|| ended.load(Ordering::Acquire)).await;
    let rows = a
        .server_index(
            &b.station.id,
            json!({"program":format!("ssh:{anchor}"),"op":"list"}),
        )
        .unwrap();
    assert_eq!(rows.as_array().unwrap().len(), 1);
    assert_ne!(rows[0]["id"], json!(chat));
    assert!(a
        .server_index(
            &b.station.id,
            json!({"program":binding.program,"op":"list"})
        )
        .is_err());
    assert!(allowance(binding.program.clone()).await.unwrap().is_err());
    assert!(read(chat, "report.md", 0, Value::Null)
        .await
        .unwrap()
        .is_err());
    if !structured {
        let receipt = std::path::PathBuf::from(std::env::var("PANETIDE_OTP_FIXTURE").unwrap())
            .join("released");
        let route = a
            .fixture_server
            .lock()
            .unwrap()
            .as_ref()
            .unwrap()
            .pool
            .owner();
        wait(|| {
            std::fs::read(&receipt)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                == Some(json!([route, chat, req.channel_id]))
        })
        .await;
    }
    target.control.unwrap().close()
}

#[tokio::test]
async fn structured_acp_uses_the_peer_program_and_restores_the_same_session() {
    use std::os::unix::fs::PermissionsExt;
    let a = Temp::new();
    let b = Temp::new();
    let path = b.station.dir.join("qoder");
    std::fs::write(&path,r#"#!/usr/bin/env python3
import sys,os,json,shutil,base64
if "--version" in sys.argv:print('1.2.6');sys.exit()
assert sys.argv[1:]==['--acp'] and shutil.which("pt")
assert os.path.samefile(shutil.which("pt"),os.environ["PANETIDE_CLI"])
for line in sys.stdin:
    req=json.loads(line)
    method=req['method']
    if method=='initialize': reply={'protocolVersion':1,'agentCapabilities':{'loadSession':True,'promptCapabilities':{'image':True}}}
    elif method=='session/new': reply={'sessionId':'fixture-id'}
    elif method=='session/load':
        assert req['params']['sessionId']=='fixture-id'
        print(json.dumps({'method':'session/update','params':{'sessionId':'fixture-id','update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'REPLAY'}}}}),flush=True)
        reply={}
    elif method=='session/prompt':
        assert req['params']['sessionId']=='fixture-id'
        block,question=req['params']['prompt']
        assert block['type']=='image' and block['mimeType']=='image/png'
        assert base64.b64decode(block['data']).startswith(b'\x89PNG\r\n\x1a\n')
        context,sep,body=question['text'].partition('</panetide-context>\n')
        assert sep and context.startswith('<panetide-context>\n') and 'pt list' in context
        assert body=='测'*24000
        print(json.dumps({'method':'session/update','params':{'sessionId':'fixture-id','update':{'sessionUpdate':'agent_message_chunk','content':{'type':'text','text':'STATION_OK'}}}}),flush=True)
        reply={'stopReason':'end_turn'}
    else: raise ValueError()
    print(json.dumps({'id':req['id'],'result':reply}),flush=True)
"#).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o700)).unwrap();
    let program = b.station.fixture_agent("qoder", &path);
    b.station
        .update(|s| {
            s.share_agents = true;
            s.directory = b.station.dir.to_string_lossy().into_owned();
            Ok(())
        })
        .unwrap();
    establish(&a, &b).await;
    let chat = Uuid::new_v4();
    crate::station_index::query(
        &b.station,
        &a.station.id,
        json!({"op":"save","id":chat,"program":program,"name":"fixture"}),
    )
    .unwrap();
    let binding = station::Binding {
        node: b.station.id.clone(),
        program: program.clone(),
    };
    let owner = Uuid::new_v4();
    for first in [true, false] {
        let req = Open {
            chat_id: chat,
            channel_id: Uuid::new_v4(),
            rows: 24,
            cols: 100,
            takeover: false,
            fresh: first,
            restore_only: !first,
        };
        let out = Arc::new(Mutex::new(Vec::new()));
        let copy = out.clone();
        a.attach_project(
            owner,
            &binding,
            req,
            true,
            None,
            move |data| {
                copy.lock().unwrap().extend(data);
                true
            },
            |_| {},
        )
        .unwrap();
        let received = |text: &str| String::from_utf8_lossy(&out.lock().unwrap()).contains(text);
        wait(|| received("loaded")).await;
        let host = a.best(&b.station.id).unwrap();
        assert!(host.control_cards);
        assert_eq!(
            a.visual_owner(&host, req.channel_id, chat),
            Some((owner, Some(req.channel_id)))
        );
        assert_eq!(a.visual_owner(&host, req.channel_id, Uuid::new_v4()), None);
        assert_eq!(a.visual_owner(&host, Uuid::new_v4(), chat), None);
        assert_eq!(
            a.visual_owner(&b.best(&a.station.id).unwrap(), req.channel_id, chat),
            None
        );
        let viewer = Uuid::parse_str(&a.station.id).unwrap();
        assert_eq!(
            b.visual_viewer(Uuid::nil(), chat, Some(viewer)),
            Some((a.station.id.clone(), req.channel_id))
        );
        assert_eq!(
            b.visual_viewer(Uuid::nil(), chat, Some(Uuid::new_v4())),
            None
        );
        let mut stored = None;
        if first {
            let node = a.0.clone();
            let peer = binding.clone();
            let uploaded = tokio::task::spawn_blocking(move || {
                use crate::upload::{Part, CHUNK};
                let channel = req.channel_id;
                let wrong = || Part {
                    token: Uuid::new_v4(),
                    name: "wrong.png".into(),
                    offset: 0,
                    length: 1,
                    data: vec![0],
                };
                assert!(node
                    .upload_part(Uuid::new_v4(), &peer, chat, channel, wrong())
                    .is_err());
                assert!(node
                    .upload_part(owner, &peer, Uuid::new_v4(), channel, wrong())
                    .is_err());
                assert!(node
                    .upload_part(
                        owner,
                        &peer,
                        chat,
                        channel,
                        Part {
                            name: "../escape".into(),
                            ..wrong()
                        }
                    )
                    .is_err());
                let token = Uuid::new_v4();
                let body = (0..CHUNK + 23001)
                    .map(|n| (n % 251) as u8)
                    .collect::<Vec<_>>();
                for (n, block) in body.chunks(CHUNK).enumerate() {
                    let reply = node
                        .upload_part(
                            owner,
                            &peer,
                            chat,
                            channel,
                            Part {
                                token,
                                name: "资料.pdf".into(),
                                length: body.len(),
                                offset: n * CHUNK,
                                data: block.to_vec(),
                            },
                        )
                        .unwrap();
                    if n == 0 {
                        assert!(reply.is_empty());
                    } else {
                        assert_eq!(std::fs::read(reply).unwrap(), body);
                    }
                }
                let bytes = include_bytes!("../../icons/icon.png");
                assert!(bytes.len() <= CHUNK);
                node.upload_part(
                    owner,
                    &peer,
                    chat,
                    channel,
                    Part {
                        token: Uuid::new_v4(),
                        name: "sample.png".into(),
                        length: bytes.len(),
                        offset: 0,
                        data: bytes.to_vec(),
                    },
                )
                .unwrap()
            })
            .await
            .unwrap();
            let body = json!({"op":"send","text":"测".repeat(24000),"files":[{"path":uploaded,"image":true}]})
                .to_string()
                + "\n";
            stored = Some(std::path::PathBuf::from(&uploaded));
            let client = a.clone();
            tokio::task::spawn_blocking(move || {
                client
                    .input(owner, req.channel_id, body.as_bytes())
                    .unwrap()
            })
            .await
            .unwrap()
            .unwrap();
            wait(|| received("STATION_OK")).await;
        } else {
            assert!(received("REPLAY"));
        }
        let bytes = out.lock().unwrap().len();
        a.ack(owner, req.channel_id, bytes);
        if first {
            a.detach(owner, req.channel_id)
        } else {
            a.shutdown()
        }
        wait(|| !b.sessions.serving()).await;
        if let Some(path) = stored {
            wait(|| !path.exists()).await;
        }
    }
    assert_eq!(
        crate::station_index::db(&b.station)
            .unwrap()
            .query_row(
                "SELECT native FROM sessions WHERE id=?",
                [chat.to_string()],
                |r| r.get::<_, String>(0)
            )
            .unwrap(),
        "fixture-id"
    );
}

#[tokio::test]
async fn choices_sync_between_paired_accounts() {
    let a = Temp::new();
    let b = Temp::new();
    for n in [&a, &b] {
        n.station
            .update(|s| {
                s.username = Some("alice".into());
                Ok(())
            })
            .unwrap();
    }
    let data = |at| {
        serde_json::from_value::<crate::choices::Choices>(
            serde_json::json!({"default":{"at":at,"author":a.station.id,"program":"ssh:abc"}}),
        )
        .unwrap()
    };
    a.receive_choices(data(10)).unwrap();
    establish(&a, &b).await;
    wait(|| *b.station.config().choices == data(10)).await;
    b.receive_choices(data(11)).unwrap();
    wait(|| *a.station.config().choices == data(11)).await;
    a.receive_choices(data(9)).unwrap();
    assert_eq!(*a.station.config().choices, data(11));
}

#[tokio::test]
async fn verified_server_directory_survives_disconnect_without_login_secrets() {
    let a = Temp::new();
    let b = Temp::new();
    establish(&a, &b).await;
    let instance = Uuid::new_v4();
    let target = crate::ssh::Target {
        host: "example.internal".into(),
        port: 2222,
        user: "ssh-user".into(),
        alias: "lab".into(),
        identity: "/private/key-never-sync".into(),
        launcher: "/private/launcher-never-sync".into(),
        codex: "/bin/codex".into(),
        ..Default::default()
    };
    let mut conn =
        profile::Auth::shared_fixture(target, instance, Uuid::new_v4(), Uuid::new_v4()).conn;
    conn.workspace = "ssh-user".into();
    a.record_server(&conn).unwrap();
    wait(|| b.snapshot()["servers"][0]["user"] == "ssh-user").await;
    let first = b.snapshot()["servers"].clone();
    assert_eq!(first[0]["account"], "fixture");
    assert_eq!(first[0]["port"], 2222);
    assert_eq!(first[0]["directory"], "/tmp");
    assert_eq!(first[0]["programs"][instance.to_string()], "codex");
    assert!(!first.to_string().contains("private"));
    let key = b
        .station
        .config()
        .references
        .keys()
        .find(|k| k.starts_with("server:"))
        .unwrap()
        .clone();
    b.rename_server(key.clone(), "Work".into()).unwrap();
    wait(|| a.snapshot()["servers"][0]["alias"] == "Work").await;
    conn.profile.default_workspace = "/tmp/new-project".into();
    a.record_server(&conn).unwrap();
    wait(|| b.snapshot()["servers"][0]["directory"] == "/tmp/new-project").await;
    assert_eq!(a.snapshot()["servers"][0]["alias"], "Work");
    a.personal_change(key, None).unwrap();
    wait(|| b.snapshot()["servers"] == json!([])).await;
    a.record_server(&conn).unwrap();
    wait(|| b.snapshot()["servers"][0]["user"] == "ssh-user").await;
    b.rename_server(
        b.station
            .config()
            .references
            .keys()
            .find(|k| k.starts_with("server:"))
            .unwrap()
            .clone(),
        "Work".into(),
    )
    .unwrap();
    wait(|| a.snapshot()["servers"][0]["alias"] == "Work").await;
    a.best(&b.station.id).unwrap().close();
    wait(|| b.best(&a.station.id).is_none()).await;
    let reopened = Node::open(b.station.dir.clone()).unwrap();
    assert_eq!(reopened.snapshot()["servers"][0]["alias"], "Work");
    reopened.shutdown();
}
#[tokio::test]
async fn pairing_rejects_other_account_then_renews_only_an_expired_idle_offer() {
    let a = Temp::new();
    let b = Temp::new();
    b.station
        .update(|s| {
            s.username = Some("someone-else".into());
            Ok(())
        })
        .unwrap();
    pair(&a, &b);
    let (left, right) = connect(&a, &b, PathKind::Lan, true).await;
    assert!(left.is_err() && right.is_err());
    assert!(a.book.lock().unwrap().peers.is_empty());
    let mut lock = b.pair.lock().unwrap();
    let p = lock.as_mut().unwrap();
    assert!(!p.renewable());
    p.deadline = Instant::now();
    p.checking = 1;
    assert!(!p.renewable());
    p.checking = 0;
    assert!(p.renewable());
    let parsed = pair::Pair::new(Some(" 3124 nrzt-\nf74m ".into())).unwrap();
    assert_eq!(parsed.code.as_str(), "3124-NRZT-F74M")
}

#[test]
fn network_scope_migration_is_conservative_and_idle_by_default() {
    let clean = Temp::new();
    assert!(!clean.station.config().private_network);
    assert!(!clean.needed());
    assert!(clean.direct_plans().is_empty());
    assert!(!clean.station.dir.join("network-v1").exists());
    station::save(
        &clean.station.dir.join("personal.json"),
        &json!({"username":"old"}),
    )
    .unwrap();
    let old = Node::open(clean.station.dir.clone()).unwrap();
    assert!(old.station.config().private_network);
    old.shutdown();
}
