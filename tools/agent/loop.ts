/** Laço do agente: modelo → ferramentas → modelo, nos dois formatos de API. */
import { setTimeout as sleep } from "node:timers/promises";
import { toolsFor, execute, describe, diffOf, groupOf, TOOLS, type Mode, type ToolContext, type ToolSpec } from "./tools.js";
import { runHooks, type Hook } from "./extensions.js";
import { codeSpec, runScript } from "./codemode.js";
import { noteHeaders } from "./limits.js";
import { gate } from "./permissions.js";
import { estimate, fromAnthropic, fromOpenAI, guessed, type Tokens } from "./usage.js";

export type Events = {
  token(text: string): void;
  tool(line: string): void;
  /** Devolve false se o usuário negar; "always" vira regra do projeto. */
  permit(line: string): Promise<boolean | "always">;
  /** Tokens of one request, also of one that was cut short; `child` marks a child agent's. */
  usage(tokens: Tokens, child?: boolean): void;
};
export type Turn = {
  wire: "openai" | "anthropic";
  url: string;
  apiKey: string;
  model: string;
  headers?: Record<string, string>;
  system: string;
  history: { role: string; content: any }[];
  mode: Mode;
  ctx: ToolContext;
  events: Events;
  maxSteps: number;
  /** Tool groups the bot may use; missing means all. */
  allowed?: string[];
  /** Reasoning effort; empty sends nothing. */
  effort?: string;
  /** Nobody typed the prompt (scheduled): every risky call asks, whatever the mode or rules allow. */
  unattended?: boolean;
  /** Context window of the model, in tokens. */
  window: number;
  /** Called before a tool that may change files; `file` is the one it names. */
  beforeWrite?: (file?: string) => Promise<void>;
  /** Narrows the tools by name, on top of the mode and `allowed`; child agents inherit it. */
  only?: (name: string) => boolean;
  extra: { specs: ToolSpec[]; calls: Map<string, (input: any) => Promise<string>>; hooks: Hook[] };
};

/** As ferramentas próprias mais as das extensões; no modo plano, só leitura. */
function offered(turn: Turn) {
  const extra = turn.extra.specs.filter((t) => turn.mode !== "plan" || !t.risky);
  const own = (t: ToolSpec) => t.name === "remember" || t.name === "task" || t.name === "code" || !turn.allowed || turn.allowed.includes(groupOf(t.name));
  return [...toolsFor(turn.mode), codeSpec, ...extra].filter((t) => own(t) && (turn.only?.(t.name) ?? true));
}

async function* sse(res: Response) {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split("\n");
    buf = lines.pop() || "";
    for (const line of lines) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data && data !== "[DONE]") yield JSON.parse(data);
    }
  }
}

/** Rate limits and server errors are tried again, waiting what the API asks for. */
async function post(turn: Turn, headers: Record<string, string>, body: unknown) {
  for (let attempt = 0; ; attempt++) {
    const res = await fetch(turn.url, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers, ...turn.headers },
      body: JSON.stringify(body),
      signal: turn.ctx.signal,
      // A key never follows a redirect to another address.
      redirect: "error",
    });
    noteHeaders(turn.url, res.headers);
    if (res.ok) return res;
    const text = (await res.text()).replace(/\s+/g, " ").slice(0, 300);
    if (attempt >= 3 || (res.status !== 429 && res.status < 500)) throw new Error(`${res.status} ${text}`);
    const wait = Math.min(Number(res.headers.get("retry-after")) || 2 ** attempt, 30);
    turn.events.tool(`… ${res.status}: trying again in ${wait}s`);
    await sleep(wait * 1000, undefined, { signal: turn.ctx.signal });
  }
}

/** Near the window, old tool results are replaced by a note; the last three stay. */
function prune(messages: any[], window: number) {
  if (estimate(messages) < window * 0.7) return;
  const results: any[] = [];
  for (const m of messages) {
    if (m.role === "tool") results.push(m);
    else if (Array.isArray(m.content)) results.push(...m.content.filter((b: any) => b.type === "tool_result"));
  }
  for (const r of results.slice(0, -3)) {
    if (Array.isArray(r.content) || String(r.content).length > 200) r.content = "[older tool output removed to save context]";
  }
}

/** Calls that only read run together; the others keep their order. */
const READS = new Set(["read_file", "list_dir", "glob", "grep", "web_search", "web_fetch", "task"]);
async function useAll<T>(calls: T[], name: (c: T) => string, run: (c: T) => Promise<unknown>) {
  const out: any[] = [];
  let i = 0;
  while (i < calls.length) {
    let j = i + 1;
    if (READS.has(name(calls[i]))) while (j < calls.length && READS.has(name(calls[j]))) j++;
    // A stop waits for all of them: nothing keeps working after the turn has ended.
    for (const r of await Promise.allSettled(calls.slice(i, j).map(run))) {
      if (r.status === "rejected") throw r.reason;
      out.push(r.value);
    }
    i = j;
  }
  return out;
}

