//! Opt-in native WebKit test. Disposable profile, no Keychain, explicit SSH alias.
//! Only the current disposable profile can be cleaned by the test. No dependency
//! on test users, home layout, hostname or a specific remote installation.
use super::*;
use std::os::unix::fs::DirBuilderExt;

pub(super) fn install(app: &App, root: PathBuf) -> Result<PathBuf, Box<dyn std::error::Error>> {
    let host = std::env::var("PANETIDE_TEST_HOST")?;
    let mode = std::env::var("PANETIDE_TEST_STRUCTURED")?;
    if app.config().identifier != "dev.panetide.qa.offline"
        || !app.config().app.windows.iter().all(|w| w.incognito)
        || !crate::ssh::safe_host(&host)
        || !matches!(
            mode.as_str(),
            "draft" | "codex" | "side" | "files" | "qoder" | "antigravity"
        )
    {
        return Err(
            "Live QA requires incognito, test build, explicit SSH host and scenario".into(),
        );
    }
    let name = format!("panetideqa-{}", uuid::Uuid::new_v4().simple());
    let data = std::env::temp_dir().join(&name);
    std::fs::DirBuilder::new().mode(0o700).create(&data)?;
    let specimen = data.join("seed.txt");
    if matches!(mode.as_str(), "files" | "side") {
        std::fs::write(&specimen, b"PT-FILE-731\n")?;
    }
    let cfg = crate::station::Settings {
        name: "PT-Lab".into(),
        username: Some(name.clone()),
        directory: data.to_string_lossy().into_owned(),
        ..Default::default()
    };
    crate::station::save(&data.join("personal.json"), &cfg)?;
    println!("Live QA START {name}");
    std::fs::create_dir_all(&root)?;
    let tmp = data.clone();
    let files = matches!(mode.as_str(), "files" | "side");
    let draft = mode == "draft";
    let expected = name.clone();
    let handle = app.handle().clone();
    app.listen("panetide-live-qa", move |event| {
        let act: String = serde_json::from_str(event.payload()).unwrap_or_default();
        println!("Live QA {}", act.chars().take(230).collect::<String>());
        if let Some(shot) = act.strip_prefix("shot:") {
            if shot.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
                let dst = CString::new(
                    root.join(format!("live-{shot}.png"))
                        .to_string_lossy()
                        .as_ref(),
                )
                .unwrap();
                let _ =
                    handle
                        .get_webview_window("main")
                        .unwrap()
                        .with_webview(move |view| unsafe {
                            panetide_snapshot(view.inner(), dst.as_ptr())
                        });
            }
        } else if act == "check-mapping" {
            let app = handle.clone();
            let user = expected.clone();
            thread::spawn(move || {
                for entry in crate::servers::entries(&app.state::<Desktop>()) {
                    let Some(auth) = entry.session.lock().unwrap().clone() else {
                        continue;
                    };
                    let c = auth.conn;
                    if c.profile.account != user || c.profile.chats.len() != 1 {
                        continue;
                    }
                    let key = c.profile.chats[0].id;
                    let kind = match c.agent {
                        crate::profile::Agent::Qoder => "qoder",
                        crate::profile::Agent::Antigravity => "antigravity",
                        _ => continue,
                    };
                    let command = format!("cat \"$HOME/.panetide/runtime/{kind}-{key}\"");
                    if let Ok(text) = c.target.run(&command, vec![]) {
                        let id = text.trim();
                        if !id.is_empty()
                            && id.len() <= 160
                            && id
                                .bytes()
                                .all(|b| b.is_ascii_alphanumeric() || b"-._:@".contains(&b))
                        {
                            println!("Live QA mapping {kind} {key} {id}");
                        }
                    }
                }
            });
        } else if act == "ok" || act.starts_with("error ") {
            let app = handle.clone();
            let expected = expected.clone();
            let tmp = tmp.clone();
            thread::spawn(move || {
                let mut passed = act == "ok";
                let entries = crate::servers::entries(&app.state::<Desktop>());
                for entry in entries {
                    let auth = entry.session.lock().unwrap().clone();
                    if let Some(auth) = auth {
                        let c = auth.conn;
                        assert_eq!(c.profile.account, expected);
                        if draft && passed {
                            // Exercise the bridge lifetime without sending a paid turn.
                            if let Err(e) = crate::bridge::prepare_channel(&entry, &c, true) {
                                eprintln!("Live QA channel unavailable: {e}");
                                passed = false;
                            }
                        }
                        println!(
                            "Live QA final chats={} projects={} programs={} bridge={}",
                            c.profile.chats.len(),
                            c.profile.projects.len(),
                            c.programs().count(),
                            entry.bridge.online()
                        );
                        if c.profile.chats.is_empty() && c.profile.projects.is_empty() {
                            entry.bridge.disconnect_tools(&entry, true);
                            let check = c.target.inside(&format!(
                                "sh -c 'test ! -S \"$HOME/.panetide/d-{}.sock\"'",
                                c.device.route.simple()
                            ));
                            let closed = c.target.run(&check, vec![]).is_ok();
                            println!("Live QA reverse socket released={closed}");
                            passed &= closed;
                            // Delete only this randomly named profile, only if still empty.
                            let code = CLEAN_PROFILE;
                            let cmd =
                                format!("python3 -I -c {} {}", crate::ssh::quote(code), expected);
                            if c.target.run(&cmd, vec![]).is_err() {
                                eprintln!("Live QA profile needs review");
                                passed = false;
                            }
                            if files {
                                let code = CLEAN_UPLOAD;
                                let _ = c.target.run(
                                    &format!(
                                        "python3 -I -c {} {}",
                                        crate::ssh::quote(code),
                                        expected
                                    ),
                                    vec![],
                                );
                            }
                            crate::runtime::cleanup(&c);
                        } else {
                            passed = false
                        }
                    }
                }
                app.state::<Desktop>().quit();
                let _ = std::fs::remove_dir_all(tmp);
                app.exit(if passed { 0 } else { 1 });
            });
        }
    });
    let win = app.get_webview_window("main").ok_or("Missing main view")?;
    let ctrl = app.handle().clone();
    let stale = data.clone();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(1600));
        let js = include_str!("../qa/structured.js")
            .replace("__QA_HOST__", &host)
            .replace("__QA_FILE__", &serde_json::to_string(&specimen).unwrap())
            .replace("__QA_MODE__", &mode);
        let _ = win.eval(js);
        thread::sleep(Duration::from_secs(600));
        ctrl.state::<Desktop>().quit();
        let _ = std::fs::remove_dir_all(stale);
        ctrl.exit(1)
    });
    Ok(data)
}

// Only the data created by this isolated run can be removed.
const CLEAN_PROFILE: &str = r#"import json,pathlib,sys,sqlite3
d=pathlib.Path.home()/'.panetide'/'users'/sys.argv[1]
p=d/'profile.json'
if d.is_symlink() or p.is_symlink() or (d/'index.db').is_symlink():sys.exit(1)
a=json.loads(p.read_text())
if a.get("account")!=sys.argv[1] or a.get("chats") or a.get("projects"):sys.exit(1)
with sqlite3.connect((d/'index.db').as_uri()+'?mode=ro',uri=True) as db:
    if db.execute('select count(*) from (select id,body,max(rev) from chats group by id) where body is not null').fetchone()[0]:sys.exit(1)
db.close()
p.unlink()
(d/'index.db').unlink()
d.rmdir()"#;
const CLEAN_UPLOAD: &str = r#"import pathlib,sys
p=pathlib.Path.home()/'PaneTide'/sys.argv[1]/'workspace'/'received.txt'
if p.is_file() and p.resolve()==p and p.read_bytes()==b'PT-FILE-731\n':p.unlink()"#;
