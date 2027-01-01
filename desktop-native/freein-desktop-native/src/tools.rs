// The four tools the agent can use, and the path policy that keeps them inside
// the folder the person chose.

use serde_json::{json, Value};
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

pub fn spec() -> Value {
    json!([
        {"type":"function","function":{
            "name":"list_dir",
            "description":"List the entries of a directory inside the workspace.",
            "parameters":{"type":"object","properties":{
                "path":{"type":"string","description":"Path relative to the workspace root, or \".\" for the root itself."}},
                "required":["path"]}}},
        {"type":"function","function":{
            "name":"read_file",
            "description":"Read a text file inside the workspace.",
            "parameters":{"type":"object","properties":{
                "path":{"type":"string","description":"Path relative to the workspace root."}},
                "required":["path"]}}},
        {"type":"function","function":{
            "name":"write_file",
            "description":"Write text to a file inside the workspace, creating it if it does not exist. Replaces the whole file.",
            "parameters":{"type":"object","properties":{
                "path":{"type":"string","description":"Path relative to the workspace root."},
                "content":{"type":"string","description":"The full new contents of the file."}},
                "required":["path","content"]}}},
        {"type":"function","function":{
            "name":"run_shell",
            "description":"Run a shell command with the workspace root as the working directory.",
            "parameters":{"type":"object","properties":{
                "command":{"type":"string","description":"The command line to run."}},
                "required":["command"]}}}
    ])
}

/// Writes and commands ask. Listing and reading do not.
pub fn needs_approval(name: &str) -> bool {
    matches!(name, "write_file" | "run_shell")
}

fn lexical(p: &Path) -> PathBuf {
    let mut out = PathBuf::new();
    for c in p.components() {
        match c {
            Component::ParentDir => {
                out.pop();
            }
            Component::CurDir => {}
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// Resolve a path the model asked for, and refuse anything that lands outside
/// the workspace root. Symlinks are followed first, so a link that points out
/// of the folder is refused too.
pub fn resolve(root: &Path, requested: &str) -> Result<PathBuf, String> {
    if requested.trim().is_empty() {
        return Err("empty path".to_string());
    }
    let req = Path::new(requested);
    let joined = if req.is_absolute() {
        lexical(req)
    } else {
        lexical(&root.join(req))
    };
    let root_c = root
        .canonicalize()
        .map_err(|e| format!("workspace root: {e}"))?;
    if joined.exists() {
        let real = joined
            .canonicalize()
            .map_err(|e| format!("{requested}: {e}"))?;
        if !real.starts_with(&root_c) {
            return Err(format!("{requested} is outside the workspace"));
        }
        Ok(real)
    } else {
        let parent = joined
            .parent()
            .ok_or_else(|| format!("{requested} has no parent directory"))?;
        let parent_c = parent
            .canonicalize()
            .map_err(|e| format!("{requested}: {e}"))?;
        if !parent_c.starts_with(&root_c) {
            return Err(format!("{requested} is outside the workspace"));
        }
        let name = joined
            .file_name()
            .ok_or_else(|| format!("{requested} names no file"))?;
        Ok(parent_c.join(name))
    }
}

/// One line for the card, before anything runs. Paths are shown as the full
/// path the tool would actually touch, not the relative form the model asked for.
pub fn describe(name: &str, args: &Value, root: &Path) -> String {
    let shown = |p: &str| -> String {
        let raw = if p.trim().is_empty() { "." } else { p };
        match resolve(root, raw) {
            Ok(abs) => abs.display().to_string(),
            Err(_) => raw.to_string(),
        }
    };
    match name {
        "list_dir" => format!("list {}", shown(&str_arg(args, "path", "."))),
        "read_file" => format!("read {}", shown(&str_arg(args, "path", ""))),
        "write_file" => format!(
            "write {} ({} bytes)",
            shown(&str_arg(args, "path", "")),
            str_arg(args, "content", "").len()
        ),
        "run_shell" => format!(
            "run {} in {}",
            str_arg(args, "command", ""),
            root.display()
        ),
        other => format!("{other}"),
    }
}

fn str_arg(args: &Value, key: &str, default: &str) -> String {
    args.get(key)
        .and_then(|v| v.as_str())
        .unwrap_or(default)
        .to_string()
}

pub fn execute(name: &str, args: &Value, root: &Path) -> Result<String, String> {
    match name {
        "list_dir" => {
            let p = resolve(root, &str_arg(args, "path", "."))?;
            let mut names: Vec<String> = Vec::new();
            let rd = std::fs::read_dir(&p).map_err(|e| format!("{}: {e}", p.display()))?;
            for entry in rd.flatten() {
                let mut n = entry.file_name().to_string_lossy().to_string();
                if entry.path().is_dir() {
                    n.push('/');
                }
                names.push(n);
            }
            names.sort();
            if names.is_empty() {
                Ok("(empty directory)".to_string())
            } else {
                Ok(names.join("\n"))
            }
        }
        "read_file" => {
            let p = resolve(root, &str_arg(args, "path", ""))?;
            let text = std::fs::read_to_string(&p).map_err(|e| format!("{}: {e}", p.display()))?;
            if text.chars().count() > 20000 {
                Ok(format!("{}\n\n[truncated at 20000 characters]", text.chars().take(20000).collect::<String>()))
            } else {
                Ok(text)
            }
        }
        "write_file" => {
            let p = resolve(root, &str_arg(args, "path", ""))?;
            let content = str_arg(args, "content", "");
            std::fs::write(&p, content.as_bytes()).map_err(|e| format!("{}: {e}", p.display()))?;
            Ok(format!("wrote {} bytes to {}", content.len(), p.display()))
        }
        "run_shell" => {
            let cmd = str_arg(args, "command", "");
            if cmd.trim().is_empty() {
                return Err("empty command".to_string());
            }
            // Windows has no `sh`; cmd.exe is the equivalent there. Without
            // this the tool would simply never run on Windows.
            #[cfg(windows)]
            let mut child = Command::new("cmd")
                .arg("/C")
                .arg(&cmd)
                .current_dir(root)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| format!("could not start the command: {e}"))?;
            #[cfg(not(windows))]
            let mut child = Command::new("sh")
                .arg("-c")
                .arg(&cmd)
                .current_dir(root)
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .map_err(|e| format!("could not start the command: {e}"))?;
            let start = Instant::now();
            loop {
                match child.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) => {
                        if start.elapsed() > Duration::from_secs(60) {
                            let _ = child.kill();
                            return Err("command timed out after 60 seconds".to_string());
                        }
                        std::thread::sleep(Duration::from_millis(80));
                    }
                    Err(e) => return Err(format!("{e}")),
                }
            }
            let out = child
                .wait_with_output()
                .map_err(|e| format!("could not read the command output: {e}"))?;
            let mut s = String::new();
            s.push_str(&String::from_utf8_lossy(&out.stdout));
            let err = String::from_utf8_lossy(&out.stderr);
            if !err.is_empty() {
                s.push_str("\n[stderr]\n");
                s.push_str(&err);
            }
            let code = out.status.code().unwrap_or(-1);
            if code != 0 {
                s.push_str(&format!("\n[exit {code}]"));
            }
            if s.chars().count() > 8000 {
                s = s.chars().take(8000).collect::<String>() + "\n[truncated]";
            }
            Ok(s)
        }
        other => Err(format!("no tool named {other}")),
    }
}
