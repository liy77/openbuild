#!/usr/bin/env node
/** Bridge ACP/WebSocket para grok-agents + proxy agent-harness (TypeScript). */
import { createInterface } from "node:readline";
import { createServer } from "node:http";
import path from "node:path";
import { createRequire } from "node:module";
import type { ChildProcess } from "node:child_process";
import { spawnTool } from "./node-run.js";

const require = createRequire(import.meta.url);
const WS_ROOT =
  process.env.CURSOR_APP_ROOT ||
  path.join(process.env.LOCALAPPDATA || "", "Programs", "cursor", "resources", "app");
const { WebSocketServer } = require(path.join(WS_ROOT, "node_modules", "ws")) as {
  WebSocketServer: new (opts: { server: ReturnType<typeof createServer>; path: string }) => {
    on(event: "connection", fn: (ws: BridgeSocket) => void): void;
  };
};

const PORT = Number(process.env.OPENBUILD_ACP_PORT || 19765);

type BridgeSocket = {
  send(data: string): void;
  on(event: "message" | "close", fn: (data?: Buffer) => void): void;
  harness?: ChildProcess;
};

function spawnHarness() {
  return spawnTool("agent-harness.ts", [], { stdio: ["pipe", "pipe", "inherit"] });
}

function rpcCall(cmd: string, body: Record<string, unknown> = {}) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const child = spawnTool("grok-daemon-rpc.ts", [JSON.stringify({ cmd, ...body })], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    child.stdout?.on("data", (c) => (out += c.toString()));
    child.on("close", (code) => {
      if (code !== 0) return reject(new Error(out || `rpc exit ${code}`));
      try {
        resolve(JSON.parse(out.trim()) as Record<string, unknown>);
      } catch (e) {
        reject(e);
      }
    });
  });
}

function reply(ws: BridgeSocket, id: number, body: Record<string, unknown>) {
  ws.send(JSON.stringify({ id, ...body }));
}

async function handleAcp(ws: BridgeSocket, raw: string) {
  let req: Record<string, unknown>;
  try {
    req = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    reply(ws, 0, { event: "error", message: "JSON inválido" });
    return;
  }
  const id = Number(req.id ?? 0);
  const cmd = String(req.cmd || req.method || "");
  if (cmd === "ping") {
    reply(ws, id, { event: "pong", bridge: "openbuild-acp", version: 2 });
    return;
  }
  if (cmd === "daemon_catalog" || cmd === "catalog_daemon") {
    const cat = await rpcCall("catalog", { workspace: req.workspace || req.root });
    reply(ws, id, { event: "daemon_catalog", ...cat });
    return;
  }
  if (cmd === "probe_daemon") {
    const p = await rpcCall("probe", {});
    reply(ws, id, { event: "daemon_probe", ...p });
    return;
  }
  if (cmd === "forward" && req.line) {
    ws.harness?.stdin?.write(String(req.line) + "\n");
    return;
  }
  if (ws.harness?.stdin?.writable) {
    ws.harness.stdin.write(JSON.stringify({ ...req, cmd: cmd || req.cmd }) + "\n");
    return;
  }
  reply(ws, id, { event: "error", message: "harness não ligado" });
}

function startWsServer() {
  const server = createServer((_, res) => {
    res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("OpenBuild ACP bridge OK. WebSocket /acp\n");
  });
  const wss = new WebSocketServer({ server, path: "/acp" });
  wss.on("connection", (ws) => {
    ws.harness = spawnHarness();
    const rl = createInterface({ input: ws.harness.stdout!, terminal: false });
    rl.on("line", (line) => {
      try {
        ws.send(line);
      } catch {
        ws.send(JSON.stringify({ event: "forward", line }));
      }
    });
    ws.on("message", (data) => void handleAcp(ws, data!.toString()));
    ws.on("close", () => ws.harness?.kill());
    ws.send(JSON.stringify({ event: "ready", port: PORT, path: "/acp" }));
  });
  server.listen(PORT, "127.0.0.1", () => {
    process.stderr.write(`openbuild-acp: ws://127.0.0.1:${PORT}/acp\n`);
  });
}

function startStdioBridge() {
  const harness = spawnHarness();
  const rl = createInterface({ input: harness.stdout!, terminal: false });
  rl.on("line", (line) => process.stdout.write(line + "\n"));
  const inRl = createInterface({ input: process.stdin, terminal: false });
  inRl.on("line", async (line) => {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }
    if (msg.cmd === "daemon_catalog") {
      const cat = await rpcCall("catalog", { workspace: msg.workspace });
      process.stdout.write(
        JSON.stringify({ id: msg.id, event: "daemon_catalog", ...cat }) + "\n",
      );
      return;
    }
    harness.stdin?.write(line + "\n");
  });
}

const mode = process.argv.includes("--stdio") ? "stdio" : "ws";
if (mode === "stdio") startStdioBridge();
else startWsServer();