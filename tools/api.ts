/** OpenBuild without the screen: `serve` starts the local API, the other commands talk to it. */
import { apiFile, startApi } from "./agent/api.js";
import { readJson } from "./agent/store.js";

const USAGE = `usage: npx tsx tools/api.ts <command>
  serve [--workspace DIR] [--port N] [--provider ID] [--model NAME] [--lang en|pt]
  chats                      list the chats of the workspace
  show <chat>                print a chat
  send [--chat ID] [--plan] [--detach] <prompt...>
  follow [chat]              stream events
  stop <chat>
  approvals                  list what waits for an answer
  approve <id> | deny <id>`;

const args = process.argv.slice(2);
const command = args.shift();

function option(name: string) {
  const at = args.indexOf(`--${name}`);
  if (at < 0) return undefined;
  const [, value] = args.splice(at, 2);
  if (value === undefined) throw new Error(`--${name} needs a value`);
  return value;
}
function flag(name: string) {
  const at = args.indexOf(`--${name}`);
  if (at >= 0) args.splice(at, 1);
  return at >= 0;
}

function server() {
  const saved = readJson<{ url?: string; token?: string }>(apiFile(), {});
  const url = process.env.OPENBUILD_API_URL || saved.url;
  const token = process.env.OPENBUILD_API_TOKEN || saved.token;
  if (!url || !token) throw new Error("no server is running: start one with `serve`");
  return { url, token };
}

async function request(route: string, body?: unknown, signal?: AbortSignal) {
  const { url, token } = server();
  const res = await fetch(url + route, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${token}` },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: "error",
    signal,
  });
  if (!res.ok) throw new Error(`${res.status} ${((await res.json().catch(() => ({}))) as { error?: string }).error ?? ""}`);
  return res;
}
const json = async (route: string, body?: unknown) => (await request(route, body)).json() as Promise<any>;

/** What a terminal would obey, other than line breaks and tabs, is not printed. */
const plain = (v: unknown) => String(v ?? "").replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "");

/** Prints events; with `until`, returns when that chat ends. */
async function follow(res: Response, until?: string) {
  const decoder = new TextDecoder();
  let buffer = "";
  for await (const chunk of res.body!) {
    buffer += decoder.decode(chunk as Uint8Array, { stream: true });
    const blocks = buffer.split("\n\n");
    buffer = blocks.pop()!;
    for (const block of blocks) {
      const data = block.split("\n").find((l) => l.startsWith("data: "));
      if (!data) continue;
      const e = JSON.parse(data.slice(6));
      if (e.type === "token") process.stdout.write(plain(e.text));
      else if (e.type === "approval") console.log(`\n[approval] ${plain(e.detail)}\n  approve ${e.approval}\n  deny ${e.approval}`);
      else if (e.type === "error") console.log(`\n[error] ${plain(e.message)}`);
      else if (e.type === "done") console.log("\n[done]");
      if (until && e.chat === until && (e.type === "done" || e.type === "error")) {
        process.exitCode = e.type === "error" ? 1 : 0;
        return;
      }
    }
  }
}

async function main() {
  if (command === "serve") {
    const port = option("port");
    const api = await startApi({
      workspace: option("workspace") ?? process.cwd(),
      port: port === undefined ? undefined : Number(port),
      provider: option("provider"),
      model: option("model"),
      lang: option("lang") === "pt" ? "pt" : "en",
    });
    console.log(`OpenBuild API on ${api.url} (token in ${apiFile()}). Ctrl+C stops it.`);
    for (const signal of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"] as const) {
      process.on(signal, () => { api.close(); process.exit(0); });
    }
    return;
  }
  const id = () => {
    if (!args[0]) throw new Error(USAGE);
    return encodeURIComponent(args[0]);
  };
  if (command === "chats") {
    for (const c of (await json("/v1/chats")).chats) console.log(`${c.id}  ${c.state || "-"}  ${plain(c.title)}`);
  } else if (command === "show") {
    for (const m of (await json(`/v1/chats/${id()}`)).messages) console.log(`## ${plain(m.who || m.role)}\n${plain(m.content)}\n`);
  } else if (command === "send") {
    const chat = option("chat");
    const plan = flag("plan");
    const detach = flag("detach");
    const text = args.join(" ");
    if (!text) throw new Error(USAGE);
    // Listen first, so nothing of the answer is missed.
    const stop = new AbortController();
    const events = detach ? undefined : await request("/v1/events", undefined, stop.signal);
    const sent = await json(chat ? `/v1/chats/${encodeURIComponent(chat)}/prompt` : "/v1/prompt", { text, mode: plan ? "plan" : "ask" });
    console.log(`chat ${sent.chat}`);
    if (events) {
      await follow(events, sent.chat);
      stop.abort();
    }
  } else if (command === "follow") {
    await follow(await request(args[0] ? `/v1/events?chat=${id()}` : "/v1/events"));
  } else if (command === "stop") {
    await json(`/v1/chats/${id()}/stop`, {});
  } else if (command === "approvals") {
    for (const a of (await json("/v1/approvals")).approvals) console.log(`${a.id}  ${a.chat}\n  ${plain(a.detail)}`);
  } else if (command === "approve" || command === "deny") {
    await json(`/v1/approvals/${id()}`, { approve: command === "approve" });
  } else {
    console.log(USAGE);
    process.exitCode = command ? 1 : 0;
  }
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exitCode = 1;
});
