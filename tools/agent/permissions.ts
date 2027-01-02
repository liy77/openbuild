/**
 * Permission rules of a project: allow, ask or deny by tool and resource; the last match wins.
 * They live in ~/.openbuild/permissions, never in the project, so a cloned repository
 * cannot grant itself anything. With no matching rule the chat mode decides, as before.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { home, writeJson } from "./store.js";
import { browserTarget } from "./browser.js";
import { locate, reposDir } from "./repos.js";
import { ownerOf } from "./worktrees.js";

export type Effect = "allow" | "ask" | "deny";
/**
 * `tool` may end in "*". `resource` is a command or text ("git status *" is a prefix), a path glob
 * ("src/**") or a URL glob; "*" or nothing is any. `exact` turns the wildcards off.
 */
export type Rule = { tool: string; resource?: string; effect: Effect; exact?: boolean };

const win = process.platform === "win32";
const PATH_TOOLS = new Set(["read_file", "list_dir", "edit_file", "write_file", "create_artifact"]);
const WRITES = new Set(["edit_file", "write_file", "create_artifact"]);

function real(file: string): string {
  try { return realpathSync.native(file); } catch {
    const up = path.dirname(file);
    return up === file ? file : path.join(real(up), path.basename(file));
  }
}

const dir = () => path.join(home(), "permissions");
export function rulesFile(root: string) {
  const full = real(path.resolve(ownerOf(root)));
  const key = createHash("sha256").update(win ? full.toLowerCase() : full).digest("hex").slice(0, 24);
  return path.join(dir(), `${key}.json`);
}

/** null when the file exists and cannot be read: then nothing is taken for granted. */
export function loadRules(root: string): Rule[] | null {
  const file = rulesFile(root);
  if (!existsSync(file)) return [];
  try {
    const rules = JSON.parse(readFileSync(file, "utf8")).rules as Rule[];
    const valid = (r: Rule) => typeof r?.tool === "string" && ["allow", "ask", "deny"].includes(r.effect) && (r.resource === undefined || typeof r.resource === "string");
    return Array.isArray(rules) && rules.every(valid) ? rules : null;
  } catch {
    return null;
  }
}

/** What a call acts on. Paths give two forms: as written and with links resolved. */
function resources(tool: string, input: Record<string, any>, root: string): string[] {
  if (PATH_TOOLS.has(tool)) {
    const target = tool === "create_artifact" ? path.join(".openbuild/artifacts", path.basename(String(input.name ?? ""))) : String(input.path ?? ".");
    const full = path.resolve(root, target);
    const rel = (from: string, to: string) => path.relative(from, to).replace(/\\/g, "/") || ".";
    return [...new Set([rel(path.resolve(root), full), rel(real(path.resolve(root)), real(full))])];
  }
  if (tool === "run_command") return [String(input.command ?? "")];
  if (tool === "browser_click") return [browserTarget(input.ref)];
  if (tool === "browser_type") return [`${browserTarget(input.ref)} = ${String(input.text)}${input.submit ? " + Enter" : ""}`];
  if (tool === "web_fetch" || tool === "browser_open") {
    try { return [new URL(String(input.url)).href]; } catch { return [String(input.url ?? "")]; }
  }
  if (tool === "web_search") return [String(input.query ?? "")];
  if (tool === "grep" || tool === "glob") return [String(input.pattern ?? "")];
  return [JSON.stringify(input)];
}

const escape = (s: string) => s.replace(/[.+^${}()|[\]\\*?]/g, "\\$&");

/** "**" crosses folders, "*" and "?" stay inside one. */
function pathGlob(pattern: string, fold: boolean) {
  const body = pattern.replace(/\\/g, "/").replace(/^\.\//, "").split(/(\*\*\/|\*\*|\*|\?)/)
    .map((p) => (p === "**/" ? "(?:.*/)?" : p === "**" ? ".*" : p === "*" ? "[^/]*" : p === "?" ? "[^/]" : escape(p))).join("");
  return new RegExp(`^${body}$`, fold ? "is" : "s");
}

/** Anything that lets one command line run more than its first command, or redirect it. */
const COMPOUND = /[;&|<>(){}`$\u0000-\u0008\u000a-\u001f\u0085\u2028\u2029]/;
const parts = (command: string) => command.split(/[;&|(){}`\n\r\u0085\u2028\u2029]+/).map((p) => p.trim()).filter(Boolean);

function matches(rule: Rule, tool: string, value: string): boolean {
  const named = rule.tool.endsWith("*") ? tool.startsWith(rule.tool.slice(0, -1)) : rule.tool === tool;
  if (!named) return false;
  const pattern = rule.resource ?? "*";
  // A rule that restricts is read generously, one that grants strictly.
  const strict = rule.effect === "allow";
  const fold = !strict || (win && PATH_TOOLS.has(tool));
  const norm = (s: string) => (fold ? s.toLowerCase() : s);
  if (rule.exact) return norm(pattern) === norm(value);
  if (pattern === "*") return true;
  if (PATH_TOOLS.has(tool)) return pathGlob(pattern, fold).test(value);
  if (tool === "web_fetch" || tool === "browser_open") return new RegExp(`^${pattern.split("*").map(escape).join(".*")}$`, fold ? "is" : "s").test(value);
  const prefix = pattern.endsWith(" *") ? pattern.slice(0, -2) : "";
  const one = (v: string) => norm(v) === norm(pattern) || (!!prefix && (norm(v) === norm(prefix) || norm(v).startsWith(norm(prefix) + " ")));
  if (tool !== "run_command") return one(value);
  if (strict) return value === pattern || (!COMPOUND.test(value) && one(value.trim()));
  // "a && rm x" does not slip past a rule about rm.
  return [value, ...parts(value)].some((v) => one(v.replace(/\s+/g, " ").trim()));
}

