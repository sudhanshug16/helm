mod updater;

use tauri_plugin_opener::OpenerExt;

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

pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            external_url,
            updater::get_desktop_client_info,
            updater::apply_desktop_self_update
        ])
        .run(tauri::generate_context!())
        .expect("failed to run Helm");
}
