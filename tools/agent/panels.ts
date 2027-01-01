/** Linhas das abas Auto, Artifacts, Extensions e Settings: tipo, id e rótulo. */
import { spawn } from "node:child_process";
import { mkdirSync, readdirSync, statSync, writeFileSync, rmSync } from "node:fs";
import path from "node:path";
import { CATALOG, addFromCatalog, scan, toggle } from "./extensions.js";
import { ensure, home, local, prefs, readJson, savePrefs } from "./store.js";
import { nextStep, parseLimit, short, usageRows } from "./usage.js";

export type Reply = { rows: string; open?: string; prompt?: string; message?: string };
type Row = [kind: "h" | "i" | "a" | "d" | "g" | "w" | "e", id: string, label: string];
type Automation = { name: string; prompt?: string; command?: string; everyMinutes?: number };
type Ctx = { root: string; pt: boolean; hasKey: (host: string) => boolean };

const join = (rows: Row[]) => rows.map((r) => r.map((c) => c.replace(/[¦\r\n\t]+/g, " ")).join("¦")).join("\n");
const box = (on: boolean) => (on ? "[x]" : "[ ]");

const sample: { automations: Automation[] } = {
  automations: [
    { name: "Review my changes", prompt: "Review the uncommitted changes and list real problems, most serious first." },
    { name: "Explain this project", prompt: "Explain what this project does and how it is organised." },
    { name: "Git status", command: "git status --short", everyMinutes: 10 },
  ],
};

function automations(root: string) {
  const out: (Automation & { id: string; file: string })[] = [];
  for (const file of [path.join(local(root), "automations.json"), path.join(home(), "automations.json")]) {
    const list = readJson<{ automations?: Automation[] }>(file, {}).automations || [];
    for (const a of list) out.push({ ...a, file, id: `${file}:${a.name}:${a.command || a.prompt}` });
  }
  return out;
}

export function artifactsDir(root: string) {
  return path.join(local(root), "artifacts");
}

function artifacts(root: string) {
  try {
    const dir = artifactsDir(root);
    return readdirSync(dir)
      .map((name) => ({ name, file: path.join(dir, name), info: statSync(path.join(dir, name)) }))
      .filter((a) => a.info.isFile())
      .sort((a, b) => b.info.mtimeMs - a.info.mtimeMs);
  } catch { return []; }
}

function runCommand(root: string, a: Automation) {
  return new Promise<string>((resolve) => {
    const child = spawn(a.command!, { cwd: root, shell: true, windowsHide: true });
    let out = "";
    const timer = setTimeout(() => child.kill(), 120000);
    child.stdout.on("data", (c) => (out += c));
    child.stderr.on("data", (c) => (out += c));
    child.on("close", (code) => {
      clearTimeout(timer);
      mkdirSync(artifactsDir(root), { recursive: true });
      const file = path.join(artifactsDir(root), a.name.replace(/[^\w.-]+/g, "-").toLowerCase() + ".log");
      writeFileSync(file, `$ ${a.command}\n${new Date().toISOString()} exit ${code}\n\n${out.slice(0, 200000)}`, "utf8");
      resolve(file);
    });
  });
}

const timers = new Map<string, NodeJS.Timeout>();

/** As agendadas rodam enquanto o OpenBuild está aberto. */
export function schedule(root: string) {
  const enabled = prefs().scheduled;
  for (const t of timers.values()) clearInterval(t);
  timers.clear();
  for (const a of automations(root)) {
    if (a.command && a.everyMinutes && enabled[a.id]) {
      timers.set(a.id, setInterval(() => void runCommand(root, a), Math.max(a.everyMinutes, 1) * 60000));
    }
  }
}

export function stopSchedules() {
  for (const t of timers.values()) clearInterval(t);
}

