use std::{
    env, fs,
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    str::FromStr,
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use tauri::Emitter;

const SHA256_SUMS: &str = "SHA256SUMS.txt";
const PROGRESS_EVENT: &str = "helm-client-update-progress";
static UPDATING: AtomicBool = AtomicBool::new(false);

fn emit_progress(app: &tauri::AppHandle, phase: &str, percent: Option<u8>, detail: &str) {
    let _ = app.emit(
        PROGRESS_EVENT,
        serde_json::json!({
            "phase": phase,
            "progressPercent": percent,
            "detail": detail,
        }),
    );
}

#[tauri::command]
pub fn get_desktop_client_info(app: tauri::AppHandle) -> tauri::ipc::Response {
    // package_info includes the version supplied by the release workflow via Tauri config.
    tauri::ipc::Response::new(format!(
        r#"{{"version":"{}","os":"{}","arch":"{}","canSelfUpdate":{}}}"#,
        app.package_info().version,
        env::consts::OS,
        env::consts::ARCH,
        installation().is_some()
    ))
}

#[tauri::command]
pub async fn apply_desktop_self_update(
    app: tauri::AppHandle,
    version: String,
    asset_url: String,
    sha256_sums_url: String,
    asset_name: String,
) -> Result<(), String> {
    let version = version.strip_prefix('v').unwrap_or(&version);
    let current = &app.package_info().version;
    let expected_version = parse_version(current, version)
        .filter(|target| target > current)
        .ok_or("The update must be newer than this Helm Desktop version.")?;
    if !asset_names(version).contains(&asset_name) {
        return Err("The release asset does not match this Helm Desktop platform.".into());
    }
    let release = github_release_path(&asset_url, &asset_name, version)?;
    if release != github_release_path(&sha256_sums_url, SHA256_SUMS, version)? {
        return Err("The asset and checksum file must belong to the same GitHub release.".into());
    }
    let target = installation().ok_or("This Helm Desktop installation cannot self-update.")?;
    if UPDATING.swap(true, Ordering::AcqRel) {
        return Err("A Helm Desktop update is already in progress.".into());
    }
    let version = version.to_string();
    let progress_app = app.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let stage = Stage::new(&env::temp_dir(), ".helm-desktop-download")?;
        let sums = stage.path.join(SHA256_SUMS);
        let asset = stage.path.join(&asset_name);
        emit_progress(&progress_app, "downloading", None, "Fetching checksums…");
        download(&sha256_sums_url, &sums, &release, &version, 30, None)?;
        let expected = checksum(&fs::read_to_string(&sums).map_err(err)?, &asset_name)?;
        emit_progress(
            &progress_app,
            "downloading",
            Some(0),
            &format!("Downloading {asset_name}…"),
        );
        let download_app = progress_app.clone();
        let download_name = asset_name.clone();
        download(
            &asset_url,
            &asset,
            &release,
            &version,
            600,
            Some(&mut |percent| {
                let detail = match percent {
                    Some(pct) => format!("Downloading {download_name} ({pct}%)"),
                    None => format!("Downloading {download_name}…"),
                };
                emit_progress(&download_app, "downloading", percent, &detail);
            }),
        )?;
        emit_progress(&progress_app, "verifying", None, "Verifying SHA-256 checksum…");
        verify_checksum(&asset, &expected)?;
        emit_progress(
            &progress_app,
            "installing",
            None,
            &format!("Installing Helm v{version}…"),
        );
        install_and_relaunch(&target, &asset, stage, &version, |v| {
            parse_version(&expected_version, v)
                .is_some_and(|installed| installed >= expected_version)
        })?;
        emit_progress(&progress_app, "restarting", Some(100), "Relaunching Helm…");
        Ok(())
    })
    .await;
    match result {
        Ok(Ok(())) => {
            app.exit(0);
            Ok(())
        }
        Ok(Err(error)) => {
            UPDATING.store(false, Ordering::Release);
            Err(error)
        }
        Err(error) => {
            UPDATING.store(false, Ordering::Release);
            Err(err(error))
        }
    }
}

// The package version supplies the semantic version type without adding a direct Rust dependency.
fn parse_version<T: FromStr>(_: &T, version: &str) -> Option<T> {
    version
        .strip_prefix('v')
        .unwrap_or(version)
        .parse::<T>()
        .ok()
}

