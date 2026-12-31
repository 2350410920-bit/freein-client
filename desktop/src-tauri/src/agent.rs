// The agent loop: send the conversation and the tools to freein, stream the
// answer back, run whatever tool the model asks for, feed the result in, repeat.
// Everything here is Rust; the window only draws what these events say.

use crate::{audit, tools, AppState};
use serde_json::{json, Value};
use std::io::{BufRead, BufReader};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter};

const BASE: &str = "https://freein-ai.pages.dev/v1";
const MODEL: &str = "auto";
const MAX_ROUNDS: usize = 8;
const APPROVAL_WAIT: Duration = Duration::from_secs(300);

pub fn start_turn(app: AppHandle, state: Arc<AppState>, prompt: String) {
    std::thread::spawn(move || {
        if let Err(e) = run_turn(&app, &state, &prompt) {
            let _ = app.emit("agent-error", json!({ "message": e }));
        }
        let id = state.chat_id.lock().unwrap().clone();
        let history = state.history.lock().unwrap().clone();
        crate::store::save(&state.data_dir, &id, &history);
        let _ = app.emit("agent-idle", json!({}));
    });
}

fn now_iso() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}

fn run_turn(app: &AppHandle, state: &Arc<AppState>, prompt: &str) -> Result<(), String> {
    let root = state
        .root
        .lock()
        .unwrap()
        .clone()
        .ok_or("Choose a folder before sending a prompt.")?;
    let token = state.token.lock().unwrap().clone();
    if token.is_empty() {
        return Err("No freein key on this machine. Run `freein setup` once, or set FREEIN_TOKEN.".to_string());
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

    for round in 0..MAX_ROUNDS {
        let messages = state.history.lock().unwrap().clone();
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
            return Err(format!(
                "freein answered {code}: {}",
                text.chars().take(300).collect::<String>()
            ));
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
                let _ = app.emit("assistant-delta", json!({ "text": t }));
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
            let _ = app.emit(
                "assistant-done",
                json!({ "text": content, "sponsored": sponsored, "rounds": round + 1 }),
            );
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
                    let _ = app.emit("tool-result", json!({"id":id,"ok":false,"output":msg}));
                    state
                        .history
                        .lock()
                        .unwrap()
                        .push(json!({"role":"tool","tool_call_id":id,"content":msg}));
                    continue;
                }
            };
            let summary = tools::describe(&name, &args);
            let needs = tools::needs_approval(&name);
            let writes_allowed = *state.allow_writes.lock().unwrap();
            let auto_ok = needs && name == "write_file" && writes_allowed;
            let _ = app.emit(
                "tool-card",
                json!({
                    "id": id,
                    "name": name,
                    "summary": summary,
                    "needs_approval": needs && !auto_ok,
                    "path": args.get("path").cloned().unwrap_or(Value::Null),
                    "command": args.get("command").cloned().unwrap_or(Value::Null)
                }),
            );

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
                let _ = app.emit("tool-result", json!({"id":id,"ok":false,"output":msg}));
                state
                    .history
                    .lock()
                    .unwrap()
                    .push(json!({"role":"tool","tool_call_id":id,"content":msg}));
                continue;
            }

            match tools::execute(&name, &args, &root) {
                Ok(out) => {
                    let _ = app.emit("tool-result", json!({"id":id,"ok":true,"output":out}));
                    state
                        .history
                        .lock()
                        .unwrap()
                        .push(json!({"role":"tool","tool_call_id":id,"content":out}));
                }
                Err(e) => {
                    let _ = app.emit("tool-result", json!({"id":id,"ok":false,"output":e.clone()}));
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
