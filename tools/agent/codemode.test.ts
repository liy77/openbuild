// npx tsx --test tools/agent/codemode.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { runScript, LIMITS, type Inner } from "./codemode.js";
import { runTurn, type Turn } from "./loop.js";
import { rulesFile } from "./permissions.js";
import type { Mode } from "./tools.js";

// A throwaway home: the real ~/.openbuild is never touched.
const temp = mkdtempSync(path.join(tmpdir(), "ob-code-"));
process.env.USERPROFILE = process.env.HOME = path.join(temp, "home");
process.env.OB_SECRET = "do-not-leak";
const root = path.join(temp, "project");
mkdirSync(root, { recursive: true });
writeFileSync(path.join(root, "a.txt"), "alpha\n");
test.after(() => rmSync(temp, { recursive: true, force: true }));

const signal = new AbortController().signal;
const echo = async (name: string, input: Record<string, any>): Promise<Inner> => ({ out: `${name}:${JSON.stringify(input)}`, failed: false });
const run = (code: string, call = echo, stop = signal) => runScript({ code }, ["read_file", "task", "code"], stop, call);

test("the language a script needs", async () => {
  const out = await run(`
    const seen = [];
    for (const p of ["b", "a"].sort()) seen.push(await tools.read_file({ path: p }));
    let total = 0; for (let i = 0; i < 4; i++) { if (i === 2) continue; total += i }
    const { x, ...rest } = { x: 1, y: 2 };
    const fs = []; for (let i = 0; i < 3; i++) fs.push(() => i);
    const twice = (f, v) => f(f(v));
    try { throw new Error("boom") } catch (e) { console.log("caught " + e.message) }
    const all = await Promise.all([1, 2].map(async (n) => n * x));
    return [seen.length, total, rest.y, fs.map((f) => f()), twice((n) => n * 3, 2), all, Object.entries(rest), seen[0].split(":")[0], [3, 1, 2].sort((a, b) => a - b), "a.b".replace(".", "$&"), rest?.z?.w];
  `);
  assert.match(out, /^caught boom\n/);
  assert.deepEqual(JSON.parse(out.slice(out.indexOf("["))), [2, 4, 2, [0, 1, 2], 18, [1, 2], [["y", 2]], "read_file", [1, 2, 3], "a$&b", null]);
});

test("nothing of the host is reachable", async () => {
  for (const name of ["process", "require", "globalThis", "global", "fetch", "eval", "Function", "module", "Buffer", "setTimeout", "this", "import.meta.url", 'import("node:fs")', 'require("fs")'])
    await assert.rejects(run(`return ${name}`), /not defined|not supported|not a function|syntax/, name);
  for (const code of [
    'return "".constructor', 'return [].constructor.constructor("return process")()', 'return ({}).__proto__', 'return tools.read_file.constructor',
    'const k = "constr" + "uctor"; return (() => 1)[k]("return process")()', 'const o = {}; o["__proto__"] = {}; return 1', 'return ({ ["__proto__"]: 1 })',
    'const { constructor } = {}; return constructor', 'return "x".__lookupGetter__("a")()', 'Math.max = 1', 'tools.x = 1',
    "class A {}", "return new Function('return 1')", "return /a+/", 'return "a".match("a")', "} ; process.exit() ; {", "return 1 }, async () => { return 2",
  ]) await assert.rejects(run(code), Error, code);
  assert.equal(await run('return [typeof "".valueOf, typeof ({}).hasOwnProperty].join()'), "undefined,undefined");
  assert.equal(await run('return [typeof Math.max.call, typeof [].map.apply].join()'), "undefined,undefined");
  assert.equal(await run('return "a".replace("a", () => "x").length > 0'), "true");
});

test("scripts and child agents cannot be started from a script", async () => {
  await assert.rejects(run('return tools.code({ code: "return 1" })'), /not a function/);
  await assert.rejects(run('return tools.task({ prompt: "x" })'), /not a function/);
});

test("limits: loops, memory, recursion and calls", { timeout: 120000 }, async () => {
  await assert.rejects(run("while (true) {}"), /steps/);
  await assert.rejects(run("try { while (true) {} } catch (e) {} return 1"), /steps/);
  await assert.rejects(run("const f = () => f(); return f()"), /deeper/);
  await assert.rejects(run('let s = "x".repeat(1000000); const a = []; for (let i = 0; i < 100000; i++) a.push(s + i + s.toUpperCase()); return a.length'), /MB|ended|computed|length/);
  await assert.rejects(run("let a = [1]; for (let i = 0; i < 40; i++) a = [a, a]; return a"), /MB|ended|computed|length/);
  let calls = 0;
  await assert.rejects(run("while (true) { try { tools.read_file({}) } catch (e) {} }", async () => { calls++; return { out: "no", failed: true }; }), /tool calls/);
  assert.equal(calls, LIMITS.calls);
});

