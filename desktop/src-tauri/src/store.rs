// Chats on disk: one file in the app's own data directory, newest first. The
// transcript lives in memory during a turn and is written when the turn ends.

use serde_json::{json, Value};
use std::path::{Path, PathBuf};

fn file(dir: &Path) -> PathBuf {
    dir.join("chats.json")
}

pub fn load(dir: &Path) -> Vec<Value> {
    std::fs::read_to_string(file(dir))
        .ok()
        .and_then(|t| serde_json::from_str::<Vec<Value>>(&t).ok())
        .unwrap_or_default()
}

pub fn save(dir: &Path, id: &str, messages: &[Value]) {
    if messages.is_empty() {
        return;
    }
    let mut all = load(dir);
    all.retain(|c| c.get("id").and_then(|v| v.as_str()) != Some(id));
    let title = messages
        .iter()
        .find(|m| m.get("role").and_then(|r| r.as_str()) == Some("user"))
        .and_then(|m| m.get("content").and_then(|c| c.as_str()))
        .map(|s| s.chars().take(70).collect::<String>())
        .unwrap_or_else(|| "untitled".to_string());
    let updated = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    all.insert(
        0,
        json!({ "id": id, "title": title, "updated": updated, "messages": messages }),
    );
    all.truncate(30);
    let _ = std::fs::create_dir_all(dir);
    if let Ok(text) = serde_json::to_string_pretty(&all) {
        let _ = std::fs::write(file(dir), text);
    }
}
