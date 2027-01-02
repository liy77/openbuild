// npx tsx --test tools/agent/permissions.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { allowAlways, check, decide, gate, loadRules, rulesFile, type Rule } from "./permissions.js";

// A throwaway home: the real ~/.openbuild is never touched.
const temp = mkdtempSync(path.join(tmpdir(), "ob-perm-"));
process.env.USERPROFILE = process.env.HOME = path.join(temp, "home");
const root = path.join(temp, "project");
mkdirSync(root, { recursive: true });
test.after(() => rmSync(temp, { recursive: true, force: true }));

const run = (rules: Rule[], command: string) => decide(rules, "run_command", { command }, root);
const at = (rules: Rule[], tool: string, p: string) => decide(rules, tool, { path: p }, root);

test("a prefix rule does not allow chaining or substitution", () => {
  const rules: Rule[] = [{ tool: "run_command", resource: "git status *", effect: "allow" }];
  assert.equal(run(rules, "git status"), "allow");
  assert.equal(run(rules, "git status --short"), "allow");
  for (const bad of ["git statusx", "git status && rm x", "git status || rm x", "git status; rm x", "git status | rm x", "git status & rm x",
    "git status\nrm x", "git status\rrm x", "git status\u2028rm x", "git status $(rm x)", "git status `rm x`", "git status (rm x)", "git status > f", "rm x && git status", "Git status"])
    assert.equal(run(rules, bad), "", JSON.stringify(bad));
});

test("deny and ask reach into a chain, and the last match wins", () => {
  const rules: Rule[] = [
    { tool: "run_command", resource: "*", effect: "allow" },
    { tool: "run_command", resource: "rm *", effect: "deny" },
    { tool: "run_command", resource: "git push *", effect: "ask" },
  ];
  assert.equal(run(rules, "ls"), "allow");
  assert.equal(run(rules, "ls && RM -rf x"), "deny");
  assert.equal(run(rules, "echo $(rm x)"), "deny");
  assert.equal(run(rules, "cd a; git  push origin"), "ask");
  assert.equal(run([...rules, { tool: "run_command", resource: "rm build", effect: "allow" }], "rm build"), "allow");
  assert.equal(run([...rules, { tool: "*", effect: "deny" }], "ls"), "deny");
});

test("path globs stay inside their folders", () => {
  const rules: Rule[] = [{ tool: "edit_file", resource: "src/*.ts", effect: "allow" }, { tool: "read_file", resource: "**/*.env", effect: "deny" }];
  assert.equal(at(rules, "edit_file", "src/a.ts"), "allow");
  assert.equal(at(rules, "edit_file", "./src/a.ts"), "allow");
  assert.equal(at(rules, "edit_file", "src/deep/a.ts"), "");
  assert.equal(at(rules, "edit_file", "src/../a.ts"), "");
  assert.equal(at(rules, "write_file", "src/a.ts"), "");
  assert.equal(at(rules, "read_file", ".env"), "deny");
  assert.equal(at(rules, "read_file", "a.env"), "deny");
  assert.equal(at(rules, "read_file", "x/y/Prod.ENV"), "deny");
});

test("urls and tool wildcards", () => {
  const rules: Rule[] = [{ tool: "web_fetch", resource: "https://example.com/*", effect: "allow" }, { tool: "mcp__memory__*", effect: "deny" }];
  assert.equal(decide(rules, "web_fetch", { url: "https://example.com/a" }, root), "allow");
  assert.equal(decide(rules, "web_fetch", { url: "https://example.com@evil.test/" }, root), "");
  assert.equal(decide(rules, "mcp__memory__add", {}, root), "deny");
});

test("rules live under the home folder, per project; always is exact", () => {
  writeFileSync(path.join(root, "permissions.json"), JSON.stringify({ rules: [{ tool: "*", effect: "allow" }] }));
  assert.deepEqual(loadRules(root), []);
  assert.ok(rulesFile(root).startsWith(path.join(temp, "home", ".openbuild")));
  allowAlways(root, "run_command", { command: "rm build *" });
  allowAlways(root, "run_command", { command: "a && b" });
  assert.equal(check(root, "run_command", { command: "rm build *" }), "allow");
  assert.equal(check(root, "run_command", { command: "rm build /" }), "");
  assert.equal(check(root, "run_command", { command: "a && b" }), "allow");
  assert.equal(check(root, "run_command", { command: "a && c" }), "");
  assert.equal(check(temp, "run_command", { command: "a && b" }), "");
  assert.equal(check(temp, "write_file", { path: path.relative(temp, rulesFile(root)) }), "deny");
  writeFileSync(rulesFile(root), "{broken");
  assert.equal(check(root, "read_file", { path: "a" }), "ask");
  assert.equal(allowAlways(root, "run_command", { command: "x" }), null);
  rmSync(rulesFile(root));
});

test("OpenBuild's own folder always asks, and the rules cannot be written", () => {
  const user = path.join(temp, "home");
  allowAlways(user, "write_file", { path: ".openbuild/settings.json" });
  allowAlways(user, "run_command", { command: "cat .openbuild/x" });
  assert.equal(check(user, "write_file", { path: ".openbuild/settings.json" }), "ask");
  assert.equal(check(user, "edit_file", { path: "a/../.OpenBuild/hooks.json" }), process.platform === "win32" ? "ask" : "");
  assert.equal(check(user, "run_command", { command: "cat .openbuild/x" }), "ask");
  assert.equal(check(user, "write_file", { path: path.relative(user, rulesFile(root)) }), "deny");
  assert.equal(check(user, "write_file", { path: "notes.txt" }), "");
});

test("gate asks one at a time and remembers always", async () => {
  let asked = 0;
  const events = { permit: async () => (asked++, "always" as const), tool: () => {} };
  const signal = new AbortController().signal;
  const call = () => gate(events, signal, root, "run_command", { command: "ls" }, true, "ls");
  assert.deepEqual(await Promise.all([call(), call()]), ["", ""]);
  assert.equal(asked, 1);
  // Without a rule the mode decides.
  assert.equal(await gate(events, signal, root, "read_file", { path: "a" }, false, "a"), "");
  assert.equal(asked, 1);
  const no = { permit: async () => false, tool: () => {} };
  assert.notEqual(await gate(no, signal, root, "run_command", { command: "other" }, true, "other"), "");
});
