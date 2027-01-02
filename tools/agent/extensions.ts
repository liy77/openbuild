/**
 * Skills, servidores MCP, hooks e plugins.
 * O que é do usuário vem ligado; o que vem de um projeto só roda depois que o
 * usuário liga, porque um repositório qualquer não pode executar comandos.
 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { commandsOf } from "./commands.js";
import { McpServer, type McpSpec } from "./mcp.js";
import { home, local, prefs, readJson, savePrefs, writeJson } from "./store.js";
import type { ToolSpec } from "./tools.js";

type Item = { id: string; name: string; on: boolean; where: "user" | "project" | "plugin" };
export type Skill = Item & { description: string; file: string };
export type Mcp = Item & { spec: McpSpec };
export type Hook = Item & { event: "PreToolUse" | "PostToolUse"; matcher: string; command: string };
export type Plugin = Item & { dir: string };

export const CATALOG: { name: string; about: string; spec: McpSpec }[] = [
  { name: "playwright", about: "drive a real browser", spec: { command: "npx", args: ["-y", "@playwright/mcp@latest"] } },
  { name: "chrome-devtools", about: "inspect and debug pages", spec: { command: "npx", args: ["-y", "chrome-devtools-mcp@latest"] } },
  { name: "context7", about: "up to date library docs", spec: { command: "npx", args: ["-y", "@upstash/context7-mcp"] } },
  { name: "firecrawl", about: "scrape and crawl sites (needs FIRECRAWL_API_KEY)", spec: { command: "npx", args: ["-y", "firecrawl-mcp"] } },
  { name: "memory", about: "notes that survive sessions", spec: { command: "npx", args: ["-y", "@modelcontextprotocol/server-memory"] } },
  { name: "sequential-thinking", about: "step by step reasoning", spec: { command: "npx", args: ["-y", "@modelcontextprotocol/server-sequential-thinking"] } },
];

const dirs = (dir: string) => {
  try { return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory() || e.isSymbolicLink()).map((e) => path.join(dir, e.name)); }
  catch { return []; }
};

export function scan(root: string) {
  const enabled = prefs().enabled;
  const on = (id: string, byDefault: boolean) => enabled[id] ?? byDefault;

  const plugins: Plugin[] = [];
  for (const [where, base] of [["user", path.join(home(), "plugins")], ["project", path.join(local(root), "plugins")]] as const) {
    for (const dir of dirs(base)) {
      const id = `plugin:${dir}`;
      plugins.push({ id, name: path.basename(dir), dir, where, on: on(id, where === "user") });
    }
  }

  const skills: Skill[] = [];
  const skillRoots: [Skill["where"], string][] = [
    ["project", path.join(local(root), "skills")],
    ["project", path.join(root, ".claude", "skills")],
    ["project", path.join(root, ".agents", "skills")],
    ["user", path.join(home(), "skills")],
    ["user", path.join(homedir(), ".claude", "skills")],
    ["user", path.join(homedir(), ".agents", "skills")],
    ...plugins.filter((p) => p.on).map((p) => ["plugin", path.join(p.dir, "skills")] as [Skill["where"], string]),
  ];
  for (const [where, base] of skillRoots) {
    for (const dir of dirs(base)) {
      const file = path.join(dir, "SKILL.md");
      if (!existsSync(file) || skills.some((s) => s.name === path.basename(dir))) continue;
      const head = readFileSync(file, "utf8").slice(0, 3000);
      const description = /^description:\s*(.+)$/m.exec(head)?.[1]?.trim().replace(/^["']|["']$/g, "") || "";
      const id = `skill:${file}`;
      // Uma skill é só texto: a do projeto também vem ligada.
      skills.push({ id, name: path.basename(dir), file, description, where, on: on(id, true) });
    }
  }

  const mcp: Mcp[] = [];
  const hooks: Hook[] = [];
  const sources: [Item["where"], string, string][] = [
    ["user", path.join(home(), "mcp.json"), path.join(home(), "hooks.json")],
    ["project", path.join(root, ".mcp.json"), path.join(local(root), "hooks.json")],
    ...plugins.filter((p) => p.on).map((p) => ["plugin", path.join(p.dir, "mcp.json"), path.join(p.dir, "hooks.json")] as [Item["where"], string, string]),
  ];
  for (const [where, mcpFile, hookFile] of sources) {
    const servers = readJson<{ mcpServers?: Record<string, McpSpec> }>(mcpFile, {}).mcpServers || {};
    for (const [name, spec] of Object.entries(servers)) {
      // O comando entra no id: se o projeto trocar o comando, desliga de novo.
      const id = `mcp:${mcpFile}:${name}:${spec.command} ${(spec.args || []).join(" ")}`;
      if (spec.command) mcp.push({ id, name, spec, where, on: on(id, where !== "project") });
    }
    const groups = readJson<Record<string, { matcher?: string; command: string }[]>>(hookFile, {});
    for (const event of ["PreToolUse", "PostToolUse"] as const) {
      for (const h of groups[event] || []) {
        const id = `hook:${hookFile}:${event}:${h.matcher || ""}:${h.command}`;
        hooks.push({ id, name: `${event} ${h.matcher || "*"}: ${h.command}`, event, matcher: h.matcher || "", command: h.command, where, on: on(id, where !== "project") });
      }
    }
  }
  return { skills, mcp, hooks, plugins, commands: commandsOf(root, plugins) };
}

export function toggle(root: string, id: string) {
  const all = scan(root);
  const item = [...all.skills, ...all.mcp, ...all.hooks, ...all.plugins, ...all.commands].find((i) => i.id === id);
  if (!item) return;
  const p = prefs();
  p.enabled[id] = !item.on;
  savePrefs(p);
}

export function addFromCatalog(name: string) {
  const entry = CATALOG.find((c) => c.name === name);
  if (!entry) return;
  const file = path.join(home(), "mcp.json");
  const cfg = readJson<{ mcpServers?: Record<string, McpSpec> }>(file, {});
  cfg.mcpServers = { ...cfg.mcpServers, [name]: entry.spec };
  writeJson(file, cfg);
}

const running = new Map<string, McpServer>();

export function stopAll() {
  for (const s of running.values()) s.stop();
  running.clear();
}

/** Ferramentas que as extensões ligadas dão ao agente. */
export async function toolsOf(root: string, note: (line: string) => void) {
  const all = scan(root);
  const specs: ToolSpec[] = [];
  const calls = new Map<string, (input: any) => Promise<string>>();

  const skills = all.skills.filter((s) => s.on);
  if (skills.length) {
    specs.push({ name: "load_skill", description: "Read a skill's instructions before doing a task it covers.", parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] } });
    calls.set("load_skill", async (input) => {
      const s = skills.find((x) => x.name === input.name);
      if (!s) throw new Error("no such skill");
      return `Skill folder: ${path.dirname(s.file)}\n\n${readFileSync(s.file, "utf8").slice(0, 30000)}`;
    });
  }
  for (const m of all.mcp.filter((x) => x.on)) {
    try {
      let server = running.get(m.id);
      if (!server) {
        server = new McpServer(m.spec, root);
        await server.start();
        running.set(m.id, server);
      }
      const s = server;
      for (const t of s.tools) {
        const name = `mcp__${m.name}__${t.name}`.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64);
        specs.push({ name, description: (t.description || t.name).slice(0, 1000), parameters: t.inputSchema || { type: "object", properties: {} }, risky: true });
        calls.set(name, (input) => s.call(t.name, input));
      }
    } catch (e) {
      note(`✗ MCP ${m.name}: ${(e as Error).message}`);
    }
  }
  const summary = skills.map((s) => `- ${s.name}: ${s.description.slice(0, 200)}`).join("\n").slice(0, 6000);
  return { specs, calls, hooks: all.hooks.filter((h) => h.on), skillList: summary };
}

/** Código 2 num PreToolUse bloqueia a chamada; o stderr vira o motivo. */
export async function runHooks(hooks: Hook[], event: Hook["event"], tool: string, input: unknown, root: string) {
  for (const h of hooks) {
    if (h.event !== event || (h.matcher && !new RegExp(`^(${h.matcher})$`).test(tool))) continue;
    const { code, err } = await new Promise<{ code: number; err: string }>((resolve) => {
      const child = spawn(h.command, { cwd: root, shell: true, windowsHide: true });
      let err = "";
      const timer = setTimeout(() => child.kill(), 30000);
      child.stderr.on("data", (c) => (err += c));
      child.stdout.resume();
      child.stdin.on("error", () => {});
      child.on("error", (e) => resolve({ code: 1, err: e.message }));
      child.on("close", (code) => { clearTimeout(timer); resolve({ code: code ?? 1, err }); });
      child.stdin.end(JSON.stringify({ hook_event_name: event, tool_name: tool, tool_input: input }));
    });
    if (code === 2 && event === "PreToolUse") throw new Error(`blocked by hook: ${err.trim().slice(0, 300)}`);
  }
}
