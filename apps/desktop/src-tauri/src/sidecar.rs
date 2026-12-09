//! Managed local engine: the `helmd` sidecar bundled with Helm Desktop.
//!
//! Installers ship `helmd` beside the app executable (Tauri `externalBin`).
//! Desktop starts it on demand so a fresh install works with zero setup, and
//! stops only the child it spawned itself: an externally started helmd (CLI,
//! service, another app) is reused and never killed.
//!
//! std + tauri + serde_json only, so Cargo.lock never changes for this.

use serde_json::{json, Value};
use std::fs;
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const LOCAL_PORT: u16 = 4242;
const START_TIMEOUT: Duration = Duration::from_secs(10);
const POLL_INTERVAL: Duration = Duration::from_millis(120);
const STOP_GRACE: Duration = Duration::from_millis(2500);
const LOG_LIMIT_BYTES: u64 = 5 * 1024 * 1024;
const LOG_TAIL_BYTES: u64 = 2048;

#[cfg(windows)]
const BINARY_NAME: &str = "helmd.exe";
#[cfg(not(windows))]
const BINARY_NAME: &str = "helmd";

/// Rust target triple this build was compiled for (the sidecar's suffix in dev builds).
fn target_triple() -> &'static str {
    match (std::env::consts::ARCH, std::env::consts::OS) {
        ("aarch64", "macos") => "aarch64-apple-darwin",
        ("x86_64", "macos") => "x86_64-apple-darwin",
        ("x86_64", "linux") => "x86_64-unknown-linux-gnu",
        ("aarch64", "linux") => "aarch64-unknown-linux-gnu",
        ("x86_64", "windows") => "x86_64-pc-windows-msvc",
        ("aarch64", "windows") => "aarch64-pc-windows-msvc",
        _ => "unknown",
    }
}

fn local_url() -> String {
    format!("http://127.0.0.1:{LOCAL_PORT}")
}

/// What the frontend sees (`LocalPodStatus` in `src/lib/local-pod.ts`).
#[derive(Debug, Clone, Default, PartialEq)]
pub struct LocalPodStatus {
    pub bundled: bool,
    pub running: bool,
    pub managed: bool,
    pub url: String,
    pub pid: Option<u32>,
    pub binary_path: Option<String>,
    pub error: Option<String>,
}

impl LocalPodStatus {
    pub fn to_json(&self) -> Value {
        let mut value = json!({
            "bundled": self.bundled,
            "running": self.running,
            "managed": self.managed,
            "url": self.url,
        });
        let obj = value.as_object_mut().expect("status is an object");
        if let Some(pid) = self.pid {
            obj.insert("pid".into(), json!(pid));
        }
        if let Some(path) = &self.binary_path {
            obj.insert("binaryPath".into(), json!(path));
        }
        if let Some(error) = &self.error {
            obj.insert("error".into(), json!(error));
        }
        value
    }
}

pub struct ManagedChild {
    child: Child,
    binary: PathBuf,
}

/// The helmd child this Desktop process spawned, if any.
#[derive(Default)]
pub struct SidecarState(pub Mutex<Option<ManagedChild>>);

/* ------------------------------------------------------------------------ */
/* Binary resolution                                                        */
/* ------------------------------------------------------------------------ */

/// Candidates beside the app executable: `helmd[.exe]` (installed bundles)
/// and `helmd-<triple>[.exe]` (dev builds that copy the raw sidecar).
pub fn bundled_candidates(exe_dir: &Path) -> Vec<PathBuf> {
    let suffix = if cfg!(windows) { ".exe" } else { "" };
    vec![exe_dir.join(BINARY_NAME), exe_dir.join(format!("helmd-{}{suffix}", target_triple()))]
}

/// Dev fallbacks: `~/.local/bin/helmd`, then `helmd` on PATH.
pub fn fallback_candidates(home: Option<&Path>, path_var: Option<&std::ffi::OsStr>) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(home) = home {
        out.push(home.join(".local").join("bin").join(BINARY_NAME));
    }
    if let Some(path_var) = path_var {
        out.extend(std::env::split_paths(path_var).map(|dir| dir.join(BINARY_NAME)));
    }
    out
}

