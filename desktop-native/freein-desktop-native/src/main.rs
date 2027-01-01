// freein desktop, native. No webview: egui draws every pixel, so the app runs on
// a stock desktop with nothing installed beyond a window system and a GL driver.
// The engine, tools, approvals, audit log and key store are the same code the
// Tauri build used; only this file is new.

mod agent;
mod audit;
mod store;
mod tools;

use agent::UiEvent;
use eframe::egui;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::{Arc, Mutex};

// The Android app's own values (ui/shell/Design.kt), same as tokens.css was.
const BG: egui::Color32 = egui::Color32::from_rgb(0x0B, 0x0B, 0x0B);
const SURFACE: egui::Color32 = egui::Color32::from_rgb(0x14, 0x14, 0x14);
const BORDER: egui::Color32 = egui::Color32::from_rgb(0x28, 0x28, 0x28);
const DIVIDER: egui::Color32 = egui::Color32::from_rgb(0x1D, 0x1D, 0x1D);
const INK: egui::Color32 = egui::Color32::from_rgb(0xF5, 0xF5, 0xF2);
const INK2: egui::Color32 = egui::Color32::from_rgb(0xA1, 0xA1, 0x9F);
const INK3: egui::Color32 = egui::Color32::from_rgb(0x80, 0x80, 0x7F);
const CAPTION: egui::Color32 = egui::Color32::from_rgb(0x66, 0x66, 0x62);
const SPONSORED: egui::Color32 = egui::Color32::from_rgb(0x58, 0x58, 0x55);

/// The ad slot, when it is running. The main app has no GTK and no WebKit; this is
/// a handle on a helper process that does.
pub struct AdSlot {
    pub child: std::process::Child,
    pub stdin: std::process::ChildStdin,
    pub rect: (i32, i32, i32, i32),
}

pub struct AppState {
    pub models: Mutex<Vec<String>>,
    pub adslot: Mutex<Option<AdSlot>>,
    pub chat_id: Mutex<String>,
    pub root: Mutex<Option<PathBuf>>,
    pub allow_writes: Mutex<bool>,
    pub approvals: Mutex<HashMap<String, Sender<bool>>>,
    pub history: Mutex<Vec<Value>>,
    pub data_dir: PathBuf,
    pub token: Mutex<String>,
}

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

fn new_chat_id() -> String {
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    format!("chat-{nanos:x}-{}", std::process::id())
}

fn load_token(data_dir: &std::path::Path) -> String {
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
    if let Some(home) = home_dir() {
        if let Ok(text) = std::fs::read_to_string(home.join(".config/freein/session.json")) {
            if let Ok(v) = serde_json::from_str::<Value>(&text) {
                if let Some(t) = v.get("token").and_then(|t| t.as_str()) {
                    return t.to_string();
                }
            }
        }
    }
    String::new()
}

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

#[derive(Clone, Copy, PartialEq)]
enum Screen {
    Invite,
    Chat,
    Recent,
    Settings,
}

enum Role {
    User,
    Assistant,
}

struct Msg {
    role: Role,
    text: String,
    sponsored: Option<String>,
}

#[derive(Clone, Copy, PartialEq)]
enum CardState {
    Pending,
    Approved,
    Refused,
    Ok,
    Failed,
}

struct Card {
    id: String,
    name: String,
    summary: String,
    state: CardState,
    output: String,
    after_msg: usize,
}

struct App {
    state: Arc<AppState>,
    tx: Sender<UiEvent>,
    rx: Receiver<UiEvent>,
    screen: Screen,
    msgs: Vec<Msg>,
    cards: Vec<Card>,
    input: String,
    busy: bool,
    key_input: String,
    key_msg: String,
    folder_input: String,
    folder_open: bool,
    chats: Vec<Value>,
    hint: String,
    streaming: Option<usize>,
    ad_rect: Option<egui::Rect>,
}

