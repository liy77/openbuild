/** npx tsx --test tools/agent/sessions.test.ts */
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { startTurn } from "./checkpoints.js";
import { hub } from "./hub.js";
import { exportPath, session, turnsSince } from "./sessions.js";

const say = (content: string) => ({ role: "user", who: "You", content, images: "", bot: "" });

test("repeated prompts map to their own checkpoints", () => {
  const messages = [say("go"), say("other"), say("go")];
  const asks = [{ ask: "go", parts: [1] }, { ask: "other", parts: [] }, { ask: "go", parts: [1] }];
  assert.equal(turnsSince(asks, messages, 0), 2);
  assert.equal(turnsSince(asks, messages, 2), 1);
  assert.equal(turnsSince([], messages, 0), -1);
});

test("rename, pin, fork, export and an edit that reverts files", async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "ob-sessions-"));
  process.env.USERPROFILE = process.env.HOME = path.join(dir, "home");
  const root = path.join(dir, "ws");
  mkdirSync(root);
  const file = path.join(root, "a.txt");
  writeFileSync(file, "zero\n");
  try {
    hub({ action: "open", workspace: root });
    hub({ action: "save", workspace: root, target: "t1", messages: [say("change it")] });
    const turn = startTurn(root, "t1", "change it");
    await turn.before(root, "a.txt");
    writeFileSync(file, "one\n");
    await turn.finish();

    const run = (action: string, extra = {}) => session({ action, workspace: root, thread: "t1", ...extra });
    await run("rename", { value: "Mine" });
    await run("pin");
    hub({ action: "save", workspace: root, target: "t1", messages: [say("change it")] });
    assert.match(hub({ action: "list", workspace: root }).chats, /^t1¦★ Mine$/);
    assert.ok((await run("fork", { number: 1 })).show);
    assert.equal((await run("fork", { number: 5 })).show, undefined);

    assert.equal(exportPath(root, "../out.md", "x"), "");
    await run("export", { value: "notes" });
    assert.match(readFileSync(path.join(root, "notes.md"), "utf8"), /^# Mine\n\n## You\n\nchange it\n/);

    writeFileSync(file, "by hand\n");
    const blocked = await run("edit", { number: 1, value: "revert", text: "again" });
    assert.equal(blocked.resend, undefined);
    assert.equal(readFileSync(file, "utf8"), "by hand\n");
    const forced = await run("edit", { number: 1, value: "revert force", text: "again" });
    assert.equal(forced.resend, "again");
    assert.equal(readFileSync(file, "utf8"), "zero\n");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
