// The ad slot, out of process on purpose.
//
// The main app has no GTK and no WebKit. When both are present it starts this
// helper with the slot's rectangle on screen and writes a new rectangle on every
// move or resize. When the app goes away, its stdin closes and this process exits.
// A crash here costs one ad: the app draws the house line instead and nothing else
// changes.

use gtk::prelude::*;
use wry::WebViewBuilderExtUnix;
use std::io::{BufRead, BufReader};
use std::sync::mpsc::{channel, Sender};
use std::time::Duration;

const KOAH_HTML: &str = r#"<!doctype html>
<html><head><meta charset="utf-8">
<style>html,body{margin:0;background:#0b0b0b;overflow:hidden}body{font:13px sans-serif;color:#a1a19f}#slot{min-height:1px}</style>
</head><body>
<div id="slot"></div>
<script src="https://app.koah.ai/js?token=a827f0b7-5431-4cba-b045-27d751dd6a60"></script>
<script>
(function () {
  try {
    if (typeof koah !== 'function') return;
    koah({
      target: document.getElementById('slot'),
      slot: 'freein-desktop',
      context: { external_conversation_id: '' },
      onFill: function () {},
      onNoFill: function () {}
    });
  } catch (e) {}
})();
</script>
</body></html>"#;

fn main() {
    let mut x: i32 = 0;
    let mut y: i32 = 0;
    let mut w: i32 = 360;
    let mut h: i32 = 100;
    let mut pid: i32 = 0;
    let mut html = KOAH_HTML.to_string();
    let mut no_webview = false;
    let mut args = std::env::args().skip(1);
    while let Some(a) = args.next() {
        match a.as_str() {
            "--pid" => pid = args.next().and_then(|v| v.parse().ok()).unwrap_or(0),
            "--x" => x = args.next().and_then(|v| v.parse().ok()).unwrap_or(x),
            "--y" => y = args.next().and_then(|v| v.parse().ok()).unwrap_or(y),
            "--w" => w = args.next().and_then(|v| v.parse().ok()).unwrap_or(w),
            "--h" => h = args.next().and_then(|v| v.parse().ok()).unwrap_or(h),
            // Testing switch: draw the window and take geometry, but skip the webview, so
            // the window, the stdin loop and the parent watch can be checked on a machine
            // where WebKit cannot start.
            "--no-webview" => no_webview = true,
            "--file" => {
                if let Some(p) = args.next() {
                    if let Ok(t) = std::fs::read_to_string(p) {
                        html = t;
                    }
                }
            }
            _ => {}
        }
    }

    if gtk::init().is_err() {
        // No display, no GTK, no slot. The app keeps running.
        std::process::exit(3);
    }

    let win = gtk::Window::new(gtk::WindowType::Toplevel);
    win.set_decorated(false);
    win.set_resizable(false);
    win.set_skip_taskbar_hint(true);
    win.set_skip_pager_hint(true);
    win.set_keep_above(true);
    win.set_accept_focus(false);
    win.set_type_hint(gdk_type_hint());
    win.move_(x, y);
    win.set_default_size(w.max(1), h.max(1));

    let fixed = gtk::Fixed::new();
    win.add(&fixed);
    if !no_webview
        && wry::WebViewBuilder::new()
            .with_html(html)
            .build_gtk(&fixed)
            .is_err()
    {
        std::process::exit(4);
    }
    if no_webview {
        let label = gtk::Label::new(Some("ad slot (no webview)"));
        fixed.add(&label);
    }
    win.show_all();

    let (tx, rx): (Sender<Option<(i32, i32, i32, i32)>>, _) = channel();

    // Geometry arrives on stdin, one "x y w h" line at a time. End of input means the
    // app that started this helper is gone.
    std::thread::spawn(move || {
        let stdin = std::io::stdin();
        for line in BufReader::new(stdin).lines() {
            let Ok(line) = line else { break };
            let p: Vec<i32> = line
                .split_whitespace()
                .filter_map(|t| t.parse::<i32>().ok())
                .collect();
            if p.len() == 4 && tx.send(Some((p[0], p[1], p[2], p[3]))).is_err() {
                return;
            }
        }
        let _ = tx.send(None);
    });

    // Belt and braces: if stdin is somehow held open by a dead process, the pid is gone.
    if pid > 0 {
        std::thread::spawn(move || loop {
            std::thread::sleep(Duration::from_secs(2));
            if !std::path::Path::new(&format!("/proc/{pid}")).exists() {
                std::process::exit(0);
            }
        });
    }

    let win2 = win.clone();
    glib::timeout_add_local(Duration::from_millis(120), move || {
        loop {
            match rx.try_recv() {
                Ok(Some((x, y, w, h))) => {
                    win2.move_(x, y);
                    win2.resize(w.max(1), h.max(1));
                }
                Ok(None) => {
                    gtk::main_quit();
                    return glib::ControlFlow::Break;
                }
                Err(_) => break,
            }
        }
        glib::ControlFlow::Continue
    });

    gtk::main();
}

fn gdk_type_hint() -> gtk::gdk::WindowTypeHint {
    gtk::gdk::WindowTypeHint::Utility
}
