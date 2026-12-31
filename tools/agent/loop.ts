/** Laço do agente: modelo → ferramentas → modelo, nos dois formatos de API. */
import { toolsFor, execute, describe, TOOLS, type Mode, type ToolContext, type ToolSpec } from "./tools.js";
import { runHooks, type Hook } from "./extensions.js";

export type Events = {
  token(text: string): void;
  tool(line: string): void;
  /** Devolve false se o usuário negar. */
  permit(line: string): Promise<boolean>;
};
export type Turn = {
  wire: "openai" | "anthropic";
  url: string;
  apiKey: string;
  model: string;
  headers?: Record<string, string>;
  system: string;
  history: { role: string; content: string }[];
  mode: Mode;
  ctx: ToolContext;
  events: Events;
  maxSteps: number;
  extra: { specs: ToolSpec[]; calls: Map<string, (input: any) => Promise<string>>; hooks: Hook[] };
};

/** As ferramentas próprias mais as das extensões; no modo plano, só leitura. */
function offered(turn: Turn) {
  const extra = turn.extra.specs.filter((t) => turn.mode !== "plan" || !t.risky);
  return [...toolsFor(turn.mode), ...extra];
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

async function post(turn: Turn, headers: Record<string, string>, body: unknown) {
  const res = await fetch(turn.url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...headers, ...turn.headers },
    body: JSON.stringify(body),
    signal: turn.ctx.signal,
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).replace(/\s+/g, " ").slice(0, 300)}`);
  return res;
}

async function useTool(turn: Turn, name: string, input: Record<string, any>): Promise<{ out: string; failed: boolean }> {
  const line = describe(name, input);
  const spec = offered(turn).find((t) => t.name === name);
  try {
    if (!spec) throw new Error([...TOOLS, ...turn.extra.specs].some((t) => t.name === name) ? "not allowed in plan mode" : `unknown tool ${name}`);
    if (spec.risky && turn.mode === "ask" && !(await turn.events.permit(line))) {
      turn.events.tool(`✗ ${line} (denied)`);
      return { out: "The user denied this call.", failed: true };
    }
    turn.events.tool(`⚙ ${line}`);
    await runHooks(turn.extra.hooks, "PreToolUse", name, input, turn.ctx.root);
    const call = turn.extra.calls.get(name);
    const out = call ? await call(input) : await execute(name, input, turn.ctx);
    await runHooks(turn.extra.hooks, "PostToolUse", name, input, turn.ctx.root);
    return { out, failed: false };
  } catch (e) {
    if (turn.ctx.signal.aborted) throw e;
    const message = (e as Error).message;
    turn.events.tool(`✗ ${line}: ${message.slice(0, 120)}`);
    return { out: `error: ${message}`, failed: true };
  }
}

async function openai(turn: Turn) {
  const messages: any[] = [{ role: "system", content: turn.system }, ...turn.history];
  const tools = offered(turn).map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }));
  for (let step = 0; step < turn.maxSteps; step++) {
    const res = await post(turn, { Authorization: `Bearer ${turn.apiKey}` }, { model: turn.model, messages, tools, stream: true });
    let content = "";
    const calls: { id: string; type: "function"; function: { name: string; arguments: string } }[] = [];
    for await (const j of sse(res)) {
      const delta = j.choices?.[0]?.delta;
      if (delta?.content) { content += delta.content; turn.events.token(delta.content); }
      for (const c of delta?.tool_calls || []) {
        const at = c.index ?? calls.length;
        calls[at] ??= { id: c.id || `call_${step}_${at}`, type: "function", function: { name: "", arguments: "" } };
        if (c.function?.name) calls[at].function.name += c.function.name;
        if (c.function?.arguments) calls[at].function.arguments += c.function.arguments;
      }
    }
    const made = calls.filter(Boolean);
    if (!made.length) return;
    messages.push({ role: "assistant", content: content || null, tool_calls: made });
    for (const call of made) {
      let input: Record<string, any>;
      try { input = JSON.parse(call.function.arguments || "{}"); }
      catch { messages.push({ role: "tool", tool_call_id: call.id, content: "error: arguments are not valid JSON" }); continue; }
      const r = await useTool(turn, call.function.name, input);
      messages.push({ role: "tool", tool_call_id: call.id, content: r.out });
    }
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
    const res = await post(turn, headers, {
      model: turn.model, max_tokens: 32000, system: turn.system, messages, tools, stream: true,
      cache_control: { type: "ephemeral" }, ...(fallback ? { fallbacks: "default" } : {}),
    });
    let blocks: any[] = [];
    let stop = "";
    for await (const e of sse(res)) {
      if (e.type === "content_block_start") blocks[e.index] = { ...e.content_block, json: "" };
      else if (e.type === "content_block_delta") {
        const b = blocks[e.index];
        if (e.delta.type === "text_delta") { b.text += e.delta.text; turn.events.token(e.delta.text); }
        else if (e.delta.type === "input_json_delta") b.json += e.delta.partial_json;
        else if (e.delta.type === "thinking_delta") b.thinking += e.delta.thinking;
        else if (e.delta.type === "signature_delta") b.signature = e.delta.signature;
      } else if (e.type === "message_delta") stop = e.delta.stop_reason || stop;
      else if (e.type === "error") throw new Error(e.error?.message || "stream error");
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
    const results = [];
    for (const call of content.filter((b) => b.type === "tool_use")) {
      const r = bad.has(call.id) ? { out: "error: input is not valid JSON", failed: true } : await useTool(turn, call.name, call.input);
      results.push({ type: "tool_result", tool_use_id: call.id, content: r.out, is_error: r.failed });
    }
    messages.push({ role: "user", content: results });
    turn.events.token("\n");
  }
  turn.events.tool("✗ step limit reached");
}

export function runTurn(turn: Turn) {
  return turn.wire === "anthropic" ? anthropic(turn) : openai(turn);
}
