/** Managing saved conversations: rename, pin, fork, rewind to edit a prompt, export. */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { loadLog, revert } from "./checkpoints.js";
import { botById, editThreads, type Message, type Thread } from "./hub.js";

export type SessionRequest = {
  action: string;
  workspace: string;
  thread: string;
  /** New title, export path, or "revert" / "force" words of an edit. */
  value?: string;
  /** Which of the user's prompts, counting from 1; 0 is the last. */
  number?: number;
  text?: string;
  pt?: boolean;
};

export type SessionReply = {
  note: string;
  /** Conversation to put on screen. */
  show?: string;
  /** The edited prompt, to be sent once the conversation is rewound. */
  resend?: string;
  images?: string;
  reverted?: boolean;
};

/** Where the `number`-th prompt sits, and where its answer ends. */
export function promptAt(messages: Message[], number: number) {
  const prompts = messages.flatMap((m, i) => (m.role === "user" ? [i] : []));
  const n = number > 0 ? number : prompts.length;
  if (n < 1 || n > prompts.length) return undefined;
  return { n, at: prompts[n - 1], end: prompts[n] ?? messages.length };
}

/** How many checkpoints with changes were taken from the prompt at `at` onwards. */
export function turnsSince(asks: { ask: string; parts: unknown[] }[], messages: Message[], at: number) {
  const ask = messages[at].content;
  // The same words may have been sent again later: skip one checkpoint for each repeat.
  let repeats = messages.slice(at + 1).filter((m) => m.role === "user" && m.content === ask).length;
  for (let i = asks.length - 1; i >= 0; i--) {
    if (asks[i].ask === ask && repeats-- === 0) return asks.slice(i).filter((e) => e.parts.length).length;
  }
  return -1;
}

export function markdown(t: Thread, name: (bot: string) => string, pt: boolean) {
  const out = [`# ${t.title}`, ""];
  for (const m of t.messages) {
    const who = m.role === "user" ? m.who || (pt ? "Você" : "You") : m.who || name(m.bot) || "Agent";
    out.push(`## ${who}`, "");
    for (const image of m.images.split("\n").filter(Boolean)) out.push(`![image](<${image.replace(/\\/g, "/")}>)`);
    out.push(m.content.replace(/\r/g, "").trimEnd(), "");
  }
  return out.join("\n");
}

/** Never outside the project, and never over an existing file. */
export function exportPath(root: string, wanted: string, title: string) {
  const slug = title.normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/\s+/g, "-").toLowerCase().slice(0, 40) || "conversation";
  let file = path.resolve(root, wanted || path.join(".openbuild", "exports", `${slug}.md`));
  if (!/\.md$/i.test(file)) file += ".md";
  const rel = path.relative(root, file);
  if (rel.startsWith("..") || path.isAbsolute(rel)) return "";
  const stem = file.slice(0, -3);
  for (let n = 2; existsSync(file); n++) file = `${stem}-${n}.md`;
  return file;
}

export async function session(req: SessionRequest): Promise<SessionReply> {
  const tr = (en: string, pt: string) => (req.pt ? pt : en);
  const value = (req.value ?? "").trim();
  const root = req.workspace;
  const found = editThreads(root, (threads) => threads.find((t) => t.id === req.thread));
  if (!found) return { note: tr("This conversation is not saved yet", "Esta conversa ainda não foi salva") };
  const change = (fn: (t: Thread, threads: Thread[]) => void) =>
    editThreads(root, (threads) => { fn(threads.find((t) => t.id === req.thread)!, threads); }, true);
  const noPrompt = { note: tr("There is no prompt with that number", "Não há pedido com esse número") };

  switch (req.action) {
    case "rename": {
      const title = value.replace(/\s+/g, " ").slice(0, 48);
      if (!title) return { note: tr("Write the new name: /rename My chat", "Escreva o novo nome: /rename Minha conversa") };
      change((t) => { t.title = title; t.named = true; });
      return { note: tr(`Renamed to ${title}`, `Renomeada para ${title}`) };
    }
    case "pin": {
      change((t) => { t.pinned = !t.pinned; });
      return { note: found.pinned ? tr("Unpinned", "Desafixada") : tr("Pinned to the top", "Fixada no topo") };
    }
    case "fork": {
      const cut = req.number ? promptAt(found.messages, req.number) : undefined;
      if (req.number && !cut) return noPrompt;
      const id = `t${Date.now()}`;
      const title = `${found.title.slice(0, 40)} (fork)`;
      editThreads(root, (threads) => {
        threads.unshift({ id, title, named: true, bot: found.bot, updated: Date.now(), messages: found.messages.slice(0, cut?.end).map((m) => ({ ...m })) });
      }, true);
      return { note: cut ? tr(`Forked after prompt ${cut.n}`, `Ramificada depois do pedido ${cut.n}`) : tr("Forked the conversation", "Conversa ramificada"), show: id };
    }
    case "edit": {
      const cut = promptAt(found.messages, req.number ?? 0);
      if (!cut) return noPrompt;
      const words = value.split(/\s+/);
      let note = tr(`Edited prompt ${cut.n}`, `Pedido ${cut.n} editado`);
      let reverted = false;
      if (words.includes("revert")) {
        const count = turnsSince(loadLog(root, req.thread).done, found.messages, cut.at);
        if (count > 0) {
          const out = await revert(root, req.thread, "undo", `${count}${words.includes("force") ? " force" : ""}`, !!req.pt);
          // Files that changed since are left alone, and so is the conversation.
          if (out.blocked) return { note: out.note.replace(/\/undo \d+( force)* force/, `/edit ${cut.n} revert force`) };
          reverted = out.files > 0;
          note += tr(` · ${out.files} file(s) reverted`, ` · ${out.files} arquivo(s) revertido(s)`);
        } else {
          note += tr(" · no file changes to revert", " · nenhuma mudança de arquivo a reverter");
        }
      }
      const images = found.messages[cut.at].images;
      change((t) => { t.messages = t.messages.slice(0, cut.at); });
      return { note, show: req.thread, resend: req.text ?? "", images, reverted };
    }
    case "export": {
      const file = exportPath(root, value, found.title);
      if (!file) return { note: tr("Export stays inside the project folder", "A exportação fica dentro da pasta do projeto") };
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, markdown(found, (id) => botById(id)?.name ?? "", !!req.pt), { encoding: "utf8", flag: "wx" });
      return { note: tr("Exported to ", "Exportada para ") + path.relative(root, file) };
    }
  }
  return { note: "" };
}
