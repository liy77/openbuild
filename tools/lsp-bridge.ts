#!/usr/bin/env node
/** Multi-LSP bridge (TypeScript): mikasa-lsp, rust-analyzer, TS, Python, Go, … */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { readFileSync, existsSync } from "node:fs";
import { pathToFileURL } from "node:url";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = path.join(__dirname, "..", "config", "lsp-servers.json");

function loadConfig() {
  try {
    return JSON.parse(readFileSync(CONFIG_PATH, "utf8"));
  } catch {
    return { buckets: {} };
  }
}

function sendLsp(proc, msg) {
  const body = JSON.stringify(msg);
  const header = `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n\r\n`;
  proc.stdin.write(header + body, "utf8");
}

function createLspReader(onMessage) {
  let buffer = Buffer.alloc(0);
  let contentLength = null;
  return (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      if (contentLength === null) {
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) break;
        const header = buffer.subarray(0, headerEnd).toString("utf8");
        const match = /Content-Length:\s*(\d+)/i.exec(header);
        buffer = buffer.subarray(headerEnd + 4);
        if (!match) {
          buffer = Buffer.alloc(0);
          break;
        }
        contentLength = Number.parseInt(match[1], 10);
      }
      if (buffer.length < contentLength) break;
      const body = buffer.subarray(0, contentLength).toString("utf8");
      buffer = buffer.subarray(contentLength);
      contentLength = null;
      try {
        onMessage(JSON.parse(body));
      } catch {
        /* ignore */
      }
    }
  };
}

function pathToUri(filePath) {
  return pathToFileURL(path.resolve(filePath)).href;
}

function resolveMikasaLsp() {
  const env = process.env.MIKASA_LSP;
  const candidates = [
    env,
    path.join(process.env.USERPROFILE || "", ".copper", "bin", "mikasa-lsp.exe"),
    path.join(process.env.USERPROFILE || "", "projects", "mikasa", "target", "release", "mikasa-lsp.exe"),
  ].filter(Boolean);
  for (const c of candidates) {
    if (c.includes(path.sep) && existsSync(c)) return c;
  }
  return "mikasa-lsp";
}

function bucketForExt(ext) {
  const cfg = loadConfig().buckets || {};
  for (const [bucket, spec] of Object.entries(cfg)) {
    if ((spec.extensions || []).includes(ext)) return bucket;
  }
  return null;
}

function bucketForPath(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return bucketForExt(ext);
}

function languageIdFor(bucket, filePath) {
  const spec = loadConfig().buckets?.[bucket];
  if (spec?.languageId) return spec.languageId;
  const ext = path.extname(filePath).toLowerCase();
  if (ext === ".mika" || ext === ".crs") return "mikasa";
  if (ext === ".rs") return "rust";
  if (ext === ".tsx") return "typescriptreact";
  if (ext === ".jsx") return "javascriptreact";
  if (ext === ".ts") return "typescript";
  if (ext === ".js") return "javascript";
  return "plaintext";
}

