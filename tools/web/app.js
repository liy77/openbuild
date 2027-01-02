// Everything from the server is put on the page with textContent: model text is never markup.
"use strict";

const $ = (id) => document.getElementById(id);
const el = (tag, text, className) => {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (className) node.className = className;
  return node;
};

let lang = localStorage.getItem("ob.lang") === "pt" ? "pt" : "en";
const tr = (en, pt) => (lang === "pt" ? pt : en);
let token = localStorage.getItem("ob.token") || "";
/** "" is the list, "new" a chat not started yet, otherwise a chat id. */
let view = "";
let chat = null;
let chats = [];
let seq = 0;
let stream = null;
const approvals = new Map();
/** Text of answers still being written, by chat. */
const live = new Map();

class Refused extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function request(path, body, signal) {
  const res = await fetch(path, {
    method: body === undefined ? "GET" : "POST",
    headers: token ? { authorization: `Bearer ${token}` } : {},
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal,
  });
  if (res.status === 401) {
    unpair();
    throw new Refused(401, "unauthorized");
  }
  if (!res.ok) throw new Refused(res.status, (await res.json().catch(() => ({}))).error || String(res.status));
  return res;
}
const json = async (path, body) => (await request(path, body)).json();

function notice(text) {
  $("notice").textContent = text || "";
  $("notice").hidden = !text;
}
const failed = (e) => {
  if (e.status !== 401) notice(`${tr("Failed", "Falhou")}: ${e.message}`);
};

const stateName = (s) => ({
  working: tr("working", "trabalhando"),
  approval: tr("needs approval", "pede aprovação"),
  done: tr("done", "pronto"),
  error: tr("error", "erro"),
  stopped: tr("stopped", "parado"),
})[s] || "";

function labels() {
  document.documentElement.lang = lang;
  $("language").textContent = lang === "pt" ? "EN" : "PT";
  $("back").setAttribute("aria-label", tr("Back", "Voltar"));
  $("pairHelp").textContent = tr("Type the pairing code shown in the terminal on your computer.", "Digite o código de pareamento que aparece no terminal do computador.");
  $("code").placeholder = tr("Code", "Código");
  $("pairButton").textContent = tr("Pair", "Parear");
  $("newChat").textContent = tr("New chat", "Nova conversa");
  $("text").placeholder = tr("Message", "Mensagem");
  $("text").setAttribute("aria-label", tr("Message", "Mensagem"));
  $("mode").options[0].textContent = tr("Ask before changes", "Perguntar antes");
  $("mode").options[1].textContent = tr("Plan only", "Só planejar");
  $("stop").textContent = tr("Stop", "Parar");
  $("send").textContent = tr("Send", "Enviar");
}

function render() {
  const paired = !!token;
  $("pair").hidden = paired;
  $("list").hidden = !paired || view !== "";
  $("chat").hidden = !paired || view === "";
  $("composer").hidden = !paired || view === "";
  $("back").hidden = !paired || view === "";
  $("title").textContent = !paired || view === "" ? "OpenBuild" : chat?.title || tr("New chat", "Nova conversa");
  const state = chat && view !== "" ? chat.state : "";
  $("state").textContent = stateName(state);
  const busy = state === "working" || state === "approval";
  $("stop").hidden = !busy;
  $("send").disabled = busy;
  renderApprovals();
}

function renderList() {
  $("chats").replaceChildren(...chats.map((c) => {
    const button = el("button");
    button.type = "button";
    button.append(el("span", c.title), el("span", stateName(c.state)));
    button.onclick = () => open(c.id);
    const item = el("li");
    item.append(button);
    return item;
  }));
  if (!chats.length) $("chats").append(el("li", tr("No conversations yet.", "Nenhuma conversa ainda.")));
}

const message = (m) => {
  const node = el("article", undefined, m.role === "user" ? "user" : "");
  node.append(el("b", m.who || m.role), el("pre", m.content));
  return node;
};

function renderMessages() {
  const nodes = (chat?.messages || []).map(message);
  const partial = live.get(view);
  if (partial?.text) nodes.push(message({ role: "assistant", who: partial.who, content: partial.text }));
  $("messages").replaceChildren(...nodes);
  window.scrollTo(0, document.body.scrollHeight);
}

let painting = 0;
/** Streaming repaints at most once a frame. */
function repaint() {
  painting ||= requestAnimationFrame(() => {
    painting = 0;
    if (view) renderMessages();
  });
}

function renderApprovals() {
  $("approvals").replaceChildren(...(token ? [...approvals.values()] : []).map((a) => {
    const box = el("section");
    const title = chats.find((c) => c.id === a.chat)?.title || a.chat;
    const row = el("div");
    const answer = (approve, text) => {
      const button = el("button", text, approve ? "yes" : "");
      button.type = "button";
      button.onclick = async () => {
        row.querySelectorAll("button").forEach((b) => (b.disabled = true));
        try {
          await json(`/v1/approvals/${encodeURIComponent(a.id)}`, { approve });
        } catch (e) {
          if (e.status !== 404) return failed(e);
        }
        approvals.delete(a.id);
        renderApprovals();
      };
      row.append(button);
    };
    answer(false, tr("Deny", "Negar"));
    answer(true, tr("Approve", "Aprovar"));
    if (a.chat !== view) {
      const go = el("button", tr("Open chat", "Abrir conversa"));
      go.type = "button";
      go.onclick = () => open(a.chat);
      row.append(go);
    }
    box.append(el("b", `${tr("Approval needed", "Aprovação pendente")} · ${title}`), el("pre", a.detail), row);
    return box;
  }));
}

