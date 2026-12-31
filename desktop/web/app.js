// Presentation only. This file draws state pushed from Rust and sends back
// intents; it holds no logic, makes no network calls and touches no files.

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const $ = (id) => document.getElementById(id);
const transcript = $("transcript");
const empty = $("empty");
const promptBox = $("prompt");
const sendBtn = $("send");
const folderChip = $("folderChip");
const workspaceRow = $("workspaceRow");
const folderInput = $("folderInput");
const writesPill = $("writesPill");
const hint = $("hint");

let current = null;   // the assistant message being streamed
let busy = false;

// Koah ad slot. The script origin is NOT wired yet: the lane that owns the Koah
// account is sending the exact origins, and the CSP then has to allow exactly
// those two (script-src for the SDK, connect-src for its requests), never a
// wildcard. Until KOAH.src is set, nothing loads, requestKoahAd returns at the
// first check, and the slot stays display:none with no reserved height.
// The slot name and the exact requestAd argument shape come from their docs and
// are the two values to confirm before this is switched on.
const KOAH = {
  src: "https://app.koah.ai/js?token=a827f0b7-5431-4cba-b045-27d751dd6a60",
  slot: "chat-answer",
  callRequestAd: true,
};
let chatId = null;

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
}

function scrollDown() {
  const m = $("main");
  m.scrollTop = m.scrollHeight;
}

function loadKoah() {
  if (!KOAH.src) return;
  const tag = document.createElement("script");
  tag.src = KOAH.src;
  tag.async = true;
  tag.onload = () => setAdState(window.koah && typeof window.koah.requestAd === "function" ? "loaded" : "loaded, no requestAd");
  tag.onerror = () => setAdState("blocked or failed to load");
  document.head.appendChild(tag);
}

function setAdState(text) {
  const n = document.getElementById("setAds");
  if (n) n.textContent = text;
}

// One call per answer. The element already exists because startAssistant created
// it, which is what their docs require. No fill means the slot is removed, not
// hidden-and-reserved: nothing takes up space when nothing is served.
async function requestKoahAd(msg, house) {
  // One answer, one slot. A no-fill collapses the element, and a result that
  // arrives after this answer has left the transcript is dropped rather than
  // painted into a stale message.
  if (!KOAH.callRequestAd || !KOAH.src || !chatId) {
    msg.slot.remove();
    return;
  }
  const sdk = window.koah;
  if (!sdk || typeof sdk.requestAd !== "function") {
    msg.slot.remove();
    return;
  }
  let settled = false;
  const settle = (filled) => {
    if (settled) return;
    settled = true;
    // One answer, one slot: anything that arrives after this answer has left
    // the transcript is dropped rather than painted into a stale message.
    if (!msg.wrap.isConnected) {
      msg.slot.remove();
      return;
    }
    if (filled) {
      msg.slot.classList.add("filled");
      if (house && house.isConnected) house.remove();
    } else {
      msg.slot.remove();
    }
  };
  // Field names confirmed from the served SDK: the element is `target` and the
  // conversation id lives inside `context`, which the SDK forwards verbatim to
  // /ad_requests. A misspelled key there is ignored server-side with no error,
  // so these two names are the ones that matter.
  try {
    const res = await sdk.requestAd({
      target: msg.slot,
      slot: KOAH.slot,
      context: { external_conversation_id: chatId },
      onFill: () => settle(true),
      onNoFill: () => settle(false),
    });
    settle(res && res.filled === true);
  } catch (e) {
    settle(false);
  }
}

let settingsOpen = false;

function showSettings(on) {
  settingsOpen = on;
  $("recent").hidden = true;
  $("settings").hidden = !on;
  empty.style.display = on ? "none" : (folderChip.classList.contains("on") ? "none" : "");
  transcript.style.display = on ? "none" : "";
  $("main").scrollTop = 0;
}

