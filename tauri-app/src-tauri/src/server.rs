//! Runs the Node.js server that is packaged with the app.

use std::fmt::Display;
use std::fs::{self, File};
use std::io;
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::os::windows::io::AsRawHandle;
use std::os::windows::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::thread::sleep;
use std::time::{Duration, Instant};

use win32job::{ExtendedLimitInfo, Job};
use windows::core::PWSTR;
use windows::Win32::Foundation::CloseHandle;
use windows::Win32::System::Threading::{
    OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
};

/// The web page connects to this port, so it cannot be changed here alone.
pub const PORT: u16 = 5000;
const START_TIMEOUT: Duration = Duration::from_secs(60);
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub struct Server {
    child: Child,
    // Windows ends the server and every mc it started when this is closed, also
    // when the app itself crashes.
    job: Job,
}

fn answers() -> bool {
    ["127.0.0.1", "::1"].iter().any(|ip| {
        let address = SocketAddr::new(ip.parse::<IpAddr>().unwrap(), PORT);
        TcpStream::connect_timeout(&address, Duration::from_millis(300)).is_ok()
    })
}

/// The Electron app and this one use the same port and history. Only one of
/// them can run at a time.
fn port_is_free() -> bool {
    !answers() && TcpListener::bind(("127.0.0.1", PORT)).is_ok()
}

fn not_started(reason: impl Display) -> String {
    format!("The server could not be started: {reason}")
}

fn process_path(id: u32) -> Option<String> {
    let mut path = [0u16; 1024];
    let mut length = path.len() as u32;
    // SAFETY: `length` is the size of `path`, and the handle is closed once.
    unsafe {
        let process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, id).ok()?;
        let result = QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            PWSTR(path.as_mut_ptr()),
            &mut length,
        );
        let _ = CloseHandle(process);
        result.ok()?;
    }
    Some(String::from_utf16_lossy(&path[..length as usize]))
}

impl Server {
    /// `app_dir` holds the packaged files, `data_dir` the history of the user.
    pub fn start(app_dir: &Path, data_dir: &Path) -> Result<Self, String> {
        if !port_is_free() {
            return Err(format!(
                "Port {PORT} is already in use. Close the other S3 Migration Scheduler, or the \
                 program that uses this port, and start the app again."
            ));
        }
        let mut server = Self::spawn(app_dir, data_dir).map_err(not_started)?;

        let started = Instant::now();
        while !answers() {
            if let Some(status) = server.exit_status() {
                return Err(not_started(status));
            }
            if started.elapsed() > START_TIMEOUT {
                return Err(not_started("it did not answer in time"));
            }
            sleep(Duration::from_millis(100));
        }
        Ok(server)
    }

    fn spawn(app_dir: &Path, data_dir: &Path) -> io::Result<Self> {
        let logs = data_dir.join("logs");
        fs::create_dir_all(&logs)?;
        // The data folder of the user, with a fixed file name.
        // nosemgrep: rust.actix.path-traversal.tainted-path.tainted-path
        let output = File::create(data_dir.join("server.log"))?;

        let mut limits = ExtendedLimitInfo::new();
        limits.limit_kill_on_job_close();
        let job = Job::create_with_limit_info(&limits).map_err(io::Error::other)?;

        let server_dir = app_dir.join("server");
        // Node.js from the folder of the app, started without a shell.
        // nosemgrep: rust.actix.command-injection.rust-actix-command-injection.rust-actix-command-injection
        let mut child = Command::new(app_dir.join("node").join("node.exe"))
            .arg(server_dir.join("index.js"))
            .current_dir(&server_dir)
            .env_remove("NODE_OPTIONS")
            .env("NODE_ENV", "production")
            .env("HOST", "127.0.0.1")
            .env("PORT", PORT.to_string())
            .env("FRONTEND_URL", format!("http://localhost:{PORT}"))
            .env("DB_PATH", data_dir.join("data").join("migrations.db"))
            .env("LOG_PATH", logs)
            .env("MC_PATH", app_dir.join("mcli.exe"))
            .env("CLIENT_BUILD_PATH", app_dir.join("client").join("build"))
            .stdin(Stdio::null())
            .stdout(output.try_clone()?)
            .stderr(output)
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()?;
        if let Err(error) = job.assign_process(child.as_raw_handle() as isize) {
            let _ = child.kill();
            return Err(io::Error::other(error));
        }
        Ok(Self { child, job })
    }

    /// `None` while the server is running.
    pub fn exit_status(&mut self) -> Option<String> {
        match self.child.try_wait() {
            Ok(None) => None,
            Ok(Some(status)) => Some(status.to_string()),
            Err(error) => Some(error.to_string()),
        }
    }

    /// Whether the server is running mcli, which it does during a copy.
    pub fn is_copying(&self) -> bool {
        let ids = self.job.query_process_id_list().unwrap_or_default();
        ids.into_iter().any(|id| {
            process_path(id as u32).is_some_and(|path| path.to_lowercase().ends_with("\\mcli.exe"))
        })
    }
}