fn err(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn asset_names(version: &str) -> Vec<String> {
    let suffixes: &[&str] = match (env::consts::OS, env::consts::ARCH) {
        ("macos", "aarch64") => &["aarch64.dmg"],
        ("macos", "x86_64") => &["x64.dmg"],
        ("linux", "x86_64") => &["amd64.AppImage"],
        ("linux", "aarch64") => &["aarch64.AppImage"],
        ("windows", "x86_64") => &["x64-setup.exe", "x64_en-US.msi"],
        _ => &[],
    };
    suffixes
        .iter()
        .map(|suffix| format!("Helm_{version}_{suffix}"))
        .collect()
}

fn installation() -> Option<PathBuf> {
    if cfg!(debug_assertions) || asset_names("").is_empty() {
        return None;
    }
    match env::consts::OS {
        "macos" => {
            let app = PathBuf::from("/Applications/Helm.app");
            env::current_exe().ok()?.starts_with(&app).then_some(app)
        }
        "linux" => {
            let path = PathBuf::from(env::var_os("APPIMAGE")?);
            (path.is_absolute() && path.is_file() && path.extension()?.to_str()? == "AppImage")
                .then(|| path.canonicalize().ok())
                .flatten()
        }
        "windows" => {
            let exe = env::current_exe().ok()?;
            let installed = ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"]
                .iter()
                .filter_map(|name| env::var_os(name).map(PathBuf::from))
                .any(|directory| exe.starts_with(directory));
            installed.then_some(exe)
        }
        _ => None,
    }
}

fn github_release_path(raw: &str, asset: &str, version: &str) -> Result<(String, String), String> {
    let url = url::Url::parse(raw).map_err(err)?;
    let expected_tag = format!("v{version}");
    let parts: Vec<_> = url.path_segments().into_iter().flatten().collect();
    if url.scheme() != "https"
        || url.host_str() != Some("github.com")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
        || parts.len() != 6
        || parts[2..4] != ["releases", "download"]
        || parts[4].replace("%2B", "+").replace("%2b", "+") != expected_tag
        || parts[5].replace("%2B", "+").replace("%2b", "+") != asset
        || parts[0].is_empty()
        || !parts[0]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
        || parts[1].is_empty()
        || !parts[1]
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
    {
        return Err("Expected an HTTPS GitHub release download URL.".into());
    }
    Ok((parts[0].to_ascii_lowercase(), parts[1].to_ascii_lowercase()))
}

fn parse_curl_progress_percent(segment: &str) -> Option<u8> {
    let pct_index = segment.rfind('%')?;
    let before = segment[..pct_index].trim_end();
    let token = before
        .rsplit(|c: char| !c.is_ascii_digit() && c != '.')
        .next()?;
    let value: f32 = token.parse().ok()?;
    if value.is_finite() && (0.0..=100.0).contains(&value) {
        Some(value.floor() as u8)
    } else {
        None
    }
}

fn run_curl_download(
    command: &mut Command,
    on_progress: &mut Option<&mut dyn FnMut(Option<u8>)>,
) -> Result<(), String> {
    if on_progress.is_none() {
        return run(command).map(|_| ());
    }
    let program = command.get_program().to_string_lossy().into_owned();
    let mut child = command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("{program}: {error}"))?;
    let mut stderr = child.stderr.take();
    let mut last_percent: Option<u8> = None;
    let mut tail = String::new();
    if let Some(ref mut pipe) = stderr {
        let mut buf = [0u8; 512];
        let mut pending = String::new();
        loop {
            let n = pipe.read(&mut buf).map_err(err)?;
            if n == 0 {
                break;
            }
            pending.push_str(&String::from_utf8_lossy(&buf[..n]));
            while let Some(pos) = pending.find(['\r', '\n']) {
                let segment = pending[..pos].to_string();
                pending.drain(..=pos);
                if let Some(pct) = parse_curl_progress_percent(&segment) {
                    if last_percent != Some(pct) {
                        last_percent = Some(pct);
                        if let Some(cb) = on_progress.as_mut() {
                            cb(Some(pct));
                        }
                    }
                } else if !segment.trim().is_empty() {
                    tail = segment.trim().to_string();
                }
            }
        }
        if !pending.trim().is_empty() {
            if let Some(pct) = parse_curl_progress_percent(&pending) {
                if last_percent != Some(pct) {
                    if let Some(cb) = on_progress.as_mut() {
                        cb(Some(pct));
                    }
                }
            } else {
                tail = pending.trim().to_string();
            }
        }
    }
    let status = child.wait().map_err(err)?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("{program} failed: {tail}"))
    }
}

