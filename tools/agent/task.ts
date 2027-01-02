/**
 * The `task` tool: the agent hands a job to a child agent with its own context and gets a report back.
 * A child never has more than its parent: same mode, permission gate, checkpoints, hooks, provider,
 * key and stop signal; its tools are the parent's, narrowed. Children cannot start children.
 */
import { agentsOf, allowedBy, stepsOf, modelFor, type AgentDef } from "./agents.js";
import { runTurn, type Turn } from "./loop.js";
import type { ToolSpec } from "./tools.js";
import { addTokens, totalOf, short, windowFor, type Tokens } from "./usage.js";

export type TaskHost = {
  /** One line of a child's progress, shown in the chat. */
  progress(line: string): void;
  /** A change about to be made, shown before it is asked about. */
  diff(block: string): void;
  /** A child ran a tool. */
  step(): void;
  changed(file: string): void;
  tr(en: string, pt: string): string;
  /** The provider's listed models: a project's definition may only pick one of them. */
  models: string[];
};

/** Children of one answer running at the same time, and in total. */
const AT_ONCE = 4;
const IN_TOTAL = 24;
const EXPLORE = new Set(["read_file", "list_dir", "glob", "grep", "web_search", "web_fetch", "load_skill"]);
const REPORT = 30000;

type Kind = { name: string; description: string; prompt: string; def?: AgentDef };
const BUILT_IN: Kind[] = [
  { name: "explorer", description: "read-only: searches and reads files and the web, changes nothing", prompt: "You are a read-only explorer. Find what was asked and report it with file paths and line numbers." },
  { name: "general", description: "does a self-contained job with the same tools you have", prompt: "Do the job completely, then report what you did and what is left." },
];

function kindsOf(root: string): Kind[] {
  const own = agentsOf(root).filter((a) => !BUILT_IN.some((k) => k.name === a.name));
  return [...BUILT_IN, ...own.map((def) => ({ name: def.name, description: def.description, prompt: def.prompt, def }))];
}

/**
 * The tool of one answer. `parent` is read when a child starts, so it has the turn's real tools,
 * callbacks and signal; `system` is the prompt without the parent's persona.
 */
export function taskTool(root: string, parent: () => Turn, system: string, host: TaskHost): { spec: ToolSpec; call: (input: any) => Promise<string> } {
  const kinds = kindsOf(root);
  let started = 0;
  let running = 0;
  const waiting: (() => void)[] = [];

  const spec: ToolSpec = {
    name: "task",
    description: [
      "Hand a self-contained job to a child agent and get its final report. It does not see this conversation, so the prompt must say everything it needs.",
      "Several task calls in one answer run in parallel; do not give two of them the same files to change. Child agents cannot start others.",
      "Agents:",
      ...kinds.map((k) => `- ${k.name}: ${k.description.replace(/\s+/g, " ").slice(0, 200)}`),
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        agent: { type: "string", enum: kinds.map((k) => k.name) },
        description: { type: "string", description: "The job in a few words, shown to the user" },
        prompt: { type: "string", description: "Everything the child needs to know" },
      },
      required: ["agent", "description", "prompt"],
    },
  };

  async function run(kind: Kind, label: string, prompt: string) {
    const up = parent();
    const def = kind.def;
    const model = def ? modelFor(def, up.model, host.models) : up.model;
    let text = "";
    let spent: Tokens | undefined;
    let steps = 0;
    let writing = "";
    let cut = false;
    const child: Turn = {
      ...up,
      model,
      window: windowFor(model),
      maxSteps: def ? stepsOf(def, up.maxSteps) : up.maxSteps,
      system: `${system}\n\nYou are a child agent working for the main agent, which reads only your last message: make it a complete, brief report.\n${kind.prompt}`,
      history: [{ role: "user", content: prompt }],
      only: (name) => name !== "task" && name !== "remember" && (up.only?.(name) ?? true) &&
        (kind.name === "explorer" ? EXPLORE.has(name) : !def || allowedBy(def, name)),
      events: {
        token: (piece) => { text += piece; },
        usage: (t) => { spent = addTokens(spent, t); up.events.usage(t, true); },
        permit: (line) => up.events.permit(`[${label}] ${line}`),
        tool: (line) => {
          if (line.startsWith("✗")) { cut = true; host.progress(`${label} ${line}`); return; }
          // What came before a tool call is not the report.
          text = "";
          if (line.startsWith("```")) { host.diff(line); return; }
          const used = /^● (\S+) ?(.*)$/.exec(line);
          if (used) {
            steps++;
            host.step();
            writing = used[1] === "edit_file" || used[1] === "write_file" ? used[2] : "";
            host.progress(`${label} ${line}`);
            return;
          }
          if (line.startsWith("  ⎿")) {
            const failed = /^  ⎿ (error|denied)/.test(line);
            if (writing && !failed) host.changed(writing);
            writing = "";
            // Only what went wrong is worth a second line.
            if (failed) host.progress(`${label} ${line.trim()}`);
            return;
          }
          host.progress(`${label} ${line}`);
        },
      },
    };
    const report = () => {
      const used = spent ? ` · ${short(totalOf(spent))} tokens` : "";
      return `${steps} ${host.tr("step(s)", "passo(s)")}${used}`;
    };
    try {
      await runTurn(child);
    } catch (e) {
      const stopped = up.ctx.signal.aborted;
      host.progress(`${label} ${stopped ? host.tr("■ stopped", "■ parado") : host.tr("✗ failed", "✗ falhou")} · ${report()}`);
      throw e;
    }
    host.progress(`${label} ${cut ? host.tr("✗ unfinished", "✗ incompleto") : host.tr("✓ finished", "✓ terminou")} · ${report()}`);
    const out = text.trim() || "(the agent gave no report)";
    return (cut ? "The agent stopped before finishing.\n" : "") + (out.length > REPORT ? `${out.slice(0, REPORT)}\n… (cut)` : out);
  }

  async function call(input: any) {
    const kind = kinds.find((k) => k.name === input.agent);
    if (!kind) throw new Error(`no agent named ${input.agent}; available: ${kinds.map((k) => k.name).join(", ")}`);
    const prompt = String(input.prompt ?? "").trim();
    if (!prompt) throw new Error("prompt is empty");
    if (started >= IN_TOTAL) throw new Error(`no more than ${IN_TOTAL} child agents in one answer`);
    const label = `${kind.name} ${++started}`;
    const signal = parent().ctx.signal;
    // A finished child hands its place straight to the next one in line.
    if (running >= AT_ONCE) await new Promise<void>((resolve) => waiting.push(resolve));
    else running++;
    try {
      signal.throwIfAborted();
      host.progress(`${label} ▶ ${String(input.description ?? "").replace(/\s+/g, " ").slice(0, 80)}`);
      return await run(kind, label, prompt);
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  }

  return { spec, call };
}
