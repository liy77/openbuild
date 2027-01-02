/** Projects, their conversations and the bots: ~/.openbuild/projects.json and bots.json. */
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { home, readJson, writeJson } from "./store.js";
import { addTokens, short, totalOf, type Tokens } from "./usage.js";

export const ICONS = 12;
export const COLORS = 8;

export type Message = { role: string; who: string; content: string; images: string; bot: string };
export type ThreadState = "" | "working" | "approval" | "done" | "error" | "stopped";
export type Thread = { id: string; title: string; bot: string; updated: number; messages: Message[]; state?: ThreadState;
  pinned?: boolean;
  /** The title was chosen by the user, and is not taken from the first prompt again. */
  named?: boolean;
  /** Everything this conversation has spent, kept apart from its messages so summaries keep it. */
  usage?: Tokens; byBot?: Record<string, Tokens> };
type Project = { id: string; path: string; name: string; icon: number; color: number; hidden?: boolean; threads: Thread[] };
export type Bot = {
  id: string; name: string; job: string; sprite: number; color: number; hat: number; provider: string; model: string;
  /** Reasoning effort; empty leaves the provider's default. */
  effort?: string;
  /** Empty follows the mode of the chat. */
  access?: string;
  /** Tool groups the bot may use; missing means all. */
  tools?: string[];
  /** Folder the bot works in; empty is the open project. */
  folder?: string;
};
export const EFFORTS = ["", "low", "medium", "high"];
export const ACCESS = ["", "plan", "ask", "edits", "auto"];
export const GROUPS = ["read", "write", "shell", "web", "ext"];

const projectsFile = () => path.join(home(), "projects.json");
const botsFile = () => path.join(home(), "bots.json");

const DEFAULT_BOTS: Bot[] = [
  { id: "rivet", name: "Rivet", job: "Build features. Make small, working changes and run the checks.", sprite: 0, color: 0, hat: 1, provider: "", model: "" },
  { id: "brasa", name: "Brasa", job: "Review code. Look for real bugs first and say how sure you are.", sprite: 1, color: 1, hat: 0, provider: "", model: "" },
  { id: "musgo", name: "Musgo", job: "Explain patiently. Read before answering and keep it short.", sprite: 2, color: 2, hat: 0, provider: "", model: "" },
];

const loadProjects = () => readJson<{ projects?: Project[] }>(projectsFile(), {}).projects ?? [];
const saveProjects = (projects: Project[]) => writeJson(projectsFile(), { projects });
export const loadBots = () => readJson<{ bots?: Bot[] }>(botsFile(), {}).bots ?? DEFAULT_BOTS.map((b) => ({ ...b }));
const saveBots = (bots: Bot[]) => writeJson(botsFile(), { bots });
export const botById = (id: string) => loadBots().find((b) => b.id === id);

/** Each bot keeps its own notes, away from the others'. */
const memoryFile = (id: string) => path.join(home(), "memory", `${id.replace(/[^\w-]/g, "")}.md`);
export function memoryOf(id: string) {
  try { return readFileSync(memoryFile(id), "utf8").slice(-8000); } catch { return ""; }
}
export function remember(id: string, note: string) {
  const text = note.replace(/\s+/g, " ").trim().slice(0, 500);
  if (!text) throw new Error("empty note");
  mkdirSync(path.dirname(memoryFile(id)), { recursive: true });
  appendFileSync(memoryFile(id), `- ${text}\n`, "utf8");
}
const notes = (id: string) => memoryOf(id).split("\n").filter((l) => l.startsWith("- ")).length;

/** Reads, and with `write` changes, the conversations of a project. */
export function editThreads<T>(workspace: string, use: (threads: Thread[]) => T, write = false) {
  const projects = loadProjects();
  const p = projects.find((x) => x.id === idOf(workspace));
  const out = use(p?.threads ?? []);
  if (p && write) saveProjects(projects);
  return out;
}

/** Pinned first; the rest keep the order of last use. */
const ordered = (threads: Thread[]) => [...threads].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned));