function rowsOf(view: string, ctx: Ctx): Row[] {
  const { root, pt } = ctx;
  const t = (en: string, br: string) => (pt ? br : en);
  const rows: Row[] = [];
  if (view === "usage") return usageRows(pt);
  if (view === "auto") {
    const list = automations(root);
    const on = prefs().scheduled;
    rows.push(["h", "", t("AUTOMATIONS  (click to run)", "AUTOMAÇÕES  (clique para rodar)")]);
    for (const a of list) {
      rows.push(["i", `run:${a.id}`, `▸ ${a.name}  —  ${a.command ? "$ " + a.command : a.prompt}`]);
      if (a.command && a.everyMinutes) rows.push(["a", `every:${a.id}`, `    ${box(!!on[a.id])} ${t("run every", "rodar a cada")} ${a.everyMinutes} min`]);
    }
    if (!list.length) rows.push(["d", "", t("No automations yet.", "Nenhuma automação ainda.")]);
    rows.push(["h", "", ""], ["a", "auto-edit:project", t("+ Edit this project's automations", "+ Editar as automações do projeto")]);
    rows.push(["a", "auto-edit:user", t("+ Edit my automations (all projects)", "+ Editar minhas automações (todos os projetos)")]);
  } else if (view === "artifacts") {
    const list = artifacts(root);
    rows.push(["h", "", t(`ARTIFACTS  ${list.length}  (click to preview)`, `ARTIFACTS  ${list.length}  (clique para ver)`)]);
    for (const a of list.slice(0, 100)) {
      const mark = /\.(png|jpe?g|gif|bmp)$/i.test(a.name) ? "▣" : /\.(html?|svg)$/i.test(a.name) ? "◈" : /\.(md|txt|log)$/i.test(a.name) ? "≡" : "◇";
      const size = a.info.size < 1024 ? `${a.info.size} B` : `${Math.ceil(a.info.size / 1024)} KB`;
      rows.push(["i", `view:${a.file}`, `${mark} ${(a.name.length > 24 ? a.name.slice(0, 23) + "…" : a.name.padEnd(24))} ${size.padStart(8)}   ${a.info.mtime.toLocaleString(pt ? "pt-BR" : "en-US", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}`]);
    }
    if (!list.length) rows.push(["d", "", t("Ask the agent for a report, page or diagram: it is saved here.", "Peça ao agente um relatório, página ou diagrama: fica salvo aqui.")]);
    else rows.push(["h", "", ""], ["a", `external:${list[0].file}`, t("↗ Open the newest in its app (HTML opens the browser)", "↗ Abrir o mais novo no programa dele (HTML abre o navegador)")]);
  } else if (view === "extensions") {
    const all = scan(root);
    const where = { user: t("user", "usuário"), project: t("project", "projeto"), plugin: "plugin" };
    const section = (title: string, items: { id: string; name: string; on: boolean; where: keyof typeof where }[], empty: string) => {
      rows.push(["h", "", title]);
      for (const i of items) rows.push(["i", `toggle:${i.id}`, `${box(i.on)} ${i.name}  · ${where[i.where]}`]);
      if (!items.length) rows.push(["d", "", empty]);
      rows.push(["h", "", ""]);
    };
    section(t("MCP SERVERS", "SERVIDORES MCP"), all.mcp, t("None yet: add one below", "Nenhum ainda: adicione abaixo"));
    rows.push(["h", "", t("MARKETPLACE  (click to add an open source MCP server)", "MARKETPLACE  (clique para adicionar um servidor MCP open source)")]);
    for (const c of CATALOG.filter((c) => !all.mcp.some((m) => m.name === c.name))) rows.push(["a", `add:${c.name}`, `+ ${c.name}  —  ${c.about}`]);
    rows.push(["a", "cfg:mcp", t("Edit mcp.json", "Editar mcp.json")], ["a", "cfg:hooks", t("Edit hooks.json", "Editar hooks.json")]);
    rows.push(["h", "", ""]);
    section("HOOKS", all.hooks, t("None yet: edit hooks.json below", "Nenhum ainda: edite o hooks.json abaixo"));
    section("PLUGINS", all.plugins, t("A plugin is a folder in ~/.openbuild/plugins with skills/, mcp.json, hooks.json", "Plugin é uma pasta em ~/.openbuild/plugins com skills/, mcp.json, hooks.json"));
    section("SKILLS", all.skills, t("Put SKILL.md folders in ~/.openbuild/skills", "Coloque pastas com SKILL.md em ~/.openbuild/skills"));
  } else {
    const p = prefs();
    rows.push(["h", "", t("AGENT", "AGENTE")]);
    rows.push(["a", "set:defaultMode", `${t("Mode on startup", "Modo ao abrir")}: ${p.defaultMode}`]);
    rows.push(["a", "set:maxSteps", `${t("Tool steps per answer", "Passos de ferramenta por resposta")}: ${p.maxSteps}`]);
    rows.push(["a", "set:suggest", `${box(p.suggest !== false)} ${t("AI suggestions while typing (sends code to the provider)", "Sugestões de IA ao digitar (envia código ao provedor)")}`]);
    rows.push(["a", "set:instructions", `${box(p.instructions)} ${t("Send AGENTS.md / CLAUDE.md to the agent", "Enviar AGENTS.md / CLAUDE.md ao agente")}`]);
    rows.push(["h", "", ""], ["h", "", t("WEB", "WEB")]);
    rows.push(["a", "ui:firecrawl", `Firecrawl: ${process.env.FIRECRAWL_URL || (ctx.hasKey("firecrawl") ? t("key saved", "chave salva") : t("click to paste a key", "clique para colar a chave"))}`]);
    rows.push(["d", "", `SearXNG: ${process.env.SEARXNG_URL || t("set SEARXNG_URL to use your own", "defina SEARXNG_URL para usar o seu")}`]);
    rows.push(["h", "", ""], ["h", "", t("CONFIG FILES", "ARQUIVOS DE CONFIGURAÇÃO")]);
    for (const [id, name] of [["providers", "providers.json"], ["lsp", "lsp-servers.json"], ["mcp", "mcp.json"], ["hooks", "hooks.json"]]) rows.push(["a", `cfg:${id}`, name]);
  }
  return rows;
}

