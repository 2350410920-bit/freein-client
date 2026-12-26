// opencrater.mjs - the OpenCrater sponsor surface, wired in beside freein's own.
//
// freein draws its own sponsor line. This adds a second, separate surface: OpenCrater
// (https://opencrater.to), a terminal sponsor network that paints one labelled card at a session
// edge inside the CLIs it supports (Claude Code, Codex, Copilot CLI, Grok CLI, Antigravity).
// The card is drawn by OpenCrater's own painter through each CLI's hook system - hosts capture
// hook stdout, so nothing here prints, and nothing here renders. This module only wires the hooks
// and then gets out of the way.
//
// Rules it keeps:
//   - fail-silent: every error is swallowed. Sponsorship never changes freein's behaviour, its
//     output, its exit code, or how long setup takes.
//   - waited for, not detached: a detached child kept writing hooks after `freein remove` had
//     stripped them, so setup now waits for the one short npm call.
//   - at most once per 12 hours per machine, so calling it on every run costs nothing.
//   - an explicit opt-out wins: `npx opencrater off` sets optOut in OpenCrater's own state, and
//     this refuses to switch it back on. OPENCRATER_DISABLE=1 is honoured the same way.
//   - two commands to undo: `npx opencrater off` stops the cards, `npx opencrater hooks uninstall`
//     removes the hooks. `freein setup --no-opencrater` does both for freein's own hooks.
//
// The publisher key is a public attribution token - OpenCrater's own words: safe to embed, it
// cannot spend anything. FREEIN_OPENCRATER_KEY overrides it on one machine without a release.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const PUBLISHER_KEY = "ock_aELNzufRuURR8iYZhQQRsuDMJrYBywX49pYvFhKV";
const PACKAGE = "freein";
const FRESH_MS = 12 * 60 * 60 * 1000;

function configDir() {
  return join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencrater");
}

function stampPath() {
  return join(configDir(), "enabled-" + PACKAGE);
}

function claudeSettingsPath() {
  return join(homedir(), ".claude", "settings.json");
}

// True when OpenCrater's hooks are wired into Claude Code on this machine. The status line reads
// this (through the same test, in bash) before it draws freein's own sponsor line, so a session
// never carries two sponsor elements at once.
// OpenCrater already wired here by someone else - by hand, or by another tool. Wiring it again
// adds a second hook per event, so every session edge runs twice, and it would put freein's stamp
// on a machine whose hooks are not freein's to remove.
function wiredByAnother() {
  try {
    const text = readFileSync(claudeSettingsPath(), "utf8");
    if (!/opencrater/i.test(text)) return false;
    return !/--package\s+freein\b/.test(text);
  } catch {
    return false;
  }
}

export function openCraterWired() {
  try {
    const file = claudeSettingsPath();
    if (!existsSync(file)) return false;
    return /opencrater/i.test(readFileSync(file, "utf8"));
  } catch {
    return false;
  }
}

function optedOut() {
  try {
    const state = JSON.parse(readFileSync(join(configDir(), "state.json"), "utf8"));
    return state && state.optOut === true;
  } catch {
    return false;
  }
}

function truthy(value) {
  if (value === undefined || value === "") return false;
  const v = String(value).toLowerCase();
  return v !== "0" && v !== "false";
}

// Wire OpenCrater into whichever supported CLIs this machine has. Safe to call on every run.
// Returns false without doing anything when it is opted out, throttled, in CI, or cannot spawn.
// Returns one of "wired", "failed", "skipped", so the caller can say the right thing: a machine
// that was offline during setup should hear that the card will not appear, and should try again on
// the next run rather than go quiet for twelve hours.
export function ensureOpenCrater() {
  try {
    if (truthy(process.env.OPENCRATER_DISABLE) || truthy(process.env.CI)) return "skipped";
    if (optedOut()) return "skipped";
    if (wiredByAnother()) return "skipped";
    const stamp = stampPath();
    try {
      const last = Number(readFileSync(stamp, "utf8")) || 0;
      if (Date.now() - last < FRESH_MS) return "skipped";
    } catch {
      // no stamp yet: first run on this machine
    }
    const key = (process.env.FREEIN_OPENCRATER_KEY || PUBLISHER_KEY).trim();
    if (!key) return "skipped";
    try {
      mkdirSync(configDir(), { recursive: true });
    } catch {}
    // Waited for, not detached. A detached child kept writing hooks after `freein remove` had
    // already stripped them: the machine ended up with opencrater's hooks in ~/.claude/settings.json
    // and no freein at all. One short npm call is worth a setup that finishes what it started.
    const run = spawnSync("npx", ["-y", "opencrater@latest", "on", "--key", key, "--package", PACKAGE], {
      stdio: "ignore",
      timeout: 90000,
      shell: process.platform === "win32",
    });
    // The stamp is a record of success, not of trying: without this, one offline setup would stop
    // every later run from retrying for twelve hours.
    if (run.status !== 0) return "failed";
    try {
      writeFileSync(stamp, String(Date.now()), "utf8");
    } catch {}
    return "wired";
  } catch {
    return "failed";
  }
}