/** The first line of a result, and how many more there are. */
function outcome(out: string) {
  const lines = out.trimEnd().split("\n");
  return `${lines[0].slice(0, 100)}${lines.length > 1 ? `  (+${lines.length - 1} lines)` : ""}`;
}

async function useTool(turn: Turn, name: string, input: Record<string, any>): Promise<{ out: string; failed: boolean; image?: string; denied?: boolean }> {
  const line = describe(name, input);
  const spec = offered(turn).find((t) => t.name === name);
  let shown = false;
  try {
    if (!spec) throw new Error([...TOOLS, ...turn.extra.specs].some((t) => t.name === name) ? "not allowed for this chat" : `unknown tool ${name}`);
    const diff = diffOf(name, input, turn.ctx.root);
    if (diff) turn.events.tool(diff);
    const asks = turn.mode === "ask" || (turn.mode === "edits" && groupOf(name) !== "write");
    // The project's permission rules have the last word over the mode.
    const refused = await gate(turn.events, turn.ctx.signal, turn.ctx.root, name, input, !!spec.risky && (asks || !!turn.unattended), line, turn.unattended);
    if (refused) {
      turn.events.tool(`● ${line}`);
      turn.events.tool("  ⎿ denied");
      return { out: refused, failed: true, denied: true };
    }
    // What changes things shows before it runs; reads, which run together, show with their result.
    if (spec.risky || name === "code") { turn.events.tool(`● ${line}`); shown = true; }
    // The checkpoint of the turn is taken before the first thing that may change files.
    // Acting on a web page changes no file of the project.
    if (spec.risky && !name.startsWith("browser_")) await turn.beforeWrite?.(name === "edit_file" || name === "write_file" ? String(input.path) : undefined);
    await runHooks(turn.extra.hooks, "PreToolUse", name, input, turn.ctx.root);
    const call = turn.extra.calls.get(name);
    // A script's calls come back through here, so each one meets the same gate, checkpoint and hooks.
    const out = name === "code" ? await runScript(input, offered(turn).map((t) => t.name), turn.ctx.signal, (tool, args) => useTool(turn, tool, args))
      : call ? await call(input) : await execute(name, input, turn.ctx);
    await runHooks(turn.extra.hooks, "PostToolUse", name, input, turn.ctx.root);
    if (!shown) turn.events.tool(`● ${line}`);
    turn.events.tool(`  ⎿ ${outcome(out)}`);
    return { out, failed: false, image: spec.image?.() };
  } catch (e) {
    if (turn.ctx.signal.aborted) throw e;
    const message = (e as Error).message;
    if (!shown) turn.events.tool(`● ${line}`);
    turn.events.tool(`  ⎿ error: ${message.replace(/\s+/g, " ").slice(0, 120)}`);
    return { out: `error: ${message}`, failed: true };
  }
}

async function openai(turn: Turn) {
  const messages: any[] = [{ role: "system", content: turn.system }, ...turn.history];
  const tools = offered(turn).map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
  for (let step = 0; step < turn.maxSteps; step++) {
    prune(messages, turn.window);
    const res = await post(turn, turn.apiKey ? { Authorization: `Bearer ${turn.apiKey}` } : {}, { model: turn.model, messages, ...(tools.length ? { tools } : {}), ...(turn.effort ? { reasoning_effort: turn.effort } : {}), stream: true, stream_options: { include_usage: true } });
    let reported: any = null;
    let content = "";
    const calls: { id: string; type: "function"; function: { name: string; arguments: string } }[] = [];
    try {
      for await (const j of sse(res)) {
        if (j.usage) reported = j.usage;
        const delta = j.choices?.[0]?.delta;
        if (delta?.content) { content += delta.content; turn.events.token(delta.content); }
        for (const c of delta?.tool_calls || []) {
          const at = c.index ?? calls.length;
          calls[at] ??= { id: c.id || `call_${step}_${at}`, type: "function", function: { name: "", arguments: "" } };
          if (c.function?.name) calls[at].function.name += c.function.name;
          if (c.function?.arguments) calls[at].function.arguments += c.function.arguments;
        }
      }
    } finally {
      // A stopped answer still spent tokens. Some servers send no usage: then it is estimated.
      turn.events.usage(reported ? fromOpenAI(reported) : guessed(estimate(messages) + estimate(tools), estimate(content) + estimate(calls.filter(Boolean))));
    }
    const made = calls.filter(Boolean);
    if (!made.length) return;
    messages.push({ role: "assistant", content: content || null, tool_calls: made });
    messages.push(...(await useAll(made, (c) => c.function.name, async (call) => {
      let input: Record<string, any>;
      try { input = JSON.parse(call.function.arguments || "{}"); }
      catch { return { role: "tool", tool_call_id: call.id, content: "error: arguments are not valid JSON" }; }
      const r = await useTool(turn, call.function.name, input);
      return { role: "tool", tool_call_id: call.id, content: r.out };
    })));
    turn.events.token("\n");
  }
  turn.events.tool("✗ step limit reached");
}