test("waiting for a tool is not computing time, and a stop ends the script", { timeout: 60000 }, async () => {
  const slow = async () => { await new Promise((r) => setTimeout(r, LIMITS.computeMs + 1000)); return { out: "late", failed: false }; };
  assert.equal(await run("return tools.read_file({})", slow), "late");
  const stop = new AbortController();
  const running = run("return tools.read_file({})", () => new Promise<Inner>(() => {}), stop.signal);
  setTimeout(() => stop.abort(), 1500);
  await assert.rejects(running, /abort/i);
});

test("the script process has no environment of the harness", async () => {
  await assert.rejects(run("return process.env.OB_SECRET"), /not defined/);
});

/** One turn against a local mock model that asks for the script, then answers. */
async function turn(code: string, mode: Mode, answers: (boolean | "always")[], more: Partial<Turn> = {}) {
  let result = "";
  let round = 0;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const first = round++ === 0;
      if (!first) result = JSON.parse(body).messages.findLast((m: any) => m.role === "tool").content;
      const delta = first ? { tool_calls: [{ index: 0, id: "c1", function: { name: "code", arguments: JSON.stringify({ code }) } }] } : { content: "done" };
      res.end(`data: ${JSON.stringify({ choices: [{ delta }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const asked: string[] = [];
  const lines: string[] = [];
  const written: string[] = [];
  await runTurn({
    wire: "openai", url: `http://127.0.0.1:${(server.address() as any).port}/v1`, apiKey: "", model: "mock", system: "", history: [{ role: "user", content: "go" }], mode,
    ctx: { root, firecrawlKey: "", signal }, maxSteps: 3, window: 100000,
    events: { token() {}, usage() {}, tool: (l) => lines.push(l), permit: async (l) => { asked.push(l); return answers.shift() ?? false; } },
    beforeWrite: async (f) => { written.push(f ?? "*"); },
    extra: { specs: [], calls: new Map(), hooks: [] },
    ...more,
  });
  server.close();
  return { result, asked, lines, written };
}

const write = (name: string) => `tools.write_file({ path: "${name}", content: "x" })`;

test("every inner call meets the gate and the checkpoint", async () => {
  const yes = await turn(`${write("one.txt")}; ${write("two.txt")}; return tools.read_file({ path: "a.txt" })`, "ask", [true, true]);
  assert.equal(yes.asked.length, 2);
  assert.deepEqual(yes.written, ["one.txt", "two.txt"]);
  assert.match(yes.result, /alpha/);
  assert.equal(readFileSync(path.join(root, "two.txt"), "utf8"), "x");
  assert.ok(yes.lines.includes("● write_file one.txt"));

  const no = await turn(`try { ${write("no.txt")} } catch (e) {} ${write("after.txt")}`, "ask", [false, true]);
  assert.match(no.result, /stopped.*denied/);
  assert.equal(no.asked.length, 1);
  assert.ok(!existsSync(path.join(root, "no.txt")) && !existsSync(path.join(root, "after.txt")));

  const plan = await turn(write("plan.txt"), "plan", [true]);
  assert.match(plan.result, /not a function/);
  assert.ok(!existsSync(path.join(root, "plan.txt")));

  const outside = await turn(`return tools.read_file({ path: "../../x" })`, "auto", []);
  assert.match(outside.result, /outside the workspace/);

  const narrowed = await turn(write("narrow.txt"), "auto", [], { only: (n) => n === "code" || n === "read_file" });
  assert.match(narrowed.result, /not a function/);
});

test("rules, unattended turns and hooks hold inside a script", async () => {
  mkdirSync(path.dirname(rulesFile(root)), { recursive: true });
  writeFileSync(rulesFile(root), JSON.stringify({ rules: [{ tool: "write_file", effect: "allow" }, { tool: "write_file", resource: "secret*", effect: "deny" }] }));
  const ruled = await turn(write("secret.txt"), "auto", []);
  assert.match(ruled.result, /rule of this project denies/);
  assert.ok(!existsSync(path.join(root, "secret.txt")));

  const alone = await turn(write("alone.txt"), "auto", [false], { unattended: true });
  assert.equal(alone.asked.length, 1);
  assert.ok(!existsSync(path.join(root, "alone.txt")));
  rmSync(rulesFile(root));

  const block = `node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{if(s.includes('hooked')){console.error('nope');process.exit(2)}})"`;
  const hooked = await turn(write("hooked.txt"), "auto", [], { extra: { specs: [], calls: new Map(), hooks: [{ event: "PreToolUse", matcher: "write_file", command: block } as any] } });
  assert.match(hooked.result, /blocked by hook/);
  assert.ok(!existsSync(path.join(root, "hooked.txt")));
});
