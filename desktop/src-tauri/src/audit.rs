// Every tool call that actually ran, and every one the person refused, appended
// to a file in the app's own data directory. When something goes wrong on
// someone's machine this is the difference between a bug report and a shrug.

use serde_json::Value;
use std::io::Write;
use std::path::Path;

pub fn log(dir: &Path, entry: Value) {
    let _ = std::fs::create_dir_all(dir);
    let path = dir.join("audit.jsonl");
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
    {
        let _ = writeln!(f, "{entry}");
    }
}