function emit(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function ok(id, result = {}) {
  emit({ id, ok: true, ...result });
}

function fail(id, message) {
  emit({ id, ok: false, error: message });
}

/** @type {string | null} */
let workspaceRoot = null;
/** @type {string | null} */
let rootUri = null;

class LspConnection {
  constructor(bucket, command, args, env = {}) {
    this.bucket = bucket;
    this.command = command;
    this.args = args;
    this.env = { ...process.env, ...env };
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.versions = new Map();
    this.ready = false;
    this.label = `${command} ${args.join(" ")}`.trim();
  }

  onMessage(msg) {
    if (msg.id && this.pending.has(msg.id)) {
      this.pending.get(msg.id).resolve({ msg });
      this.pending.delete(msg.id);
      return;
    }
    if (msg.method === "textDocument/publishDiagnostics") {
      const uri = msg.params?.uri || "";
      const items = (msg.params?.diagnostics || []).map((d) => ({
        line: (d.range?.start?.line ?? 0) + 1,
        col: (d.range?.start?.character ?? 0) + 1,
        severity: d.severity ?? 1,
        message: d.message || "",
      }));
      emit({ event: "diagnostics", uri, bucket: this.bucket, items });
    }
  }

  async start(root) {
    this.proc = spawn(this.command, this.args, {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      env: this.env,
    });
    this.proc.stdout.on("data", createLspReader((m) => this.onMessage(m)));
    this.proc.stderr.on("data", () => {});
    this.proc.on("exit", () => {
      this.ready = false;
      emit({ event: "lsp-status", bucket: this.bucket, message: "stopped" });
    });

    const rootUriLocal = pathToFileURL(path.resolve(root)).href;
    await this.request("initialize", {
      processId: process.pid,
      rootUri: rootUriLocal,
      capabilities: {
        textDocument: {
          completion: { completionItem: { snippetSupport: false } },
          hover: { contentFormat: ["plaintext", "markdown"] },
          definition: { linkSupport: true },
          synchronization: { dynamicRegistration: false, willSave: false, didSave: true },
        },
      },
    });
    sendLsp(this.proc, { jsonrpc: "2.0", method: "initialized", params: {} });
    this.ready = true;
    emit({ event: "lsp-status", bucket: this.bucket, message: `ready: ${this.label}` });
  }

  request(method, params) {
    return new Promise((resolve, reject) => {
      if (!this.proc) {
        reject(new Error("not started"));
        return;
      }
      const id = this.nextId++;
      this.pending.set(id, { resolve });
      sendLsp(this.proc, { jsonrpc: "2.0", id, method, params });
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`timeout ${this.bucket}:${method}`));
        }
      }, 20000);
    }).then(({ msg }) => {
      if (msg.error) throw new Error(msg.error.message || "lsp error");
      return msg.result;
    });
  }

  notify(method, params) {
    sendLsp(this.proc, { jsonrpc: "2.0", method, params });
  }

  didOpen(filePath, text) {
    const uri = pathToUri(filePath);
    let content = text;
    if (content === undefined || content === null) {
      content = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
    }
    this.versions.set(uri, 1);
    this.notify("textDocument/didOpen", {
      textDocument: {
        uri,
        languageId: languageIdFor(this.bucket, filePath),
        version: 1,
        text: content,
      },
    });
  }

  didChange(filePath, text) {
    const uri = pathToUri(filePath);
    let content = text;
    if (content === undefined) {
      content = existsSync(filePath) ? readFileSync(filePath, "utf8") : "";
    }
    const v = (this.versions.get(uri) || 0) + 1;
    this.versions.set(uri, v);
    this.notify("textDocument/didChange", {
      textDocument: { uri, version: v },
      contentChanges: [{ text: content }],
    });
  }

  didClose(filePath) {
    const uri = pathToUri(filePath);
    this.notify("textDocument/didClose", { textDocument: { uri } });
    this.versions.delete(uri);
  }

  async completion(filePath, line, character) {
    const uri = pathToUri(filePath);
    return this.request("textDocument/completion", {
      textDocument: { uri },
      position: { line, character },
    });
  }

  async hover(filePath, line, character) {
    const uri = pathToUri(filePath);
    return this.request("textDocument/hover", {
      textDocument: { uri },
      position: { line, character },
    });
  }

  async definition(filePath, line, character) {
    const uri = pathToUri(filePath);
    return this.request("textDocument/definition", {
      textDocument: { uri },
      position: { line, character },
    });
  }

  shutdown() {
    if (this.proc) {
      this.proc.kill();
      this.proc = null;
    }
    this.ready = false;
  }
}

/** @type {Map<string, LspConnection>} */
const connections = new Map();
/** @type {Map<string, string>} */
const spawnErrors = new Map();

function spawnSpec(bucket) {
  const spec = loadConfig().buckets?.[bucket];
  if (!spec) return null;
  let command = spec.command;
  let args = [...(spec.args || [])];
  if (bucket === "mikasa") {
    command = resolveMikasaLsp();
    args = [];
  }
  if (process.platform === "win32" && !command.includes(path.sep) && !command.endsWith(".exe")) {
    // rely on PATH
  }
  return { command, args, env: spec.env || {}, fallback: spec.fallback || [] };
}

/** Pedidos simultâneos esperam o mesmo servidor subir. */
const starting = new Map();
function ensureConnection(bucket) {
  if (connections.has(bucket)) return Promise.resolve(connections.get(bucket));
  if (!starting.has(bucket)) starting.set(bucket, startConnection(bucket).finally(() => starting.delete(bucket)));
  return starting.get(bucket);
}

async function startConnection(bucket) {
  if (!workspaceRoot) throw new Error("call init first");
  const spec = spawnSpec(bucket);
  if (!spec) throw new Error(`no server config for ${bucket}`);

  const tryStart = async (command, args) => {
    const conn = new LspConnection(bucket, command, args, spec.env);
    await conn.start(workspaceRoot);
    return conn;
  };

  const tries = [[spec.command, ...spec.args]];
  if (spec.fallback?.length) tries.push(spec.fallback);

  let lastErr = null;
  for (const argv of tries) {
    const [command, ...args] = argv;
    try {
      const conn = await tryStart(command, args);
      connections.set(bucket, conn);
      return conn;
    } catch (e) {
      lastErr = e;
    }
  }
  const msg = lastErr?.message || `failed to start ${bucket}`;
  spawnErrors.set(bucket, msg);
  emit({ event: "lsp-status", bucket, message: msg });
  throw new Error(msg);
}

async function connectionForPath(filePath) {
  const bucket = bucketForPath(filePath);
  if (!bucket) throw new Error(`no LSP bucket for ${path.extname(filePath)}`);
  return ensureConnection(bucket);
}

