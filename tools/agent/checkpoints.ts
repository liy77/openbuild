/**
 * Checkpoints of what each user turn changed, for /undo and /redo.
 * Snapshots are trees in a shadow git directory under ~/.openbuild/checkpoints: the project's own
 * repository (index, objects, refs) is never touched, and the project need not have one.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync, copyFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { home, readJson, writeJson } from "./store.js";
import { appendMessage, restoreMessages, rewindMessages, type Message } from "./hub.js";

type Part = { root: string; before: string; after: string };
type Entry = { at: number; ask: string; parts: Part[]; removed?: Message[] };
type Log = { done: Entry[]; undone: Entry[] };

const KEEP = 50;
/** Never snapshotted, even when the project does not ignore them. */
const EXCLUDE = ["node_modules/", ".venv/", "__pycache__/", "target/", ".openbuild/"];

const base = () => path.join(home(), "checkpoints");
const hash = (s: string) => createHash("sha1").update(s).digest("hex").slice(0, 16);
const keyOf = (p: string) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
const shadow = (root: string) => path.join(base(), hash(keyOf(root)));
const logFile = (project: string, thread: string) => path.join(base(), "logs", `${hash(keyOf(project))}-${thread.replace(/[^\w-]/g, "")}.json`);
const readLog = (file: string) => readJson<Log>(file, { done: [], undone: [] });
/** The turns recorded for one conversation. */
export const loadLog = (project: string, thread: string) => readLog(logFile(project, thread));

function git(root: string, args: string[], index?: string) {
  const env: Record<string, string | undefined> = { ...process.env };
  for (const name of Object.keys(env)) if (name.startsWith("GIT_")) delete env[name];
  if (index) env.GIT_INDEX_FILE = index;
  return new Promise<{ code: number; out: Buffer; err: string }>((resolve, reject) => {
    const child = spawn("git", [`--git-dir=${shadow(root)}`, `--work-tree=${root}`, ...args], { cwd: root, env, windowsHide: true, timeout: 60000, stdio: ["ignore", "pipe", "pipe"] });
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (c) => out.push(c));
    child.stderr.on("data", (c) => (err += c));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code: code ?? 1, out: Buffer.concat(out), err }));
  });
}

async function must(root: string, args: string[], index?: string) {
  const r = await git(root, args, index);
  if (r.code !== 0) throw new Error(r.err.trim().split("\n")[0] || `git ${args[0]} failed`);
  return r.out;
}

async function open(root: string) {
  const full = keyOf(root);
  if (full === keyOf(homedir()) || path.dirname(full) === full) throw new Error("the home folder or a whole drive is too large");
  const dir = shadow(root);
  if (existsSync(path.join(dir, "info", "attributes"))) return;
  mkdirSync(dir, { recursive: true });
  await must(root, ["init", "-q"]);
  for (const [name, value] of [["core.bare", "false"], ["core.autocrlf", "false"], ["core.safecrlf", "false"], ["core.longpaths", "true"], ["core.fsmonitor", "false"], ["gc.auto", "0"]]) {
    await must(root, ["config", name, value]);
  }
  mkdirSync(path.join(dir, "info"), { recursive: true });
  writeFileSync(path.join(dir, "info", "exclude"), EXCLUDE.join("\n") + "\n", "utf8");
  // Byte for byte: the project's own line-ending and filter attributes do not apply here.
  writeFileSync(path.join(dir, "info", "attributes"), "* -text -filter -ident -working-tree-encoding\n", "utf8");
}

/** One at a time per shadow directory: conversations answer side by side. */
const queues = new Map<string, Promise<unknown>>();
function locked<T>(root: string, work: () => Promise<T>) {
  const key = keyOf(root);
  const next = (queues.get(key) ?? Promise.resolve()).catch(() => {}).then(work);
  queues.set(key, next);
  return next;
}

async function snapshot(root: string) {
  // A file that cannot be read is left out instead of failing the whole snapshot.
  await git(root, ["add", "-A", "--ignore-errors"]);
  return (await must(root, ["write-tree"])).toString().trim();
}

const inTree = async (root: string, tree: string, file: string) => (await must(root, ["ls-tree", "--name-only", tree, "--", file])).length > 0;