/** Adds one message to a saved conversation, or starts it over with that message. */
export function appendMessage(workspace: string, thread: string, message: { role: string; who: string; content: string; bot: string }, replace = false) {
  const projects = loadProjects();
  const t = projects.find((p) => p.id === idOf(workspace))?.threads.find((x) => x.id === thread);
  if (!t) return;
  t.messages = [...(replace ? [] : t.messages), { ...message, images: "" }];
  t.updated = Date.now();
  saveProjects(projects);
}

/** Takes the last user message saying `ask`, and what followed it, out of a conversation. */
export function rewindMessages(workspace: string, thread: string, ask: string) {
  const projects = loadProjects();
  const t = projects.find((p) => p.id === idOf(workspace))?.threads.find((x) => x.id === thread);
  const at = t?.messages.findLastIndex((m) => m.role === "user" && m.content === ask) ?? -1;
  if (!t || at < 0) return [];
  const removed = t.messages.splice(at);
  saveProjects(projects);
  return removed;
}

export function restoreMessages(workspace: string, thread: string, messages: Message[]) {
  const projects = loadProjects();
  const t = projects.find((p) => p.id === idOf(workspace))?.threads.find((x) => x.id === thread);
  if (!t) return;
  t.messages.push(...messages);
  saveProjects(projects);
}

const amount = (t: Tokens) =>`${t.estimated ? "~" : ""}${short(totalOf(t))}`;

/** A conversation's total, with each bot's share when more than one spoke. */
function spent(t: Thread) {
  if (!t.usage) return "";
  const shares = Object.entries(t.byBot || {});
  const names = loadBots();
  return amount(t.usage) + (shares.length > 1 ? ` (${shares.map(([id, u]) => `${names.find((b) => b.id === id)?.name ?? id} ${amount(u)}`).join(" · ")})` : "");
}

/** Counts one request into a conversation and returns what it has spent so far. */
export function addUsage(workspace: string, thread: string, bot: string, tokens: Tokens) {
  const projects = loadProjects();
  const t = projects.find((p) => p.id === idOf(workspace))?.threads.find((x) => x.id === thread);
  if (!t) return "";
  t.usage = addTokens(t.usage, tokens);
  if (bot) (t.byBot ??= {})[bot] = addTokens(t.byBot[bot], tokens);
  saveProjects(projects);
  return spent(t);
}

/** Where a conversation stands, written as the turn goes. */
export function setThreadState(workspace: string, thread: string, state: ThreadState) {
  const projects = loadProjects();
  const t = projects.find((p) => p.id === idOf(workspace))?.threads.find((x) => x.id === thread);
  if (!t) return;
  t.state = state;
  saveProjects(projects);
}

function normalize(p: string) {
  const full = path.resolve(p.replace(/^~(?=$|[\\/])/, homedir()));
  return process.platform === "win32" ? full.toLowerCase() : full;
}

const idOf = (p: string) => createHash("sha1").update(normalize(p)).digest("hex").slice(0, 10);

/** The project for a folder, created or brought back to the list. */
function ensureProject(projects: Project[], folder: string) {
  const id = idOf(folder);
  let found = projects.find((p) => p.id === id);
  if (!found) {
    const full = path.resolve(folder.replace(/^~(?=$|[\\/])/, homedir()));
    const seed = parseInt(id.slice(0, 6), 16);
    found = { id, path: full, name: path.basename(full) || full, icon: seed % ICONS, color: (seed >> 4) % COLORS, threads: [] };
    projects.push(found);
  }
  found.hidden = false;
  return found;
}

/** Cells never carry the separator or a line break. */
const cell = (v: unknown) => String(v).replace(/[¦\u0000-\u001f]+/g, " ");
const row = (...values: unknown[]) => values.map(cell).join("¦");
/** Message text keeps its line breaks as U+2424, which JSON leaves as it is. */
const body = (v: string) => v.replace(/\r/g, "").replace(/\n/g, "␤").replace(/\t/g, "    ").replace(/[\u0000-\u001f]/g, " ");
const rows = (t: Thread) => t.messages.map((m) => [m.role, m.who, m.bot, m.images.split("\n").join("|")].map(cell).join("¦") + "¦" + body(m.content)).join("\n");

export type HubReply = {
  projects: string;
  threads: string;
  /** Every saved conversation of the project, as "id¦title". */
  chats: string;
  bots: string;
  open?: string;
  edit?: string;
  thread?: string;
  messages?: string;
  note?: string;
};