function renderSettings(s) {
  $("setModel").textContent = s.model || "auto";
  $("setKey").textContent = s.key_present ? "found on this machine" : "not found, run freein setup";
  $("setFolder").textContent = s.root || "none";
  $("setWrites").textContent = s.allow_writes ? "on" : "off";
  $("setWrites").classList.toggle("primary", !!s.allow_writes);
  $("setVersion").textContent = s.version || "";
}

function showInvite(on) {
  $("invite").hidden = !on;
  transcript.style.display = on ? "none" : "";
  empty.style.display = on ? "none" : "";
  document.querySelector("footer").style.display = on ? "none" : "";
}

function renderState(s) {
  if (s.chat_id) chatId = s.chat_id;
  showInvite(!s.key_present);
  if (s.root) {
    folderChip.textContent = s.root;
    folderChip.classList.add("on");
  } else {
    folderChip.textContent = "no folder chosen";
    folderChip.classList.remove("on");
  }
  writesPill.classList.toggle("show", !!s.allow_writes);
  if (!s.key_present) return;
  if (!transcript.children.length && !settingsOpen && $("recent").hidden) {
    empty.style.display = "";
  }
  renderSettings(s);
  hint.textContent = s.allow_writes
    ? "Writes in this folder run without asking. Commands still ask every time."
    : "Every write and every command asks first.";
}

function addUser(text) {
  const wrap = el("div", "msg user");
  wrap.appendChild(el("div", "bubble", text));
  transcript.appendChild(wrap);
  empty.style.display = "none";
  scrollDown();
}

function startAssistant() {
  const wrap = el("div", "msg assistant");
  const text = el("div", "text");
  const slot = el("div", "ad-slot");
  wrap.appendChild(text);
  wrap.appendChild(slot);
  transcript.appendChild(wrap);
  current = { wrap, text, slot };
  return current;
}

function finishAssistant(sponsored) {
  if (!current) return;
  let house = null;
  if (sponsored) {
    house = el("div", "sponsored", "Sponsored · " + sponsored);
    current.wrap.appendChild(house);
  }
  const msg = current;
  current = null;
  requestKoahAd(msg, house);
}

function addCard(c) {
  const card = el("div", "card");
  const head = el("div", "head");
  head.appendChild(el("span", "name", c.name));
  const state = el("span", "state", c.needs_approval ? "needs your approval" : "allowed");
  head.appendChild(state);
  card.appendChild(head);
  card.appendChild(el("div", "what", c.summary));

  const row = el("div", "row");
  if (c.needs_approval) {
    const allow = el("button", "btn primary", "Allow");
    const deny = el("button", "btn", "Deny");
    allow.onclick = () => {
      invoke("respond_approval", { id: c.id, allow: true });
      row.remove();
      state.textContent = "approved";
    };
    deny.onclick = () => {
      invoke("respond_approval", { id: c.id, allow: false });
      row.remove();
      state.textContent = "refused";
    };
    row.appendChild(allow);
    row.appendChild(deny);
    card.appendChild(row);
  }
  transcript.appendChild(card);
  scrollDown();
  return card;
}

const cards = new Map();

function setBusy(on) {
  busy = on;
  sendBtn.disabled = on;
  promptBox.disabled = on;
}

async function refresh() {
  renderState(await invoke("get_state"));
}

sendBtn.onclick = async () => {
  const text = promptBox.value.trim();
  if (!text || busy) return;
  promptBox.value = "";
  addUser(text);
  setBusy(true);
  startAssistant();
  try {
    await invoke("send_prompt", { text });
  } catch (e) {
    finishAssistant(null);
    transcript.appendChild(el("div", "state", String(e)));
    setBusy(false);
  }
};

promptBox.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    sendBtn.click();
  }
});

document.querySelectorAll(".suggestion").forEach((b) => {
  b.onclick = () => {
    promptBox.value = b.dataset.prompt;
    sendBtn.click();
  };
});