/** Cada item vira `nome¦tipo¦assinatura`, na ordem que o servidor pede. */
function completionItems(result: any) {
  const list: any[] = result?.items ?? (Array.isArray(result) ? result : []);
  const kinds: Record<number, string> = { 2: "method", 3: "func", 4: "new", 5: "field", 6: "var", 7: "class", 8: "iface", 9: "module", 10: "prop", 13: "enum", 14: "keyword", 15: "snippet", 20: "variant", 21: "const", 22: "struct" };
  const clean = (s: string) => s.replace(/[¦\r\n\t]+/g, " ").trim().slice(0, 90);
  return [...list]
    .sort((x, y) => String(x.sortText ?? "").localeCompare(String(y.sortText ?? "")))
    .slice(0, 250)
    .map((it) => {
      const label = typeof it.label === "string" ? it.label : it.label?.label || "";
      return [clean(label), kinds[it.kind] || "", clean(String(it.detail || ""))].join("¦");
    });
}

function hoverText(result) {
  if (!result) return "";
  if (typeof result.contents === "string") return result.contents;
  if (Array.isArray(result.contents)) {
    return result.contents
      .map((c) => (typeof c === "string" ? c : c.value || ""))
      .join("\n");
  }
  if (result.contents?.value) return result.contents.value;
  return "";
}

function definitionTarget(result) {
  const pick = Array.isArray(result) ? result[0] : result;
  if (!pick) return null;
  if (pick.uri && pick.range) {
    return {
      uri: pick.uri,
      line: pick.range.start?.line ?? 0,
      character: pick.range.start?.character ?? 0,
    };
  }
  if (pick.targetUri) {
    return {
      uri: pick.targetUri,
      line: pick.targetSelectionRange?.start?.line ?? 0,
      character: pick.targetSelectionRange?.start?.character ?? 0,
    };
  }
  return null;
}

async function handle(cmd) {
  const id = cmd.id;
  try {
    if (cmd.cmd === "init") {
      workspaceRoot = cmd.root || process.cwd();
      rootUri = pathToFileURL(path.resolve(workspaceRoot)).href;
      const buckets = Object.keys(loadConfig().buckets || {});
      ok(id, { root: workspaceRoot, buckets });
      return;
    }
    if (!workspaceRoot) throw new Error("call init first");

    if (cmd.cmd === "open") {
      const conn = await connectionForPath(cmd.path);
      conn.didOpen(cmd.path, cmd.text);
      ok(id, { bucket: conn.bucket });
      return;
    }
    if (cmd.cmd === "change") {
      const conn = await connectionForPath(cmd.path);
      conn.didChange(cmd.path, cmd.text);
      ok(id, { bucket: conn.bucket });
      return;
    }
    if (cmd.cmd === "close") {
      const bucket = bucketForPath(cmd.path);
      if (!bucket || !connections.has(bucket)) {
        ok(id);
        return;
      }
      connections.get(bucket).didClose(cmd.path);
      ok(id);
      return;
    }
    if (cmd.cmd === "complete") {
      const conn = await connectionForPath(cmd.path);
      const result = await conn.completion(cmd.path, cmd.line ?? 0, cmd.character ?? 0);
      ok(id, { bucket: conn.bucket, items: completionItems(result) });
      return;
    }
    if (cmd.cmd === "hover") {
      const conn = await connectionForPath(cmd.path);
      const result = await conn.hover(cmd.path, cmd.line ?? 0, cmd.character ?? 0);
      ok(id, { bucket: conn.bucket, text: hoverText(result).replace(/^```.*$\n?/gm, "").replace(/^---+$/gm, "").trim().slice(0, 1500) });
      return;
    }
    if (cmd.cmd === "definition") {
      const conn = await connectionForPath(cmd.path);
      const result = await conn.definition(cmd.path, cmd.line ?? 0, cmd.character ?? 0);
      ok(id, { bucket: conn.bucket, target: definitionTarget(result) });
      return;
    }
    if (cmd.cmd === "status") {
      const active = [...connections.entries()].map(([b, c]) => ({
        bucket: b,
        ready: c.ready,
        command: c.label,
      }));
      ok(id, { active, errors: Object.fromEntries(spawnErrors) });
      return;
    }
    if (cmd.cmd === "shutdown") {
      for (const c of connections.values()) c.shutdown();
      connections.clear();
      ok(id);
      return;
    }
    fail(id, `unknown cmd ${cmd.cmd}`);
  } catch (e) {
    fail(id, e?.message || String(e));
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let cmd;
  try {
    cmd = JSON.parse(trimmed);
  } catch {
    emit({ id: null, ok: false, error: "invalid json" });
    return;
  }
  void handle(cmd);
});
// O app fechou (ou morreu): encerra os servidores junto.
rl.on("close", () => {
  for (const c of connections.values()) c.shutdown();
  process.exit(0);
});
