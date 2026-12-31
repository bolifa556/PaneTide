#[cfg(windows)]
use std::os::windows::io::{AsRawSocket, RawSocket};
use std::{
    io::{self, Read, Write},
    net::{SocketAddr, TcpListener, TcpStream},
    path::Path,
    time::Duration,
};
const AUTH: usize = 32;

pub struct Listener {
    socket: TcpListener,
    proof: String,
}
#[cfg(windows)]
impl AsRawSocket for Listener {
    fn as_raw_socket(&self) -> RawSocket {
        self.socket.as_raw_socket()
    }
}
impl Listener {
    pub fn bind(path: impl AsRef<Path>) -> io::Result<Self> {
        let socket = TcpListener::bind(("127.0.0.1", 0))?;
        let proof = uuid::Uuid::new_v4().simple().to_string();
        let mut file = std::fs::File::create_new(path)?;
        write!(file, "{}\n{}", socket.local_addr()?.port(), proof)?;
        Ok(Self { socket, proof })
    }
    #[cfg(windows)]
    pub fn set_nonblocking(&self, b: bool) -> io::Result<()> {
        self.socket.set_nonblocking(b)
    }
    pub fn accept(&self) -> io::Result<(TcpStream, SocketAddr)> {
        let (mut peer, addr) = self.socket.accept()?;
        peer.set_nonblocking(false)?;
        peer.set_read_timeout(Some(Duration::from_secs(2)))?;
        let mut buf = [0; AUTH];
        if peer.read_exact(&mut buf).is_err() || buf.as_slice() != self.proof.as_bytes() {
            return Err(io::ErrorKind::Interrupted.into());
        }
        peer.set_read_timeout(None)?;
        peer.set_nodelay(true)?;
        Ok((peer, addr))
    }
    #[cfg(windows)]
    pub async fn accept_one(self) -> io::Result<tokio::net::TcpStream> {
        use tokio::io::AsyncReadExt;
        let socket = tokio::net::TcpListener::from_std(self.socket)?;
        loop {
            let (mut peer, _) = socket.accept().await?;
            let mut buf = [0; AUTH];
            if let Ok(Ok(_)) =
                tokio::time::timeout(Duration::from_secs(2), peer.read_exact(&mut buf)).await
            {
                if buf.as_slice() == self.proof.as_bytes() {
                    peer.set_nodelay(true)?;
                    return Ok(peer);
                }
            }
        }
    }
}

pub fn connect(path: impl AsRef<Path>) -> io::Result<TcpStream> {
    let info = std::fs::read_to_string(path)?;
    let (port, key) = info.split_once('\n').ok_or(io::ErrorKind::InvalidData)?;
    if key.len() != AUTH || !key.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let port = port
        .parse::<u16>()
        .map_err(|_| io::ErrorKind::InvalidData)?;
    let mut peer = TcpStream::connect(("127.0.0.1", port))?;
    peer.set_nodelay(true)?;
    peer.write_all(key.as_bytes())?;
    Ok(peer)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_unauthenticated_local_peer_and_consumes_only_proof() {
        let dir = crate::ipc::private_dir("test-").unwrap();
        let path = dir.join("link");
        let l = Listener::bind(&path).unwrap();
        let mut a = TcpStream::connect(l.socket.local_addr().unwrap()).unwrap();
        a.write_all(&[0; AUTH]).unwrap();
        assert!(l.accept().is_err());
        let mut b = connect(&path).unwrap();
        b.write_all(b"payload").unwrap();
        let (mut p, _) = l.accept().unwrap();
        let mut msg = [0; 7];
        p.read_exact(&mut msg).unwrap();
        assert_eq!(&msg, b"payload");
        std::fs::remove_dir_all(dir).unwrap();
    }
}