/** The extra folder a file call is in, or "". */
function extraOf(tool: string, input: Record<string, any>, root: string) {
  if (!PATH_TOOLS.has(tool) || tool === "create_artifact") return "";
  try {
    const repo = locate(root, input.path)?.repo ?? "";
    return repo && path.relative(root, repo) ? repo : "";
  } catch { return ""; }
}

/** What the rules say about a call, or "" when none matches. */
export function decide(rules: Rule[], tool: string, input: Record<string, any>, root: string): Effect | "" {
  const values = resources(tool, input, root);
  // In an extra folder, a restriction written as "secret/**" holds for that folder's own paths too.
  const extra = extraOf(tool, input, root);
  const restricted = extra ? [...values, ...resources(tool, input, extra)] : values;
  for (let i = rules.length - 1; i >= 0; i--) {
    const rule = rules[i];
    // Granting needs every form of the resource to match, restricting needs one.
    const hit = rule.effect === "allow" ? values.every((v) => matches(rule, tool, v)) : restricted.some((v) => matches(rule, tool, v));
    if (hit) return rule.effect;
  }
  return "";
}

const within = (folder: string, file: string) => {
  const rel = path.relative(real(folder), real(file));
  return !rel.startsWith("..") && !path.isAbsolute(rel);
};

/**
 * What no rule or mode may open: OpenBuild's own folder holds settings, hooks, servers and these
 * rules, all of which can run commands. Nothing writes the rules; the rest always asks. A command
 * is only judged by its text, so one that names the folder asks too.
 */
function guard(root: string, tool: string, input: Record<string, any>): Effect | "" {
  if (tool === "run_command") return /\.openbuild/i.test(String(input.command)) ? "ask" : "";
  if (tool !== "edit_file" && tool !== "write_file") return "";
  const file = path.resolve(root, String(input.path ?? "."));
  return within(dir(), file) || within(reposDir(), file) ? "deny" : within(home(), file) ? "ask" : "";
}

/** The rules of the project, under what is always guarded. */
export function check(root: string, tool: string, input: Record<string, any>): Effect | "" {
  const held = guard(root, tool, input);
  if (held === "deny") return held;
  const rules = loadRules(root);
  let ruled = rules ? decide(rules, tool, input, root) : "ask";
  // The restrictions an extra folder has as a project of its own still apply; its grants do not.
  const extra = extraOf(tool, input, root);
  if (extra) {
    const theirs = loadRules(extra);
    const full = path.resolve(root, String(input.path));
    const own = theirs ? decide(theirs.filter((r) => r.effect !== "allow"), tool, { ...input, path: full }, extra) : "ask";
    if (own === "deny" || (own === "ask" && ruled !== "deny")) ruled = own;
  }
  return ruled === "deny" ? ruled : held || ruled;
}

/** "Always": allows exactly this call again. Returns the rule, or null if the file is unreadable. */
export function allowAlways(root: string, tool: string, input: Record<string, any>): Rule | null {
  const rules = loadRules(root);
  if (!rules) return null;
  const rule: Rule = { tool, resource: resources(tool, input, root)[0], effect: "allow", exact: true };
  writeJson(rulesFile(root), { project: path.resolve(root), rules: [...rules, rule] });
  return rule;
}

type Asker = {
  permit(line: string): Promise<boolean | "always">;
  tool(line: string): void;
};
/** One question at a time per answer, its child agents included: they share the stop signal. */
const queues = new WeakMap<object, Promise<unknown>>();

/**
 * Whether a call may run: "" to go on, otherwise what to tell the model.
 * `byMode` is whether the chat mode would ask when no rule says otherwise.
 */
export function gate(events: Asker, signal: AbortSignal, root: string, tool: string, input: Record<string, any>, byMode: boolean, line: string, unattended?: boolean): Promise<string> {
  const step = async () => {
    const effect = check(root, tool, input);
    if (effect === "deny") return "A permission rule of this project denies this call.";
    if ((effect === "allow" && !unattended) || (!effect && !byMode)) return "";
    if (signal.aborted) return "The user denied this call.";
    const answer = await events.permit(line);
    if (!answer) return "The user denied this call.";
    if (answer === "always" && !guard(root, tool, input)) {
      const saved = allowAlways(root, tool, input);
      events.tool(saved ? `✓ ${tool}: ${rulesFile(root)}` : `✗ ${rulesFile(root)}`);
    }
    return "";
  };
  const next = (queues.get(signal) ?? Promise.resolve()).then(step, step);
  queues.set(signal, next.catch(() => {}));
  return next;
}
