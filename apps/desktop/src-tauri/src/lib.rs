mod updater;

use tauri_plugin_opener::OpenerExt;

mod pods;
mod sidecar;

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

/// Run a blocking sidecar operation (health probes, waiting for boot) off the
/// async runtime's workers and the UI thread.
async fn with_sidecar(
    app: tauri::AppHandle,
    op: fn(&sidecar::SidecarState) -> sidecar::LocalPodStatus,
) -> Result<serde_json::Value, String> {
    tauri::async_runtime::spawn_blocking(move || {
        use tauri::Manager;
        op(&app.state::<sidecar::SidecarState>()).to_json()
    })
    .await
    .map_err(|err| err.to_string())
}

/// Local engine status: bundled binary present, helmd answering on 127.0.0.1:4242, started by us.
#[tauri::command]
async fn local_pod_status(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    with_sidecar(app, sidecar::local_pod_status).await
}

/// Start the bundled helmd unless one already answers locally; waits up to 10s for health.
#[tauri::command]
async fn ensure_local_pod(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    with_sidecar(app, sidecar::ensure_local_pod).await
}

/// Stop the helmd this app started (an external helmd keeps running).
#[tauri::command]
async fn stop_local_pod(app: tauri::AppHandle) -> Result<serde_json::Value, String> {
    with_sidecar(app, sidecar::stop_local_pod).await
}

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(sidecar::SidecarState::default())
        .invoke_handler(tauri::generate_handler![
            external_url,
            updater::get_desktop_client_info,
            updater::apply_desktop_self_update,
            read_shared_pod_config,
            write_shared_pod_config,
            local_pod_status,
            ensure_local_pod,
            stop_local_pod
        ])
        .build(tauri::generate_context!())
        .expect("failed to build Helm")
        .run(|app_handle, event| {
            if let tauri::RunEvent::Exit = event {
                sidecar::shutdown_managed(app_handle);
            }
        });
}
