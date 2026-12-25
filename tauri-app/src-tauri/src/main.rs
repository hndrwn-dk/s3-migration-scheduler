#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod server;

use std::path::PathBuf;
use std::sync::Mutex;
use std::thread;
use std::time::Duration;

use server::{Server, PORT};
use tauri::menu::{AboutMetadata, Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, Url, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};
use tauri_plugin_opener::OpenerExt;

const TITLE: &str = "S3 Migration Scheduler";
const WEBSITE: &str = "https://github.com/hndrwn-dk/s3-migration-scheduler";

#[derive(Default)]
struct Running(Mutex<Option<Server>>);

/// The same folder as the Electron app, so both show the same history.
fn data_dir(app: &AppHandle) -> tauri::Result<PathBuf> {
    if let Some(dir) = std::env::var_os("S3_SCHEDULER_DATA_DIR").filter(|dir| !dir.is_empty()) {
        return Ok(dir.into());
    }
    Ok(app
        .path()
        .data_dir()?
        .join(TITLE)
        .join("S3MigrationScheduler"))
}

fn server_url() -> Url {
    format!("http://localhost:{PORT}").parse().unwrap()
}

fn stop_with_error(app: &AppHandle, message: &str) {
    let log = data_dir(app)
        .map(|dir| dir.join("server.log").display().to_string())
        .unwrap_or_default();
    app.dialog()
        .message(format!("{message}\n\nDetails: {log}"))
        .title(TITLE)
        .kind(MessageDialogKind::Error)
        .blocking_show();
    app.exit(1);
}

fn start_server(app: &AppHandle) -> Result<Server, String> {
    let resources = app
        .path()
        .resource_dir()
        .map_err(|error| error.to_string())?;
    let data = data_dir(app).map_err(|error| error.to_string())?;
    // Node.js cannot start a script from a path in the \\?\ form.
    Server::start(&dunce::simplified(&resources).join("app"), &data)
}

/// Starts the server, shows its page and reports it if the server stops.
fn run_server(app: AppHandle) {
    match start_server(&app) {
        Ok(server) => *app.state::<Running>().0.lock().unwrap() = Some(server),
        Err(message) => return stop_with_error(&app, &message),
    }
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.navigate(server_url());
    }

    loop {
        thread::sleep(Duration::from_secs(1));
        let exit = app
            .state::<Running>()
            .0
            .lock()
            .unwrap()
            .as_mut()
            .and_then(Server::exit_status);
        if let Some(status) = exit {
            return stop_with_error(
                &app,
                &format!("The server has stopped ({status}). Please start the app again."),
            );
        }
    }
}

fn copy_in_progress(app: &AppHandle) -> bool {
    app.state::<Running>()
        .0
        .lock()
        .unwrap()
        .as_ref()
        .is_some_and(|server| server.is_copying())
}

/// Closing the app stops the server and with it every running migration.
fn quit(app: &AppHandle) {
    if !copy_in_progress(app) {
        return app.exit(0);
    }
    let handle = app.clone();
    app.dialog()
        .message("A migration is still running. Closing the app stops it, and it will be marked as failed.")
        .title(TITLE)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom("Stop and close".into(), "Keep running".into()))
        .show(move |stop| {
            if stop {
                handle.exit(0);
            }
        });
}

fn menu(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let item =
        |id: &str, text: &str, key: Option<&str>| MenuItem::with_id(app, id, text, true, key);
    let about = AboutMetadata {
        name: Some(TITLE.into()),
        version: Some(app.package_info().version.to_string()),
        website: Some(WEBSITE.into()),
        ..Default::default()
    };
    Menu::with_items(
        app,
        &[
            &Submenu::with_items(
                app,
                "File",
                true,
                &[
                    &item("data", "Open Data Directory", None)?,
                    &item("logs", "Open Logs Directory", None)?,
                    &PredefinedMenuItem::separator(app)?,
                    &item("quit", "Quit", Some("Ctrl+Q"))?,
                ],
            )?,
            &Submenu::with_items(
                app,
                "View",
                true,
                &[&item("reload", "Reload", Some("Ctrl+R"))?],
            )?,
            &Submenu::with_items(
                app,
                "Help",
                true,
                &[
                    &item("docs", "Documentation", None)?,
                    &PredefinedMenuItem::about(
                        app,
                        Some("About S3 Migration Scheduler"),
                        Some(about),
                    )?,
                ],
            )?,
        ],
    )
}

fn on_menu(app: &AppHandle, id: &str) {
    let open = |folder: PathBuf| {
        let _ = app
            .opener()
            .open_path(folder.display().to_string(), None::<&str>);
    };
    match id {
        "data" => drop(data_dir(app).map(open)),
        "logs" => drop(data_dir(app).map(|dir| open(dir.join("logs")))),
        "docs" => drop(app.opener().open_url(WEBSITE, None::<&str>)),
        "reload" => drop(app.get_webview_window("main").map(|window| window.reload())),
        "quit" => quit(app),
        _ => {}
    }
}

fn open_window(app: &AppHandle) -> tauri::Result<()> {
    let opener = app.clone();
    WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
        .title(TITLE)
        .inner_size(1400.0, 900.0)
        .min_inner_size(1000.0, 700.0)
        .zoom_hotkeys_enabled(true)
        // The window only shows the start page and the server. Links to other
        // sites open in the browser.
        .on_navigation(|url| {
            url.origin() == server_url().origin() || url.host_str() == Some("tauri.localhost")
        })
        .on_new_window(move |url, _| {
            if matches!(url.scheme(), "http" | "https") {
                let _ = opener.opener().open_url(url.as_str(), None::<&str>);
            }
            NewWindowResponse::Deny
        })
        .build()?;
    Ok(())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .manage(Running::default())
        .menu(menu)
        .on_menu_event(|app, event| on_menu(app, event.id().as_ref()))
        .on_window_event(|window, event| {
            if let WindowEvent::CloseRequested { api, .. } = event {
                api.prevent_close();
                quit(window.app_handle());
            }
        })
        .setup(|app| {
            open_window(app.handle())?;
            let handle = app.handle().clone();
            thread::spawn(move || run_server(handle));
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("the app could not be started");
}
