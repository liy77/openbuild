/** Ferramentas do agente: arquivos, busca, shell e web. */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { autoFormat } from "./format.js";
import { browserTarget } from "./browser.js";
import { locate } from "./repos.js";

/** "edits" writes files without asking, and still asks for the rest. */
export type Mode = "plan" | "ask" | "edits" | "auto";
export type ToolSpec = { name: string; description: string; parameters: Record<string, unknown>; risky?: boolean; /** PNG (base64) left by the last call, for models that see. */ image?: () => string | undefined };
export type ToolContext = { root: string; firecrawlKey: string; signal: AbortSignal };

const str = (description: string) => ({ type: "string", description });
const obj = (properties: Record<string, unknown>, required: string[]) => ({ type: "object", properties, required });

export const TOOLS: ToolSpec[] = [
  { name: "read_file", description: "Read a text file of the workspace, with line numbers.", parameters: obj({ path: str("Path relative to the workspace"), offset: { type: "integer" }, limit: { type: "integer" } }, ["path"]) },
  { name: "list_dir", description: "List a directory of the workspace.", parameters: obj({ path: str("Directory, '.' for the root") }, ["path"]) },
  { name: "glob", description: "Find files by glob pattern (ripgrep syntax).", parameters: obj({ pattern: str("e.g. **/*.mika"), path: str("Folder to search; default is the workspace") }, ["pattern"]) },
  { name: "grep", description: "Search file contents with a regular expression (ripgrep).", parameters: obj({ pattern: str("Regex"), glob: str("Optional file filter"), path: str("Folder to search; default is the workspace") }, ["pattern"]) },
  { name: "edit_file", description: "Replace one exact, unique piece of text in a file. Read the file first.", parameters: obj({ path: str("File"), old_text: str("Exact existing text"), new_text: str("Replacement") }, ["path", "old_text", "new_text"]), risky: true },
  { name: "write_file", description: "Create or overwrite a file.", parameters: obj({ path: str("File"), content: str("Full content") }, ["path", "content"]), risky: true },
  { name: "run_command", description: process.platform === "win32" ? "Run a PowerShell command in the workspace." : "Run a shell command in the workspace.", parameters: obj({ command: str("Command line") }, ["command"]), risky: true },
  { name: "create_artifact", description: "Save a deliverable for the user (report, HTML page, diagram, data) to the Artifacts tab.", parameters: obj({ name: str("File name with extension"), content: str("Full content") }, ["name", "content"]) },
  { name: "web_search", description: "Search the web. Returns titles, URLs and snippets.", parameters: obj({ query: str("Search query") }, ["query"]) },
  { name: "web_fetch", description: "Download a web page as markdown.", parameters: obj({ url: str("http(s) URL") }, ["url"]) },
];

const GROUP: Record<string, string> = {
  read_file: "read", list_dir: "read", glob: "read", grep: "read",
  edit_file: "write", write_file: "write", create_artifact: "write",
  run_command: "shell", web_search: "web", web_fetch: "web",
  browser_open: "web", browser_read: "web", browser_click: "web", browser_type: "web", browser_screenshot: "web",
};
/** The permission group of a tool; what extensions bring is "ext". */
export const groupOf = (name: string) => GROUP[name] ?? "ext";

/** The change a write would make, as a ```diff block, so it is seen before it is allowed. */
export function diffOf(name: string, input: Record<string, any>, root: string) {
  if (name !== "edit_file" && name !== "write_file") return "";
  const lines = (s: unknown) => String(s ?? "").replace(/\r/g, "").replace(/\n$/, "").split("\n");
  let before: string[] = [];
  let after: string[] = [];
  let at = 1;
  try {
    const file = inside(root, input.path);
    const current = existsSync(file) ? readFileSync(file, "utf8").replace(/\r/g, "") : "";
    if (name === "edit_file") {
      const old = String(input.old_text ?? "").replace(/\r/g, "");
      const found = current.indexOf(old);
      if (!old || found < 0) return "";
      at = current.slice(0, found).split("\n").length;
      before = lines(old);
      after = lines(input.new_text);
    } else {
      before = current ? lines(current) : [];
      after = lines(input.content);
    }
  } catch {
    return "";
  }
  // Only what differs: equal lines at both ends are left out.
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const gone = before.slice(head, before.length - tail);
  const added = after.slice(head, after.length - tail);
  const cut = (list: string[], mark: string) => [...list.slice(0, 20).map((l) => `${mark} ${l}`), ...(list.length > 20 ? [`${mark} … ${list.length - 20} more lines`] : [])];
  return ["```diff", `@@ ${String(input.path)} line ${at + head}  +${added.length} -${gone.length}`, ...cut(gone, "-"), ...cut(added, "+"), "```"].join("\n");
}