impl App {
    fn new(cc: &eframe::CreationContext<'_>) -> Self {
        // Mali, the face the Android app and the site use.
        let mut fonts = egui::FontDefinitions::default();
        fonts.font_data.insert(
            "mali".to_owned(),
            egui::FontData::from_static(include_bytes!("../assets/mali_regular.ttf")),
        );
        fonts.font_data.insert(
            "mali-semibold".to_owned(),
            egui::FontData::from_static(include_bytes!("../assets/mali_semibold.ttf")),
        );
        fonts.font_data.insert(
            "wordmark-free".to_owned(),
            egui::FontData::from_static(include_bytes!("../assets/wordmark_free.ttf")),
        );
        fonts.font_data.insert(
            "wordmark-in".to_owned(),
            egui::FontData::from_static(include_bytes!("../assets/wordmark_in.ttf")),
        );
        if let Some(list) = fonts.families.get_mut(&egui::FontFamily::Proportional) {
            list.insert(0, "mali".to_owned());
        }
        fonts.families.insert(
            egui::FontFamily::Name("wordmark-free".into()),
            vec!["wordmark-free".to_owned()],
        );
        fonts.families.insert(
            egui::FontFamily::Name("wordmark-in".into()),
            vec!["wordmark-in".to_owned()],
        );
        cc.egui_ctx.set_fonts(fonts);

        let mut visuals = egui::Visuals::dark();
        visuals.panel_fill = BG;
        visuals.window_fill = BG;
        visuals.extreme_bg_color = SURFACE;
        visuals.override_text_color = Some(INK);
        visuals.widgets.noninteractive.bg_stroke = egui::Stroke::new(1.0, BORDER);
        visuals.widgets.inactive.bg_stroke = egui::Stroke::new(1.0, BORDER);
        visuals.widgets.inactive.weak_bg_fill = SURFACE;
        visuals.widgets.hovered.bg_stroke = egui::Stroke::new(1.0, INK3);
        visuals.widgets.active.bg_fill = INK;
        visuals.widgets.active.fg_stroke = egui::Stroke::new(1.0, BG);
        cc.egui_ctx.set_visuals(visuals);

        let data_dir = dirs_data();
        let token = load_token(&data_dir);
        let preset = std::env::var("FREEIN_WORKSPACE")
            .ok()
            .map(PathBuf::from)
            .and_then(|p| p.canonicalize().ok())
            .filter(|p| p.is_dir());
        let (tx, rx) = channel();
        let state = Arc::new(AppState {
            chat_id: Mutex::new(new_chat_id()),
            root: Mutex::new(preset),
            allow_writes: Mutex::new(false),
            approvals: Mutex::new(HashMap::new()),
            history: Mutex::new(Vec::new()),
            models: Mutex::new(Vec::new()),
            adslot: Mutex::new(None),
            data_dir,
            token: Mutex::new(token),
        });
        // The catalogue comes from /v1/models. /v1/me is only a credential verdict: its
        // models field disagrees with the catalogue while the endpoint lane fixes it.
        {
            let state = state.clone();
            std::thread::spawn(move || {
                if let Ok(models) = fetch_models() {
                    *state.models.lock().unwrap() = models;
                }
            });
        }
        let screen = if state.token.lock().unwrap().is_empty() {
            Screen::Invite
        } else {
            Screen::Chat
        };
        Self {
            state,
            tx,
            rx,
            screen,
            msgs: Vec::new(),
            cards: Vec::new(),
            input: String::new(),
            busy: false,
            key_input: String::new(),
            key_msg: String::new(),
            folder_input: String::new(),
            folder_open: false,
            chats: Vec::new(),
            hint: "Every write and every command asks first.".to_string(),
            streaming: None,
            ad_rect: None,
        }
    }

    fn send(&mut self) {
        let text = self.input.trim().to_string();
        if text.is_empty() || self.busy {
            return;
        }
        self.input.clear();
        self.msgs.push(Msg {
            role: Role::User,
            text: text.clone(),
            sponsored: None,
        });
        self.msgs.push(Msg {
            role: Role::Assistant,
            text: String::new(),
            sponsored: None,
        });
        self.streaming = Some(self.msgs.len() - 1);
        self.busy = true;
        agent::start_turn(self.tx.clone(), self.state.clone(), text);
    }

    fn save_key(&mut self, key: String) {
        let state = self.state.clone();
        let tx = self.tx.clone();
        std::thread::spawn(move || {
            let result = validate_and_store(&state, &key);
            let _ = tx.send(UiEvent::KeyResult(result));
        });
        self.key_msg = "checking...".to_string();
    }

