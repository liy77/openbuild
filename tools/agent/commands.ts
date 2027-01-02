/**
 * Custom slash commands: markdown files in ~/.openbuild/commands and <project>/.openbuild/commands.
 * $ARGUMENTS and $1..$n are replaced by what was typed; !`command` is replaced by its output.
 * Shell in a project file only runs after the user enables it, as with project hooks.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { home, local, prefs } from "./store.js";

export type Command = {
  id: string;
  name: string;
  on: boolean;
  where: "user" | "project" | "plugin";
  description: string;
  file: string;
  body: string;
  shell: string[];
};

/** One pass over the template: what arguments or output contain is never expanded again. */
const PARTS = /!`([^`\r\n]+)`|\$ARGUMENTS\b|\$([1-9]\d*)/g;
const SLOT = /\$ARGUMENTS\b|\$([1-9]\d*)/g;
/** Arguments placed inside a shell command may not carry shell syntax. */
const PLAIN = /^[\p{L}\p{N} _.,:@=+\-\/\\]*$/u;

function parse(file: string) {
  let body = readFileSync(file, "utf8").slice(0, 40000).replace(/^\uFEFF/, "");
  let description = "";
  const head = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(body);
  if (head) {
    description = /^description:\s*(.+)$/m.exec(head[1])?.[1]?.trim().replace(/^["']|["']$/g, "") || "";
    body = body.slice(head[0].length);
  }
  body = body.trim();
  const shell = [...body.matchAll(PARTS)].filter((m) => m[1] !== undefined).map((m) => m[1]);
  description ||= body.split("\n")[0]?.replace(/^#+\s*/, "").trim() || "";
  return { body, description: description.slice(0, 100), shell };
}

/** The user's own commands win: a repository cannot take over a command the user already has. */
export function commandsOf(root: string, plugins: { dir: string; on: boolean }[] = []) {
  const enabled = prefs().enabled;
  const sources: [Command["where"], string][] = [["user", path.join(home(), "commands")]];
  // Opening the home folder itself does not turn the user's files into project files.
  if (path.resolve(local(root)).toLowerCase() !== path.resolve(home()).toLowerCase()) sources.push(["project", path.join(local(root), "commands")]);
  for (const p of plugins) if (p.on) sources.push(["plugin", path.join(p.dir, "commands")]);
  const out: Command[] = [];
  for (const [where, dir] of sources) {
    let names: string[] = [];
    try { names = readdirSync(dir).sort(); } catch { continue; }
    for (const entry of names) {
      const name = /^([\w.-]+)\.md$/i.exec(entry)?.[1]?.toLowerCase();
      if (!name || out.some((c) => c.name === name)) continue;
      const file = path.join(dir, entry);
      let parsed: ReturnType<typeof parse>;
      try { parsed = parse(file); } catch { continue; }
      // The shell lines are part of the id: editing them turns the command off again.
      const digest = createHash("sha256").update(JSON.stringify(parsed.shell)).digest("hex").slice(0, 16);
      const id = `command:${file}:${digest}`;
      const byDefault = where !== "project" || !parsed.shell.length;
      out.push({ id, name, file, where, on: enabled[id] ?? byDefault, ...parsed });
    }
  }
  return out;
}

/** Control and direction characters could hide part of a command from whoever approves it. */
export const visible = (s: string) => s.replace(/\p{C}/gu, "?");

function run(command: string, root: string, timeoutMs: number) {
  return new Promise<string>((resolve) => {
    const child = spawn(command, { cwd: root, shell: true, windowsHide: true, detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let done = false;
    const take = (c: Buffer) => { if (out.length < 20000) out += c.toString(); };
    const finish = (note: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const text = out.slice(0, 20000).replace(/\r\n/g, "\n").trimEnd();
      resolve(note ? `${text}\n${note}`.trim() : text);
    };
    const timer = setTimeout(() => {
      // The shell's children hold the pipes: the whole tree has to go.
      if (process.platform === "win32") spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
      else try { process.kill(-child.pid!, "SIGKILL"); } catch { child.kill("SIGKILL"); }
      finish("(timed out)");
    }, timeoutMs);
    child.stdout.on("data", take);
    child.stderr.on("data", take);
    child.on("error", (e) => finish(`(failed: ${e.message})`));
    child.on("close", (code) => finish(code ? `(exit ${code})` : ""));
  });
}

export type Expansion =
  | { ok: true; text: string }
  | { ok: false; reason: "unknown" | "approval" | "arguments" | "hidden"; shell: string[] };

export async function expand(command: Command | undefined, args: string, root: string, timeoutMs = 30000): Promise<Expansion> {
  if (!command) return { ok: false, reason: "unknown", shell: [] };
  const shell = command.shell.map(visible);
  if (!command.on) return { ok: false, reason: "approval", shell };
  // What cannot be shown as it is cannot have been approved.
  if (command.where !== "user" && command.shell.some((s, i) => s !== shell[i])) return { ok: false, reason: "hidden", shell };
  args = args.trim();
  const words = [...args.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]);
  const value = (n: string | undefined) => (n === undefined ? args : words[Number(n) - 1] ?? "");
  let unsafe = false;
  const lines = command.shell.map((s) => s.replace(SLOT, (_, n) => {
    const v = value(n);
    if (!PLAIN.test(v)) unsafe = true;
    return v;
  }));
  if (unsafe) return { ok: false, reason: "arguments", shell };
  const outputs: string[] = [];
  for (const line of lines) outputs.push(await run(line, root, timeoutMs));
  let next = 0;
  let used = false;
  let text = command.body.replace(PARTS, (whole, cmd, n) => {
    if (cmd !== undefined) {
      if (new RegExp(SLOT.source).test(cmd)) used = true;
      return outputs[next++] ?? "";
    }
    used = true;
    return value(n);
  });
  // A command with no placeholder still receives what was typed after it.
  if (args && !used) text += `\n\n${args}`;
  return { ok: true, text };
}
