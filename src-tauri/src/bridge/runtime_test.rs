use super::*;
use crate::profile::{self, Agent, Change};
use crate::ssh::{RuntimeKind, Target};

#[test]
#[ignore = "tests/runtime_locations.py provides the isolated SSH server"]
fn dual_runtime_with_one_master() {
    let tmp = PathBuf::from(std::env::var_os("PANETIDE_OTP_FIXTURE").unwrap());
    let path = tmp.join("tools/codex").to_str().unwrap().to_owned();
    let mut target = Target {
        host: "127.0.0.1".into(),
        user: "fixture".into(),
        launcher: "auto".into(),
        root: "auto".into(),
        codex: path.clone(),
        port: std::env::var("PANETIDE_OTP_PORT").unwrap().parse().unwrap(),
        ..Default::default()
    };
    target.start_login().unwrap();
    let master = target.control.clone().unwrap();
    let account = format!("panetideqa-{}", Uuid::new_v4().simple());
    let login = || {
        let pending = profile::authenticate(profile::Login {
            account: account.clone(),
            target: target.clone(),
        })
        .unwrap();
        let opts = serde_json::from_value(
            json!({"kind":"codex","path":path,"launcher":"auto","native":true,"root":"auto"}),
        )
        .unwrap();
        profile::activate(&tmp.join("desktop"), pending, opts).unwrap()
    };
    let mut a = login();
    let host_id = a.conn.instance;
    let container = a.conn.environment(false).unwrap();
    assert_eq!(container.runtime, RuntimeKind::Managed);
    a.conn.prepare_home(&container, false).unwrap();
    a.update(&Change::RegisterProgram {
        kind: Agent::Codex,
        path: path.clone(),
        native: false,
    })
    .unwrap();
    let docker_id = a
        .conn
        .programs()
        .find(|(id, _, _)| *id != host_id)
        .unwrap()
        .0;
    assert!(a.conn.profile.on_host(host_id));
    assert!(!a.conn.profile.on_host(docker_id));
    assert!(a
        .update(&Change::RegisterProgram {
            kind: Agent::Codex,
            path: path.clone(),
            native: true
        })
        .is_err());
    a.seed_terminal().unwrap();
    let first = a.conn.profile.chats[0].clone();
    let mut other = first.clone();
    other.instance = docker_id;
    other.id = Uuid::new_v4();
    a.update(&Change::NewChat {
        chat: other.clone(),
    })
    .unwrap();
    assert_eq!(a.conn.target.runtime, RuntimeKind::Native);
    // Loss of an alternate runtime must not prevent host login, or silently
    // redirect a container-bound program to a same-named host executable.
    let blocked = tmp.join("host/container-off");
    fs::write(&blocked, []).unwrap();
    let mut a = login();
    let accessible = profile::available(&a.conn).unwrap();
    assert!(accessible["runtimeError"].is_string());
    assert_eq!(accessible["agents"].as_array().unwrap().len(), 1);
    assert_eq!(accessible["agents"][0]["native"], true);
    assert!(a.conn.select_program(docker_id).is_err());
    assert_eq!(a.conn.instance, host_id);
    fs::remove_file(blocked).unwrap();
    let route = a.conn.device.route;
    assert_eq!(a.conn.instance, host_id);
    assert_eq!(a.conn.chat(other.id).unwrap().instance, docker_id);
    let programs = profile::available(&a.conn).unwrap();
    let agents = programs["agents"].as_array().unwrap();
    assert_eq!(agents.len(), 2);
    assert!(agents
        .iter()
        .any(|a| a["native"] == true && a["version"] == "0.180.1"));
    assert!(agents
        .iter()
        .any(|a| a["native"] == false && a["version"] == "0.180.2"));
    let prior = a.conn.profile.version;
    let indices = [
        (host_id, first.id, "host-chat"),
        (docker_id, other.id, "docker-chat"),
    ]
    .into_iter()
    .map(|(origin, id, name)| crate::server_sync::Index {
        origin,
        projects: Default::default(),
        found: std::collections::HashMap::from([(
            id,
            serde_json::from_value(json!({
                "thread":Uuid::new_v4(),"name":name
            }))
            .unwrap(),
        )]),
    })
    .collect();
    let updated = a.update(&Change::Link { indices }).unwrap();
    assert_eq!(updated.version, prior + 1);
    assert_eq!(a.conn.chat(first.id).unwrap().name, "host-chat");
    assert_eq!(a.conn.chat(other.id).unwrap().name, "docker-chat");
    let home = a.conn.host_home.clone();
    let endpoint = Endpoints::default();
    let (dir, listener) = endpoint.bind().unwrap();
    let routes = Routes {
        master: master.clone(),
        local: dir.dir.join("link"),
        previous: a.conn.previous_route,
        forwards: Mutex::new(BTreeMap::new()),
    };
    let chat_ids = [first.id, other.id];
    let replies = thread::spawn(move || {
        for chat in chat_ids {
            let (mut stream, _) = listener.accept().unwrap();
            let mut msg = String::new();
            BufReader::new(&stream).read_line(&mut msg).unwrap();
            let data: Value = serde_json::from_str(&msg).unwrap();
            assert_eq!(data["tool"], "devices");
            assert_eq!(data["chatId"], json!(chat));
            writeln!(stream, "{}", json!({"ok":true,"result":chat})).unwrap();
        }
    });
    for (id, chat, expected) in [
        (host_id, first.id, "host"),
        (docker_id, other.id, "container"),
    ] {
        a.conn.select_program(id).unwrap();
        assert_eq!(a.conn.codex_ids(id), std::collections::HashSet::from([id]));
        let t = &a.conn.target;
        assert!(Arc::ptr_eq(&master, t.control.as_ref().unwrap()));
        let run = |cmd: &str| {
            t.run_bounded(&t.inside(&format!("sh -c {}", quote(cmd))), vec![], 8)
                .unwrap()
        };
        assert_eq!(run("printf %s \"$PT_VARIANT\""), expected);
        let part = crate::file_access::shared_part(
            t.clone(),
            &home,
            &json!({
                "path":"~/notes.md","offset":0,"length":128
            }),
        )
        .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&part).unwrap()["data"],
            "aG9zdA=="
        );
        routes.ensure(t, &home, route).unwrap();
        routes.ensure(t, &home, route).unwrap();
        let list =
            format!("PT_OWNER={route} PANETIDE_TERMINAL={chat} \"$HOME/.panetide/bin/pt\" list");
        assert_eq!(run(&list).trim(), chat.to_string());
        assert!(run("test -x \"$HOME/.panetide/bin/pt\" && echo ok").contains("ok"));
        let picker = agent_script!("../publications.py", "../programs.py");
        let input = json!({"kind":"codex","request":{"path":"~"},"find":true});
        let found = t
            .run(
                &t.inside(&format!("python3 -I -c {}", quote(picker))),
                input.to_string().into_bytes(),
            )
            .unwrap();
        assert!(
            serde_json::from_str::<BTreeMap<String, Vec<String>>>(found.trim()).unwrap()["codex"]
                .contains(&path)
        );
    }
    replies.join().unwrap();
    assert_eq!(routes.locations().len(), 2);
    drop(routes);
    assert!(master.alive());
    for id in [host_id, docker_id] {
        let t = a.conn.target_for(id).unwrap();
        t.run(
            &t.inside(&format!(
                "python3 -c {} remove {}",
                quote(include_str!("../install_cli.py")),
                route.simple()
            )),
            include_bytes!("../panetide_cli.py").to_vec(),
        )
        .unwrap();
        let script = agent_script!("../agent_account.py");
        let request = json!({"kind":"codex","path":path,"paths":[path],"action":if id==host_id {"logout"}else{"status"}});
        let result = t
            .run(
                &t.inside(&format!("python3 -I -c {}", quote(script))),
                request.to_string().into_bytes(),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(result.trim()).unwrap()["active"],
            id != host_id
        );
    }
    let restored = login();
    assert!(restored.conn.signed_out);
    assert_eq!(restored.conn.profile.chats.len(), 2);
    assert_eq!(
        restored.conn.target_for(docker_id).unwrap().runtime,
        RuntimeKind::Managed
    );
    assert!(master.alive());
    // A second computer connects directly to the same SSH account without
    // opting into the launcher. Its host registration and history must match.
    let direct_dir = tmp.join("direct-desktop");
    fs::create_dir_all(&direct_dir).unwrap();
    let mut direct_target = target.clone();
    direct_target.launcher.clear();
    let options = profile::Options::server(&direct_target);
    let pending = profile::authenticate(profile::Login {
        account: account.clone(),
        target: direct_target,
    })
    .unwrap();
    let direct = profile::activate(&direct_dir, pending, options).unwrap();
    assert_eq!(direct.conn.instance, host_id);
    assert_eq!(direct.conn.chat(first.id).unwrap().instance, host_id);
    assert!(direct.conn.target_for(host_id).unwrap().launcher.is_empty());
    assert!(direct.conn.target_for(docker_id).is_err());
    assert_eq!(direct.conn.profile.instances.len(), 2);
    assert_eq!(direct.visible().profile.instances.len(), 1);
    let back = login();
    assert_eq!(back.conn.chat(other.id).unwrap().instance, docker_id);
    assert_eq!(back.conn.chat(first.id).unwrap().instance, host_id);
    master.close();
    println!("Two same-path CLI versions, independent profile bindings, re-entry and two pt list replies OK");
}
