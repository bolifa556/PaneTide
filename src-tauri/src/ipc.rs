//! Per-process endpoints. On Windows the rendezvous file lives in the user's
//! private temporary directory. Peers must authenticate before any protocol data.
#[cfg(unix)]
pub use std::os::unix::net::{UnixListener as Listener, UnixStream as Stream};
use std::{io, path::PathBuf};
#[cfg(unix)]
pub use tokio::net::UnixStream as AsyncStream;
#[cfg(any(windows, test))]
mod loopback;
#[cfg(windows)]
pub use loopback::{connect, Listener};
#[cfg(windows)]
pub use std::net::TcpStream as Stream;
#[cfg(windows)]
pub use tokio::net::TcpStream as AsyncStream;
#[cfg(unix)]
pub fn connect(path: impl AsRef<std::path::Path>) -> io::Result<Stream> {
    Stream::connect(path)
}

pub fn private_dir(label: &str) -> io::Result<PathBuf> {
    #[cfg(unix)]
    let root = PathBuf::from("/tmp");
    #[cfg(windows)]
    let root = std::env::temp_dir();
    let dir = root.join(format!("panetide-{label}{}", uuid::Uuid::new_v4().simple()));
    crate::platform::create_private(&dir)?;
    Ok(dir)
}

#[cfg(unix)]
pub async fn accept_one(listener: Listener) -> io::Result<AsyncStream> {
    let (socket, _) = tokio::net::UnixListener::from_std(listener)?
        .accept()
        .await?;
    Ok(socket)
}
#[cfg(windows)]
pub async fn accept_one(listener: Listener) -> io::Result<AsyncStream> {
    listener.accept_one().await
}
