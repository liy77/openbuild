/**
 * Headless HTTP API: a server of its own that drives agent-harness.ts over its usual JSON lines.
 * It listens on 127.0.0.1 only, needs a random token, and every turn it starts is unattended:
 * risky tools always ask, whatever the mode or the project's allow rules say.
 */
import { spawn } from "node:child_process";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { editThreads, type Thread } from "./hub.js";
import { home, readJson } from "./store.js";

export const API_PORT = 47822;
/** Where a running server leaves its address and token for the CLI. */
export const apiFile = () => path.join(home(), "api.json");

const tools = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");

export type ApiOptions = {
  workspace: string;
  port?: number;
  provider?: string;
  model?: string;
  lang?: "en" | "pt";
  /** More accepted Host values, e.g. the name of a tunnel. The listen address never changes. */
  hosts?: string[];
  /** Routes served before the token check (a web page, pairing). True when handled. */
  route?: (req: IncomingMessage, res: ServerResponse, url: URL) => boolean | Promise<boolean>;
  /** Accepts more tokens than the one of this run. */
  auth?: (token: string) => boolean;
};

type Approval = { id: string; chat: string; detail: string };
type Event = { seq: number; type: string; chat: string; [key: string]: unknown };

class Refused extends Error {
  constructor(public code: number, message: string) { super(message); }
}

function body(req: IncomingMessage) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > 200000) reject(new Refused(413, "too large"));
      else chunks.push(c);
    });
    req.on("end", () => {
      try {
        const value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        if (value && typeof value === "object") resolve(value);
        else reject(new Refused(400, "invalid JSON"));
      } catch { reject(new Refused(400, "invalid JSON")); }
    });
    req.on("error", reject);
  });
}

function send(res: ServerResponse, code: number, value: unknown) {
  res.writeHead(code, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(value) + "\n");
}