fn download(
    url: &str,
    path: &Path,
    release: &(String, String),
    version: &str,
    limit_seconds: u32,
    mut on_progress: Option<&mut dyn FnMut(Option<u8>)>,
) -> Result<(), String> {
    let curl = if cfg!(windows) { "curl.exe" } else { "curl" };
    let mut cmd = Command::new(curl);
    cmd.arg("-q")
        .arg(if on_progress.is_some() { "-fL" } else { "-fsSL" });
    if on_progress.is_some() {
        cmd.arg("--progress-bar");
    }
    cmd.args([
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--connect-timeout",
        "15",
        "--max-redirs",
        "5",
        "--max-time",
    ])
    .arg(limit_seconds.to_string())
    .arg("--output")
    .arg(path)
    .arg("--")
    .arg(url);
    let result = run_curl_download(&mut cmd, &mut on_progress);
    if let Err(curl_error) = result {
        // The GitHub CLI can use credentials already available on this client for private releases.
        let _ = fs::remove_file(path);
        if let Some(cb) = on_progress.as_mut() {
            cb(None);
        }
        let repo = format!("github.com/{}/{}", release.0, release.1);
        let mut gh = Command::new("gh");
        gh.env("GH_PROMPT_DISABLED", "1")
            .args([
                "release",
                "download",
                &format!("v{version}"),
                "--repo",
                &repo,
                "--pattern",
            ])
            .arg(path.file_name().ok_or("Invalid release asset path.")?)
            .arg("--dir")
            .arg(path.parent().ok_or("Invalid release asset directory.")?);
        if let Some(token) = env::var_os("HELM_GITHUB_TOKEN") {
            gh.env("GH_TOKEN", token);
        }
        run(&mut gh).map_err(|_| curl_error)?;
    }
    Ok(())
}

fn is_hash(value: &str) -> bool {
    value.len() == 64 && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn checksum(sums: &str, asset: &str) -> Result<String, String> {
    let mut hashes = sums.lines().filter_map(|line| {
        let mut fields = line.split_whitespace();
        let hash = fields.next()?;
        let filename = fields.next()?;
        (fields.next().is_none()
            && filename.strip_prefix('*').unwrap_or(filename) == asset
            && is_hash(hash))
        .then_some(hash)
    });
    let hash = hashes
        .next()
        .ok_or_else(|| format!("Missing SHA-256 checksum for {asset}."))?;
    if hashes.next().is_some() {
        return Err(format!("Duplicate SHA-256 checksum for {asset}."));
    }
    Ok(hash.to_ascii_lowercase())
}

fn verify_checksum(path: &Path, expected: &str) -> Result<(), String> {
    let output = if cfg!(target_os = "macos") {
        run(Command::new("/usr/bin/shasum")
            .args(["-a", "256"])
            .arg(path))?
    } else if cfg!(windows) {
        run(Command::new("certutil.exe")
            .arg("-hashfile")
            .arg(path)
            .arg("SHA256"))?
    } else {
        run(Command::new("sha256sum").arg(path))?
    };
    let actual = output.split_whitespace().find(|field| is_hash(field));
    if actual.is_some_and(|hash| hash.eq_ignore_ascii_case(expected)) {
        Ok(())
    } else {
        Err("Helm Desktop asset failed SHA-256 verification.".into())
    }
}

fn run(command: &mut Command) -> Result<String, String> {
    let program = command.get_program().to_string_lossy().into_owned();
    let output = command
        .output()
        .map_err(|error| format!("{program}: {error}"))?;
    if output.status.success() {
        Ok(String::from_utf8_lossy(&output.stdout).into_owned())
    } else {
        Err(format!(
            "{program} failed: {}",
            String::from_utf8_lossy(&output.stderr).trim()
        ))
    }
}

struct Stage {
    path: PathBuf,
    keep: bool,
}

impl Stage {
    fn new(parent: &Path, prefix: &str) -> Result<Self, String> {
        let millis = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(err)?
            .as_nanos();
        let path = parent.join(format!("{prefix}-{}-{millis}", std::process::id()));
        private_directory(&path).map_err(err)?;
        Ok(Self { path, keep: false })
    }

    fn lock(target: &Path) -> Result<Self, String> {
        let name = target
            .file_name()
            .ok_or("Invalid Desktop installation path.")?;
        let path = target.with_file_name(format!(".{}.helm-update", name.to_string_lossy()));
        for _ in 0..50 {
            match private_directory(&path) {
                Ok(()) => return Ok(Self { path, keep: false }),
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    std::thread::sleep(Duration::from_millis(100))
                }
                Err(error) => return Err(err(error)),
            }
        }
        Err("Another process is updating this Helm Desktop installation.".into())
    }
}