/** A file the project ignores is tracked from the moment a tool is about to write it. */
async function track(part: Part, file: string) {
  const { root } = part;
  const rel = path.relative(root, path.resolve(root, file));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return;
  const name = rel.split(path.sep).join("/");
  if (!existsSync(path.join(root, rel)) || (await inTree(root, part.before, name))) return;
  if ((await git(root, ["check-ignore", "-q", "--no-index", "--", name])).code !== 0) return;
  // It goes into the "before" tree too, so that undoing restores it instead of deleting it.
  const index = path.join(shadow(root), "index.turn");
  copyFileSync(path.join(shadow(root), "index"), index);
  try {
    await must(root, ["read-tree", part.before], index);
    await must(root, ["add", "-f", "--", name], index);
    part.before = (await must(root, ["write-tree"], index)).toString().trim();
    await must(root, ["add", "-f", "--", name]);
  } finally {
    rmSync(index, { force: true });
  }
}

/** The checkpoint of one user turn. Nothing is read until a tool is about to change something. */
export function startTurn(project: string, thread: string, ask: string) {
  const parts = new Map<string, Promise<Part | null>>();
  const made = new Map<string, string[]>();
  const at = Date.now();
  return {
    /** Call before a tool that may change `root`; `file` is the one it names, if any. Never throws. */
    async before(root: string, file?: string, note?: (line: string) => void) {
      root = path.resolve(root);
      const key = keyOf(root);
      let part = parts.get(key);
      if (!part) {
        part = locked(root, async () => {
          await open(root);
          return { root, before: await snapshot(root), after: "" };
        }).catch((e) => {
          note?.(`✗ no checkpoint for this turn: ${(e as Error).message}`);
          return null;
        });
        parts.set(key, part);
      }
      const p = await part;
      if (!p || !file) return;
      const full = path.resolve(root, file);
      if (!existsSync(full)) made.set(key, [...(made.get(key) ?? []), full]);
      await locked(root, () => track(p, file)).catch(() => {});
    },
    /** Takes the "after" snapshots and records the turn. */
    async finish() {
      if (!thread) return;
      const taken: Part[] = [];
      for (const [key, pending] of parts) {
        const p = await pending;
        if (!p) continue;
        await locked(p.root, async () => {
          // A new file that happens to be ignored still has to be undone.
          for (const full of made.get(key) ?? []) {
            if (existsSync(full)) await git(p.root, ["add", "-f", "--", full]);
          }
          p.after = await snapshot(p.root);
        }).catch(() => {});
        if (p.after && p.after !== p.before) taken.push(p);
      }
      const file = logFile(project, thread);
      const log = readLog(file);
      log.done = [...log.done, { at, ask, parts: taken }].slice(-KEEP);
      log.undone = [];
      writeJson(file, log);
    },
  };
}
export type Checkpoint = ReturnType<typeof startTurn>;

type Change = { root: string; name: string; full: string; from: string; to: string; mode: string };

const blobOf = (full: string) => {
  try {
    if (!lstatSync(full).isFile()) return "other";
    const data = readFileSync(full);
    return createHash("sha1").update(`blob ${data.length}\0`).update(data).digest("hex");
  } catch {
    return "";
  }
};

/** The files that differ between two trees; an empty id means the file is not there. */
async function diff(root: string, from: string, to: string) {
  const fields = (await must(root, ["diff-tree", "-r", "-z", "--no-renames", from, to])).toString("utf8").split("\0");
  const out: Change[] = [];
  const id = (s: string) => (/^0+$/.test(s) ? "" : s);
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const [was, mode, a, b] = fields[i].slice(1).split(" ");
    // Links and nested repositories are left alone.
    if ([was, mode].some((m) => m === "120000" || m === "160000")) continue;
    out.push({ root, name: fields[i + 1], full: path.join(root, fields[i + 1]), from: id(a), to: id(b), mode });
  }
  return out;
}

/**
 * Brings the files through `steps`, in order. Each step expects what the one before left;
 * a file that is something else was changed since, and stops everything unless forced.
 */