async function loadList() {
  chats = (await json("/v1/chats")).chats.sort((a, b) => b.updated - a.updated);
  renderList();
}

async function loadChat() {
  const id = view;
  if (!id || id === "new") return;
  const found = await json(`/v1/chats/${encodeURIComponent(id)}`);
  if (view !== id) return;
  chat = found;
  render();
  renderMessages();
}

async function open(id) {
  view = id;
  chat = null;
  notice("");
  render();
  renderMessages();
  if (id === "") await loadList().catch(failed);
  else await loadChat().catch(failed);
}

function event(e) {
  seq = e.seq;
  if (e.type === "token" || e.type === "speaker") {
    const partial = live.get(e.chat) || { text: "", who: "" };
    if (e.type === "token") partial.text += e.text || "";
    else partial.who = e.who || "";
    live.set(e.chat, partial);
    if (e.chat === view) repaint();
    return;
  }
  if (e.type === "approval") approvals.set(e.approval, { id: e.approval, chat: e.chat, detail: e.detail });
  else if (e.type === "resolved") approvals.delete(e.approval);
  else if (e.type === "done" || e.type === "error" || e.type === "turn") {
    live.delete(e.chat);
    if (e.type !== "turn") for (const [id, a] of approvals) if (a.chat === e.chat) approvals.delete(id);
    if (e.type === "error" && e.chat === view) notice(e.message);
  } else return;
  later();
}

let refreshing = 0;
/** What changed is read again from the server, once for a burst of events. */
function later() {
  clearTimeout(refreshing);
  refreshing = setTimeout(refresh, 150);
}
async function refresh() {
  try {
    await loadList();
    await loadChat();
    const waiting = (await json("/v1/approvals")).approvals;
    approvals.clear();
    for (const a of waiting) approvals.set(a.id, a);
    render();
  } catch (e) {
    failed(e);
  }
}

/** Events are read with fetch, since EventSource cannot send the token. */
async function follow() {
  stream?.abort();
  const mine = (stream = new AbortController());
  while (token && !mine.signal.aborted) {
    try {
      const res = await request(`/v1/events?after=${seq}`, undefined, mine.signal);
      notice("");
      later();
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        const blocks = buffer.split("\n\n");
        buffer = blocks.pop();
        for (const block of blocks) {
          const data = block.split("\n").find((l) => l.startsWith("data: "));
          if (data) event(JSON.parse(data.slice(6)));
        }
      }
    } catch (e) {
      if (mine.signal.aborted || e.status === 401) return;
    }
    notice(tr("Connection lost, trying again…", "Conexão perdida, tentando de novo…"));
    await new Promise((r) => setTimeout(r, 2000));
  }
}

function unpair() {
  token = "";
  localStorage.removeItem("ob.token");
  stream?.abort();
  approvals.clear();
  live.clear();
  view = "";
  chat = null;
  seq = 0;
  render();
}

async function pair(code) {
  try {
    const res = await fetch("/pair", { method: "POST", body: JSON.stringify({ code }), redirect: "error" });
    if (!res.ok) return notice(tr("Wrong, used or expired code. Press Enter in the terminal for a new one.", "Código errado, usado ou vencido. Aperte Enter no terminal para gerar outro."));
    token = (await res.json()).token;
    localStorage.setItem("ob.token", token);
    notice("");
    render();
    follow();
  } catch (e) {
    failed(e);
  }
}

$("pairForm").onsubmit = (e) => {
  e.preventDefault();
  pair($("code").value);
  $("code").value = "";
};
$("back").onclick = () => open("");
$("newChat").onclick = () => open("new");
$("language").onclick = () => {
  lang = lang === "pt" ? "en" : "pt";
  localStorage.setItem("ob.lang", lang);
  labels();
  render();
  renderList();
};
$("composer").onsubmit = async (e) => {
  e.preventDefault();
  const text = $("text").value.trim();
  if (!text || $("send").disabled) return;
  $("send").disabled = true;
  try {
    const path = view === "new" ? "/v1/prompt" : `/v1/chats/${encodeURIComponent(view)}/prompt`;
    const sent = await json(path, { text, mode: $("mode").value });
    $("text").value = "";
    notice("");
    view = sent.chat;
    await refresh();
  } catch (err) {
    failed(err);
  }
  render();
};
$("stop").onclick = () => json(`/v1/chats/${encodeURIComponent(view)}/stop`, {}).catch(failed);

/** A link carries the code after "#", which is never sent in a request or logged. */
function fromLink() {
  const code = /^#pair=([0-9A-Za-z]+)$/.exec(location.hash)?.[1];
  if (location.hash) history.replaceState(null, "", location.pathname);
  return code;
}
window.onhashchange = () => {
  const code = fromLink();
  if (code) pair(code);
};

labels();
render();
const linked = fromLink();
if (linked) pair(linked);
else if (token) follow();