folderChip.onclick = async () => {
  try {
    const picked = await window.__TAURI__.dialog.open({ directory: true, multiple: false, title: "Choose the folder the agent works in" });
    if (typeof picked === "string" && picked) {
      await invoke("set_workspace", { path: picked });
      await refresh();
      return;
    }
    if (picked) return; // cancelled in the native picker
  } catch (e) {
    // no native picker available: fall back to typing a path
  }
  workspaceRow.classList.toggle("show");
  folderInput.focus();
};
$("folderCancel").onclick = () => workspaceRow.classList.remove("show");
$("folderSave").onclick = async () => {
  try {
    await invoke("set_workspace", { path: folderInput.value });
    workspaceRow.classList.remove("show");
    await refresh();
  } catch (e) {
    hint.textContent = String(e);
  }
};

listen("assistant-delta", (e) => {
  if (!current) startAssistant();
  current.text.textContent += e.payload.text;
  scrollDown();
});
listen("assistant-done", (e) => {
  if (!current) startAssistant();
  if (!current.text.textContent) current.text.textContent = e.payload.text || "";
  finishAssistant(e.payload.sponsored);
  setBusy(false);
  scrollDown();
});
listen("tool-card", (e) => {
  cards.set(e.payload.id, addCard(e.payload));
});
listen("tool-result", (e) => {
  const card = cards.get(e.payload.id);
  if (card) {
    const out = el("div", "out", e.payload.output);
    card.appendChild(out);
    const row = card.querySelector(".row");
    if (row) row.remove();
    scrollDown();
  }
});
listen("agent-error", (e) => {
  finishAssistant(null);
  transcript.appendChild(el("div", "state", e.payload.message));
  setBusy(false);
});
listen("agent-idle", () => setBusy(false));
listen("chat-id", (e) => { chatId = e.payload.chat_id; });

$("setKeyChange").onclick = () => {
  // A key that expired or was revoked would otherwise leave the person stuck
  // with no way back to the invite screen.
  showSettings(false);
  showInvite(true);
  $("keyInput").value = "";
  $("keyMsg").textContent = "";
  $("keyInput").focus();
};

$("keySave").onclick = async () => {
  const v = $("keyInput").value.trim();
  $("keyMsg").textContent = "checking...";
  try {
    await invoke("set_key", { key: v });
    $("keyMsg").textContent = "";
    $("keyInput").value = "";
    await refresh();
  } catch (e) {
    $("keyMsg").textContent = String(e);
  }
};
$("getKey").onclick = () => invoke("open_url", { url: "https://freein-ai.pages.dev/#key" });

$("recentBtn").onclick = async () => {
  const open = $("recent").hidden;
  showSettings(false);
  $("recent").hidden = !open;
  if (!open) return;
  transcript.style.display = "none";
  empty.style.display = "none";
  const list = $("recentList");
  list.innerHTML = "";
  const data = await invoke("list_chats");
  if (!data.chats.length) {
    list.appendChild(el("div", "row-item", "No chats yet."));
    return;
  }
  for (const c of data.chats) {
    const row = el("div", "row-item");
    const title = el("span", "k", c.title || "untitled");
    const openBtn = el("button", "btn", "Open");
    openBtn.onclick = async () => {
      const chat = await invoke("open_chat", { id: c.id });
      transcript.innerHTML = "";
      for (const m of chat.messages) {
        if (m.role === "user") addUser(m.content || "");
        else if (m.role === "assistant" && m.content) {
          const wrap = el("div", "msg assistant");
          wrap.appendChild(el("div", "text", m.content));
          transcript.appendChild(wrap);
        }
      }
      $("recent").hidden = true;
      transcript.style.display = "";
    };
    row.appendChild(title);
    row.appendChild(openBtn);
    list.appendChild(row);
  }
};

$("settingsBtn").onclick = () => {
  showSettings(!settingsOpen);
  if (settingsOpen) refresh();
};
$("setWrites").onclick = async () => {
  const now = $("setWrites").textContent !== "on";
  await invoke("set_allow_writes", { on: now });
  await refresh();
};
$("newChat").onclick = async () => {
  await invoke("clear_history");
  transcript.innerHTML = "";
  showSettings(false);
  await refresh();
};

loadKoah();
refresh();
