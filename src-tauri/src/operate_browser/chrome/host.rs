//! Chrome starts the installed Macro binary with the extension origin as argv[1].
//! This mode runs before Tauri, writes only Native Messaging frames to stdout,
//! and has no access to the application database, webviews, or Chrome profile.
use std::io::{self, ErrorKind};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

pub(super) const EXTENSION_ORIGIN: &str = "chrome-extension://hmpjndncpfmiaclkcgjdkfmhmmnfakib/";
const MAX_FRAME: usize = 8192;

pub(super) fn valid_code(code: &str) -> bool {
    code.len() == 12 && code.bytes().all(|b| b.is_ascii_hexdigit())
}

pub(super) async fn read(input: &mut (impl AsyncRead + Unpin)) -> io::Result<Vec<u8>> {
    let mut header = [0; 4];
    input.read_exact(&mut header).await?;
    let len = u32::from_ne_bytes(header) as usize;
    if !(1..=MAX_FRAME).contains(&len) {
        return Err(ErrorKind::InvalidData.into());
    }
    let mut message = vec![0; len];
    input.read_exact(&mut message).await?;
    Ok(message)
}

pub(super) async fn write(output: &mut (impl AsyncWrite + Unpin), bytes: &[u8]) -> io::Result<()> {
    if !(1..=MAX_FRAME).contains(&bytes.len()) {
        return Err(ErrorKind::InvalidData.into());
    }
    output
        .write_all(&(bytes.len() as u32).to_ne_bytes())
        .await?;
    output.write_all(bytes).await?;
    output.flush().await
}

#[cfg(unix)]
mod local {
    use super::*;
    use std::{
        fs,
        os::unix::fs::{DirBuilderExt, PermissionsExt},
        path::PathBuf,
    };
    use tokio::net::{UnixListener, UnixStream};

    fn endpoint(code: &str) -> io::Result<PathBuf> {
        let dir = dirs::runtime_dir()
            .or_else(dirs::cache_dir)
            .ok_or(ErrorKind::NotFound)?
            .join("com.macro.desktop")
            .join("link");
        Ok(dir.join(code))
    }

    pub(crate) struct Listener(UnixListener, PathBuf);

    impl Listener {
        pub(crate) fn bind(code: &str) -> io::Result<Self> {
            let path = endpoint(code)?;
            let dir = path.parent().ok_or(ErrorKind::NotFound)?;
            fs::DirBuilder::new()
                .mode(0o700)
                .recursive(true)
                .create(dir)?;
            let metadata = fs::symlink_metadata(dir)?;
            if !metadata.is_dir() || metadata.permissions().mode() & 0o077 != 0 {
                return Err(ErrorKind::PermissionDenied.into());
            }
            Ok(Self(UnixListener::bind(&path)?, path))
        }
        pub(crate) async fn accept(self) -> io::Result<UnixStream> {
            Ok(self.0.accept().await?.0)
        }
    }

    impl Drop for Listener {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.1);
        }
    }

    pub(super) async fn connect(code: &str) -> io::Result<UnixStream> {
        UnixStream::connect(endpoint(code)?).await
    }
}

#[cfg(windows)]
mod local {
    use super::*;
    use tokio::net::windows::named_pipe::{
        ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
    };
    fn endpoint(code: &str) -> String {
        format!(r"\\.\pipe\com.macro.desktop.operate.{code}")
    }

    pub(crate) struct Listener(NamedPipeServer);
    impl Listener {
        pub(crate) fn bind(code: &str) -> io::Result<Self> {
            Ok(Self(
                ServerOptions::new()
                    .first_pipe_instance(true)
                    .reject_remote_clients(true)
                    .max_instances(1)
                    .create(endpoint(code))?,
            ))
        }
        pub(crate) async fn accept(self) -> io::Result<NamedPipeServer> {
            self.0.connect().await?;
            Ok(self.0)
        }
    }
    pub(super) async fn connect(code: &str) -> io::Result<NamedPipeClient> {
        ClientOptions::new().open(endpoint(code))
    }
}
pub(super) use local::Listener;

async fn relay(
    mut input: impl AsyncRead + Unpin,
    mut output: impl AsyncWrite + Unpin,
) -> io::Result<()> {
    loop {
        write(&mut output, &read(&mut input).await?).await?;
    }
}

async fn serve(
    mut input: impl AsyncRead + Unpin,
    output: impl AsyncWrite + Unpin,
) -> io::Result<()> {
    let first = read(&mut input).await?;
    let Ok(super::Request::Connect { code, .. }) = serde_json::from_slice(&first) else {
        return Err(ErrorKind::InvalidData.into());
    };
    if !valid_code(&code) {
        return Err(ErrorKind::InvalidData.into());
    }
    let mut channel = local::connect(&code).await?;
    write(&mut channel, &first).await?;
    let (reader, writer) = tokio::io::split(channel);
    tokio::select! {
        result = relay(input, writer) => result,
        result = relay(reader, output) => result,
    }
}

pub fn run_operate_chrome_host() -> Option<i32> {
    let origin = std::env::args_os().nth(1)?;
    let origin = origin.to_str()?;
    if !origin.starts_with("chrome-extension://") {
        return None;
    }
    if origin != EXTENSION_ORIGIN {
        return Some(1);
    }
    let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    else {
        return Some(1);
    };
    let result = runtime.block_on(async { serve(tokio::io::stdin(), tokio::io::stdout()).await });
    // The stdin reader may still be waiting for Chrome when Macro disconnects.
    runtime.shutdown_background();
    Some(match result {
        Ok(()) => 0,
        Err(e) if matches!(e.kind(), ErrorKind::UnexpectedEof | ErrorKind::BrokenPipe) => 0,
        Err(_) => 1,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn bounds_frames_before_allocating_and_rejects_non_codes() {
        for size in [0u32, 8193, u32::MAX] {
            assert_eq!(
                read(&mut size.to_ne_bytes().as_slice())
                    .await
                    .unwrap_err()
                    .kind(),
                ErrorKind::InvalidData
            );
        }
        let mut bytes = vec![];
        write(&mut bytes, "élément".as_bytes()).await.unwrap();
        assert_eq!(
            read(&mut bytes.as_slice()).await.unwrap(),
            "élément".as_bytes()
        );
        assert!(!valid_code("../something"));
        assert!(!valid_code("ffffff"));
        assert!(valid_code("01abcdef2345"));
    }
}