    fn poll(&mut self) {
        while let Ok(ev) = self.rx.try_recv() {
            match ev {
                UiEvent::Delta(t) => {
                    if let Some(i) = self.streaming {
                        self.msgs[i].text.push_str(&t);
                    }
                }
                UiEvent::Done { sponsored } => {
                    if let Some(i) = self.streaming {
                        self.msgs[i].sponsored = sponsored;
                    }
                    self.streaming = None;
                    self.busy = false;
                }
                UiEvent::ToolCard {
                    id,
                    name,
                    summary,
                    needs_approval,
                } => {
                    let after = self.streaming.unwrap_or(self.msgs.len().saturating_sub(1));
                    self.cards.push(Card {
                        id,
                        name,
                        summary,
                        state: if needs_approval {
                            CardState::Pending
                        } else {
                            CardState::Approved
                        },
                        output: String::new(),
                        after_msg: after,
                    });
                }
                UiEvent::ToolResult { id, ok, output } => {
                    if let Some(c) = self.cards.iter_mut().find(|c| c.id == id) {
                        c.state = if ok { CardState::Ok } else { CardState::Failed };
                        c.output = output;
                    }
                }
                UiEvent::Error(e) => {
                    self.hint = e;
                    self.busy = false;
                    self.streaming = None;
                }
                UiEvent::KeyResult(Ok(_)) => {
                    self.key_msg.clear();
                    self.screen = Screen::Chat;
                }
                UiEvent::KeyResult(Err(e)) => self.key_msg = e,
                UiEvent::Idle => {
                    self.busy = false;
                    self.streaming = None;
                }
            }
        }
    }

    fn decide(&mut self, id: &str, allow: bool) {
        if let Some(tx) = self.state.approvals.lock().unwrap().remove(id) {
            let _ = tx.send(allow);
        }
        if let Some(c) = self.cards.iter_mut().find(|c| c.id == id) {
            c.state = if allow {
                CardState::Approved
            } else {
                CardState::Refused
            };
        }
    }
}

fn dirs_data() -> PathBuf {
    if let Some(home) = home_dir() {
        #[cfg(target_os = "linux")]
        return home.join(".local/share/ai.freein.desktop");
        #[cfg(target_os = "macos")]
        return home.join("Library/Application Support/ai.freein.desktop");
        #[cfg(target_os = "windows")]
        if let Ok(appdata) = std::env::var("APPDATA") {
            return PathBuf::from(appdata).join("ai.freein.desktop");
        }
        return home.join(".freein-desktop");
    }
    std::env::temp_dir().join("freein-desktop")
}

// The field the claim call returns the session token in. When the endpoint lane
// names it, this is the only line to change.
const CLAIM_TOKEN_FIELD: &str = "token";

/// /v1/me reads and writes nothing, so it is safe to call just to find out what a
/// credential is. 401 means the server looked and said no; anything else is reported
/// as unreachable rather than as a bad credential.
pub fn check_credential(cred: &str) -> Result<String, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get("https://freein-ai.pages.dev/v1/me")
        .bearer_auth(cred)
        .send()
        .map_err(|e| format!("could not reach freein: {e}"))?;
    let status = resp.status().as_u16();
    let text = resp.text().unwrap_or_default();
    let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
    if status == 200 {
        let kind = v
            .get("kind")
            .and_then(|k| k.as_str())
            .unwrap_or("credential")
            .to_string();
        return Ok(kind);
    }
    if status == 401 {
        let msg = v
            .get("error")
            .and_then(|e| e.get("message"))
            .and_then(|m| m.as_str())
            .unwrap_or("freein did not accept that credential.");
        return Err(msg.to_string());
    }
    Err(format!("could not reach freein (HTTP {status})"))
}

/// The invite is the way in. One short call, the same one the app makes: 200 means the
/// code is good and carries the session token, 400 or 403 means the server looked and
/// said no, anything else is reported as unreachable rather than as a wrong code.
pub fn claim_invite(code: &str) -> Result<String, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .post("https://freein-ai.pages.dev/api/app/claim")
        .json(&json!({ "code": code }))
        .send()
        .map_err(|e| format!("could not reach freein: {e}"))?;
    let status = resp.status().as_u16();
    let text = resp.text().unwrap_or_default();
    if status == 200 {
        let v: Value = serde_json::from_str(&text)
            .map_err(|e| format!("claim answered something unreadable: {e}"))?;
        if let Some(t) = v.get(CLAIM_TOKEN_FIELD).and_then(|x| x.as_str()) {
            return Ok(t.to_string());
        }
        return Err(format!(
            "freein took that code but sent no session token ({CLAIM_TOKEN_FIELD})."
        ));
    }
    if status == 400 || status == 403 {
        let msg = serde_json::from_str::<Value>(&text)
            .ok()
            .and_then(|v| {
                v.get("error")
                    .and_then(|e| e.as_str())
                    .map(|s| s.to_string())
            })
            .filter(|s| !s.trim().is_empty())
            .unwrap_or_else(|| "That code is not one of ours.".to_string());
        return Err(msg);
    }
    Err(format!("could not reach freein (HTTP {status})"))
}

