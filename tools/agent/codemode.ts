/**
 * The `code` tool: the model writes a short script that chains tool calls, so intermediate results
 * do not go through its context. The script runs in a separate process (codemode-run.ts) that can
 * only ask for tools; every request goes back to the loop's own `useTool`, with its permission
 * gate, checkpoint and hooks.
 */
import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { ToolSpec } from "./tools.js";

export const LIMITS = { calls: 50, computeMs: 10_000, startMs: 30_000, memoryMb: 128, code: 20_000, output: 30_000 };

/** Never called from a script: no script inside a script, no child agents. */
const OUTSIDE = new Set(["code", "task"]);
export const inScript = (name: string) => !OUTSIDE.has(name);

export const codeSpec: ToolSpec = {
  name: "code",
  description: [
    "Run a short JavaScript script that calls your other tools, when several calls depend on each other or their output needs filtering. Only what you return or console.log comes back to you.",
    "Call a tool as tools.<name>({...arguments}); it returns the result text (await is optional, calls run one at a time) and throws if it fails. Permissions apply to every call; a denied call ends the script.",
    "A small subset of JavaScript: variables, functions, loops, if, switch, try, destructuring, template strings, common string and array methods, Math, JSON, Object.keys/values/entries. No imports, classes, regular expressions, Date or access to files and network other than tools. task and code cannot be called.",
    `Limits: ${LIMITS.calls} tool calls, ${LIMITS.computeMs / 1000}s of computing.`,
    'Example: const files = tools.glob({pattern: "src/*.ts"}).split("\\n"); return files.filter(f => f && tools.read_file({path: f}).includes("TODO"));',
  ].join("\n"),
  parameters: {
    type: "object",
    properties: {
      description: { type: "string", description: "What the script does, in a few words, shown to the user" },
      code: { type: "string", description: "The script: the body of an async function" },
    },
    required: ["code"],
  },
};

export type Inner = { out: string; failed: boolean; denied?: boolean };

const clip = (s: string) => (s.length <= LIMITS.output ? s : s.slice(0, LIMITS.output) + "\n… (cut)");

/** Loaders the harness itself was started with (tsx), and nothing else of its command line. */
function loaders() {
  const out: string[] = [];
  process.execArgv.forEach((a, i, all) => {
    if (/^(--require|--import|--loader|-r)$/.test(a)) out.push(a, all[i + 1]);
    else if (/^--(require|import|loader)=/.test(a)) out.push(a);
  });
  return out;
}

export function runScript(input: Record<string, any>, names: string[], signal: AbortSignal, call: (name: string, input: Record<string, any>) => Promise<Inner>): Promise<string> {
  const code = String(input.code ?? "");
  if (!code.trim()) return Promise.reject(new Error("code is empty"));
  if (code.length > LIMITS.code) return Promise.reject(new Error(`code is longer than ${LIMITS.code} characters`));
  signal.throwIfAborted();
  const file = fileURLToPath(new URL("./codemode-run.ts", import.meta.url));
  const child = fork(file, [], {
    // No keys or settings of the harness, and not the workspace's folder, where modules could be planted.
    cwd: fileURLToPath(new URL(".", import.meta.url)),
    env: Object.fromEntries(["SystemRoot", "TEMP", "TMP", "TMPDIR"].flatMap((k) => (process.env[k] ? [[k, process.env[k]!]] : []))),
    execArgv: [...loaders(), `--max-old-space-size=${LIMITS.memoryMb}`],
    stdio: ["ignore", "ignore", "pipe", "ipc"],
    windowsHide: true,
  });

  return new Promise<string>((resolve, reject) => {
    const log: string[] = [];
    let logged = 0;
    let calls = 0;
    let busy = false;
    let over = false;
    let left = LIMITS.computeMs;
    let since = 0;
    let timer: NodeJS.Timeout | undefined;
    let trouble = "";

    const stop = () => {
      over = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", aborted);
      child.kill("SIGKILL");
    };
    const text = (last: string) => clip([...log, last].filter(Boolean).join("\n") || "(no output)");
    const fail = (why: string) => {
      if (over) return;
      stop();
      reject(new Error(text(`${why} (after ${calls} tool call(s))`)));
    };
    const aborted = () => { if (!over) { stop(); reject(signal.reason); } };
    // The clock runs only while the script itself does: waiting for a tool or the user is free.
    const clock = (ms: number, why: string) => {
      clearTimeout(timer);
      since = Date.now();
      timer = setTimeout(() => fail(why), ms);
    };
    const resume = () => clock(Math.max(left, 1), `the script computed for more than ${LIMITS.computeMs / 1000}s`);
    const pause = () => {
      clearTimeout(timer);
      left -= Date.now() - since;
    };

    const send = (message: object) => { if (!over && child.connected) child.send(message, () => {}); };

    signal.addEventListener("abort", aborted, { once: true });
    clock(LIMITS.startMs, "the script process did not start");
    child.stderr!.on("data", (c) => { if (trouble.length < 20000) trouble += c; });
    child.on("error", (e) => fail(e.message));
    child.on("close", () => fail(/heap|memory|allocation/i.test(trouble) ? `the script used more than ${LIMITS.memoryMb} MB` : `the script process ended: ${trouble.trim().split("\n").pop()?.slice(0, 300) ?? ""}`));
    child.on("message", async (m: any) => {
      if (over) return;
      if (m.ready) { send({ code, tools: names.filter(inScript) }); resume(); return; }
      if (typeof m.log === "string") {
        if (logged < LIMITS.output) { log.push(m.log); logged += m.log.length + 1; }
        return;
      }
      if (typeof m.done === "string") { stop(); resolve(text(m.done)); return; }
      if (typeof m.error === "string") { fail(m.error); return; }
      if (typeof m.call !== "string" || busy) return;
      pause();
      // Checked here too: the child is not trusted.
      if (!inScript(m.call) || !names.includes(m.call)) { fail(`${m.call} cannot be called from a script`); return; }
      if (++calls > LIMITS.calls) { calls--; fail(`more than ${LIMITS.calls} tool calls`); return; }
      busy = true;
      try {
        const args = m.input && typeof m.input === "object" && !Array.isArray(m.input) ? m.input : {};
        const r = await call(m.call, args);
        if (r.denied) { fail(`the script was stopped: ${r.out}`); return; }
        send({ out: r.out, failed: r.failed });
        busy = false;
        if (!over) resume();
      } catch (e) {
        // Only a stop of the whole answer gets here.
        if (!over) { stop(); reject(e); }
      }
    });
  });
}
