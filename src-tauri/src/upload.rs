//! One SSH process and one bounded input stream per terminal. The slot
//! belongs to the PTY handle so detach/logout drops any unfinished writer.
use crate::ssh::Target;
use std::{
    io::Write,
    sync::{
        mpsc::{self, Receiver, SyncSender},
        Arc, Mutex,
    },
    time::Duration,
};
use uuid::Uuid;

pub const CHUNK: usize = 512 * 1024;
pub const MAX: usize = 32 * 1024 * 1024;
pub type Slot = Arc<Mutex<Option<Stream>>>;
const INVALID: &str = "附件传输已中断，请重新发送";

pub fn local_part(
    root: &std::path::Path,
    token: Uuid,
    name: &str,
    offset: usize,
    total: usize,
    data: &[u8],
) -> Result<String, String> {
    #[cfg(unix)]
    use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
    let private =
        |path: &std::path::Path| crate::platform::create_private(path).map_err(|_| INVALID);
    #[cfg(windows)]
    if name.contains(['\\', ':']) || name.ends_with([' ', '.']) {
        return Err(INVALID.into());
    }
    if name.trim_matches('.').is_empty()
        || name.len() > 255
        || name.contains('/')
        || total > MAX
        || offset > total
        || !offset.is_multiple_of(CHUNK)
        || data.len() != (total - offset).min(CHUNK)
    {
        return Err(INVALID.into());
    }
    let folder = root.join(token.simple().to_string());
    if offset == 0 {
        if !root.exists() {
            private(root)?
        }
        if root.is_symlink() {
            return Err(INVALID.into());
        }
        private(&folder)?;
    }
    if root.is_symlink() || folder.is_symlink() {
        return Err(INVALID.into());
    }
    let path = folder.join(name);
    let mut options = std::fs::OpenOptions::new();
    options.append(true).create_new(offset == 0);
    #[cfg(unix)]
    options
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        options
            .share_mode(0)
            .custom_flags(windows_sys::Win32::Storage::FileSystem::FILE_FLAG_OPEN_REPARSE_POINT);
    }
    let mut file = options.open(&path).map_err(|_| INVALID)?;
    let info = file.metadata().map_err(|_| INVALID)?;
    #[cfg(unix)]
    let unique = info.nlink() == 1;
    #[cfg(windows)]
    let unique = crate::platform::private_file(&file);
    if !info.is_file() || !unique || info.len() != offset as u64 {
        return Err(INVALID.into());
    }
    file.write_all(data).map_err(|e| e.to_string())?;
    Ok(if offset + data.len() == total {
        path.to_string_lossy().into_owned()
    } else {
        String::new()
    })
}

pub struct Stream {
    token: Uuid,
    name: String,
    length: usize,
    offset: usize,
    tx: SyncSender<Vec<u8>>,
    result: Receiver<Result<String, String>>,
}

impl Stream {
    fn start(token: Uuid, name: String, length: usize, target: Target, cmd: String) -> Self {
        // A rendezvous (capacity 0) prevents a slow SSH link from queuing
        // the entire file. EOF makes upload.py remove any partial file.
        let (tx, rx) = mpsc::sync_channel::<Vec<u8>>(0);
        let (done, result) = mpsc::channel();
        std::thread::spawn(move || {
            let out = target.run_with_input(
                &cmd,
                move |mut pipe| {
                    while let Ok(data) = rx.recv_timeout(Duration::from_secs(20)) {
                        if pipe.write_all(&data).is_err() {
                            break;
                        }
                    }
                },
                120,
            );
            let _ = done.send(out);
        });
        Self {
            token,
            name,
            length,
            offset: 0,
            tx,
            result,
        }
    }
    fn send(
        &mut self,
        token: Uuid,
        name: &str,
        length: usize,
        offset: usize,
        data: Vec<u8>,
    ) -> Result<(), String> {
        if token != self.token
            || name != self.name
            || length != self.length
            || offset != self.offset
            || data.len() != CHUNK.min(self.length - self.offset)
            || data.is_empty()
        {
            return Err(INVALID.into());
        }
        let size = data.len();
        self.tx.send(data).map_err(|_| INVALID.to_owned())?;
        self.offset += size;
        Ok(())
    }
    fn finish(self) -> Result<String, String> {
        drop(self.tx);
        self.result.recv().map_err(|_| INVALID.to_owned())?
    }
}

