// npx tsx --test tools/agent/repos.test.ts
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { addRepo, listRepos, locate, removeRepo, reposFile } from "./repos.js";
import { check, rulesFile } from "./permissions.js";
import { execute } from "./tools.js";
import { revert, startTurn } from "./checkpoints.js";

// A throwaway home: the real ~/.openbuild is never touched.
const temp = realpathSync.native(mkdtempSync(path.join(tmpdir(), "ob-repos-")));
process.env.USERPROFILE = process.env.HOME = path.join(temp, "home");
const [project, lib, other] = ["project", "lib", "other"].map((n) => path.join(temp, n));
for (const dir of [project, lib, other, path.join(temp, "home", ".openbuild")]) mkdirSync(dir, { recursive: true });
writeFileSync(path.join(lib, "a.txt"), "one\n");
writeFileSync(path.join(other, "secret.txt"), "no\n");
test.after(() => rmSync(temp, { recursive: true, force: true }));

const ctx = { root: project, firecrawlKey: "", signal: new AbortController().signal };
const outside = /outside the workspace/;

test("nothing outside the workspace until the user adds it", async () => {
  await assert.rejects(execute("read_file", { path: "../lib/a.txt" }, ctx), outside);
  // A list written inside the project counts for nothing.
  mkdirSync(path.join(project, ".openbuild"));
  writeFileSync(path.join(project, ".openbuild", "repos.json"), JSON.stringify({ repos: [lib] }));
  assert.deepEqual(listRepos(project), []);
});

test("adding refuses what would widen too much", () => {
  for (const bad of [path.join(temp, "home"), temp, path.parse(temp).root, path.join(temp, "home", ".openbuild"), project, path.join(project, ".openbuild"), path.join(temp, "none")]) {
    addRepo(project, bad, false);
    assert.deepEqual(listRepos(project), [], bad);
  }
  addRepo(project, "../lib", false);
  assert.deepEqual(listRepos(project), [lib]);
  assert.ok(reposFile(project).startsWith(path.join(temp, "home", ".openbuild", "repos")));
});

test("the file tools work in the added folder and stay confined", async () => {
  assert.match(await execute("read_file", { path: path.join(lib, "a.txt") }, ctx), /one/);
  await execute("write_file", { path: "../lib/new.txt", content: "x" }, ctx);
  assert.equal(readFileSync(path.join(lib, "new.txt"), "utf8"), "x");
  assert.match(await execute("grep", { pattern: "one", path: lib }, ctx), /a\.txt/);
  assert.match(await execute("glob", { pattern: "*.txt", path: "../lib" }, ctx), /new\.txt/);
  for (const p of ["../other/secret.txt", "../lib/../other/secret.txt", path.join(other, "secret.txt"), lib + "-2/x"])
    await assert.rejects(execute("read_file", { path: p }, ctx), outside, p);
  await assert.rejects(execute("grep", { pattern: "no", path: "../other" }, ctx), outside);
});

test("a link does not lead out of an added folder", async () => {
  symlinkSync(other, path.join(lib, "jump"), "junction");
  await assert.rejects(execute("read_file", { path: path.join(lib, "jump", "secret.txt") }, ctx), outside);
  await assert.rejects(execute("write_file", { path: path.join(lib, "jump", "new", "f"), content: "" }, ctx), outside);
  rmSync(path.join(temp, "gone"), { recursive: true, force: true });
  symlinkSync(path.join(temp, "gone"), path.join(lib, "dangling"), "junction");
  assert.throws(() => locate(project, path.join(lib, "dangling", "f")));
});

test("rules reach into added folders, and their list cannot be written", () => {
  const file = path.join(lib, "a.txt");
  const write = (root: string, rules: unknown[]) => {
    mkdirSync(path.dirname(rulesFile(root)), { recursive: true });
    writeFileSync(rulesFile(root), JSON.stringify({ rules }));
  };
  write(project, [{ tool: "read_file", resource: "a.txt", effect: "deny" }]);
  assert.equal(check(project, "read_file", { path: file }), "deny");
  write(project, [{ tool: "read_file", resource: "*", effect: "allow" }]);
  write(lib, [{ tool: "edit_file", resource: "*", effect: "deny" }, { tool: "write_file", resource: "*", effect: "allow" }]);
  assert.equal(check(project, "edit_file", { path: file }), "deny");
  assert.equal(check(project, "write_file", { path: file }), "", "grants of the other folder do not travel");
  assert.equal(check(project, "write_file", { path: reposFile(project) }), "deny");
});

test("undo reverts the added folder too", async () => {
  const git = (...args: string[]) => execFileSync("git", args, { cwd: lib, stdio: "pipe" });
  git("init", "-q");
  const turn = startTurn(project, "t1", "change");
  await turn.before(lib, path.join(lib, "a.txt"));
  await execute("write_file", { path: path.join(lib, "a.txt"), content: "two\n" }, ctx);
  await turn.finish();
  assert.equal((await revert(project, "t1", "undo", "", false)).files, 1);
  assert.equal(readFileSync(path.join(lib, "a.txt"), "utf8"), "one\n");
});

test("removing takes the access away", async () => {
  removeRepo(project, "lib", false);
  assert.deepEqual(listRepos(project), []);
  await assert.rejects(execute("read_file", { path: path.join(lib, "a.txt") }, ctx), outside);
});