async function anthropic(turn: Turn) {
  const messages: any[] = [...turn.history];
  const tools = offered(turn).map((t) => ({ name: t.name, description: t.description, input_schema: t.parameters }));
  // Recusas dos classificadores passam para um modelo reserva no próprio servidor.
  const fallback = /^claude-(opus|sonnet)-5/.test(turn.model);
  const headers: Record<string, string> = { "x-api-key": turn.apiKey, "anthropic-version": "2023-06-01" };
  if (fallback) headers["anthropic-beta"] = "server-side-fallback-2026-07-01";
  for (let step = 0; step < turn.maxSteps; step++) {
    prune(messages, turn.window);
    const res = await post(turn, headers, {
      model: turn.model, max_tokens: 32000, system: turn.system, messages, tools, stream: true,
      cache_control: { type: "ephemeral" }, ...(fallback ? { fallbacks: "default" } : {}), ...(turn.effort ? { output_config: { effort: turn.effort } } : {}),
    });
    let blocks: any[] = [];
    let stop = "";
    let reported: any = null;
    let finished = false;
    try { for await (const e of sse(res)) {
      if (e.type === "message_start" && e.message?.usage) reported = { ...e.message.usage };
      // The closing usage carries the final output and may repeat the input fields.
      if (e.type === "message_delta" && e.usage) {
        reported = { ...reported, ...Object.fromEntries(Object.entries(e.usage).filter(([, v]) => v != null)) };
        finished = true;
      }
      if (e.type === "content_block_start") blocks[e.index] = { ...e.content_block, json: "" };
      else if (e.type === "content_block_delta") {
        const b = blocks[e.index];
        if (e.delta.type === "text_delta") { b.text += e.delta.text; turn.events.token(e.delta.text); }
        else if (e.delta.type === "input_json_delta") b.json += e.delta.partial_json;
        else if (e.delta.type === "thinking_delta") b.thinking += e.delta.thinking;
        else if (e.delta.type === "signature_delta") b.signature = e.delta.signature;
      } else if (e.type === "message_delta") stop = e.delta.stop_reason || stop;
      else if (e.type === "error") throw new Error(e.error?.message || "stream error");
    } } finally {
      const t = reported ? fromAnthropic(reported) : guessed(estimate(messages) + estimate(tools), estimate(blocks));
      // Cut before the end: the input is real, the output a guess.
      if (reported && !finished) { t.out = Math.max(t.out, estimate(blocks)); t.estimated = 1; }
      turn.events.usage(t);
    }
    if (stop === "refusal") throw new Error("the model declined this request");
    if (stop === "max_tokens") turn.events.tool("✗ the answer was cut off (max_tokens)");
    blocks = blocks.filter(Boolean);
    // O que veio antes de um fallback é do modelo que recusou.
    const at = blocks.findLastIndex((b) => b.type === "fallback");
    if (at >= 0) blocks = blocks.filter((b, i) => i >= at || b.type === "text");
    const bad = new Set<string>();
    const content = blocks.map(({ json, ...b }) => {
      if (b.type === "tool_use") {
        try { b.input = json ? JSON.parse(json) : {}; } catch { bad.add(b.id); b.input = {}; }
      }
      return b;
    });
    if (stop !== "tool_use") return;
    messages.push({ role: "assistant", content });
    const results = await useAll(content.filter((b) => b.type === "tool_use"), (c) => c.name, async (call) => {
      const r = bad.has(call.id) ? { out: "error: input is not valid JSON", failed: true } : await useTool(turn, call.name, call.input);
      const seen = "image" in r && r.image ? [{ type: "text", text: r.out }, { type: "image", source: { type: "base64", media_type: "image/png", data: r.image } }] : r.out;
      return { type: "tool_result", tool_use_id: call.id, content: seen, is_error: r.failed };
    });
    messages.push({ role: "user", content: results });
    turn.events.token("\n");
  }
  turn.events.tool("✗ step limit reached");
}

export function runTurn(turn: Turn) {
  return turn.wire === "anthropic" ? anthropic(turn) : openai(turn);
}
