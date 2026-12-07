//! `~/.helm/pods.json`: the pod list Desktop shares with helmd on this machine.
//!
//! helmd keeps it current (itself, paired peers, the mesh token). Desktop
//! reads it at launch so it can reach the mesh even while the local helmd is
//! stopped, and writes back its selection mode and hand-entered pods.

use serde_json::{json, Map, Value};
use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

const POD_CONFIG_FILE: &str = "pods.json";

/// `HELM_DATA_DIR`, else `~/.helm` (same rule as helmd's `resolveConfig`).
pub fn data_dir() -> Option<PathBuf> {
    if let Some(dir) = std::env::var_os("HELM_DATA_DIR").filter(|v| !v.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .filter(|v| !v.is_empty())
        .map(|home| PathBuf::from(home).join(".helm"))
}

fn read_json(path: &Path) -> Option<Value> {
    let text = fs::read_to_string(path).ok()?;
    serde_json::from_str(&text).ok()
}

fn empty_config() -> Value {
    json!({ "version": 1, "mode": "auto", "pods": [] })
}

fn trim_url(url: &str) -> String {
    url.trim().trim_end_matches('/').to_string()
}

fn non_empty_str(value: Option<&Value>) -> Option<&str> {
    value.and_then(Value::as_str).filter(|s| !s.is_empty())
}

/// pods.json, plus peers from `mesh-peers.json` and the mesh token from
/// `credentials.json`, so machines paired before pods.json existed still
/// find their pods. Missing or corrupt files read as empty.
pub fn read_config(dir: &Path) -> Value {
    let mut config = match read_json(&dir.join(POD_CONFIG_FILE)) {
        Some(Value::Object(map)) => Value::Object(map),
        _ => empty_config(),
    };
    let obj = config.as_object_mut().expect("config is an object");
    obj.insert("version".into(), json!(1));
    if !matches!(obj.get("mode").and_then(Value::as_str), Some("auto" | "pinned")) {
        obj.insert("mode".into(), json!("auto"));
    }
    if !obj.get("pods").map(Value::is_array).unwrap_or(false) {
        obj.insert("pods".into(), json!([]));
    }

    // helmd's credentials.json is the source of truth for the mesh token.
    if let Some(token) = read_json(&dir.join("credentials.json"))
        .as_ref()
        .and_then(|creds| non_empty_str(creds.get("meshToken")).map(str::to_string))
    {
        obj.insert("meshToken".into(), json!(token));
    }

    let peers: Vec<Value> = read_json(&dir.join("mesh-peers.json"))
        .and_then(|file| file.get("peers").and_then(Value::as_array).cloned())
        .unwrap_or_default();
    let pods = obj.get_mut("pods").and_then(Value::as_array_mut).expect("pods is an array");
    for peer in peers {
        let Some(url) = non_empty_str(peer.get("url")).map(trim_url) else { continue };
        if !(url.starts_with("http://") || url.starts_with("https://")) {
            continue;
        }
        let pod_id = non_empty_str(peer.get("podId"));
        let name = non_empty_str(peer.get("podName"));
        let existing = pods.iter_mut().find(|pod| {
            pod.get("baseUrl").and_then(Value::as_str).map(trim_url).as_deref() == Some(url.as_str())
        });
        match existing {
            Some(Value::Object(entry)) => {
                if let (Some(id), None) = (pod_id, non_empty_str(entry.get("podId"))) {
                    entry.insert("podId".into(), json!(id));
                }
                if let (Some(name), None) = (name, non_empty_str(entry.get("name"))) {
                    entry.insert("name".into(), json!(name));
                }
            }
            Some(_) => {}
            None => {
                let mut entry = Map::new();
                if let Some(id) = pod_id {
                    entry.insert("podId".into(), json!(id));
                }
                entry.insert("name".into(), json!(name.unwrap_or("")));
                entry.insert("baseUrl".into(), json!(url));
                pods.push(Value::Object(entry));
            }
        }
    }
    config
}

/// Atomically replace pods.json (0600 on Unix, directory 0700 when created).
pub fn write_config(dir: &Path, config_json: &str) -> Result<(), String> {
    let value: Value = serde_json::from_str(config_json).map_err(|err| format!("Invalid pod config: {err}"))?;
    if !value.get("pods").map(Value::is_array).unwrap_or(false) {
        return Err("Invalid pod config: expected an object with a pods array.".into());
    }
    create_private_dir(dir)?;
    let text = serde_json::to_string_pretty(&value).map_err(|err| err.to_string())?;
    let target = dir.join(POD_CONFIG_FILE);
    let tmp = dir.join(format!("{POD_CONFIG_FILE}.{}.desktop.tmp", std::process::id()));
    let result = (|| -> std::io::Result<()> {
        let mut file = open_private(&tmp)?;
        file.write_all(text.as_bytes())?;
        file.sync_all()?;
        fs::rename(&tmp, &target)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    result.map_err(|err| format!("Could not save {}: {err}", target.display()))
}

#[cfg(unix)]
fn create_private_dir(dir: &Path) -> Result<(), String> {
    use std::os::unix::fs::DirBuilderExt;
    if dir.is_dir() {
        return Ok(());
    }
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(dir)
        .map_err(|err| format!("Could not create {}: {err}", dir.display()))
}

#[cfg(not(unix))]
fn create_private_dir(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|err| format!("Could not create {}: {err}", dir.display()))
}

#[cfg(unix)]
fn open_private(path: &Path) -> std::io::Result<fs::File> {
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
    let file = fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(path)?;
    file.set_permissions(fs::Permissions::from_mode(0o600))?;
    Ok(file)
}

#[cfg(not(unix))]
fn open_private(path: &Path) -> std::io::Result<fs::File> {
    fs::OpenOptions::new().write(true).create(true).truncate(true).open(path)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("helm-pods-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        dir
    }

    #[test]
    fn missing_files_read_as_empty_default() {
        let dir = temp_dir("missing");
        assert_eq!(read_config(&dir), empty_config());
    }

    #[test]
    fn merges_mesh_peers_and_credentials() {
        let dir = temp_dir("merge");
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("credentials.json"), r#"{"ownerToken":"o","chromeToken":"c","meshToken":"mesh-1"}"#).unwrap();
        fs::write(
            dir.join("mesh-peers.json"),
            r#"{"version":1,"peers":[{"url":"http://100.75.158.99:4242/","podId":"pod_j","podName":"jalebi"}]}"#,
        )
        .unwrap();
        fs::write(dir.join("pods.json"), r#"{"version":1,"mode":"pinned","pods":[{"name":"","baseUrl":"http://100.75.158.99:4242"}]}"#).unwrap();
        let config = read_config(&dir);
        assert_eq!(config["meshToken"], "mesh-1");
        assert_eq!(config["mode"], "pinned");
        assert_eq!(config["pods"], json!([{ "name": "jalebi", "baseUrl": "http://100.75.158.99:4242", "podId": "pod_j" }]));
        // credentials.json is never echoed beyond the mesh token.
        assert!(config.get("ownerToken").is_none());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn writes_atomically_and_privately() {
        let dir = temp_dir("write").join("nested");
        write_config(&dir, r#"{"version":1,"mode":"auto","pods":[]}"#).unwrap();
        assert_eq!(read_json(&dir.join(POD_CONFIG_FILE)).unwrap()["mode"], "auto");
        assert!(write_config(&dir, "[]").is_err());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(dir.join(POD_CONFIG_FILE)).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }
        let _ = fs::remove_dir_all(dir.parent().unwrap());
    }
}
