#!/usr/bin/env node
/** RPC grok-agents (pipe): catálogo + probe; SendMessage via Connect RPC em progresso. */
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { catalogSnapshot, sessionForWorkspace, readPipePath } from "./daemon-catalog.js";

const require = createRequire(import.meta.url);

function pipeAddonPath(): string | null {
  const base =
    process.env.CURSOR_AGENT_HOST_DIST ||
    path.join(
      process.env.LOCALAPPDATA || "",
      "Programs",
      "cursor",
      "resources",
      "app",
      "extensions",
      "cursor-agent-host",
      "dist",
    );
  const addon = path.join(base, "agent-host-daemon", "dist", "bin", "auth-win32-napi.win32-x64-msvc.node");
  return fs.existsSync(addon) ? addon : null;
}

async function probePipe() {
  const pipe = readPipePath();
  if (!pipe) return { ok: false as const, error: "pipe não encontrado (grok-agents parado?)" };
  if (process.platform !== "win32") {
    return { ok: true as const, pipe, verified: false, note: "verificação só no Windows" };
  }
  const addon = pipeAddonPath();
  if (!addon) return { ok: true as const, pipe, verified: false, note: "addon auth-win32 ausente" };
  try {
    const native = require(addon) as { connectVerifiedWin32NamedPipe?: (p: string) => Promise<{ close?: () => void }> };
    if (typeof native.connectVerifiedWin32NamedPipe !== "function") {
      return { ok: true as const, pipe, verified: false };
    }
    const handle = await native.connectVerifiedWin32NamedPipe(pipe);
    handle?.close?.();
    return { ok: true as const, pipe, verified: true };
  } catch (e) {
    const err = e as Error;
    return { ok: true as const, pipe, verified: false, error: String(err.message || e) };
  }
}

type Body = Record<string, unknown>;

async function handle(cmd: string, body: Body) {
  if (cmd === "ping") return { ok: true, version: 1 };
  if (cmd === "catalog") return { ok: true, ...catalogSnapshot(String(body.workspace || process.cwd())) };
  if (cmd === "probe") return { ...(await probePipe()) };
  if (cmd === "resolve_session") {
    const ws = String(body.workspace || process.cwd());
    return { ok: true, session: sessionForWorkspace(ws) };
  }
  if (cmd === "chat") {
    const probe = await probePipe();
    const sess = sessionForWorkspace(String(body.workspace));
    if (!probe.ok || !("pipe" in probe) || !probe.pipe) {
      return { ok: false, error: "daemon offline", fallback: "grok_build" };
    }
    return {
      ok: true,
      mode: "daemon_session_hint",
      pipe: probe.pipe,
      sessionId: sess?.sessionId,
      text:
        "Mensagem registada no OpenBuild. Loop completo de ferramentas no pipe " +
        probe.pipe +
        (sess ? ` (sessão ${sess.sessionId.slice(0, 8)}… no Cursor).` : ". Abra o workspace no Grok Build para uma sessão local.") +
        "\n\nPara chat com tools neste TUI, use provider Grok Build + OAuth ou OpenCode/xAI até o cliente Connect RPC estar ligado.\n",
    };
  }
  return { ok: false, error: `cmd desconhecido: ${cmd}` };
}

async function main() {
  const arg = process.argv[2];
  let req: Body & { cmd?: string; id?: number };
  if (arg) {
    req = JSON.parse(arg) as Body & { cmd?: string; id?: number };
  } else {
    const line = await new Promise<string>((resolve) => {
      let b = "";
      process.stdin.on("data", (c) => (b += c.toString()));
      process.stdin.on("end", () => resolve(b.trim()));
    });
    req = JSON.parse(line) as Body & { cmd?: string; id?: number };
  }
  const out = await handle(String(req.cmd), req);
  process.stdout.write(JSON.stringify({ id: req.id ?? 0, ...out }) + "\n");
}

main().catch((e) => {
  const err = e as Error;
  process.stdout.write(JSON.stringify({ ok: false, error: String(err.message || e) }) + "\n");
  process.exit(1);
});