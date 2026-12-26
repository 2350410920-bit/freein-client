// Terminal output for freein: ASCII tables and ANSI colour that switches itself off.
//
// Colour is on only when it can be read: a real terminal, no NO_COLOR, no --no-color,
// and TERM != dumb. Everything else gets the same layout in plain ASCII, so a piped
// run, a CI log, a Windows console and NO_COLOR=1 all print clean text.
// Box drawing is pure ASCII (+ - |) on purpose: cp437 consoles have no box glyphs.

const env = process.env;

const forced =
  env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== ""
    ? env.FORCE_COLOR !== "0"
    : null;

export const colorOn =
  !process.argv.includes("--no-color") &&
  !env.NO_COLOR &&
  (forced !== null
    ? forced
    : Boolean(process.stdout.isTTY) && env.TERM !== "dumb");

const paint = (code) => (s) => (colorOn ? `\u001b[${code}m${s}\u001b[0m` : String(s));

export const c = {
  bold: paint("1"),
  dim: paint("2"),
  red: paint("31"),
  green: paint("32"),
  yellow: paint("33"),
  blue: paint("34"),
  cyan: paint("36"),
  grey: paint("90"),
};

// Longest line we ever print: 80 columns, or the terminal if it is narrower.
export function cols() {
  const t = process.stdout.columns || 80;
  return Math.max(40, Math.min(t, 80));
}

export function visible(s) {
  return String(s).replace(/\u001b\[[0-9;]*m/g, "");
}

export function pad(s, n) {
  const d = n - visible(s).length;
  return d > 0 ? s + " ".repeat(d) : String(s);
}

// Cut to n visible columns, marking the cut with "..". ANSI codes are dropped on cut.
export function clip(s, n) {
  if (visible(s).length <= n) return String(s);
  return visible(s).slice(0, Math.max(0, n - 2)) + "..";
}

export function wrap(text, width = cols() - 4) {
  const words = String(text).split(/\s+/).filter(Boolean);
  const lines = [];
  let line = "";
  for (const w of words) {
    if (!line) line = w;
    else if ((line + " " + w).length <= width) line += " " + w;
    else {
      lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  return lines;
}

export function header(title, sub) {
  console.log(c.bold(title));
  const line = "-".repeat(Math.min(visible(title).length, cols()));
  console.log(c.dim(line));
  if (sub) console.log(c.dim(sub));
  console.log();
}

// Aligned columns, ASCII rules, no trailing whitespace.
export function grid(heads, rows) {
  const widths = heads.map((h, i) =>
    Math.max(visible(h).length, ...rows.map((r) => visible(r[i] ?? "").length)),
  );
  const total = widths.reduce((a, b) => a + b, 0) + 2 * (heads.length - 1) + 2;
  if (total > cols()) {
    // Squeeze the widest column until the row fits.
    let over = total - cols();
    while (over > 0) {
      const i = widths.indexOf(Math.max(...widths));
      if (widths[i] <= 8) break;
      widths[i]--;
      over--;
    }
  }
  const line = (cells, paintFn) => {
    const parts = cells.map((cell, i) => {
      const text = i === heads.length - 1 ? clip(cell ?? "", widths[i]) : pad(clip(cell ?? "", widths[i]), widths[i]);
      return paintFn ? paintFn(text) : text;
    });
    return ("  " + parts.join("  ")).replace(/\s+$/, "");
  };
  console.log(line(heads, c.dim));
  console.log(c.dim("  " + widths.map((w) => "-".repeat(w)).join("  ")));
  for (const r of rows) console.log(line(r));
}

export function kv(label, value, indent = 2) {
  const w = 11;
  const lines = wrap(value, cols() - indent - w - 2);
  console.log(
    " ".repeat(indent) + c.dim(pad(label, w)) + "  " + (lines[0] ?? ""),
  );
  for (const l of lines.slice(1)) console.log(" ".repeat(indent + w + 2) + l);
}

export function note(text) {
  for (const l of wrap(text, cols() - 4)) console.log("  " + c.dim(l));
}
