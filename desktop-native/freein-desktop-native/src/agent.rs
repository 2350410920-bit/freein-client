// The agent loop, unchanged in behaviour from the Tauri build: send the
// conversation and the tools to freein, stream the answer, run whatever tool the
// model asks for after the person allows it, feed the result back, repeat.
// The only difference is that it reports to the window over a channel instead of
// emitting webview events.

use crate::{audit, store, tools, AppState};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::sync::mpsc::Sender;
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const BASE: &str = "https://freein-ai.pages.dev/v1";
const MODEL: &str = "auto";
const MAX_ROUNDS: usize = 8;
const APPROVAL_WAIT: Duration = Duration::from_secs(300);

#[derive(Debug, Clone)]
pub enum UiEvent {
    Delta(String),
    Done { sponsored: Option<String> },
    ToolCard {
        id: String,
        name: String,
        summary: String,
        needs_approval: bool,
    },
    ToolResult {
        id: String,
        ok: bool,
        output: String,
    },
    Error(String),
    KeyResult(Result<String, String>),
    Idle,
}

/// What the model is told before it sees the person's first word.
fn system_prompt(root: &std::path::Path) -> String {
    let os = std::env::consts::OS;
    let shell = if os == "windows" {
        "The shell is cmd.exe, so use Windows commands (dir, type, findstr). A Unix command such as ls, grep or cat will fail."
    } else {
        "The shell is sh, so Unix commands work."
    };
    format!(
        "You are freein, an agent running on the person's own computer.\n\n\
         Platform: {os}. {shell}\n\
         Workspace: {root}. Every path you touch must be inside it; paths outside it are refused, including through symlinks.\n\n\
         You have four tools:\n\
         - list_dir(path): list a directory. Runs without asking.\n\
         - read_file(path): read a text file. Runs without asking.\n\
         - write_file(path, content): write a whole file. The person is asked before it runs.\n\
         - run_shell(command): run a shell command with the workspace as the working directory. The person is asked before it runs, every time.\n\n\
         Read before you write, and prefer the smallest change that does the job.\n\
         When a call is refused, do not retry it, and never use another tool to achieve the same effect: a refused write is not to be done with a shell redirect, and a refused command is not to be split into other calls. Say plainly what was refused and what you could not confirm without it. A different, narrower step that the person's question still needs is fine, and say that you are taking it.\n\
         Answer in the person's language. Keep answers short unless they ask for detail.",
        os = os,
        shell = shell,
        root = root.display()
    )
}

fn now_iso() -> String {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
        .to_string()
}

pub fn start_turn(tx: Sender<UiEvent>, state: Arc<AppState>, prompt: String) {
    std::thread::spawn(move || {
        if let Err(e) = run_turn(&tx, &state, &prompt) {
            let _ = tx.send(UiEvent::Error(e));
        }
        let id = state.chat_id.lock().unwrap().clone();
        let history = state.history.lock().unwrap().clone();
        store::save(&state.data_dir, &id, &history);
        let _ = tx.send(UiEvent::Idle);
    });
}

