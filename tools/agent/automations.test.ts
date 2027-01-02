import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

// A home of its own: the real settings are never touched.
const temp = mkdtempSync(path.join(tmpdir(), "ob-auto-"));
process.env.USERPROFILE = process.env.HOME = temp;
const { automations, startAutomations, stopAutomations, serve, tick, toggleWebhook, tokenFile } = await import("./automations.js");
const { nextRun, parseCron, parseDaily } = await import("./cron.js");
const { prefs, savePrefs } = await import("./store.js");
const { gate, rulesFile } = await import("./permissions.js");

const root = path.join(temp, "project");
const file = path.join(root, ".openbuild", "automations.json");
const write = (list: unknown[]) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ automations: list }));
};
const switchOn = (id: string) => { const p = prefs(); p.scheduled[id] = true; savePrefs(p); };
const fired: string[] = [];
const host = { root: () => root, busy: () => false, artifacts: () => temp, prompt: (_r: string, thread: string, a: { name: string }) => { fired.push(`${a.name}:${thread.slice(0, 5)}`); } };

after(() => { stopAutomations(); rmSync(temp, { recursive: true, force: true }); });

test("cron and daily times", () => {
  const from = new Date(2027, 0, 1, 10, 30); // a Friday
  const next = (text: string) => nextRun(parseCron(text)!, from)!;
  assert.deepEqual(next("*/15 * * * *"), new Date(2027, 0, 1, 10, 45));
  assert.deepEqual(next("0 9 * * 1-5"), new Date(2027, 0, 4, 9, 0));
  assert.deepEqual(next("0 0 29 2 *"), new Date(2028, 1, 29));
  assert.deepEqual(next("0 12 3 * 0"), new Date(2027, 0, 3, 12, 0));
  assert.deepEqual(next("0 0 * * 7"), new Date(2027, 0, 3));
  assert.deepEqual(nextRun(parseDaily("10:30")!, from), new Date(2027, 0, 2, 10, 30));
  assert.equal(nextRun(parseCron("0 0 30 2 *")!, from), null);
  for (const bad of ["", "* * * *", "60 * * * *", "*/0 * * * *", "a * * * *", "5-1 * * * *"]) assert.equal(parseCron(bad), null, bad);
  assert.equal(parseDaily("24:00"), null);
});

test("off until switched on, and off again once edited", () => {
  write([{ name: "a", prompt: "hi", everyMinutes: 1 }]);
  const start = new Date();
  const later = (minutes: number) => new Date(start.getTime() + minutes * 60000);
  startAutomations(host);
  tick(later(2));
  tick(later(4));
  assert.deepEqual(fired, []);
  switchOn(automations(root)[0].id);
  tick(later(5));
  tick(later(7));
  assert.deepEqual(fired, ["a:auto-"]);
  write([{ name: "a", prompt: "something else", everyMinutes: 1 }]);
  tick(later(20));
  tick(later(40));
  assert.equal(fired.length, 1);
});

test("a scheduled prompt asks even when a rule allows", async () => {
  mkdirSync(path.dirname(rulesFile(root)), { recursive: true });
  writeFileSync(rulesFile(root), JSON.stringify({ rules: [{ tool: "run_command", effect: "allow" }] }));
  let asked = 0;
  const events = { permit: async () => { asked++; return false; }, tool: () => {} };
  const signal = new AbortController().signal;
  assert.equal(await gate(events, signal, root, "run_command", { command: "x" }, false, ""), "");
  assert.notEqual(await gate(events, signal, root, "run_command", { command: "x" }, true, "", true), "");
  assert.equal(asked, 1);
});

test("webhook: off by default, loopback, token, only what is switched on", async () => {
  assert.equal(serve(), null);
  write([{ name: "hook", prompt: "hi", webhook: true }, { name: "closed", prompt: "hi" }]);
  const p = prefs();
  p.webhook = { enabled: false, port: 47999 };
  savePrefs(p);
  toggleWebhook();
  startAutomations(host);
  const secret = readFileSync(tokenFile(), "utf8").trim();
  assert.equal(secret.length, 64);
  const call = async (name: string, auth = `Bearer ${secret}`, extra: Record<string, string> = {}) =>
    (await fetch(`http://127.0.0.1:47999/run/${name}`, { method: "POST", headers: { authorization: auth, ...extra } })).status;
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(await call("hook"), 404);
  for (const a of automations(root)) switchOn(a.id);
  assert.equal(await call("hook", "Bearer nope"), 401);
  assert.equal(await call("hook", ""), 401);
  assert.equal(await call("hook", `Bearer ${secret}`, { origin: "http://evil.example" }), 403);
  assert.equal(await call("closed"), 404);
  assert.equal(await call("hook"), 202);
  assert.equal(fired.at(-1), "hook:auto-");
  toggleWebhook();
  await new Promise((r) => setTimeout(r, 200));
  await assert.rejects(call("hook"));
});
