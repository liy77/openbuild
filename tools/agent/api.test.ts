/** The headless API end to end: a mock model, a temporary home and workspace, the real harness. */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

/** Asked to "write", it calls a command; asked to "hang", it never ends; then it answers. */
function mockModel() {
  return createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const { messages = [] } = JSON.parse(raw || "{}");
      const last = messages.at(-1);
      res.writeHead(200, { "content-type": "text/event-stream" });
      const delta = (d: unknown) => res.write(`data: ${JSON.stringify({ choices: [{ delta: d }] })}\n\n`);
      if (last?.role === "user" && last.content.includes("hang")) return void delta({ content: "waiting" });
      if (last?.role === "user" && last.content.includes("write")) {
        delta({ tool_calls: [{ index: 0, id: "c1", function: { name: "run_command", arguments: JSON.stringify({ command: "mkdir made" }) } }] });
      } else delta({ content: last?.role === "tool" ? `tool said: ${last.content.slice(0, 40)}` : "hello from mock" });
      res.end("data: [DONE]\n\n");
    });
  });
}

test("headless API", { timeout: 60000 }, async () => {
  const dir = mkdtempSync(path.join(tmpdir(), "openbuild-api-"));
  const workspace = path.join(dir, "work");
  mkdirSync(path.join(dir, ".openbuild"), { recursive: true });
  mkdirSync(workspace);
  // Nothing of the real user is read or written.
  process.env.USERPROFILE = process.env.HOME = dir;
  const model = mockModel();
  await new Promise<void>((r) => model.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${(model.address() as { port: number }).port}/v1`;
  writeFileSync(path.join(dir, ".openbuild", "providers.json"), JSON.stringify({ providers: [{ id: "mock", label: "Mock", baseUrl, auth: "none", models: ["mock-1"] }] }));
  const { startApi, apiFile } = await import("./api.js");
  const { rulesFile } = await import("./permissions.js");
  const { writeJson } = await import("./store.js");
  // A rule that allows every command must not apply to the API.
  writeJson(rulesFile(workspace), { rules: [{ tool: "run_command", resource: "*", effect: "allow" }] });

  const api = await startApi({ workspace, port: 0, provider: "mock" });
  try {
    const call = async (route: string, body?: unknown, token = api.token) => {
      const res = await fetch(api.url + route, { method: body === undefined ? "GET" : "POST", headers: { authorization: `Bearer ${token}` }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, body: (await res.json()) as any };
    };
    const until = async <T>(get: () => Promise<T | undefined | false>) => {
      for (let i = 0; i < 300; i++) {
        const value = await get();
        if (value) return value;
        await new Promise((r) => setTimeout(r, 100));
      }
      throw new Error("timed out");
    };
    const raw = (headers: Record<string, string>) => new Promise<number>((resolve) => {
      request(api.url + "/v1/status", { headers: { authorization: `Bearer ${api.token}`, ...headers } }, (res) => { res.resume(); resolve(res.statusCode!); }).end();
    });

    assert.equal((api.server.address() as { address: string }).address, "127.0.0.1");
    assert.equal((await call("/v1/status", undefined, "wrong")).status, 401);
    assert.equal(await raw({}), 200);
    assert.equal(await raw({ host: "evil.example" }), 403);
    assert.equal(await raw({ origin: "http://evil.example" }), 403);
    assert.equal((await call("/v1/prompt", { text: "x", mode: "auto" })).status, 400);

    const stream = await fetch(api.url + "/v1/events", { headers: { authorization: `Bearer ${api.token}` } });
    let seen = "";
    void (async () => { for await (const c of stream.body!) seen += Buffer.from(c).toString(); })().catch(() => {});

    const answered = async (chat: string) => until(async () => {
      const c = (await call(`/v1/chats/${chat}`)).body;
      return c.state === "done" && c;
    });
    const plain = (await call("/v1/prompt", { text: "hi" })).body.chat;
    assert.equal((await call(`/v1/chats/${plain}`)).status, 200);
    assert.match((await answered(plain)).messages.at(-1).content, /hello from mock/);

    const approval = async () => until(async () => (await call("/v1/approvals")).body.approvals[0]);
    await call(`/v1/chats/${plain}/prompt`, { text: "write please" });
    const first = await approval();
    assert.equal((await call(`/v1/chats/${plain}/prompt`, { text: "again" })).status, 409);
    assert.equal((await call(`/v1/approvals/${first.id}`, { approve: "always" })).status, 400);
    assert.equal((await call(`/v1/approvals/${first.id}`, { approve: false })).status, 200);
    assert.equal((await call(`/v1/approvals/${first.id}`, { approve: true })).status, 404);
    assert.match((await answered(plain)).messages.at(-1).content, /denied/);
    assert.equal(existsSync(path.join(workspace, "made")), false);

    await call(`/v1/chats/${plain}/prompt`, { text: "write now" });
    await call(`/v1/approvals/${(await approval()).id}`, { approve: true });
    await answered(plain);
    assert.equal(existsSync(path.join(workspace, "made")), true);

    const slow = (await call("/v1/prompt", { text: "hang" })).body.chat;
    await until(async () => seen.includes("waiting"));
    assert.equal((await call(`/v1/chats/${slow}/stop`, {})).status, 200);
    await until(async () => (await call(`/v1/chats/${slow}`)).body.state === "stopped");
    assert.equal((await call("/v1/chats")).body.chats.length, 2);
    assert.match(seen, /"type":"approval"[\s\S]*"type":"done"/);
    assert.equal(existsSync(apiFile()), true);
  } finally {
    api.close();
    model.closeAllConnections();
    model.close();
    assert.equal(existsSync(apiFile()), false);
    setTimeout(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10 }), 1500);
  }
});