export async function startApi(options: ApiOptions) {
  const workspace = path.resolve(options.workspace);
  const lang = options.lang ?? "en";
  const config = readJson<{ defaultProvider?: string }>(path.join(tools, "..", "config", "providers.json"), {});
  const provider = options.provider || config.defaultProvider || "";
  const token = randomBytes(32).toString("hex");

  const running = new Set<string>();
  const approvals = new Map<string, Approval>();
  /** Chats as just sent, until the harness has saved them. */
  const sent = new Map<string, Thread>();
  const log: Event[] = [];
  const watchers = new Set<{ res: ServerResponse; chat: string }>();
  let seq = 0;

  const write = (res: ServerResponse, e: Event) => res.write(`id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`);
  const publish = (type: string, chat: string, more: Record<string, unknown> = {}) => {
    const event: Event = { ...more, seq: ++seq, type, chat };
    log.push(event);
    if (log.length > 5000) log.shift();
    for (const w of watchers) if (!w.chat || w.chat === chat) write(w.res, event);
  };

  const child = spawn(process.execPath, ["--import", import.meta.resolve("tsx"), path.join(tools, "agent-harness.ts")], {
    cwd: workspace,
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const tell = (msg: Record<string, unknown>) => child.stdin.write(JSON.stringify(msg) + "\n");
  const drop = (chat: string) => {
    for (const [id, a] of approvals) if (a.chat === chat) approvals.delete(id);
  };
  createInterface({ input: child.stdout }).on("line", (line) => {
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(line); } catch { return; }
    const chat = typeof msg.run === "string" ? msg.run : "";
    if (!chat || !running.has(chat)) return;
    const { id: _id, run: _run, event, ...rest } = msg;
    if (event === "permission") {
      const approval = { id: randomUUID(), chat, detail: String(msg.detail ?? "") };
      approvals.set(approval.id, approval);
      publish("approval", chat, { approval: approval.id, detail: approval.detail });
      return;
    }
    if (event === "done" || event === "error") {
      running.delete(chat);
      sent.delete(chat);
      drop(chat);
    }
    publish(String(event), chat, rest);
  });
  child.on("exit", () => {
    for (const chat of running) publish("error", chat, { message: "the agent process ended" });
    running.clear();
    approvals.clear();
  });
  tell({ cmd: "hub", action: "open", workspace, lang });

  const threads = () => {
    const saved = editThreads(workspace, (list) => list);
    return [...[...sent.values()].filter((t) => !saved.some((s) => s.id === t.id)), ...saved];
  };
  const find = (chat: string): Thread => {
    const t = threads().find((x) => x.id === chat);
    if (!t) throw new Refused(404, "no such chat");
    return t;
  };
  const stateOf = (t: Thread) => (running.has(t.id) ? (pendingIn(t.id) ? "approval" : "working") : t.state ?? "");
  const pendingIn = (chat: string) => [...approvals.values()].some((a) => a.chat === chat);

  function prompt(chat: string, input: Record<string, unknown>) {
    const text = String(input.text ?? "").trim();
    if (!text) throw new Refused(400, "text is required");
    const mode = input.mode ?? "ask";
    if (mode !== "ask" && mode !== "plan") throw new Refused(400, 'mode must be "ask" or "plan"');
    if (child.exitCode !== null) throw new Refused(503, "the agent process ended");
    const old = chat ? find(chat) : undefined;
    const id = old?.id ?? `api-${randomUUID()}`;
    // "working" here and not in our set: another OpenBuild is answering it.
    if (running.has(id) || old?.state === "working" || old?.state === "approval") throw new Refused(409, "this chat is already answering");
    const messages = [...(old?.messages ?? []), { role: "user", who: lang === "pt" ? "Você" : "You", content: text, images: "", bot: "" }];
    const bot = old?.bot ?? "";
    running.add(id);
    if (!old) sent.set(id, { id, title: text.replace(/\s+/g, " ").slice(0, 48), bot, updated: Date.now(), messages });
    tell({ cmd: "hub", action: "save", workspace, target: id, bot, messages, lang });
    tell({ cmd: "chat", id: 1, thread: id, workspace, provider, model: options.model ?? "", bot, mode, messages, lang, unattended: true });
    return id;
  }

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const port = (server.address() as { port: number }).port;
    const allowed = [`127.0.0.1:${port}`, `localhost:${port}`, ...(options.hosts ?? [])];
    // Another name resolving here (DNS rebinding) and other sites' pages are turned away.
    if (!allowed.includes(String(req.headers.host))) throw new Refused(403, "forbidden host");
    const origin = req.headers.origin;
    if (origin !== undefined && !allowed.some((h) => origin === `http://${h}` || origin === `https://${h}`)) throw new Refused(403, "forbidden origin");
    const url = new URL(req.url || "/", "http://127.0.0.1");
    if (options.route && (await options.route(req, res, url))) return;

    const given = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    const a = Buffer.from(given);
    const b = Buffer.from(token);
    if (!(a.length === b.length && timingSafeEqual(a, b)) && !(given && options.auth?.(given))) throw new Refused(401, "unauthorized");

    const [version, what, id, verb, ...extra] = url.pathname.split("/").slice(1);
    if (version !== "v1" || extra.length) throw new Refused(404, "not found");
    const get = req.method === "GET";
    const post = req.method === "POST";

    if (get && what === "status" && !id) return send(res, 200, { workspace, running: [...running] });
    if (get && what === "chats" && !id) {
      return send(res, 200, { chats: threads().map((t) => ({ id: t.id, title: t.title, state: stateOf(t), updated: t.updated })) });
    }
    if (get && what === "chats" && !verb) {
      const t = find(id);
      return send(res, 200, { id: t.id, title: t.title, state: stateOf(t), messages: t.messages.map(({ role, who, content, bot }) => ({ role, who, content, bot })) });
    }
    if (post && what === "prompt" && !id) return send(res, 202, { chat: prompt("", await body(req)) });
    if (post && what === "chats" && id && verb === "prompt") {
      const input = await body(req);
      return send(res, 202, { chat: prompt(id, input) });
    }
    if (post && what === "chats" && id && verb === "stop") {
      if (!running.has(id)) throw new Refused(404, "this chat is not answering here");
      drop(id);
      tell({ cmd: "cancel", run: id });
      return send(res, 200, { ok: true });
    }
    if (get && what === "approvals" && !id) return send(res, 200, { approvals: [...approvals.values()] });
    if (post && what === "approvals" && id && !verb) {
      const { approve } = await body(req);
      if (typeof approve !== "boolean") throw new Refused(400, "approve must be true or false");
      const found = approvals.get(id);
      if (!found) throw new Refused(404, "no such approval");
      approvals.delete(id);
      // Never "always": a remote answer leaves no rule behind.
      tell({ cmd: "permit", run: found.chat, answer: approve ? "yes" : "no" });
      publish("resolved", found.chat, { approval: id, approve });
      return send(res, 200, { ok: true });
    }
    if (get && what === "events" && !id) {
      const watcher = { res, chat: url.searchParams.get("chat") ?? "" };
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store" });
      res.write(": connected\n\n");
      const after = Number(req.headers["last-event-id"] ?? url.searchParams.get("after") ?? seq);
      for (const e of log) if (e.seq > after && (!watcher.chat || e.chat === watcher.chat)) write(res, e);
      watchers.add(watcher);
      res.on("close", () => watchers.delete(watcher));
      return;
    }
    throw new Refused(404, "not found");
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (res.headersSent) return res.destroy();
      send(res, e instanceof Refused ? e.code : 500, { error: String((e as Error).message) });
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? API_PORT, "127.0.0.1", resolve);
    });
  } catch (e) {
    child.stdin.end();
    throw e;
  }
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}`;
  // A fresh file, so the owner-only permission applies.
  rmSync(apiFile(), { force: true });
  mkdirSync(home(), { recursive: true });
  writeFileSync(apiFile(), JSON.stringify({ url, token, pid: process.pid, workspace }) + "\n", { mode: 0o600 });

  const close = () => {
    if (readJson<{ token?: string }>(apiFile(), {}).token === token) rmSync(apiFile(), { force: true });
    child.stdin.end();
    server.close();
    server.closeAllConnections();
  };
  return { url, token, port, server, close };
}
