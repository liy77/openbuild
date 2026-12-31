/** Cliente MCP mínimo por stdio (JSON-RPC, uma mensagem por linha). */
import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export type McpSpec = { command: string; args?: string[]; env?: Record<string, string> };
export type McpTool = { name: string; description?: string; inputSchema?: Record<string, unknown> };

export class McpServer {
  private child: ChildProcess;
  private pending = new Map<number, { resolve(v: any): void; reject(e: Error): void }>();
  private next = 1;
  tools: McpTool[] = [];

  constructor(spec: McpSpec, cwd: string) {
    // No Windows, npx e afins são .cmd e só rodam pelo cmd.
    const win = process.platform === "win32";
    const argv = [spec.command, ...(spec.args || [])];
    this.child = spawn(win ? "cmd" : argv[0], win ? ["/d", "/s", "/c", ...argv] : argv.slice(1), {
      cwd, env: { ...process.env, ...spec.env }, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    const fail = (why: string) => {
      for (const p of this.pending.values()) p.reject(new Error(why));
      this.pending.clear();
    };
    this.child.on("error", (e) => fail(e.message));
    this.child.on("exit", () => fail("server stopped"));
    this.child.stdin!.on("error", () => {});
    createInterface({ input: this.child.stdout! }).on("line", (line) => {
      let msg: any;
      try { msg = JSON.parse(line); } catch { return; }
      const wait = this.pending.get(msg.id);
      if (!wait) return;
      this.pending.delete(msg.id);
      if (msg.error) wait.reject(new Error(msg.error.message || "mcp error"));
      else wait.resolve(msg.result);
    });
  }

  private send(message: unknown) {
    this.child.stdin!.write(JSON.stringify(message) + "\n");
  }

  request(method: string, params: unknown, timeout = 90000) {
    const id = this.next++;
    return new Promise<any>((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`timeout: ${method}`)); }, timeout);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  async start() {
    await this.request("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "openbuild", version: "0.2.0" } });
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" });
    this.tools = (await this.request("tools/list", {})).tools || [];
  }

  async call(name: string, args: unknown) {
    const r = await this.request("tools/call", { name, arguments: args });
    const text = (r.content || []).map((c: any) => c.text ?? `[${c.type}]`).join("\n").slice(0, 30000);
    if (r.isError) throw new Error(text || "tool failed");
    return text || "(empty)";
  }

  stop() {
    if (process.platform === "win32" && this.child.pid) spawn("taskkill", ["/pid", String(this.child.pid), "/t", "/f"], { windowsHide: true, stdio: "ignore" });
    else this.child.kill();
  }
}
