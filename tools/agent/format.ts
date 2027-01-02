/**
 * Runs a formatter over a file the agent just wrote (Settings, off by default).
 * Nothing is ever downloaded, no shell is used, and custom commands come only
 * from the user's own ~/.openbuild/settings.json ("formatters"), never from the workspace.
 */
import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { prefs } from "./store.js";

const win = process.platform === "win32";

const within = (dir: string, file: string) => {
  const rel = path.relative(dir, file);
  return !rel.startsWith("..") && !path.isAbsolute(rel);
};

function runnable(file: string) {
  try {
    accessSync(file, win ? constants.F_OK : constants.X_OK);
    return lstatSync(file).isDirectory() ? "" : file;
  } catch { return ""; }
}

/** An absolute path from PATH. Never from the workspace: Windows would look there first for a bare name. */
function onPath(name: string, root: string) {
  for (const dir of (process.env.PATH || "").split(path.delimiter)) {
    if (!path.isAbsolute(dir) || within(root, dir)) continue;
    const found = runnable(path.join(dir, win ? `${name}.exe` : name));
    if (found) return found;
  }
  return "";
}

/** Files that make prettier run code from the project; once the agent writes one, prettier stays off. */
const RUNS_CODE = /(^|\/)(node_modules\/|package\.json$|package\.yaml$|\.prettierrc[^/]*$|prettier\.config\.[^/]*$)/;
const tainted = new Set<string>();

/** Prettier only when it is installed in the project, between the file and the workspace root. */
function prettier(file: string, root: string) {
  if (tainted.has(root)) return null;
  for (let dir = path.dirname(file); within(root, dir); dir = path.dirname(dir)) {
    for (const entry of ["bin/prettier.cjs", "bin-prettier.js"]) {
      const bin = path.join(dir, "node_modules", "prettier", entry);
      if (existsSync(bin)) return { name: "prettier", argv: [process.execPath, bin, "--write", "--ignore-unknown", file] };
    }
    if (dir === path.dirname(dir)) break;
  }
  return null;
}

/** ruff or black, from the project's virtual environment or from PATH. */
function python(file: string, root: string) {
  for (const [name, args] of [["ruff", ["format"]], ["black", ["-q"]]] as const) {
    const venv = path.join(root, ".venv", win ? "Scripts" : "bin", win ? `${name}.exe` : name);
    const bin = runnable(venv) || onPath(name, root);
    if (bin) return { name, argv: [bin, ...args, file] };
  }
  return null;
}

function custom(file: string, root: string, command: string[]) {
  const [first, ...rest] = command;
  const bin = path.isAbsolute(first) ? runnable(first) : onPath(first, root);
  if (!bin) return { name: first, argv: [] };
  const args = rest.map((a) => a.replaceAll("{file}", () => file));
  if (!rest.some((a) => a.includes("{file}"))) args.push(file);
  return { name: path.basename(bin).replace(/\.exe$/i, ""), argv: [bin, ...args] };
}

function formatterFor(file: string, root: string) {
  const ext = path.extname(file).toLowerCase();
  const own = prefs().formatters?.[ext];
  if (own !== undefined) return Array.isArray(own) && own.length && own.every((a) => typeof a === "string") ? custom(file, root, own) : null;
  const tool = (name: string, bin: string, ...args: string[]) => (bin ? { name, argv: [bin, ...args, file] } : null);
  if (ext === ".mika" || ext === ".mui") {
    const set = process.env.MIKASA_BIN;
    return tool("mikasa format", set && path.isAbsolute(set) && runnable(set) ? set : onPath("mikasa", root), "format");
  }
  if (ext === ".rs") {
    // Through stdin: given a path, rustfmt would also rewrite the modules the file declares.
    const bin = onPath("rustfmt", root);
    return bin ? { name: "rustfmt", argv: [bin, "--edition", edition(file, root), "--emit", "stdout"], stdin: true } : null;
  }
  if (ext === ".go") return tool("gofmt", onPath("gofmt", root), "-w");
  if (ext === ".py" || ext === ".pyi") return python(file, root);
  if (/^\.([cm]?[jt]sx?|json|css|scss|less|html|vue|md|ya?ml)$/.test(ext)) return prettier(file, root);
  return null;
}

/** rustfmt alone assumes edition 2015: take the one of the nearest Cargo.toml. */
function edition(file: string, root: string) {
  for (let dir = path.dirname(file); within(root, dir); dir = path.dirname(dir)) {
    const manifest = path.join(dir, "Cargo.toml");
    if (existsSync(manifest)) {
      const found = /^\s*edition\s*=\s*"(\d{4})"/m.exec(readFileSync(manifest, "utf8"));
      if (found) return found[1];
    }
    if (dir === path.dirname(dir)) break;
  }
  return "2021";
}

/** Runs it; with `input`, what it prints comes back in `out`. */
function run(argv: string[], cwd: string, signal: AbortSignal, input?: string) {
  return new Promise<{ failed: string; out: string }>((resolve) => {
    let err = "";
    let out = "";
    // rustup and go would otherwise fetch the toolchain a project asks for.
    const env = { ...process.env, RUSTUP_AUTO_INSTALL: "0", GOTOOLCHAIN: "local" };
    const child = spawn(argv[0], argv.slice(1), { cwd, env, windowsHide: true, signal, stdio: [input === undefined ? "ignore" : "pipe", input === undefined ? "ignore" : "pipe", "pipe"] });
    child.stdout?.setEncoding("utf8").on("data", (c) => (out += c));
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
    const timer = setTimeout(() => child.kill(), 30000);
    child.stderr!.on("data", (c) => { if (err.length < 4000) err += c.toString(); });
    child.on("error", (e) => { clearTimeout(timer); resolve({ failed: e.message, out }); });
    child.on("close", (code) => { clearTimeout(timer); resolve({ failed: code === 0 ? "" : err.trim().split("\n")[0] || `exit code ${code}`, out }); });
  });
}

/** Formats the file in place; returns what to add to the tool result, or nothing. */
export async function autoFormat(file: string, root: string, signal: AbortSignal) {
  const base = path.resolve(root);
  if (RUNS_CODE.test(path.relative(base, file).replace(/\\/g, "/").toLowerCase())) tainted.add(base);
  if (!prefs().format || lstatSync(file).isSymbolicLink()) return "";
  const found = formatterFor(file, base);
  if (!found) return "";
  if (!found.argv.length) return ` (not formatted: ${found.name} was not found)`;
  const before = readFileSync(file, "utf8");
  const stdin = "stdin" in found;
  const { failed, out } = await run(found.argv, stdin ? path.dirname(file) : base, signal, stdin ? before : undefined);
  if (stdin && !failed && out) writeFileSync(file, out, "utf8");
  let after = readFileSync(file, "utf8");
  if (failed) {
    // A formatter that failed half way leaves the file as the agent wrote it.
    if (after !== before) writeFileSync(file, before, "utf8");
    return ` (not formatted, ${found.name}: ${failed.replace(/\s+/g, " ").slice(0, 160)})`;
  }
  // Line endings stay as they were.
  if (before.includes("\r\n") && !after.includes("\r\n") && after.includes("\n")) {
    after = after.replace(/\n/g, "\r\n");
    writeFileSync(file, after, "utf8");
  }
  return after === before ? "" : ` (formatted with ${found.name}; read the file again before editing it)`;
}
