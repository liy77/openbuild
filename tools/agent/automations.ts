/**
 * Automations: what the two automations.json files declare, their schedules and the local webhook.
 * Nothing runs by itself until the user switches it on, and the switch is tied to the whole
 * definition, so an edited automation is off again.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { nextRun, parseCron, parseDaily } from "./cron.js";
import { home, local, prefs, readJson, savePrefs } from "./store.js";

export type Automation = { name: string; prompt?: string; command?: string; everyMinutes?: number; daily?: string; cron?: string; webhook?: boolean };
export type Loaded = Automation & { id: string; file: string };

export function automations(root: string): Loaded[] {
  const out: Loaded[] = [];
  for (const file of [path.join(local(root), "automations.json"), path.join(home(), "automations.json")]) {
    const list = readJson<{ automations?: Automation[] }>(file, {}).automations;
    for (const a of Array.isArray(list) ? list : []) {
      if (!a || typeof a.name !== "string") continue;
      const hash = createHash("sha256").update(JSON.stringify(a)).digest("hex").slice(0, 16);
      out.push({ ...a, file, id: `${file}:${a.name}:${hash}` });
    }
  }
  return out;
}

/** Only what can start without a click has a switch. */
export const triggered = (a: Automation) => !!(a.command || a.prompt) && !!(a.cron || a.daily || a.everyMinutes || a.webhook);

/** When it runs next: a time, null for none (webhook only), or "invalid". */
export function due(a: Automation, now: Date): Date | null | "invalid" {
  if (a.cron || a.daily) {
    const cron = a.cron ? parseCron(a.cron) : parseDaily(a.daily!);
    return (cron && nextRun(cron, now)) || "invalid";
  }
  if (a.everyMinutes === undefined) return null;
  const minutes = Number(a.everyMinutes);
  return minutes > 0 ? new Date(now.getTime() + Math.max(minutes, 1) * 60000) : "invalid";
}

export function describe(a: Automation, pt: boolean) {
  const parts: string[] = [];
  if (a.cron) parts.push(`cron ${a.cron}`);
  else if (a.daily) parts.push(`${pt ? "todo dia às" : "daily at"} ${a.daily}`);
  else if (a.everyMinutes) parts.push(`${pt ? "a cada" : "every"} ${a.everyMinutes} min`);
  if (a.webhook) parts.push("webhook");
  if (due(a, new Date()) === "invalid") parts.push(pt ? "(horário inválido)" : "(invalid schedule)");
  return parts.join(", ");
}

export function runCommand(root: string, a: Automation, dir: string) {
  return new Promise<string>((resolve) => {
    const child = spawn(a.command!, { cwd: root, shell: true, windowsHide: true });
    let out = "";
    const timer = setTimeout(() => child.kill(), 120000);
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("close", (code) => {
      clearTimeout(timer);
      mkdirSync(dir, { recursive: true });
      const file = path.join(dir, a.name.replace(/[^\w.-]+/g, "-").toLowerCase() + ".log");
      writeFileSync(file, `$ ${a.command}\n${new Date().toISOString()} exit ${code}\n\n${out.slice(0, 200000)}`, "utf8");
      resolve(file);
    });
  });
}

export type Host = {
  /** The project on screen. */
  root: () => string;
  /** Opens a new chat for a prompt that nobody typed. */
  prompt: (root: string, thread: string, a: Loaded) => void;
  busy: (thread: string) => boolean;
  artifacts: (root: string) => string;
};

let host: Host | null = null;
let timer: NodeJS.Timeout | null = null;
let server: Server | null = null;
const planned = new Map<string, Date>();
const threads = new Map<string, string>();
const running = new Set<string>();

function fire(root: string, a: Loaded) {
  if (!host) return false;
  if (a.command) {
    if (running.has(a.id)) return false;
    running.add(a.id);
    void runCommand(root, a, host.artifacts(root)).catch(() => {}).finally(() => running.delete(a.id));
    return true;
  }
  // The last one is still answering (or waiting for approval): do not pile up chats.
  const last = threads.get(a.id);
  if (!a.prompt || (last && host.busy(last))) return false;
  const thread = `auto-${randomUUID()}`;
  threads.set(a.id, thread);
  host.prompt(root, thread, a);
  return true;
}

/** Reads the files again each time, so an edit switches off before it can run. */
export function tick(now = new Date()) {
  if (!host) return;
  const root = host.root();
  const on = prefs().scheduled;
  const seen = new Set<string>();
  for (const a of automations(root)) {
    if (!on[a.id] || !triggered(a)) continue;
    const key = `${root}\n${a.id}`;
    seen.add(key);
    let at = planned.get(key);
    if (at && at <= now) {
      fire(root, a);
      at = undefined;
    }
    if (!at) {
      // What was missed while closed is not made up.
      const next = due(a, now);
      if (next instanceof Date) planned.set(key, next);
      else planned.delete(key);
    }
  }
  for (const key of planned.keys()) if (!seen.has(key)) planned.delete(key);
}

export function startAutomations(h: Host) {
  host = h;
  if (timer) clearInterval(timer);
  timer = setInterval(() => tick(), 10000);
  tick();
  serve();
}

export function stopAutomations() {
  if (timer) clearInterval(timer);
  timer = null;
  server?.close();
  server = null;
}

export const DEFAULT_PORT = 47821;
export const tokenFile = () => path.join(home(), "webhook-token.txt");
const token = () => (existsSync(tokenFile()) ? readFileSync(tokenFile(), "utf8").trim() : "");

function allowed(header: string) {
  const secret = token();
  const given = Buffer.from(header.replace(/^Bearer\s+/i, ""));
  const held = Buffer.from(secret);
  return secret.length >= 32 && given.length === held.length && timingSafeEqual(given, held);
}

/** POST /run/<name> starts a switched-on automation that declares "webhook": true. The body is ignored. */
export function serve() {
  server?.close();
  server = null;
  const p = prefs();
  if (!p.webhook?.enabled) return null;
  const made = createServer((req, res) => {
    req.resume();
    const end = (code: number, text: string) => res.writeHead(code, { "content-type": "text/plain" }).end(text + "\n");
    if (!prefs().webhook?.enabled) return end(403, "off");
    // A web page cannot be the caller.
    if (req.headers.origin) return end(403, "forbidden");
    if (!allowed(String(req.headers.authorization || ""))) return end(401, "unauthorized");
    const m = /^\/run\/([^?]+)/.exec(req.url || "");
    if (req.method !== "POST" || !m || !host) return end(404, "not found");
    let name = "";
    try { name = decodeURIComponent(m[1]); } catch { return end(404, "not found"); }
    const root = host.root();
    const a = automations(root).find((x) => x.name === name && x.webhook && prefs().scheduled[x.id]);
    if (!a) return end(404, "not found");
    return fire(root, a) ? end(202, "started") : end(409, "already running");
  });
  // Another OpenBuild may hold the port.
  made.on("error", () => {});
  made.listen(p.webhook.port || DEFAULT_PORT, "127.0.0.1");
  server = made;
  return made;
}

export function toggleWebhook() {
  const p = prefs();
  const enabled = !p.webhook?.enabled;
  p.webhook = { port: p.webhook?.port || DEFAULT_PORT, enabled };
  if (enabled && token().length < 32) {
    mkdirSync(home(), { recursive: true });
    writeFileSync(tokenFile(), randomBytes(32).toString("hex") + "\n", { encoding: "utf8", mode: 0o600 });
  }
  savePrefs(p);
  serve();
}
