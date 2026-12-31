// freein desktop: a local agent, not a chat window.
//
// All of the logic lives here in Rust: the workspace the person chose, the four
// tools, the path policy, the approval gate, the call to freein and the tool
// loop. The window is hand-written markup that draws state and sends back
// intents, and it is given no network of its own, so the front end cannot reach
// the model or the disk even if something in it went wrong.

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod audit;
mod store;
mod tools;

use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{mpsc::Sender, Arc, Mutex};
use tauri::menu::{MenuBuilder, MenuItemBuilder, PredefinedMenuItem, SubmenuBuilder};
use tauri::{Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder};

pub struct AppState {
    pub chat_id: Mutex<String>,
    pub root: Mutex<Option<PathBuf>>,
    pub allow_writes: Mutex<bool>,
    pub approvals: Mutex<HashMap<String, Sender<bool>>>,
    pub history: Mutex<Vec<Value>>,
    pub data_dir: PathBuf,
    pub token: Mutex<String>,
}

/// One id per conversation, stable for the whole chat and new when the person
/// starts another one. It is what an ad request keys on, so it must not change
/// mid-answer and must not repeat between chats.
fn new_chat_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("chat-{nanos:x}-{}", std::process::id())
}

/// Open a URL in the person's own browser, on whichever platform this is.
/// `xdg-open` alone would fail silently on macOS and Windows.
fn open_external(url: &str) {
    #[cfg(target_os = "linux")]
    let mut cmd = {
        let mut c = std::process::Command::new("xdg-open");
        c.arg(url);
        c
    };
    #[cfg(target_os = "macos")]
    let mut cmd = {
        let mut c = std::process::Command::new("open");
        c.arg(url);
        c
    };
    #[cfg(target_os = "windows")]
    let mut cmd = {
        let mut c = std::process::Command::new("cmd");
        c.args(["/C", "start", "", url]);
        c
    };
    let _ = cmd.spawn();
}

/// The person's home directory, on every platform: HOME on Linux and macOS,
/// USERPROFILE on Windows (HOME is usually unset there, which would otherwise
/// make the app miss the key the installer already minted).
fn home_dir() -> Option<PathBuf> {
    for key in ["HOME", "USERPROFILE"] {
        if let Ok(v) = std::env::var(key) {
            if !v.trim().is_empty() {
                return Some(PathBuf::from(v));
            }
        }
    }
    match (std::env::var("HOMEDRIVE"), std::env::var("HOMEPATH")) {
        (Ok(d), Ok(p)) => Some(PathBuf::from(format!("{d}{p}"))),
        _ => None,
    }
}

fn load_token(data_dir: &std::path::Path) -> String {
    // The app's own key file wins: a key typed into the app must survive a
    // restart, and it must not be overwritten by the installer's session file.
    if let Ok(text) = std::fs::read_to_string(data_dir.join("key.json")) {
        if let Ok(v) = serde_json::from_str::<Value>(&text) {
            if let Some(t) = v.get("key").and_then(|t| t.as_str()) {
                return t.to_string();
            }
        }
    }
    if let Ok(t) = std::env::var("FREEIN_TOKEN") {
        if !t.trim().is_empty() {
            return t.trim().to_string();
        }
    }
    let path = home_dir()
        .map(|h| h.join(".config/freein/session.json"))
        .unwrap_or_default();
    if let Ok(text) = std::fs::read_to_string(path) {
        if let Ok(v) = serde_json::from_str::<Value>(&text) {
            if let Some(t) = v.get("token").and_then(|t| t.as_str()) {
                return t.to_string();
            }
        }
    }
    String::new()
}

#[tauri::command]
fn get_state(state: State<'_, Arc<AppState>>) -> Value {
    json!({
        "chat_id": state.chat_id.lock().unwrap().clone(),
        "root": state.root.lock().unwrap().as_ref().map(|p| p.display().to_string()),
        "allow_writes": *state.allow_writes.lock().unwrap(),
        "key_present": !state.token.lock().unwrap().is_empty(),
        "model": "auto",
        "version": env!("CARGO_PKG_VERSION")
    })
}

/// Take a key the person typed, prove it works against the endpoint before
/// storing it, and keep it in the app's own data directory.
#[tauri::command]
fn set_key(key: String, state: State<'_, Arc<AppState>>) -> Result<bool, String> {
    let key = key.trim().to_string();
    if key.is_empty() {
        return Err("Paste a key first.".to_string());
    }
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(30))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get("https://freein-ai.pages.dev/v1/models")
        .bearer_auth(&key)
        .send()
        .map_err(|e| format!("could not reach freein: {e}"))?;
    if !resp.status().is_success() {
        return Err(format!(
            "freein did not accept that key (HTTP {}).",
            resp.status().as_u16()
        ));
    }
    *state.token.lock().unwrap() = key.clone();
    let _ = std::fs::create_dir_all(&state.data_dir);
    let path = state.data_dir.join("key.json");
    if let Ok(text) = serde_json::to_string(&json!({ "key": key })) {
        let _ = std::fs::write(&path, text);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
        }
    }
    Ok(true)
}

#[tauri::command]
fn open_url(url: String) {
    open_external(&url);
}