/// The catalogue the app may ask for. Public endpoint, no credential needed.
fn fetch_models() -> Result<Vec<String>, String> {
    let client = reqwest::blocking::Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .build()
        .map_err(|e| e.to_string())?;
    let resp = client
        .get("https://freein-ai.pages.dev/v1/models")
        .send()
        .map_err(|e| e.to_string())?;
    let v: Value = resp.json().map_err(|e| e.to_string())?;
    let list = v
        .get("data")
        .and_then(|d| d.as_array())
        .map(|a| {
            a.iter()
                .filter_map(|m| m.get("id").and_then(|i| i.as_str()).map(|s| s.to_string()))
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    Ok(list)
}

/// The helper is only worth starting when the libraries it needs are installed.
/// FREEIN_ADSLOT=1 or 0 overrides the check, for testing a machine that has them.
fn adslot_libraries_present() -> bool {
    match std::env::var("FREEIN_ADSLOT").ok().as_deref() {
        Some("1") => return true,
        Some("0") => return false,
        _ => {}
    }
    #[cfg(target_os = "linux")]
    {
        if let Ok(out) = std::process::Command::new("ldconfig").arg("-p").output() {
            let list = String::from_utf8_lossy(&out.stdout);
            return list.contains("libwebkit2gtk-4.1.so") && list.contains("libgtk-3.so.0");
        }
        false
    }
    #[cfg(not(target_os = "linux"))]
    {
        true
    }
}

/// Start the helper next to this binary. Any failure here is just "no ad": the app
/// never waits for it and never reports it.
fn spawn_adslot(rect: (i32, i32, i32, i32)) -> Option<AdSlot> {
    let exe = std::env::current_exe().ok()?.parent()?.join(if cfg!(windows) {
        "freein-adslot.exe"
    } else {
        "freein-adslot"
    });
    if !exe.exists() {
        return None;
    }
    let mut cmd = std::process::Command::new(exe);
    cmd.arg("--pid")
        .arg(std::process::id().to_string())
        .arg("--x")
        .arg(rect.0.to_string())
        .arg("--y")
        .arg(rect.1.to_string())
        .arg("--w")
        .arg(rect.2.to_string())
        .arg("--h")
        .arg(rect.3.to_string())
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    if let Ok(file) = std::env::var("FREEIN_ADSLOT_FILE") {
        cmd.arg("--file").arg(file);
    }
    let mut child = cmd.spawn().ok()?;
    let stdin = child.stdin.take()?;
    Some(AdSlot {
        child,
        stdin,
        rect,
    })
}

fn write_private(path: &std::path::Path, text: &str) {
    let _ = std::fs::write(path, text);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
    }
}

/// The credential is the session token. The invite code is kept beside it only so a
/// rejected token can be claimed again once.
fn store_credential(state: &Arc<AppState>, cred: &str, code: Option<&str>) -> Result<(), String> {
    std::fs::create_dir_all(&state.data_dir).map_err(|e| e.to_string())?;
    write_private(
        &state.data_dir.join("key.json"),
        &serde_json::to_string(&json!({ "key": cred })).map_err(|e| e.to_string())?,
    );
    let invite_path = state.data_dir.join("invite.json");
    match code {
        Some(c) => write_private(
            &invite_path,
            &serde_json::to_string(&json!({ "code": c })).map_err(|e| e.to_string())?,
        ),
        None => {
            let _ = std::fs::remove_file(&invite_path);
        }
    }
    *state.token.lock().unwrap() = cred.to_string();
    Ok(())
}

/// Claim the stored invite code again and replace the token. Used once when the API
/// rejects a token that came from an invite.
pub fn reclaim(state: &Arc<AppState>) -> Result<(), String> {
    let path = state.data_dir.join("invite.json");
    let text = std::fs::read_to_string(&path).map_err(|_| "no invite code stored".to_string())?;
    let code = serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|v| v.get("code").and_then(|c| c.as_str()).map(|s| s.to_string()))
        .ok_or("no invite code stored")?;
    let token = claim_invite(&code)?;
    check_credential(&token)?;
    store_credential(state, &token, Some(&code))
}