export function toolsFor(mode: Mode) {
  return mode === "plan" ? TOOLS.filter((t) => !t.risky) : TOOLS;
}

export function describe(name: string, input: Record<string, unknown>) {
  const main = input.command ?? (name === "grep" || name === "glob" ? input.pattern : input.path) ?? input.pattern ?? input.query ?? input.url ?? (name === "task" ? `${input.agent}: ${input.description}` : name === "code" ? input.description ?? "" : "");
  if (name === "browser_click") return `${name} ${browserTarget(input.ref)}`.slice(0, 200);
  if (name === "browser_type") return `${name} "${String(input.text).replace(/\s+/g, " ").slice(0, 60)}"${input.submit ? " + Enter" : ""} into ${browserTarget(input.ref)}`.slice(0, 240);
  return `${name} ${String(main).replace(/\s+/g, " ")}`.slice(0, 160);
}

const clip = (s: string, n = 30000) => (s.length <= n ? s : s.slice(0, n) + `\n… (${s.length - n} more characters)`);

/** Nothing leaves the workspace and the extra folders the user added. */
function inside(root: string, p: unknown) {
  const found = locate(root, p);
  if (!found) throw new Error("path is outside the workspace");
  return found.full;
}

/** The folder a search starts in, and a header when it is not the workspace. */
function searched(root: string, p: unknown): [string, string] {
  const dir = p ? inside(root, p) : root;
  return [dir, path.relative(root, dir) ? `(paths relative to ${dir})\n` : ""];
}

function run(cmd: string, args: string[], cwd: string, signal: AbortSignal, timeout = 120000) {
  return new Promise<string>((resolve) => {
    let out = "";
    const child = spawn(cmd, args, { cwd, windowsHide: true, signal, stdio: ["ignore", "pipe", "pipe"] });
    const timer = setTimeout(() => child.kill(), timeout);
    const add = (c: Buffer) => { if (out.length < 200000) out += c.toString(); };
    child.stdout.on("data", add);
    child.stderr.on("data", add);
    child.on("error", (e) => { clearTimeout(timer); resolve(`error: ${e.message}`); });
    child.on("close", (code) => { clearTimeout(timer); resolve(code === 0 ? out : `${out}\n(exit code ${code})`); });
  });
}

const text = (html: string) =>
  html.replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, " ")
    .replace(/<\/(p|div|li|h\d|tr)>|<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/&amp;/g, "&")
    .replace(/[ \t]+/g, " ").replace(/\n\s*\n+/g, "\n\n").trim();