export async function panel(view: string, action: string, ctx: Ctx, appRoot: string): Promise<Reply> {
  const { root, pt } = ctx;
  const at = action.indexOf(":");
  const verb = action.slice(0, at), arg = action.slice(at + 1);
  const reply: Reply = { rows: "" };
  if (verb === "toggle") toggle(root, arg);
  else if (verb === "add") {
    addFromCatalog(arg);
    reply.message = pt ? `${arg} adicionado; é baixado pelo npx na próxima mensagem` : `${arg} added; npx downloads it on your next message`;
  } else if (verb === "run") {
    const a = automations(root).find((x) => x.id === arg);
    if (a?.prompt) reply.prompt = a.prompt;
    else if (a?.command) reply.open = await runCommand(root, a);
  } else if (verb === "every") {
    const p = prefs();
    p.scheduled[arg] = !p.scheduled[arg];
    savePrefs(p);
    schedule(root);
  } else if (verb === "auto-edit") {
    reply.open = arg === "project" ? ensure(path.join(local(root), "automations.json"), sample) : ensure(path.join(home(), "automations.json"), sample);
  } else if (verb === "file") reply.open = arg;
  else if (verb === "external") {
    // Sem shell: o caminho não vira comando.
    spawn("explorer.exe", [arg], { detached: true, stdio: "ignore" }).unref();
  } else if (verb === "delete") {
    // Só apaga o que está dentro da pasta de artifacts.
    const file = path.resolve(arg);
    if (path.dirname(file).toLowerCase() === path.resolve(artifactsDir(root)).toLowerCase()) {
      rmSync(file, { force: true });
      reply.message = pt ? "artifact apagado" : "artifact deleted";
    } else reply.message = pt ? "só artifacts podem ser apagados aqui" : "only artifacts can be deleted here";
  } else if (verb === "limit") {
    const [which, ...rest] = arg.trim().split(/\s+/);
    const session = which === "session";
    const value = parseLimit(session || which === "day" ? rest.join("") : arg);
    if (Number.isNaN(value)) reply.message = pt ? "use /limit 750k, /limit session 200k ou /limit off" : "use /limit 750k, /limit session 200k or /limit off";
    else {
      const p = prefs();
      if (session) p.sessionLimit = value;
      else p.dailyLimit = value;
      savePrefs(p);
      const name = session ? (pt ? "limite da sessão" : "session limit") : pt ? "limite diário" : "daily limit";
      reply.message = `${name}: ${value ? short(value) : pt ? "desligado" : "off"}`;
    }
  } else if (verb === "cfg") {
    if (arg === "mcp") reply.open = ensure(path.join(home(), "mcp.json"), { mcpServers: {} });
    else if (arg === "hooks") reply.open = ensure(path.join(home(), "hooks.json"), { PreToolUse: [], PostToolUse: [] });
    else reply.open = path.join(appRoot, "config", arg === "lsp" ? "lsp-servers.json" : "providers.json");
  } else if (verb === "set") {
    const p = prefs();
    if (arg === "maxSteps") p.maxSteps = p.maxSteps >= 100 ? 15 : p.maxSteps >= 60 ? 100 : p.maxSteps >= 30 ? 60 : 30;
    if (arg === "dailyLimit") p.dailyLimit = nextStep(p.dailyLimit);
    if (arg === "sessionLimit") p.sessionLimit = nextStep(p.sessionLimit);
    if (arg === "suggest") p.suggest = p.suggest === false;
    if (arg === "instructions") p.instructions = !p.instructions;
    if (arg === "defaultMode") p.defaultMode = p.defaultMode === "ask" ? "auto" : p.defaultMode === "auto" ? "plan" : "ask";
    savePrefs(p);
  }
  reply.rows = join(rowsOf(view, ctx));
  return reply;
}