impl Drop for Stage {
    fn drop(&mut self) {
        if !self.keep {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

fn private_directory(path: &Path) -> std::io::Result<()> {
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

#[cfg(unix)]
fn relaunch(program: &Path, args: &[&str]) -> Result<(), String> {
    let mut command = Command::new("/bin/sh");
    command
        .args(["-c", "sleep 0.4; exec \"$@\"", "helm-update"])
        .arg(program)
        .args(args);
    if let Some(app_dir) = env::var_os("APPDIR") {
        for key in ["LD_LIBRARY_PATH", "XDG_DATA_DIRS"] {
            if let Some(value) = env::var_os(key) {
                let paths = env::split_paths(&value).filter(|path| !path.starts_with(&app_dir));
                command.env(key, env::join_paths(paths).map_err(err)?);
            }
        }
    }
    for key in ["APPIMAGE", "APPDIR", "ARGV0", "OWD"] {
        command.env_remove(key);
    }
    command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(err)?;
    Ok(())
}

#[cfg(target_os = "linux")]
fn install_and_relaunch(
    target: &Path,
    asset: &Path,
    _stage: Stage,
    version: &str,
    installed_at_least: impl Fn(&str) -> bool,
) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let lock = Stage::lock(target)?;
    let home = env::var_os("HOME").map(PathBuf::from);
    let marker = home
        .filter(|home| target == home.join(".local/bin/Helm.AppImage"))
        .map(|home| home.join(".helm/desktop-version"));
    let already_installed = marker
        .as_ref()
        .and_then(|path| fs::read_to_string(path).ok())
        .is_some_and(|version| installed_at_least(version.trim()));
    if !already_installed {
        let staged = lock.path.join("Helm.AppImage");
        fs::copy(asset, &staged).map_err(err)?;
        fs::set_permissions(&staged, fs::Permissions::from_mode(0o755)).map_err(err)?;
        let marker_stage = if let Some(marker) = &marker {
            let directory = marker
                .parent()
                .ok_or("Invalid Desktop version marker path.")?;
            fs::create_dir_all(directory).map_err(err)?;
            let stage = Stage::new(directory, ".desktop-version")?;
            fs::write(stage.path.join("version"), format!("{version}\n")).map_err(err)?;
            Some(stage)
        } else {
            None
        };
        fs::rename(staged, target).map_err(err)?;
        if let (Some(marker), Some(stage)) = (marker, marker_stage) {
            fs::rename(stage.path.join("version"), marker).map_err(err)?;
        }
    }
    drop(lock);
    relaunch(target, &[])
}

#[cfg(target_os = "macos")]
fn install_and_relaunch(
    target: &Path,
    asset: &Path,
    stage: Stage,
    _version: &str,
    installed_at_least: impl Fn(&str) -> bool,
) -> Result<(), String> {
    use std::{ffi::CString, os::unix::ffi::OsStrExt};
    extern "C" {
        fn renamex_np(
            from: *const std::ffi::c_char,
            to: *const std::ffi::c_char,
            flags: u32,
        ) -> i32;
    }
    let mount = stage.path.join("mount");
    fs::create_dir(&mount).map_err(err)?;
    run(Command::new("/usr/bin/hdiutil")
        .args(["attach", "-nobrowse", "-readonly", "-mountpoint"])
        .arg(&mount)
        .arg(asset))?;
    let installed = (|| {
        let _lock = Stage::lock(target)?;
        let current = run(Command::new("/usr/libexec/PlistBuddy")
            .args(["-c", "Print :CFBundleShortVersionString"])
            .arg(target.join("Contents/Info.plist")))?;
        if installed_at_least(current.trim()) {
            return Ok(());
        }
        let staged = _lock.path.join("Helm.app");
        run(Command::new("/usr/bin/ditto")
            .arg(mount.join("Helm.app"))
            .arg(&staged))?;
        run(Command::new("/usr/bin/xattr").arg("-cr").arg(&staged))?;
        let from = CString::new(staged.as_os_str().as_bytes()).map_err(err)?;
        let to = CString::new(target.as_os_str().as_bytes()).map_err(err)?;
        if unsafe { renamex_np(from.as_ptr(), to.as_ptr(), 0x0000_0002) } != 0 {
            return Err(err(std::io::Error::last_os_error()));
        }
        Ok(())
    })();
    let detached = run(Command::new("/usr/bin/hdiutil").arg("detach").arg(&mount)).or_else(|_| {
        run(Command::new("/usr/bin/hdiutil")
            .args(["detach", "-force"])
            .arg(&mount))
    });
    installed?;
    detached?;
    relaunch(
        Path::new("/usr/bin/open"),
        &["-n", "-a", "/Applications/Helm.app"],
    )
}

#[cfg(windows)]
fn install_and_relaunch(
    target: &Path,
    asset: &Path,
    mut stage: Stage,
    _version: &str,
    _installed_at_least: impl Fn(&str) -> bool,
) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    let script = r#"
$ErrorActionPreference = 'Stop'
try {
  Wait-Process -Id ([int]$env:HELM_UPDATE_PID) -Timeout 45 -ErrorAction SilentlyContinue
  if (Get-Process -Id ([int]$env:HELM_UPDATE_PID) -ErrorAction SilentlyContinue) { exit 1 }
  if ($env:HELM_UPDATE_ASSET.EndsWith('.msi')) {
    $installer = Start-Process -FilePath msiexec.exe -ArgumentList ('/i "' + $env:HELM_UPDATE_ASSET + '" /quiet /norestart') -Wait -PassThru
  } else {
    $installer = Start-Process -FilePath $env:HELM_UPDATE_ASSET -ArgumentList '/S' -Wait -PassThru
  }
  if ($installer.ExitCode -notin 0,3010) { throw "Installer returned $($installer.ExitCode)" }
} finally {
  Remove-Item -LiteralPath $env:HELM_UPDATE_STAGE -Recurse -Force -ErrorAction SilentlyContinue
  Start-Process -FilePath $env:HELM_UPDATE_TARGET
}
"#;
    Command::new("powershell.exe")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("HELM_UPDATE_PID", std::process::id().to_string())
        .env("HELM_UPDATE_TARGET", target)
        .env("HELM_UPDATE_ASSET", asset)
        .env("HELM_UPDATE_STAGE", &stage.path)
        .creation_flags(0x0800_0000)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(err)?;
    stage.keep = true;
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
fn install_and_relaunch(
    _target: &Path,
    _asset: &Path,
    _stage: Stage,
    _version: &str,
    _installed_at_least: impl Fn(&str) -> bool,
) -> Result<(), String> {
    Err("Desktop updates are unavailable on this platform.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checksum_rejects_missing_or_duplicate_entries() {
        let hash = "a".repeat(64);
        assert_eq!(
            checksum(&format!("{hash}  *Helm.AppImage\r\n"), "Helm.AppImage").unwrap(),
            hash
        );
        assert!(checksum(&format!("{hash}  other"), "Helm.AppImage").is_err());
        assert!(checksum(
            &format!("{hash}  Helm.AppImage\n{hash}  *Helm.AppImage"),
            "Helm.AppImage"
        )
        .is_err());
    }

    #[test]
    fn release_urls_bind_to_the_expected_asset_and_tag() {
        assert!(github_release_path(
            "https://github.com/owner/repo/releases/download/v1.2.3/SHA256SUMS.txt",
            SHA256_SUMS,
            "1.2.3"
        )
        .is_ok());
        assert!(github_release_path(
            "https://github.com.example/owner/repo/releases/download/v1.2.3/SHA256SUMS.txt",
            SHA256_SUMS,
            "1.2.3"
        )
        .is_err());
        assert!(github_release_path(
            "https://github.com/owner/repo/releases/download/v1.2.2/SHA256SUMS.txt",
            SHA256_SUMS,
            "1.2.3"
        )
        .is_err());
    }

    #[test]
    fn curl_progress_parses_percentage_from_progress_bar_segments() {
        assert_eq!(parse_curl_progress_percent("########                  42.7%"), Some(42));
        assert_eq!(parse_curl_progress_percent("##########################100.0%"), Some(100));
        assert_eq!(parse_curl_progress_percent("  0.0%"), Some(0));
        assert_eq!(parse_curl_progress_percent("curl: (22) The requested URL returned error: 404"), None);
    }
}
