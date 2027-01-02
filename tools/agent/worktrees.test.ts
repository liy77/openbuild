/** npx tsx --test tools/agent/worktrees.test.ts */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { allowAlways, check, rulesFile } from "./permissions.js";
import { chatDir, worktreeAction, worktreeRows, worktrees } from "./worktrees.js";

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args], { cwd, encoding: "utf8" }).trim();

function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), "ob-worktrees-"));
  process.env.USERPROFILE = process.env.HOME = path.join(dir, "home");
  process.env.GIT_AUTHOR_NAME = process.env.GIT_COMMITTER_NAME = "t";
  process.env.GIT_AUTHOR_EMAIL = process.env.GIT_COMMITTER_EMAIL = "t@t";
  const repo = path.join(dir, "repo");
  mkdirSync(path.join(repo, "app"), { recursive: true });
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "core.autocrlf", "false");
  writeFileSync(path.join(repo, "app", "a.txt"), "one\n");
  writeFileSync(path.join(repo, ".gitignore"), ".env\nlinked/\n");
  git(repo, "add", "-A");
  git(repo, "commit", "-q", "-m", "first");
  return { dir, repo, project: path.join(repo, "app") };
}

const run = (words: string, project: string, thread = "t1", busy = false) => worktreeAction({ words, project, thread, pt: false, busy: () => busy });

