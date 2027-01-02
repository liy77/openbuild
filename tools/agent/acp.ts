/**
 * A client for an installed agent CLI that speaks the Agent Client Protocol: JSON-RPC, one object
 * per line, over stdio. One process per answer; the conversation goes in the prompt.
 * The agent runs its own tools; what it asks permission for goes to the user.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import type { AcpCommand } from "./providers.js";

export type AcpHost = {
  token(text: string): void;
  tool(line: string): void;
  permit(line: string): Promise<boolean>;
};
export type AcpRequest = { agent: AcpCommand; cwd: string; prompt: string; signal: AbortSignal; host: AcpHost };

function start({ command, args = [] }: AcpCommand, cwd: string) {
  if (!/\.(cmd|bat)$/i.test(command)) return spawn(command, args, { cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
  // Batch files need the shell, which would read these characters as its own.
  if ([command, ...args].some((a) => /["&|<>^%!\r\n]/.test(a))) throw new Error("unsafe characters in the agent command");
  return spawn([command, ...args].map((a) => `"${a}"`).join(" "), { cwd, stdio: ["pipe", "pipe", "pipe"], shell: true, windowsHide: true });
}

export async function runAcp({ agent, cwd, prompt, signal, host }: AcpRequest): Promise<void> {
  signal.throwIfAborted();
  const child = start(agent, cwd);
  const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  let next = 0;
  let errors = "";
  let dead: Error | null = null;
  let session = "";
  let questions: Promise<unknown> = Promise.resolve();
  const send = (message: object) => { if (child.stdin!.writable) child.stdin!.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n"); };
  const call = (method: string, params: object) => new Promise<any>((resolve, reject) => {
    if (dead) return reject(dead);
    pending.set(++next, { resolve, reject });
    send({ id: next, method, params });
  });
  const fail = (e: Error) => {
    dead ??= e;
    for (const p of pending.values()) p.reject(dead);
    pending.clear();
  };
  child.on("error", fail);
  child.stdin!.on("error", () => {});
  child.stderr!.on("data", (d) => { errors = (errors + d).slice(-400); });
  child.on("close", (code) => fail(new Error(`the agent exited (${code}) ${errors.replace(/\s+/g, " ").trim()}`)));

  const ask = async (id: unknown, params: any) => {
    const options: { optionId: string; kind: string }[] = params?.options ?? [];
    const title = String(params?.toolCall?.title ?? params?.toolCall?.kind ?? "tool").replace(/\s+/g, " ").slice(0, 200);
    const allowed = !signal.aborted && (await host.permit(title));
    // Only ever once: what is remembered is not decided by the agent.
    const option = options.find((o) => o.kind === (allowed ? "allow_once" : "reject_once"));
    send({ id, result: { outcome: option && !signal.aborted ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } } });
  };

  createInterface({ input: child.stdout!, terminal: false }).on("line", (line) => {
    let m: any;
    try { m = JSON.parse(line); } catch { return; }
    if (m.method === undefined) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p?.reject(new Error(String(m.error.message ?? "ACP error")));
      else p?.resolve(m.result);
    } else if (m.method === "session/update") {
      const u = m.params?.update;
      if (u?.sessionUpdate === "agent_message_chunk" && u.content?.type === "text") host.token(String(u.content.text));
      else if (u?.sessionUpdate === "tool_call") host.tool(`● ${String(u.title ?? u.kind ?? "tool").replace(/\s+/g, " ").slice(0, 120)}`);
      else if (u?.sessionUpdate === "tool_call_update" && u.status === "failed") host.tool("  ⎿ error");
    } else if (m.method === "session/request_permission") {
      questions = questions.then(() => ask(m.id, m.params)).catch(() => {});
    } else if (m.id !== undefined) {
      send({ id: m.id, error: { code: -32601, message: "not supported" } });
    }
  });

  let killer: NodeJS.Timeout | undefined;
  const kill = () => {
    if (process.platform === "win32" && child.pid && child.exitCode === null) spawn("taskkill", ["/t", "/f", "/pid", String(child.pid)], { stdio: "ignore", windowsHide: true });
    else child.kill();
  };
  const stop = () => {
    if (session) send({ method: "session/cancel", params: { sessionId: session } });
    // A moment to wind down, then the process goes.
    killer = setTimeout(() => { fail(new Error("stopped")); kill(); }, 1500);
  };
  signal.addEventListener("abort", stop, { once: true });
  const wait = <T>(p: Promise<T>) => {
    const timer = setTimeout(() => fail(new Error("the agent did not answer the ACP handshake")), 30000);
    return p.finally(() => clearTimeout(timer));
  };
  try {
    await wait(call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } } }));
    session = String((await wait(call("session/new", { cwd, mcpServers: [] })))?.sessionId ?? "");
    signal.throwIfAborted();
    const done = await call("session/prompt", { sessionId: session, prompt: [{ type: "text", text: prompt }] });
    signal.throwIfAborted();
    if (done?.stopReason === "refusal") throw new Error("the model declined this request");
  } finally {
    clearTimeout(killer);
    signal.removeEventListener("abort", stop);
    kill();
  }
}
