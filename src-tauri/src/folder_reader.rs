//! Reuse one SSH channel and container entry for the lifetime of a picker.
//! Only directory requests go here. Project saves still verify the path afresh.
use crate::ssh::{quote, Target};
use serde_json::Value;
use std::{
    io::{BufRead, BufReader, Read, Write},
    process::{Child, Stdio},
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};
use uuid::Uuid;

#[derive(Clone, Default)]
pub struct Folders(Arc<Mutex<Option<Reader>>>);

struct Reader {
    owner: (Uuid, Uuid),
    child: Child,
    requests: mpsc::SyncSender<Vec<u8>>,
    replies: mpsc::Receiver<Value>,
}

impl Drop for Reader {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Reader {
    fn open(t: &Target, owner: (Uuid, Uuid)) -> Result<Self, String> {
        let cmd = format!(
            "python3 -u -c {} --browse",
            quote(include_str!("directories.py"))
        );
        let mut child = t
            .command(&cmd)?
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| e.to_string())?;
        let mut input = child.stdin.take().unwrap();
        let output = child.stdout.take().unwrap();
        let (requests, rx) = mpsc::sync_channel::<Vec<u8>>(1);
        let (tx, replies) = mpsc::sync_channel(1);
        thread::spawn(move || {
            let mut output = BufReader::new(output);
            while let Ok(mut data) = rx.recv_timeout(Duration::from_secs(45)) {
                data.push(b'\n');
                if input.write_all(&data).is_err() {
                    break;
                }
                let mut line = Vec::new();
                if output
                    .by_ref()
                    .take(4_194_304)
                    .read_until(b'\n', &mut line)
                    .is_err()
                    || !line.ends_with(b"\n")
                {
                    break;
                }
                let Ok(reply) = serde_json::from_slice(&line) else {
                    break;
                };
                if tx.send(reply).is_err() {
                    break;
                }
            }
        });
        Ok(Self {
            owner,
            child,
            requests,
            replies,
        })
    }
}

impl Folders {
    pub fn close(&self, picker: Uuid) {
        let mut guard = self.0.lock().unwrap();
        if guard.as_ref().is_some_and(|r| r.owner.1 == picker) {
            guard.take();
        }
    }
    pub fn read(&self, t: &Target, owner: (Uuid, Uuid), body: Value) -> Result<Value, String> {
        let mut guard = self.0.lock().unwrap();
        let mutation = !body["create"].is_null();
        for _ in 0..2 {
            if !guard
                .as_mut()
                .is_some_and(|r| r.owner == owner && matches!(r.child.try_wait(), Ok(None)))
            {
                guard.take();
                *guard = Some(Reader::open(t, owner)?);
            }
            let reader = guard.as_ref().unwrap();
            if reader.requests.send(body.to_string().into_bytes()).is_ok() {
                match reader.replies.recv_timeout(Duration::from_secs(12)) {
                    Ok(value) => {
                        if let Some(message) = value["error"].as_str() {
                            return Err(message.to_string());
                        }
                        return Ok(value);
                    }
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        guard.take();
                        return Err(if mutation {
                            "新建结果未知，请刷新目录核对"
                        } else {
                            "读取目录超时，请刷新重试"
                        }
                        .into());
                    }
                    Err(_) => {}
                }
            }
            guard.take();
            // Losing the response does not mean mkdir failed.
            if mutation {
                return Err("连接中断，新建结果未知，请刷新目录核对".into());
            }
        }
        Err("目录连接已断开，请刷新重试".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    #[ignore = "requires an explicit SSH target, only reads directory names"]
    fn live_folder_reader() {
        let host = std::env::var("PANETIDE_TEST_HOST").unwrap();
        let mut target = crate::ssh::hosts()
            .into_iter()
            .find(|t| t.alias == host)
            .unwrap();
        target.launcher = std::env::var("PANETIDE_TEST_LAUNCHER").unwrap_or_default();
        let client = Folders::default();
        let owner = (Uuid::new_v4(), Uuid::new_v4());
        let read = |path: &str| client.read(&target, owner, json!({"path":path}));
        let home = read("~").unwrap();
        let pid = || client.0.lock().unwrap().as_ref().unwrap().child.id();
        let first = pid();
        assert!(read("/dev/null").is_err());
        assert!(read("/home").is_err());
        let mut samples = vec![];
        for path in ["~/Project", "~", "~/Project", "~", "~/Project", "~"] {
            let start = std::time::Instant::now();
            let page = read(path).unwrap();
            samples.push(start.elapsed().as_micros());
            if path == "~" {
                assert_eq!(page["path"], home["path"]);
            }
            assert_eq!(first, pid());
        }
        println!("Warm reads in microseconds: {samples:?}");
        client.close(Uuid::new_v4());
        assert_eq!(first, pid());
        client
            .0
            .lock()
            .unwrap()
            .as_mut()
            .unwrap()
            .child
            .kill()
            .unwrap();
        assert_eq!(read("~").unwrap()["path"], home["path"]);
        assert_ne!(first, pid());
        client.close(owner.1);
        assert!(client.0.lock().unwrap().is_none());
    }
}
