mod updater;

use tauri_plugin_opener::OpenerExt;

mod pods;

#[tauri::command]
fn external_url(app: tauri::AppHandle, url: &str, open: bool) -> Result<(), String> {
    let url = url::Url::parse(url).map_err(|err| err.to_string())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Enter an HTTP or HTTPS URL without credentials.".into());
    }
    if open {
        app.opener()
            .open_url(url.as_str(), None::<&str>)
            .map_err(|err| err.to_string())?;
    }
    Ok(())
}

/// Shared pod list (`~/.helm/pods.json`, honoring `HELM_DATA_DIR`), merged with
/// already-paired peers from mesh-peers.json and the mesh token. Never fails:
/// missing files read as the empty default.
#[tauri::command]
fn read_shared_pod_config() -> serde_json::Value {
    match pods::data_dir() {
        Some(dir) => pods::read_config(&dir),
        None => serde_json::json!({ "version": 1, "mode": "auto", "pods": [] }),
    }
}

/// Atomically write `~/.helm/pods.json` (0600 on Unix).
#[tauri::command]
fn write_shared_pod_config(config_json: String) -> Result<(), String> {
    let dir = pods::data_dir().ok_or("Could not find the home directory for ~/.helm.")?;
    pods::write_config(&dir, &config_json)
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            external_url,
            updater::get_desktop_client_info,
            updater::apply_desktop_self_update,
            read_shared_pod_config,
            write_shared_pod_config
        ])
        .run(tauri::generate_context!())
        .expect("failed to run Helm");
}