/// Whatever is typed in is treated as the credential. A six-character code is claimed
/// and the session token it returns is what gets stored; anything else is checked with
/// /v1/me and stored as given.
fn validate_and_store(state: &Arc<AppState>, typed: &str) -> Result<String, String> {
    let typed = typed.trim();
    if typed.is_empty() {
        return Err("Enter your invite code first.".to_string());
    }
    let six = typed.chars().count() == 6 && typed.chars().all(|c| c.is_ascii_alphanumeric());
    if six {
        let token = claim_invite(typed)?;
        check_credential(&token)?;
        store_credential(state, &token, Some(typed))?;
        Ok(token)
    } else {
        check_credential(typed)?;
        store_credential(state, typed, None)?;
        Ok(typed.to_string())
    }
}

impl eframe::App for App {
    fn update(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        self.poll();
        ctx.request_repaint_after(std::time::Duration::from_millis(60));

        egui::TopBottomPanel::top("bar")
            .frame(egui::Frame::none().fill(BG).inner_margin(egui::Margin::symmetric(20.0, 14.0)))
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    ui.label(
                        egui::RichText::new("free")
                            .family(egui::FontFamily::Name("wordmark-free".into()))
                            .size(20.0)
                            .color(INK),
                    );
                    ui.label(
                        egui::RichText::new("in")
                            .family(egui::FontFamily::Name("wordmark-in".into()))
                            .size(22.0)
                            .color(INK),
                    );
                    ui.add_space(12.0);
                    let folder = self
                        .state
                        .root
                        .lock()
                        .unwrap()
                        .as_ref()
                        .map(|p| p.display().to_string())
                        .unwrap_or_else(|| "no folder chosen".to_string());
                    if ui.button(egui::RichText::new(folder).size(13.0)).clicked() {
                        self.folder_open = !self.folder_open;
                        self.folder_input = self
                            .state
                            .root
                            .lock()
                            .unwrap()
                            .as_ref()
                            .map(|p| p.display().to_string())
                            .unwrap_or_default();
                    }
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                        if ui.button("Settings").clicked() {
                            self.screen = Screen::Settings;
                        }
                        if ui.button("Recent").clicked() {
                            self.chats = store::load(&self.state.data_dir);
                            self.screen = Screen::Recent;
                        }
                        if ui.button("Chat").clicked() {
                            self.screen = Screen::Chat;
                        }
                        if *self.state.allow_writes.lock().unwrap() {
                            ui.label(
                                egui::RichText::new("writes allowed")
                                    .size(11.0)
                                    .color(INK2),
                            );
                        }
                    });
                });
                if self.folder_open {
                    ui.horizontal(|ui| {
                        let edit = ui.add(
                            egui::TextEdit::singleline(&mut self.folder_input)
                                .hint_text("/path/to/a/folder")
                                .desired_width(420.0),
                        );
                        let go = ui.button("Use this folder").clicked()
                            || (edit.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter)));
                        if go {
                            match PathBuf::from(self.folder_input.trim()).canonicalize() {
                                Ok(p) if p.is_dir() => {
                                    *self.state.root.lock().unwrap() = Some(p);
                                    self.folder_open = false;
                                }
                                Ok(_) => self.hint = "that is not a folder".to_string(),
                                Err(e) => self.hint = format!("{e}"),
                            }
                        }
                    });
                }
            });

        match self.screen {
            Screen::Invite => {
                self.ad_rect = None;
                self.invite(ctx)
            }
            Screen::Chat => self.chat(ctx),
            Screen::Recent => {
                self.ad_rect = None;
                self.recent(ctx)
            }
            Screen::Settings => {
                self.ad_rect = None;
                self.settings(ctx)
            }
        }
        self.sync_adslot(ctx);
    }
}