/** Firecrawl na nuvem (com chave) ou auto-hospedado (FIRECRAWL_URL). */
function firecrawl(ctx: ToolContext) {
  const base = process.env.FIRECRAWL_URL || (ctx.firecrawlKey ? "https://api.firecrawl.dev" : "");
  if (!base) return null;
  return async (route: string, body: unknown) => {
    const res = await fetch(`${base.replace(/\/$/, "")}/v1/${route}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(ctx.firecrawlKey ? { Authorization: `Bearer ${ctx.firecrawlKey}` } : {}) },
      body: JSON.stringify(body),
      signal: ctx.signal,
    });
    if (!res.ok) throw new Error(`firecrawl ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as any;
  };
}

async function webSearch(query: string, ctx: ToolContext) {
  const fc = firecrawl(ctx);
  if (fc) {
    const r = await fc("search", { query, limit: 8 });
    return (r.data || []).map((d: any) => `${d.title}\n${d.url}\n${d.description || ""}`).join("\n\n") || "no results";
  }
  if (process.env.SEARXNG_URL) {
    const res = await fetch(`${process.env.SEARXNG_URL.replace(/\/$/, "")}/search?format=json&q=${encodeURIComponent(query)}`, { signal: ctx.signal });
    const r = (await res.json()) as any;
    return (r.results || []).slice(0, 8).map((d: any) => `${d.title}\n${d.url}\n${d.content || ""}`).join("\n\n") || "no results";
  }
  throw new Error("web search needs Firecrawl (/firecrawl <key> or FIRECRAWL_URL) or a SearXNG server (SEARXNG_URL)");
}

async function webFetch(url: string, ctx: ToolContext) {
  if (!/^https?:\/\//i.test(url)) throw new Error("only http(s) URLs");
  const fc = firecrawl(ctx);
  if (fc) {
    const r = await fc("scrape", { url, formats: ["markdown"] });
    return clip(r.data?.markdown || "empty page");
  }
  const res = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0" }, signal: ctx.signal });
  if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
  const body = await res.text();
  return clip(/html/.test(res.headers.get("content-type") || "") ? text(body) : body);
}

export async function execute(name: string, input: Record<string, any>, ctx: ToolContext): Promise<string> {
  const { root, signal } = ctx;
  if (name === "read_file") {
    const lines = readFileSync(inside(root, input.path), "utf8").split(/\r?\n/);
    const from = Math.max(Number(input.offset) || 1, 1);
    const limit = Number(input.limit) || 2000;
    return clip(lines.slice(from - 1, from - 1 + limit).map((l, i) => `${from + i}\t${l}`).join("\n"));
  }
  if (name === "list_dir") {
    const dir = inside(root, input.path);
    return readdirSync(dir).map((n) => (statSync(path.join(dir, n)).isDirectory() ? n + "/" : n)).join("\n") || "(empty)";
  }
  if (name === "glob") {
    const [dir, head] = searched(root, input.path);
    const out = await run("rg", ["--files", "-g", String(input.pattern)], dir, signal);
    return out ? clip(head + out) : "no files";
  }
  if (name === "grep") {
    const args = ["--line-number", "--no-heading", "--max-count", "50"];
    if (input.glob) args.push("-g", String(input.glob));
    const [dir, head] = searched(root, input.path);
    const out = await run("rg", [...args, "-e", String(input.pattern), "."], dir, signal);
    return out ? clip(head + out) : "no matches";
  }
  if (name === "edit_file") {
    const file = inside(root, input.path);
    const before = readFileSync(file, "utf8");
    const crlf = before.includes("\r\n");
    const fix = (s: string) => (crlf ? s.replace(/\r?\n/g, "\r\n") : s);
    const old = fix(String(input.old_text));
    const count = old ? before.split(old).length - 1 : 0;
    if (count !== 1) throw new Error(`old_text must match exactly once, matched ${count} times`);
    writeFileSync(file, before.replace(old, () => fix(String(input.new_text))), "utf8");
    return "edited" + (await autoFormat(file, locate(root, file)!.repo, signal));
  }
  if (name === "write_file") {
    const file = inside(root, input.path);
    const existed = existsSync(file);
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, String(input.content), "utf8");
    return (existed ? "overwritten" : "created") + (await autoFormat(file, locate(root, file)!.repo, signal));
  }
  if (name === "create_artifact") {
    const dir = inside(root, ".openbuild/artifacts");
    mkdirSync(dir, { recursive: true });
    const file = path.basename(String(input.name));
    writeFileSync(path.join(dir, file), String(input.content), "utf8");
    return `saved .openbuild/artifacts/${file}`;
  }
  if (name === "run_command") {
    const argv = process.platform === "win32"
      ? ["powershell", "-NoProfile", "-NonInteractive", "-Command", String(input.command)]
      : ["sh", "-c", String(input.command)];
    return clip(await run(argv[0], argv.slice(1), root, signal)) || "(no output)";
  }
  if (name === "web_search") return webSearch(String(input.query), ctx);
  if (name === "web_fetch") return webFetch(String(input.url), ctx);
  throw new Error(`unknown tool ${name}`);
}