export type HubRequest = {
  action: string;
  workspace: string;
  target?: string;
  value?: string;
  field?: string;
  bot?: string;
  messages?: Partial<Message>[];
  pt?: boolean;
  /** The conversation with a turn running in this process. */
  live?: string[];
};

export function hub(req: HubRequest): HubReply {
  const tr = (en: string, pt: string) => (req.pt ? pt : en);
  const projects = loadProjects();
  let bots = loadBots();
  const out: Partial<HubReply> = {};
  const target = req.target ?? "";
  const here = idOf(req.workspace);
  const current = () => projects.find((p) => p.id === here);
  const byId = () => projects.find((p) => p.id === target);
  let write = false;

  switch (req.action) {
    case "open":
      ensureProject(projects, req.workspace);
      write = true;
      break;
    case "add": {
      const folder = (req.value ?? "").trim().replace(/^"(.*)"$/, "$1");
      const full = path.resolve(req.workspace, folder.replace(/^~(?=$|[\\/])/, homedir()));
      let isDir = false;
      try { isDir = statSync(full).isDirectory(); } catch { /* missing */ }
      if (!folder || !isDir) {
        out.note = tr(`Not a folder: ${folder}`, `Não é uma pasta: ${folder}`);
        break;
      }
      out.open = ensureProject(projects, full).path;
      write = true;
      break;
    }
    case "remove": {
      const p = byId();
      if (p) {
        p.hidden = true;
        write = true;
        out.note = tr(`${p.name} removed from the list; its files were not touched`, `${p.name} saiu da lista; os arquivos não foram mexidos`);
      }
      break;
    }
    case "icon":
    case "color": {
      const p = byId();
      if (p) {
        if (req.action === "icon") p.icon = (p.icon + 1) % ICONS;
        else p.color = (p.color + 1) % COLORS;
        write = true;
      }
      break;
    }
    case "switch": {
      const p = byId();
      if (p) {
        try { if (statSync(p.path).isDirectory()) out.open = p.path; } catch { /* gone */ }
        if (!out.open) out.note = tr(`Folder not found: ${p.path}`, `Pasta não encontrada: ${p.path}`);
      }
      break;
    }
    case "save": {
      const p = current();
      const messages = (req.messages ?? []).map((m) => ({
        role: String(m.role ?? "user"), who: String(m.who ?? ""), content: String(m.content ?? ""),
        images: String(m.images ?? ""), bot: String(m.bot ?? ""),
      }));
      if (p && !p.hidden && target && messages.length) {
        const title = (messages.find((m) => m.role === "user")?.content ?? "").replace(/\s+/g, " ").trim().slice(0, 48);
        const old = p.threads.find((t) => t.id === target);
        const thread: Thread = { id: target, title: (old?.named ? old.title : title) || "…", pinned: old?.pinned, named: old?.named, bot: req.bot ?? "", updated: Date.now(), messages, state: old?.state, usage: old?.usage, byBot: old?.byBot };
        // Pinned conversations are never dropped to make room.
        p.threads = [thread, ...p.threads.filter((t) => t.id !== target)].filter((t, i) => i < 50 || t.pinned);
        write = true;
      }
      break;
    }
    case "thread": {
      const t = current()?.threads.find((x) => x.id === target);
      if (t) {
        out.thread = `${t.id}¦${cell(t.bot)}¦${cell(spent(t))}`;
        out.messages = rows(t);
        // Opening a finished conversation is what marks it as seen.
        if (t.state === "done") {
          t.state = "";
          write = true;
        }
      }
      break;
    }
    case "botthread": {
      // Each bot goes back to its own last conversation in this project.
      const t = current()?.threads.find((x) => x.bot === target);
      if (t) {
        out.thread = `${t.id}¦${cell(t.bot)}¦${cell(spent(t))}`;
        out.messages = rows(t);
      } else {
        out.thread = `new¦${cell(target)}¦`;
        out.messages = "";
      }
      break;
    }
    case "seen": {
      const t = current()?.threads.find((x) => x.id === target);
      if (t?.state === "done") {
        t.state = "";
        write = true;
      }
      break;
    }
    case "delthread": {
      const p = current();
      if (p) {
        p.threads = p.threads.filter((t) => t.id !== target);
        write = true;
      }
      break;
    }
    case "botnew": {
      if (bots.length >= 12) {
        out.note = tr("Twelve bots is the limit", "O limite é de doze bots");
        break;
      }
      let n = bots.length + 1;
      while (bots.some((b) => b.id === `bot${n}`)) n++;
      bots.push({ id: `bot${n}`, name: `Bot ${n}`, job: "", sprite: n % 8, color: n % COLORS, hat: 0, provider: "", model: "" });
      saveBots(bots);
      out.edit = `bot${n}`;
      break;
    }
    case "botset": {
      const b = bots.find((x) => x.id === target);
      const value = req.value ?? "";
      if (!b) break;
      if (req.field === "name" && value.trim()) b.name = value.trim().slice(0, 24);
      else if (req.field === "job") b.job = value.trim().slice(0, 1500);
      else if (req.field === "provider") { b.provider = value; b.model = ""; }
      else if (req.field === "model") b.model = value;
      else if (req.field === "effort" && EFFORTS.includes(value)) b.effort = value;
      else if (req.field === "access" && ACCESS.includes(value)) b.access = value;
      else if (req.field === "tool" && GROUPS.includes(value)) {
        const on = b.tools ?? GROUPS;
        b.tools = GROUPS.filter((g) => (g === value ? !on.includes(g) : on.includes(g)));
      }
      else if (req.field === "folder") {
        const full = value.trim() && path.resolve(req.workspace, value.trim().replace(/^"(.*)"$/, "$1").replace(/^~(?=$|[\\/])/, homedir()));
        let ok = !full;
        try { ok ||= statSync(full).isDirectory(); } catch { /* missing */ }
        if (ok) b.folder = full;
        else out.note = tr(`Not a folder: ${value}`, `Não é uma pasta: ${value}`);
      }
      else if (req.field === "sprite" || req.field === "color" || req.field === "hat") b[req.field] = Math.max(0, Number(value) || 0) % (req.field === "hat" ? 7 : 8);
      saveBots(bots);
      break;
    }
    case "botdup": {
      const b = bots.find((x) => x.id === target);
      if (!b) break;
      if (bots.length >= 12) {
        out.note = tr("Twelve bots is the limit", "O limite é de doze bots");
        break;
      }
      let n = bots.length + 1;
      while (bots.some((x) => x.id === `bot${n}`)) n++;
      bots.push({ ...b, id: `bot${n}`, name: `${b.name.slice(0, 22)} 2`, tools: b.tools && [...b.tools] });
      saveBots(bots);
      rmSync(memoryFile(`bot${n}`), { force: true });
      out.edit = `bot${n}`;
      break;
    }
    case "memclear":
      rmSync(memoryFile(target), { force: true });
      break;
    case "botdel":
      bots = bots.filter((b) => b.id !== target);
      saveBots(bots);
      rmSync(memoryFile(target), { force: true });
      break;
  }
  if (write) saveProjects(projects);

  const shown = projects.filter((p) => !p.hidden);
  return {
    ...out,
    projects: shown.map((p) => row(p.id, p.name, p.path, p.icon, p.color, p.id === here ? 1 : 0, p.threads.length)).join("\n"),
    // A turn left "working" by a process that is gone was stopped.
    threads: ordered(shown.find((p) => p.id === here)?.threads ?? []).slice(0, 8)
      .map((t) => row(t.id, t.bot, (t.state === "working" || t.state === "approval") && !req.live?.includes(t.id) ? "stopped" : t.state ?? "", t.usage ? amount(t.usage) : "", (t.pinned ? "★ " : "") + t.title)).join("\n"),
    chats: ordered(shown.find((p) => p.id === here)?.threads ?? []).map((t) => row(t.id, (t.pinned ? "★ " : "") + t.title)).join("\n"),
    bots: bots.map((b) => row(b.id, b.name, b.sprite, b.color, b.hat, b.provider, b.model, b.job,
      b.effort ?? "", b.access ?? "", (b.tools ?? GROUPS).join(","), b.folder ?? "", notes(b.id))).join("\n"),
  };
}