async function apply(steps: [Part, string, string][], force: boolean) {
  const now = new Map<string, string>();
  const last = new Map<string, Change>();
  const conflicts = new Set<string>();
  for (const [part, from, to] of steps) {
    for (const c of await diff(part.root, from, to)) {
      const held = now.get(c.full) ?? blobOf(c.full);
      if (held !== c.from && held !== c.to) conflicts.add(c.name);
      now.set(c.full, c.to);
      last.set(c.full, c);
    }
  }
  if (conflicts.size && !force) return { conflicts: [...conflicts], changed: [] as string[] };
  const changed: string[] = [];
  for (const c of last.values()) {
    if (blobOf(c.full) === c.to) continue;
    if (!c.to) rmSync(c.full, { force: true });
    else {
      const data = await must(c.root, ["cat-file", "blob", c.to]);
      mkdirSync(path.dirname(c.full), { recursive: true });
      writeFileSync(c.full, data, { mode: c.mode === "100755" ? 0o755 : 0o644 });
    }
    changed.push(c.name);
  }
  return { conflicts: [] as string[], changed };
}

export type Reverted = { note: string; files: number; blocked?: boolean };

/**
 * `/undo [turns] [chat] [force]` and `/redo [turns] [force]`. Files go back to how they were
 * before the turns; "chat" also takes those turns out of the saved conversation.
 */
export async function revert(project: string, thread: string, action: "undo" | "redo", words: string, pt: boolean): Promise<Reverted> {
  const tr = (en: string, ptText: string) => (pt ? ptText : en);
  const args = words.toLowerCase().split(/\s+/).filter(Boolean);
  const force = args.includes("force");
  const chat = action === "undo" && args.includes("chat");
  const wanted = Math.max(Number(args.find((a) => /^\d+$/.test(a))) || 1, 1);
  const file = logFile(project, thread);
  const log = readLog(file);
  const from = action === "undo" ? log.done : log.undone;
  // Keeping the chat, turns that changed no files are passed over.
  let count = 0;
  let found = 0;
  while (count < from.length && found < wanted) {
    const entry = from[from.length - 1 - count++];
    if (chat || entry.parts.length || entry.removed) found++;
  }
  if (!found) return { note: action === "undo" ? tr("Nothing to undo in this conversation", "Nada para desfazer nesta conversa") : tr("Nothing to redo", "Nada para refazer"), files: 0 };
  const entries = from.slice(from.length - count).reverse();
  const steps: [Part, string, string][] = entries.flatMap((e) => e.parts.map((p): [Part, string, string] => (action === "undo" ? [p, p.after, p.before] : [p, p.before, p.after])));
  const roots = [...new Set(steps.map(([p]) => p.root))];
  // Held for every root at once, so that no snapshot runs halfway through.
  const run = roots.reduce<() => ReturnType<typeof apply>>((work, root) => () => locked(root, work), () => apply(steps, force));
  const { conflicts, changed } = await run();
  if (conflicts.length) {
    const list = conflicts.slice(0, 5).join(", ") + (conflicts.length > 5 ? ` +${conflicts.length - 5}` : "");
    return { note: tr(`Changed since then: ${list}. Nothing was touched; /${action} ${words} force overwrites`, `Mudaram depois disso: ${list}. Nada foi tocado; /${action} ${words} force sobrescreve`).replace(/  +/g, " "), files: 0, blocked: true };
  }
  from.splice(from.length - count, count);
  let rewound = false;
  for (const entry of entries) {
    if (chat) {
      entry.removed = rewindMessages(project, thread, entry.ask);
      rewound ||= entry.removed.length > 0;
    }
    if (action === "redo" && entry.removed) {
      restoreMessages(project, thread, entry.removed);
      delete entry.removed;
      rewound = true;
    }
  }
  (action === "undo" ? log.undone : log.done).push(...entries);
  writeJson(file, log);
  const n = changed.length;
  let note = action === "undo"
    ? tr(`↩ Undone: ${n} file(s) reverted`, `↩ Desfeito: ${n} arquivo(s) revertido(s)`)
    : tr(`↪ Redone: ${n} file(s) restored`, `↪ Refeito: ${n} arquivo(s) restaurado(s)`);
  if (rewound) note += tr(", conversation too", ", conversa também");
  else if (chat) note += tr(" (conversation kept: those messages were compacted or are gone)", " (conversa mantida: essas mensagens foram resumidas ou já não existem)");
  // A conversation that stays is told, so the model does not trust what it remembers of the files.
  if (!rewound && n) appendMessage(project, thread, { role: "assistant", who: "OpenBuild", content: `${note}: ${changed.slice(0, 20).join(", ")}`, bot: "" });
  return { note, files: n };
}