fn is_executable_file(path: &Path) -> bool {
    let Ok(meta) = fs::metadata(path) else { return false };
    if !meta.is_file() || meta.len() == 0 {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

/// First existing executable among `candidates`.
pub fn first_executable(candidates: &[PathBuf]) -> Option<PathBuf> {
    candidates.iter().find(|path| is_executable_file(path)).cloned()
}

fn home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
}

/// The helmd to run: bundled beside the app first, then the dev fallbacks.
pub fn find_helmd_binary() -> Option<PathBuf> {
    let exe_dir = std::env::current_exe().ok().and_then(|exe| exe.parent().map(Path::to_path_buf));
    if let Some(found) = exe_dir.as_deref().and_then(|dir| first_executable(&bundled_candidates(dir))) {
        return Some(found);
    }
    first_executable(&fallback_candidates(home_dir().as_deref(), std::env::var_os("PATH").as_deref()))
}

/* ------------------------------------------------------------------------ */
/* Health                                                                   */
/* ------------------------------------------------------------------------ */

/// HTTP 200 with a helmd `/health` body (`"service":"helmd"`).
pub fn is_helm_health_response(raw: &str) -> bool {
    let mut lines = raw.lines();
    let ok = lines
        .next()
        .map(|status| {
            let mut parts = status.split_whitespace();
            matches!(parts.next(), Some(v) if v.starts_with("HTTP/")) && parts.next() == Some("200")
        })
        .unwrap_or(false);
    if !ok {
        return false;
    }
    let body = raw.split_once("\r\n\r\n").or_else(|| raw.split_once("\n\n")).map(|(_, body)| body).unwrap_or("");
    let compact: String = body.chars().filter(|c| !c.is_whitespace()).collect();
    compact.contains(r#""service":"helmd""#)
}

/// `GET /health` on loopback with tight timeouts (std only, no HTTP client crate).
pub fn probe_local_health(port: u16) -> bool {
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(250)) else { return false };
    let _ = stream.set_read_timeout(Some(Duration::from_millis(500)));
    let _ = stream.set_write_timeout(Some(Duration::from_millis(500)));
    if stream
        .write_all(b"GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
        .is_err()
    {
        return false;
    }
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() > 64 * 1024 {
                    break;
                }
            }
            // Timeout: judge whatever arrived.
            Err(_) => break,
        }
    }
    is_helm_health_response(&String::from_utf8_lossy(&buf))
}

/* ------------------------------------------------------------------------ */
/* Logs                                                                     */
/* ------------------------------------------------------------------------ */

fn log_path() -> Option<PathBuf> {
    crate::pods::data_dir().map(|dir| dir.join("logs").join("helmd-desktop.log"))
}

#[cfg(unix)]
fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    use std::os::unix::fs::DirBuilderExt;
    if dir.is_dir() {
        return Ok(());
    }
    fs::DirBuilder::new().recursive(true).mode(0o700).create(dir)
}

#[cfg(not(unix))]
fn create_private_dir(dir: &Path) -> std::io::Result<()> {
    fs::create_dir_all(dir)
}