#[derive(serde::Serialize, serde::Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Part {
    pub token: Uuid,
    pub name: String,
    pub length: usize,
    pub offset: usize,
    #[serde(skip)]
    pub data: Vec<u8>,
}
impl Part {
    pub(crate) fn expected(&self) -> Result<usize, String> {
        if self.name.trim_matches('.').is_empty()
            || self.name.len() > 255
            || !self
                .name
                .chars()
                .all(|c| c.is_alphanumeric() || ".-_".contains(c))
            || self.token.is_nil()
            || self.length > MAX
            || self.offset > self.length
            || !self.offset.is_multiple_of(CHUNK)
            || (self.offset > 0 && self.offset == self.length)
        {
            return Err(INVALID.into());
        }
        Ok((self.length - self.offset).min(CHUNK))
    }
    pub fn write(self, slot: Slot, target: Target, cmd: String) -> Result<Option<String>, String> {
        let Self {
            token,
            name,
            length,
            offset,
            data,
        } = self;
        let mut pending = slot.try_lock().map_err(|_| "当前终端正在上传附件")?;
        if offset == 0 {
            *pending = Some(Stream::start(token, name.clone(), length, target, cmd));
        }
        let stream = pending.as_mut().ok_or(INVALID)?;
        stream.send(token, &name, length, offset, data)?;
        if stream.offset < length {
            return Ok(None);
        }
        let finished = pending.take().unwrap();
        drop(pending);
        finished.finish().map(Some)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn upload_is_ordered_and_bound_to_one_file() {
        let token = Uuid::new_v4();
        let (tx, rx) = mpsc::sync_channel(2);
        let (done, result) = mpsc::channel();
        let n = CHUNK + 7;
        let mut s = Stream {
            token,
            name: "abc".into(),
            length: n,
            offset: 0,
            tx,
            result,
        };
        s.send(token, "abc", n, 0, vec![1; CHUNK]).unwrap();
        assert!(s.send(token, "abc", n, 0, vec![1; CHUNK]).is_err());
        assert!(s.send(Uuid::new_v4(), "abc", n, CHUNK, vec![2; 7]).is_err());
        assert!(s.send(token, "def", n, CHUNK, vec![2; 7]).is_err());
        assert!(s.send(token, "abc", n + 1, CHUNK, vec![2; 8]).is_err());
        assert!(s.send(token, "abc", n, CHUNK, vec![2; 6]).is_err());
        s.send(token, "abc", n, CHUNK, vec![2; 7]).unwrap();
        assert_eq!(rx.recv().unwrap(), vec![1; CHUNK]);
        assert_eq!(rx.recv().unwrap(), vec![2; 7]);
        done.send(Ok("verified".into())).unwrap();
        assert_eq!(s.finish().unwrap(), "verified");
        assert!(rx.recv().is_err());
    }

    #[test]
    #[ignore = "trusted SSH alias, verify 32 MiB in memory without writing a remote file"]
    fn streamed_upload() {
        let target = Target {
            alias: std::env::var("PANETIDE_TEST_HOST").unwrap(),
            launcher: std::env::var("PANETIDE_TEST_LAUNCHER").unwrap_or_default(),
            ..Default::default()
        };
        let script = "import sys
for i in range(64):
 assert sys.stdin.buffer.read(524288)==bytes([i])*524288
assert not sys.stdin.buffer.read(1)
print('verified')";
        let cmd = target.inside(&format!("python3 -c {}", crate::ssh::quote(script)));
        let token = Uuid::new_v4();
        let slot = Slot::default();
        for i in 0..64 {
            let part = Part {
                token,
                name: "test.bin".into(),
                length: MAX,
                offset: i * CHUNK,
                data: vec![i as u8; CHUNK],
            };
            let out = part
                .write(slot.clone(), target.clone(), cmd.clone())
                .unwrap();
            assert_eq!(
                out.as_deref().map(str::trim),
                if i == 63 { Some("verified") } else { None }
            );
        }
        assert!(slot.lock().unwrap().is_none());
    }
}