fn run_turn(tx: &Sender<UiEvent>, state: &Arc<AppState>, prompt: &str) -> Result<(), String> {
    let root = state
        .root
        .lock()
        .unwrap()
        .clone()
        .ok_or("Choose a folder before sending a prompt.")?;
    let mut token = state.token.lock().unwrap().clone();
    if token.is_empty() {
        return Err("No freein credential on this machine. Enter your invite code on the first screen.".to_string());
    }
    state
        .history
        .lock()
        .unwrap()
        .push(json!({"role":"user","content":prompt}));

    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(180))
        .build()
        .map_err(|e| e.to_string())?;

    let mut reclaimed = false;
    for round in 0..MAX_ROUNDS {
        let mut messages = Vec::with_capacity(1);
        messages.push(json!({"role": "system", "content": system_prompt(&root)}));
        messages.extend(state.history.lock().unwrap().clone());
        let body = json!({
            "model": MODEL,
            "messages": messages,
            "tools": tools::spec(),
            "tool_choice": "auto",
            "stream": true
        });
        let resp = client
            .post(format!("{BASE}/chat/completions"))
            .bearer_auth(&token)
            .json(&body)
            .send()
            .map_err(|e| format!("could not reach freein: {e}"))?;
        if !resp.status().is_success() {
            let code = resp.status().as_u16();
            let text = resp.text().unwrap_or_default();
            // A token from an invite can be rejected once the session ages out. Claim the
            // stored code again, once, and retry the same round with the new token.
            if code == 401 && !reclaimed {
                reclaimed = true;
                if crate::reclaim(state).is_ok() {
                    token = state.token.lock().unwrap().clone();
                    continue;
                }
            }
            // A person reads this line, not a developer. The status code and the server's
            // JSON stay out of the bubble; the audit log keeps the facts.
            return Err(match code {
                401 => "Your freein sign-in has expired. Enter your invite code again in Settings."
                    .to_string(),
                403 => "freein would not allow that on this credential.".to_string(),
                429 => "freein is busy right now. Try again in a moment.".to_string(),
                500..=599 => "freein is having trouble on its side. Try again in a moment.".to_string(),
                _ => "freein could not answer that. Try again in a moment.".to_string(),
            });
        }
        let sponsored = resp
            .headers()
            .get("x-freein-sponsor")
            .and_then(|v| v.to_str().ok())
            .map(|s| s.to_string());

        let mut content = String::new();
        let mut calls: Vec<(String, String, String)> = Vec::new();
        let mut reader = BufReader::new(resp);
        let mut line = String::new();
        loop {
            line.clear();
            if reader.read_line(&mut line).map_err(|e| e.to_string())? == 0 {
                break;
            }
            let trimmed = line.trim_end();
            let Some(rest) = trimmed.strip_prefix("data:") else {
                continue;
            };
            let data = rest.trim();
            if data == "[DONE]" {
                break;
            }
            let Ok(v) = serde_json::from_str::<Value>(data) else {
                continue;
            };
            let Some(ch) = v.get("choices").and_then(|c| c.get(0)) else {
                continue;
            };
            if let Some(t) = ch
                .get("delta")
                .and_then(|d| d.get("content"))
                .and_then(|c| c.as_str())
            {
                content.push_str(t);
                let _ = tx.send(UiEvent::Delta(t.to_string()));
            }
            if let Some(tcs) = ch
                .get("delta")
                .and_then(|d| d.get("tool_calls"))
                .and_then(|t| t.as_array())
            {
                for tc in tcs {
                    let idx = tc.get("index").and_then(|i| i.as_u64()).unwrap_or(0) as usize;
                    while calls.len() <= idx {
                        calls.push((String::new(), String::new(), String::new()));
                    }
                    if let Some(id) = tc.get("id").and_then(|i| i.as_str()) {
                        if !id.is_empty() {
                            calls[idx].0 = id.to_string();
                        }
                    }
                    if let Some(f) = tc.get("function") {
                        if let Some(n) = f.get("name").and_then(|n| n.as_str()) {
                            calls[idx].1.push_str(n);
                        }
                        if let Some(a) = f.get("arguments").and_then(|a| a.as_str()) {
                            calls[idx].2.push_str(a);
                        }
                    }
                }
            }
        }
        calls.retain(|c| !c.1.is_empty());

        if calls.is_empty() {
            state
                .history
                .lock()
                .unwrap()
                .push(json!({"role":"assistant","content":content}));
            let _ = tx.send(UiEvent::Done { sponsored });
            return Ok(());
        }

        let tc_json: Vec<Value> = calls
            .iter()
            .map(|(id, name, args)| {
                json!({"id":id,"type":"function","function":{"name":name,"arguments":args}})
            })
            .collect();
        state.history.lock().unwrap().push(
            json!({"role":"assistant","content":content,"tool_calls":tc_json}),
        );

        for (id, name, args_raw) in calls {
            let args: Value = match serde_json::from_str(&args_raw) {
                Ok(v) => v,
                Err(e) => {
                    let msg = format!("the arguments were not readable JSON: {e}");
                    let _ = tx.send(UiEvent::ToolResult {
                        id: id.clone(),
                        ok: false,
                        output: msg.clone(),
                    });
                    state
                        .history
                        .lock()
                        .unwrap()
                        .push(json!({"role":"tool","tool_call_id":id,"content":msg}));
                    continue;
                }
            };
            let summary = tools::describe(&name, &args, &root);
            let needs = tools::needs_approval(&name);
            let writes_allowed = *state.allow_writes.lock().unwrap();
            let auto_ok = needs && name == "write_file" && writes_allowed;
            let _ = tx.send(UiEvent::ToolCard {
                id: id.clone(),
                name: name.clone(),
                summary: summary.clone(),
                needs_approval: needs && !auto_ok,
            });

            let mut approved = true;
            if needs && !auto_ok {
                approved = wait_for_approval(state, &id);
            }
            audit::log(
                &state.data_dir,
                json!({
                    "ts": now_iso(),
                    "tool": name,
                    "summary": summary,
                    "approved": approved,
                    "auto_allowed": auto_ok,
                    "workspace": root.display().to_string()
                }),
            );

            if !approved {
                let msg = "The person refused this action.".to_string();
                let _ = tx.send(UiEvent::ToolResult {
                    id: id.clone(),
                    ok: false,
                    output: msg.clone(),
                });
                state
                    .history
                    .lock()
                    .unwrap()
                    .push(json!({"role":"tool","tool_call_id":id,"content":msg}));
                continue;
            }

            match tools::execute(&name, &args, &root) {
                Ok(out) => {
                    let _ = tx.send(UiEvent::ToolResult {
                        id: id.clone(),
                        ok: true,
                        output: out.clone(),
                    });
                    state
                        .history
                        .lock()
                        .unwrap()
                        .push(json!({"role":"tool","tool_call_id":id,"content":out}));
                }
                Err(e) => {
                    let _ = tx.send(UiEvent::ToolResult {
                        id: id.clone(),
                        ok: false,
                        output: e.clone(),
                    });
                    state.history.lock().unwrap().push(
                        json!({"role":"tool","tool_call_id":id,"content":format!("error: {e}")}),
                    );
                }
            }
        }
    }
    Err(format!(
        "stopped after {MAX_ROUNDS} rounds without a final answer"
    ))
}

fn wait_for_approval(state: &Arc<AppState>, id: &str) -> bool {
    let (tx, rx) = std::sync::mpsc::channel();
    state.approvals.lock().unwrap().insert(id.to_string(), tx);
    let decided = rx.recv_timeout(APPROVAL_WAIT).unwrap_or(false);
    state.approvals.lock().unwrap().remove(id);
    decided
}