test("create, merge back and remove, never losing uncommitted work unasked", async () => {
  const { dir, repo, project } = setup();
  try {
    assert.equal(chatDir(project, "t1"), project);
    assert.match((await run("", project, "t1", true)).note, /Wait/);
    assert.match((await run("", project)).note, /now works in/);
    const work = chatDir(project, "t1");
    assert.notEqual(work, project);
    assert.equal(path.basename(work), "app");
    assert.ok(worktreeRows().startsWith("t1¦"));
    assert.equal(chatDir(project, "t2"), project);

    // Rules are the project's, resolved against the worktree.
    assert.equal(rulesFile(work), rulesFile(project));
    allowAlways(work, "write_file", { path: "a.txt" });
    assert.equal(check(project, "write_file", { path: "a.txt" }), "allow");
    assert.equal(check(work, "write_file", { path: "a.txt" }), "allow");

    writeFileSync(path.join(work, "a.txt"), "two\n");
    writeFileSync(path.join(work, "new file.txt"), "n\n");
    mkdirSync(path.join(work, ".openbuild", "artifacts"), { recursive: true });
    writeFileSync(path.join(work, ".openbuild", "artifacts", "shot.txt"), "s");
    assert.match((await run("remove", project)).note, /Not removed/);
    assert.ok(existsSync(path.join(work, "new file.txt")));
    assert.match((await run("merge", project)).note, /Uncommitted/);
    assert.match((await run("list", project)).list, /uncommitted, 0 commit/);

    writeFileSync(path.join(project, "a.txt"), "mine\n");
    assert.match((await run("merge commit", project)).note, /project's own changes/);
    git(repo, "checkout", "-q", "--", "app/a.txt");
    assert.match((await run("merge commit", project)).note, /Merged 1/);
    assert.equal(readFileSync(path.join(project, "a.txt"), "utf8"), "two\n");
    assert.ok(existsSync(path.join(project, "new file.txt")));
    assert.ok(!existsSync(path.join(project, ".openbuild")));

    // A conflict leaves the project as it was.
    writeFileSync(path.join(work, "a.txt"), "theirs\n");
    writeFileSync(path.join(project, "a.txt"), "ours\n");
    git(repo, "commit", "-q", "-am", "ours");
    assert.match((await run("merge commit", project)).note, /Not merged.*a\.txt/);
    assert.equal(readFileSync(path.join(project, "a.txt"), "utf8"), "ours\n");
    assert.equal(git(repo, "status", "--porcelain", "--untracked-files=no"), "");

    // An ignored file made by hand counts; a link out of the worktree is never followed.
    writeFileSync(path.join(work, ".env"), "x");
    mkdirSync(path.join(dir, "outside"));
    writeFileSync(path.join(dir, "outside", "keep.txt"), "k");
    symlinkSync(path.join(dir, "outside"), path.join(work, "linked"), "junction");
    assert.match((await run("remove", project)).note, /Not removed.*\.env/);
    const gone = await run("remove discard", project);
    assert.match(gone.note, /removed.*branch openbuild\/t1 kept/);
    assert.ok(!existsSync(work));
    assert.ok(existsSync(path.join(dir, "outside", "keep.txt")));
    assert.equal(worktrees().length, 0);
    assert.equal(chatDir(project, "t1"), project);
    assert.ok(git(repo, "branch", "--list", "openbuild/t1"));

    // A clean one goes without a word, and its merged branch with it.
    await run("", project, "t3");
    assert.match((await run("remove", project, "t9")).note, /No worktree/);
    assert.equal((await run("remove t3", project, "t9")).note, "Worktree removed; this chat works in the project again");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a chat with a worktree writes there, asks there and undoes there", async () => {
  const { dir, repo, project } = setup();
  let calls = 0;
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const delta = req.url!.endsWith("/models") ? null : calls++ === 0
        ? { tool_calls: [{ index: 0, id: "c1", function: { name: "write_file", arguments: JSON.stringify({ path: "made.txt", content: "hi\n" }) } }] }
        : { content: "done" };
      if (!delta) return res.end(JSON.stringify({ data: [{ id: "m" }] }));
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: calls === 1 ? "tool_calls" : "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  const home = process.env.USERPROFILE!;
  mkdirSync(path.join(home, ".openbuild"), { recursive: true });
  writeFileSync(path.join(home, ".openbuild", "providers.json"), JSON.stringify({ providers: [{ id: "mock", label: "Mock", baseUrl: `http://127.0.0.1:${port}/v1`, models: ["m"] }] }));
  const harness = spawn(process.execPath, ["--import", "tsx", path.resolve("tools/agent-harness.ts")], { env: process.env, stdio: ["pipe", "pipe", "inherit"] });
  const seen: any[] = [];
  const waiting: [(m: any) => boolean, (m: any) => void][] = [];
  createInterface({ input: harness.stdout! }).on("line", (line) => {
    const m = JSON.parse(line);
    seen.push(m);
    for (const [want, done] of waiting) if (want(m)) done(m);
  });
  const until = (want: (m: any) => boolean) => new Promise<any>((done, fail) => {
    const found = seen.find(want);
    if (found) return done(found);
    waiting.push([want, done]);
    setTimeout(() => fail(new Error("timeout " + JSON.stringify(seen).slice(-2000))), 30000).unref();
  });
  const send = (m: object) => harness.stdin!.write(JSON.stringify(m) + "\n");
  try {
    send({ cmd: "hub", action: "open", workspace: project });
    send({ cmd: "hub", action: "save", workspace: project, target: "t1", messages: [{ role: "user", who: "You", content: "make it", images: "", bot: "" }] });
    send({ cmd: "worktree", words: "", thread: "t1", workspace: project, lang: "en" });
    await until((m) => m.event === "worktrees");
    const work = chatDir(project, "t1");
    send({ id: 1, cmd: "chat", thread: "t1", workspace: project, provider: "mock", model: "m", mode: "ask", messages: [{ role: "user", content: "make it" }] });
    await until((m) => m.event === "permission");
    send({ cmd: "permit", run: "t1", answer: "yes" });
    await until((m) => m.event === "done" || m.event === "error");
    assert.equal(readFileSync(path.join(work, "made.txt"), "utf8"), "hi\n");
    assert.ok(!existsSync(path.join(project, "made.txt")));
    send({ cmd: "checkpoint", action: "undo", thread: "t1", workspace: project, words: "" });
    await until((m) => m.event === "hub" && m.reverted);
    assert.ok(!existsSync(path.join(work, "made.txt")));
    assert.equal(git(repo, "status", "--porcelain"), "");
  } finally {
    harness.stdin!.end();
    server.close();
    await new Promise((r) => harness.on("close", r));
    rmSync(dir, { recursive: true, force: true });
  }
});