#[tauri::command]
fn set_workspace(path: String, state: State<'_, Arc<AppState>>) -> Result<String, String> {
    let p = PathBuf::from(path.trim());
    let canon = p
        .canonicalize()
        .map_err(|e| format!("{}: {e}", p.display()))?;
    if !canon.is_dir() {
        return Err(format!("{} is not a folder", canon.display()));
    }
    let shown = canon.display().to_string();
    *state.root.lock().unwrap() = Some(canon);
    Ok(shown)
}

#[tauri::command]
fn set_allow_writes(on: bool, state: State<'_, Arc<AppState>>) {
    *state.allow_writes.lock().unwrap() = on;
}

#[tauri::command]
fn send_prompt(text: String, app: tauri::AppHandle, state: State<'_, Arc<AppState>>) -> Result<(), String> {
    let trimmed = text.trim().to_string();
    if trimmed.is_empty() {
        return Err("Nothing to send.".to_string());
    }
    agent::start_turn(app, state.inner().clone(), trimmed);
    Ok(())
}

#[tauri::command]
fn respond_approval(id: String, allow: bool, state: State<'_, Arc<AppState>>) {
    if let Some(tx) = state.approvals.lock().unwrap().remove(&id) {
        let _ = tx.send(allow);
    }
}

#[tauri::command]
fn list_chats(state: State<'_, Arc<AppState>>) -> Value {
    let chats: Vec<Value> = store::load(&state.data_dir)
        .into_iter()
        .map(|c| {
            json!({
                "id": c.get("id").cloned().unwrap_or(Value::Null),
                "title": c.get("title").cloned().unwrap_or(Value::Null),
                "updated": c.get("updated").cloned().unwrap_or(Value::Null)
            })
        })
        .collect();
    json!({ "chats": chats })
}

#[tauri::command]
fn open_chat(id: String, state: State<'_, Arc<AppState>>) -> Value {
    let all = store::load(&state.data_dir);
    if let Some(c) = all
        .into_iter()
        .find(|c| c.get("id").and_then(|v| v.as_str()) == Some(id.as_str()))
    {
        let messages = c.get("messages").cloned().unwrap_or_else(|| json!([]));
        *state.history.lock().unwrap() = messages
            .as_array()
            .cloned()
            .unwrap_or_default();
        *state.chat_id.lock().unwrap() = id;
        return json!({ "messages": messages });
    }
    json!({ "messages": [] })
}

#[tauri::command]
fn clear_history(app: tauri::AppHandle, state: State<'_, Arc<AppState>>) {
    state.history.lock().unwrap().clear();
    let id = new_chat_id();
    *state.chat_id.lock().unwrap() = id.clone();
    let _ = app.emit("chat-id", json!({ "chat_id": id }));
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            get_state,
            set_key,
            open_url,
            list_chats,
            open_chat,
            set_workspace,
            set_allow_writes,
            send_prompt,
            respond_approval,
            clear_history
        ])
        .setup(|app| {
            let data_dir = app
                .path()
                .app_data_dir()
                .unwrap_or_else(|_| std::env::temp_dir().join("freein-desktop"));
            // FREEIN_WORKSPACE preloads the folder, which is what a scripted or
            // headless run needs; the picker in the header still changes it.
            let preset_root = std::env::var("FREEIN_WORKSPACE")
                .ok()
                .map(std::path::PathBuf::from)
                .and_then(|p| p.canonicalize().ok())
                .filter(|p| p.is_dir());
            let initial_token = load_token(&data_dir);
            let state = Arc::new(AppState {
                chat_id: Mutex::new(new_chat_id()),
                root: Mutex::new(preset_root),
                allow_writes: Mutex::new(false),
                approvals: Mutex::new(HashMap::new()),
                history: Mutex::new(Vec::new()),
                data_dir,
                token: Mutex::new(initial_token),
            });
            app.manage(state);

            let site = MenuItemBuilder::with_id("go:site", "freein website")
                .accelerator("CmdOrCtrl+1")
                .build(app)?;
            let docs = MenuItemBuilder::with_id("go:docs", "Docs")
                .accelerator("CmdOrCtrl+2")
                .build(app)?;
            let go = SubmenuBuilder::new(app, "Go").items(&[&site, &docs]).build()?;
            let reload = MenuItemBuilder::with_id("view:reload", "Reload")
                .accelerator("CmdOrCtrl+R")
                .build(app)?;
            let view = SubmenuBuilder::new(app, "View").item(&reload).build()?;
            let quit = PredefinedMenuItem::quit(app, Some("Quit freein"))?;
            let app_menu = SubmenuBuilder::new(app, "freein").item(&quit).build()?;
            let menu = MenuBuilder::new(app)
                .items(&[&app_menu, &go, &view])
                .build()?;
            app.set_menu(menu)?;

            WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("freein")
                .inner_size(1000.0, 760.0)
                .min_inner_size(390.0, 520.0)
                .build()?;
            Ok(())
        })
        .on_menu_event(|app, event| {
            let id = event.id().as_ref().to_string();
            match id.as_str() {
                "go:site" => open_external("https://freein-ai.pages.dev/"),
                "go:docs" => open_external("https://freein-ai.pages.dev/docs"),
                "view:reload" => {
                    if let Some(w) = app.get_webview_window("main") {
                        let _ = w.eval("location.reload()");
                    }
                }
                _ => {}
            }
            let _ = app.emit("menu", json!({ "id": id }));
        })
        .run(tauri::generate_context!())
        .expect("freein failed to start");
}