/// Append-mode log (truncated past 5 MB) so helmd's stdout/stderr never block on a pipe.
fn open_log(path: &Path) -> std::io::Result<fs::File> {
    if let Some(dir) = path.parent() {
        create_private_dir(dir)?;
    }
    let too_big = fs::metadata(path).map(|meta| meta.len() > LOG_LIMIT_BYTES).unwrap_or(false);
    let mut options = fs::OpenOptions::new();
    options.create(true);
    if too_big {
        options.write(true).truncate(true);
    } else {
        options.append(true);
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}

fn log_tail(path: &Path) -> Option<String> {
    let mut file = fs::File::open(path).ok()?;
    let len = file.metadata().ok()?.len();
    file.seek(SeekFrom::Start(len.saturating_sub(LOG_TAIL_BYTES))).ok()?;
    let mut buf = Vec::new();
    file.read_to_end(&mut buf).ok()?;
    let text = String::from_utf8_lossy(&buf).trim().to_string();
    (!text.is_empty()).then_some(text)
}

/* ------------------------------------------------------------------------ */
/* Lifecycle                                                                */
/* ------------------------------------------------------------------------ */

/// Forget (and reap) our child if it already exited, so no zombie lingers.
fn reap_exited(slot: &mut Option<ManagedChild>) {
    if let Some(managed) = slot.as_mut() {
        if !matches!(managed.child.try_wait(), Ok(None)) {
            *slot = None;
        }
    }
}

fn status_for(slot: &Option<ManagedChild>, running: bool) -> LocalPodStatus {
    let binary = slot.as_ref().map(|m| m.binary.clone()).or_else(find_helmd_binary);
    let managed = running && slot.is_some();
    LocalPodStatus {
        bundled: binary.is_some(),
        running,
        managed,
        url: local_url(),
        pid: if managed { slot.as_ref().map(|m| m.child.id()) } else { None },
        binary_path: binary.map(|path| path.display().to_string()),
        error: None,
    }
}

pub fn local_pod_status(state: &SidecarState) -> LocalPodStatus {
    let mut slot = state.0.lock().unwrap_or_else(|e| e.into_inner());
    reap_exited(&mut slot);
    status_for(&slot, probe_local_health(LOCAL_PORT))
}

pub fn ensure_local_pod(state: &SidecarState) -> LocalPodStatus {
    let mut slot = state.0.lock().unwrap_or_else(|e| e.into_inner());
    reap_exited(&mut slot);
    // Already answering (ours or external): never spawn a duplicate.
    if probe_local_health(LOCAL_PORT) {
        return status_for(&slot, true);
    }
    // Our child is alive but not healthy yet (e.g. still booting): wait for it instead of spawning again.
    if slot.is_none() {
        let Some(binary) = find_helmd_binary() else {
            return LocalPodStatus {
                url: local_url(),
                error: Some("Bundled helmd binary not found.".into()),
                ..Default::default()
            };
        };
        match spawn(&binary) {
            Ok(child) => *slot = Some(ManagedChild { child, binary }),
            Err(error) => {
                return LocalPodStatus {
                    bundled: true,
                    url: local_url(),
                    binary_path: Some(binary.display().to_string()),
                    error: Some(error),
                    ..Default::default()
                }
            }
        }
    }

    let deadline = Instant::now() + START_TIMEOUT;
    loop {
        if probe_local_health(LOCAL_PORT) {
            return status_for(&slot, true);
        }
        let exited = slot.as_mut().map(|m| m.child.try_wait()).and_then(Result::ok).flatten();
        if let Some(exit) = exited {
            let binary = slot.take().map(|m| m.binary);
            let detail = log_path().as_deref().and_then(log_tail);
            return LocalPodStatus {
                bundled: true,
                url: local_url(),
                binary_path: binary.map(|path| path.display().to_string()),
                error: Some(match detail {
                    Some(tail) => format!("helmd exited ({exit}).\n{tail}"),
                    None => format!("helmd exited ({exit})."),
                }),
                ..Default::default()
            };
        }
        if Instant::now() >= deadline {
            let mut status = status_for(&slot, false);
            status.error = Some("helmd did not answer on 127.0.0.1:4242 within 10s.".into());
            return status;
        }
        std::thread::sleep(POLL_INTERVAL);
    }
}

fn spawn(binary: &Path) -> Result<Child, String> {
    let mut command = Command::new(binary);
    command.env("HELM_PORT", LOCAL_PORT.to_string()).env("HELM_HOST", "auto").stdin(Stdio::null());
    match log_path().map(|path| open_log(&path)) {
        Some(Ok(log)) => {
            let err = log.try_clone().map(Stdio::from).unwrap_or_else(|_| Stdio::null());
            command.stdout(Stdio::from(log)).stderr(err);
        }
        _ => {
            command.stdout(Stdio::null()).stderr(Stdio::null());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    command.spawn().map_err(|err| format!("Could not start {}: {err}", binary.display()))
}

/// SIGTERM (Unix) with a grace period, then kill. Always waits, so no zombie.
fn terminate(mut managed: ManagedChild) {
    #[cfg(unix)]
    {
        let pid = managed.child.id().to_string();
        let signalled = Command::new("/bin/kill")
            .args(["-TERM", &pid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|status| status.success())
            .unwrap_or(false);
        if signalled {
            let deadline = Instant::now() + STOP_GRACE;
            while Instant::now() < deadline {
                if !matches!(managed.child.try_wait(), Ok(None)) {
                    return;
                }
                std::thread::sleep(Duration::from_millis(50));
            }
        }
    }
    let _ = managed.child.kill();
    let _ = managed.child.wait();
}

/// Stop the helmd this app started; an external helmd is left alone.
pub fn stop_local_pod(state: &SidecarState) -> LocalPodStatus {
    let taken = {
        let mut slot = state.0.lock().unwrap_or_else(|e| e.into_inner());
        reap_exited(&mut slot);
        slot.take()
    };
    if let Some(managed) = taken {
        terminate(managed);
    }
    local_pod_status(state)
}

/// App exit: stop our child, if any.
pub fn shutdown_managed<R: tauri::Runtime>(app: &tauri::AppHandle<R>) {
    use tauri::Manager;
    let Some(state) = app.try_state::<SidecarState>() else { return };
    let taken = state.0.lock().unwrap_or_else(|e| e.into_inner()).take();
    if let Some(managed) = taken {
        terminate(managed);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("helm-sidecar-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_exec(path: &Path) {
        fs::write(path, b"#!/bin/sh\nexit 0\n").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    #[test]
    fn recognizes_helmd_health() {
        let ok = "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\n\r\n{\"ok\":true,\"service\":\"helmd\",\"podId\":\"pod_1\"}";
        assert!(is_helm_health_response(ok));
        assert!(is_helm_health_response("HTTP/1.1 200 OK\r\n\r\n{ \"service\": \"helmd\" }"));
        assert!(!is_helm_health_response("HTTP/1.1 503 Service Unavailable\r\n\r\n{\"service\":\"helmd\"}"));
        assert!(!is_helm_health_response("HTTP/1.1 200 OK\r\n\r\n{\"service\":\"other\"}"));
        // The marker must be in the body, not a header.
        assert!(!is_helm_health_response("HTTP/1.1 200 OK\r\nx-note: \"service\":\"helmd\"\r\n\r\n{}"));
        assert!(!is_helm_health_response(""));
    }

    #[test]
    fn probe_fails_fast_when_nothing_listens() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        assert!(!probe_local_health(port));
    }

    #[test]
    fn probe_accepts_a_helmd_server() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let server = std::thread::spawn(move || {
            let (mut socket, _) = listener.accept().unwrap();
            let mut buf = [0u8; 1024];
            let _ = socket.read(&mut buf);
            let body = r#"{"ok":true,"service":"helmd"}"#;
            let _ = write!(socket, "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len());
        });
        assert!(probe_local_health(port));
        server.join().unwrap();
    }

    #[test]
    fn resolves_bundled_binary_beside_exe() {
        let dir = temp_dir("bundled");
        assert_eq!(first_executable(&bundled_candidates(&dir)), None);
        let triple = dir.join(format!("helmd-{}{}", target_triple(), if cfg!(windows) { ".exe" } else { "" }));
        write_exec(&triple);
        assert_eq!(first_executable(&bundled_candidates(&dir)), Some(triple.clone()));
        // The plain name (what installers ship) wins over the triple-suffixed dev copy.
        let plain = dir.join(BINARY_NAME);
        write_exec(&plain);
        assert_eq!(first_executable(&bundled_candidates(&dir)), Some(plain));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn falls_back_to_local_bin_then_path() {
        let home = temp_dir("home");
        let path_dir = temp_dir("path");
        let path_var = std::env::join_paths([&path_dir]).unwrap();
        let candidates = fallback_candidates(Some(&home), Some(&path_var));
        assert_eq!(first_executable(&candidates), None);
        let on_path = path_dir.join(BINARY_NAME);
        write_exec(&on_path);
        assert_eq!(first_executable(&candidates), Some(on_path));
        let local_bin = home.join(".local").join("bin");
        fs::create_dir_all(&local_bin).unwrap();
        write_exec(&local_bin.join(BINARY_NAME));
        assert_eq!(first_executable(&candidates), Some(local_bin.join(BINARY_NAME)));
        let _ = fs::remove_dir_all(&home);
        let _ = fs::remove_dir_all(&path_dir);
    }

    #[cfg(unix)]
    #[test]
    fn skips_non_executable_and_empty_files() {
        let dir = temp_dir("nonexec");
        fs::write(dir.join(BINARY_NAME), b"data").unwrap();
        assert_eq!(first_executable(&bundled_candidates(&dir)), None);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn serializes_status_with_camel_case_optionals() {
        let missing = LocalPodStatus { url: local_url(), error: Some("Bundled helmd binary not found.".into()), ..Default::default() };
        assert_eq!(
            missing.to_json(),
            json!({ "bundled": false, "running": false, "managed": false, "url": "http://127.0.0.1:4242", "error": "Bundled helmd binary not found." })
        );
        let running = LocalPodStatus {
            bundled: true,
            running: true,
            managed: true,
            url: local_url(),
            pid: Some(42),
            binary_path: Some("/Applications/Helm.app/Contents/MacOS/helmd".into()),
            error: None,
        };
        let value = running.to_json();
        assert_eq!(value["pid"], 42);
        assert_eq!(value["binaryPath"], "/Applications/Helm.app/Contents/MacOS/helmd");
        assert!(value.get("error").is_none());
    }

    #[test]
    fn log_tail_reads_the_end() {
        let dir = temp_dir("log");
        let path = dir.join("logs").join("helmd-desktop.log");
        let mut file = open_log(&path).unwrap();
        writeln!(file, "{}", "x".repeat(4096)).unwrap();
        writeln!(file, "EADDRINUSE: port 4242").unwrap();
        let tail = log_tail(&path).unwrap();
        assert!(tail.ends_with("EADDRINUSE: port 4242"));
        assert!(tail.len() <= LOG_TAIL_BYTES as usize);
        let _ = fs::remove_dir_all(&dir);
    }
}