impl App {
    fn invite(&mut self, ctx: &egui::Context) {
        egui::CentralPanel::default()
            .frame(egui::Frame::none().fill(BG).inner_margin(egui::Margin::symmetric(20.0, 40.0)))
            .show(ctx, |ui| {
                ui.label(egui::RichText::new("Enter your invite code").size(28.0).color(INK));
                ui.add_space(6.0);
                ui.label(
                    egui::RichText::new(
                        "freein sends you a six-character invite code. Paste it here once and this app remembers it. A key works here too.",
                    )
                    .size(13.0)
                    .color(INK3),
                );
                ui.add_space(20.0);
                ui.horizontal(|ui| {
                    let edit = ui.add(
                        egui::TextEdit::singleline(&mut self.key_input)
                            .password(true)
                            .hint_text("invite code, or a key")
                            .desired_width(420.0),
                    );
                    let go = ui.button("Continue").clicked()
                        || (edit.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter)));
                    if go {
                        let k = self.key_input.clone();
                        self.save_key(k);
                    }
                });
                ui.add_space(6.0);
                ui.label(egui::RichText::new(&self.key_msg).size(11.0).color(CAPTION));
                ui.add_space(16.0);
                if ui.button("Get an invite").clicked() {
                    open_external("https://freein-ai.pages.dev/#key");
                }
            });
    }

    fn chat(&mut self, ctx: &egui::Context) {
        egui::TopBottomPanel::bottom("composer")
            .frame(egui::Frame::none().fill(BG).inner_margin(egui::Margin::symmetric(20.0, 16.0)))
            .show(ctx, |ui| {
                ui.horizontal(|ui| {
                    let edit = ui.add(
                        egui::TextEdit::multiline(&mut self.input)
                            .hint_text("Ask, or tell it to do something in this folder")
                            .desired_rows(1)
                            .desired_width(ui.available_width() - 70.0),
                    );
                    let send = ui
                        .add_enabled(!self.busy, egui::Button::new("Send"))
                        .clicked()
                        || (edit.has_focus()
                            && ui.input(|i| i.key_pressed(egui::Key::Enter) && !i.modifiers.shift));
                    if send {
                        self.send();
                    }
                });
                ui.add_space(6.0);
                ui.label(egui::RichText::new(&self.hint).size(11.0).color(CAPTION));
            });

        let mut slot_rect: Option<egui::Rect> = None;
        egui::CentralPanel::default()
            .frame(egui::Frame::none().fill(BG).inner_margin(egui::Margin::symmetric(20.0, 16.0)))
            .show(ctx, |ui| {
                let slot = self.draw_adslot_strip(ui);
                slot_rect = slot;
                if self.msgs.is_empty() {
                    ui.add_space(40.0);
                    ui.label(egui::RichText::new("Hi").size(32.0).color(INK));
                    ui.label(
                        egui::RichText::new("What can I help with?")
                            .size(16.0)
                            .color(INK2),
                    );
                    return;
                }
                egui::ScrollArea::vertical()
                    .auto_shrink([false, false])
                    .stick_to_bottom(true)
                    .show(ui, |ui| {
                        let n = self.msgs.len();
                        for i in 0..n {
                            self.draw_msg(ui, i);
                            let idxs: Vec<usize> = self
                                .cards
                                .iter()
                                .enumerate()
                                .filter(|(_, c)| c.after_msg == i)
                                .map(|(k, _)| k)
                                .collect();
                            for k in idxs {
                                self.draw_card_at(ui, k);
                            }
                        }
                    });
            });
    }

    /// Keep the helper in step with the strip: start it if the libraries are there,
    /// move it when the window moves, and let it go quietly if it dies. Nothing here
    /// can block the window or a turn.
    fn sync_adslot(&mut self, ctx: &egui::Context) {
        {
            let mut guard = self.state.adslot.lock().unwrap();
            let died = match guard.as_mut() {
                Some(slot) => matches!(slot.child.try_wait(), Ok(Some(_))),
                None => false,
            };
            if died {
                *guard = None;
            }
        }
        let Some(rect) = self.ad_rect else {
            return;
        };
        let (origin, ppp) = ctx.input(|i| {
            (
                i.viewport().outer_rect.map(|r| r.min),
                i.viewport().native_pixels_per_point.unwrap_or(1.0),
            )
        });
        // Wayland does not let a client place its own window, so there is nowhere to put
        // the slot there. The house line shows instead.
        let Some(origin) = origin else {
            return;
        };
        let phys = (
            ((origin.x + rect.min.x) * ppp) as i32,
            ((origin.y + rect.min.y) * ppp) as i32,
            (rect.width() * ppp) as i32,
            (rect.height() * ppp) as i32,
        );
        let mut drop_it = false;
        {
            let mut guard = self.state.adslot.lock().unwrap();
            match guard.as_mut() {
                Some(slot) => {
                    if slot.rect != phys {
                        use std::io::Write;
                        let line = format!("{} {} {} {}\n", phys.0, phys.1, phys.2, phys.3);
                        if slot.stdin.write_all(line.as_bytes()).is_err()
                            || slot.stdin.flush().is_err()
                        {
                            drop_it = true;
                        } else {
                            slot.rect = phys;
                        }
                    }
                }
                None => {
                    if adslot_libraries_present() {
                        *guard = spawn_adslot(phys);
                    }
                }
            }
            if drop_it {
                *guard = None;
            }
        }
    }

    /// The strip the webview sits over, at the bottom of the message area. It exists
    /// only while the helper is running: no ad means no space taken and nothing to see,
    /// and the sponsor line under the answer is the house line.
    fn draw_adslot_strip(&mut self, ui: &mut egui::Ui) -> Option<egui::Rect> {
        if self.state.adslot.lock().unwrap().is_none() {
            return None;
        }
        let mut rect = None;
        ui.with_layout(egui::Layout::bottom_up(egui::Align::LEFT), |ui| {
            let (r, _) = ui.allocate_exact_size(
                egui::vec2(ui.available_width().min(360.0), 100.0),
                egui::Sense::hover(),
            );
            rect = Some(r);
        });
        rect
    }

    fn draw_msg(&mut self, ui: &mut egui::Ui, i: usize) {
        let is_user = matches!(self.msgs[i].role, Role::User);
        let text = self.msgs[i].text.clone();
        let sponsored = self.msgs[i].sponsored.clone();
        if is_user {
            ui.with_layout(egui::Layout::right_to_left(egui::Align::TOP), |ui| {
                egui::Frame::none()
                    .fill(SURFACE)
                    .rounding(16.0)
                    .inner_margin(egui::Margin::symmetric(14.0, 10.0))
                    .show(ui, |ui| {
                        ui.label(egui::RichText::new(text).size(15.0).color(INK));
                    });
            });
        } else {
            if !text.is_empty() {
                ui.label(egui::RichText::new(text).size(15.0).color(INK));
            }
            if let Some(s) = sponsored {
                ui.label(
                    egui::RichText::new(format!("Sponsored · {s}"))
                        .size(11.0)
                        .color(SPONSORED),
                );
            }
        }
        ui.add_space(14.0);
    }

    fn draw_card_at(&mut self, ui: &mut egui::Ui, k: usize) {
        let id = self.cards[k].id.clone();
        let name = self.cards[k].name.clone();
        let summary = self.cards[k].summary.clone();
        let output = self.cards[k].output.clone();
        let state = self.cards[k].state;
        let (label, color) = match state {
            CardState::Pending => ("needs your approval", INK2),
            CardState::Approved => ("approved", INK2),
            CardState::Refused => ("refused", INK2),
            CardState::Ok => ("done", INK2),
            CardState::Failed => ("failed", INK2),
        };
        let mut allow = false;
        let mut deny = false;
        egui::Frame::none()
            .fill(BG)
            .stroke(egui::Stroke::new(1.0, BORDER))
            .rounding(16.0)
            .inner_margin(egui::Margin::same(14.0))
            .show(ui, |ui| {
                ui.horizontal(|ui| {
                    ui.label(egui::RichText::new(&name).size(13.0).color(INK));
                    ui.label(egui::RichText::new(label).size(11.0).color(color));
                });
                ui.label(
                    egui::RichText::new(&summary)
                        .size(12.0)
                        .color(INK2)
                        .monospace(),
                );
                if !output.is_empty() {
                    ui.separator();
                    ui.label(
                        egui::RichText::new(&output)
                            .size(12.0)
                            .color(INK2)
                            .monospace(),
                    );
                }
                if state == CardState::Pending {
                    ui.horizontal(|ui| {
                        if ui.button("Allow").clicked() {
                            allow = true;
                        }
                        if ui.button("Deny").clicked() {
                            deny = true;
                        }
                    });
                }
            });
        if allow {
            self.decide(&id, true);
        }
        if deny {
            self.decide(&id, false);
        }
        ui.add_space(10.0);
    }

    fn recent(&mut self, ctx: &egui::Context) {
        egui::CentralPanel::default()
            .frame(egui::Frame::none().fill(BG).inner_margin(egui::Margin::symmetric(20.0, 24.0)))
            .show(ctx, |ui| {
                ui.label(egui::RichText::new("Recent").size(28.0).color(INK));
                ui.add_space(12.0);
                if self.chats.is_empty() {
                    ui.label(egui::RichText::new("No chats yet.").size(13.0).color(INK3));
                }
                let mut open: Option<String> = None;
                for c in &self.chats {
                    let title = c
                        .get("title")
                        .and_then(|t| t.as_str())
                        .unwrap_or("untitled")
                        .to_string();
                    ui.horizontal(|ui| {
                        ui.label(egui::RichText::new(title).size(13.0).color(INK2));
                        ui.with_layout(
                            egui::Layout::right_to_left(egui::Align::Center),
                            |ui| {
                                if ui.button("Open").clicked() {
                                    open = c
                                        .get("id")
                                        .and_then(|v| v.as_str())
                                        .map(|s| s.to_string());
                                }
                            },
                        );
                    });
                    ui.separator();
                }
                if let Some(id) = open {
                    let all = store::load(&self.state.data_dir);
                    if let Some(c) = all
                        .into_iter()
                        .find(|c| c.get("id").and_then(|v| v.as_str()) == Some(id.as_str()))
                    {
                        let msgs = c
                            .get("messages")
                            .and_then(|m| m.as_array())
                            .cloned()
                            .unwrap_or_default();
                        self.msgs.clear();
                        self.cards.clear();
                        for m in msgs {
                            let role = m.get("role").and_then(|r| r.as_str()).unwrap_or("");
                            let content = m
                                .get("content")
                                .and_then(|c| c.as_str())
                                .unwrap_or("")
                                .to_string();
                            if content.is_empty() {
                                continue;
                            }
                            self.msgs.push(Msg {
                                role: if role == "user" { Role::User } else { Role::Assistant },
                                text: content,
                                sponsored: None,
                            });
                        }
                        let history: Vec<Value> = c
                            .get("messages")
                            .and_then(|m| m.as_array())
                            .cloned()
                            .unwrap_or_default();
                        *self.state.history.lock().unwrap() = history;
                        *self.state.chat_id.lock().unwrap() = id;
                        self.screen = Screen::Chat;
                    }
                }
            });
    }

    fn settings(&mut self, ctx: &egui::Context) {
        egui::CentralPanel::default()
            .frame(egui::Frame::none().fill(BG).inner_margin(egui::Margin::symmetric(20.0, 24.0)))
            .show(ctx, |ui| {
                ui.label(egui::RichText::new("Settings").size(28.0).color(INK));
                ui.add_space(12.0);
                let root = self
                    .state
                    .root
                    .lock()
                    .unwrap()
                    .as_ref()
                    .map(|p| p.display().to_string())
                    .unwrap_or_else(|| "none".to_string());
                egui::Grid::new("settings")
                    .num_columns(2)
                    .spacing([24.0, 14.0])
                    .show(ui, |ui| {
                        ui.label(egui::RichText::new("Model").size(13.0).color(INK2));
                        ui.label(egui::RichText::new("auto").size(13.0).color(INK));
                        ui.end_row();
                        let models = self.state.models.lock().unwrap().clone();
                        if !models.is_empty() {
                            ui.label(egui::RichText::new("Available").size(13.0).color(INK2));
                            ui.label(
                                egui::RichText::new(models.join(", ")).size(13.0).color(INK2),
                            );
                            ui.end_row();
                        }
                        ui.label(egui::RichText::new("Invite").size(13.0).color(INK2));
                        let has = !self.state.token.lock().unwrap().is_empty();
                        ui.label(
                            egui::RichText::new(if has {
                                "found on this machine"
                            } else {
                                "not found"
                            })
                            .size(13.0)
                            .color(INK),
                        );
                        ui.end_row();
                        ui.label(egui::RichText::new("Folder").size(13.0).color(INK2));
                        ui.label(egui::RichText::new(root).size(13.0).color(INK));
                        ui.end_row();
                        ui.label(egui::RichText::new("Writes in this folder").size(13.0).color(INK2));
                        let mut allow = *self.state.allow_writes.lock().unwrap();
                        if ui.checkbox(&mut allow, "allowed").changed() {
                            *self.state.allow_writes.lock().unwrap() = allow;
                        }
                        ui.end_row();
                        ui.label(egui::RichText::new("Version").size(13.0).color(INK2));
                        ui.label(
                            egui::RichText::new(env!("CARGO_PKG_VERSION"))
                                .size(13.0)
                                .color(INK),
                        );
                        ui.end_row();
                    });
                ui.add_space(16.0);
                ui.horizontal(|ui| {
                    if ui.button("Change invite or key").clicked() {
                        self.key_input.clear();
                        self.key_msg.clear();
                        self.screen = Screen::Invite;
                    }
                    if ui.button("Start a new chat").clicked() {
                        self.msgs.clear();
                        self.cards.clear();
                        self.state.history.lock().unwrap().clear();
                        let id = new_chat_id();
                        *self.state.chat_id.lock().unwrap() = id;
                        self.screen = Screen::Chat;
                    }
                });
            });
    }
}

fn main() -> eframe::Result<()> {
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_inner_size([1000.0, 760.0])
            .with_min_inner_size([390.0, 520.0])
            .with_title("freein"),
        ..Default::default()
    };
    eframe::run_native(
        "freein",
        options,
        Box::new(|cc| Ok(Box::new(App::new(cc)))),
    )
}
