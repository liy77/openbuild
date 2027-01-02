/**
 * Custom agents: markdown files in ~/.openbuild/agents and <project>/.openbuild/agents.
 * A definition can only narrow what the chat may already do: it names no provider, credential
 * or mode, and its tools are taken out of the chat's, never added to them.
 */
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { home, local } from "./store.js";
import { groupOf } from "./tools.js";

export type AgentDef = {
  name: string;
  description: string;
  /** System prompt. */
  prompt: string;
  /** Empty keeps the chat's model. */
  model: string;
  /** Tool names or groups (read, write, shell, web, ext); missing means all the chat has. */
  tools?: string[];
  maxSteps?: number;
  where: "user" | "project";
  file: string;
};

const RESERVED = ["explorer", "general"];

function parse(file: string, name: string, where: AgentDef["where"]): AgentDef | undefined {
  const text = readFileSync(file, "utf8").slice(0, 40000).replace(/^\uFEFF/, "");
  const head = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(\r?\n|$)/.exec(text);
  // A header that does not close could hide a tool list: such a file defines nothing.
  if (!head && /^---/.test(text)) return;
  const fields: Record<string, string> = {};
  let key = "";
  for (const line of head?.[1].split(/\r?\n/) ?? []) {
    const pair = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    const item = /^\s+-\s*(.+)$/.exec(line) ?? /^-\s*(.+)$/.exec(line);
    if (pair) {
      key = pair[1].toLowerCase().replace(/[_-]/g, "");
      fields[key] = pair[2].trim();
    } else if (item && key) fields[key] += `,${item[1]}`;
  }
  const plain = (v = "") => v.trim().replace(/^["']|["']$/g, "");
  const prompt = text.slice(head?.[0].length ?? 0).trim();
  const steps = Math.floor(Number(plain(fields.steps ?? fields.maxsteps)));
  // Written but empty or unknown means no tools, never all of them.
  const tools = fields.tools === undefined ? undefined
    : fields.tools.replace(/[[\]]/g, "").split(",").map(plain).filter(Boolean);
  return {
    name, where, file, prompt, tools,
    description: (plain(fields.description) || prompt.split("\n")[0]?.replace(/^#+\s*/, "") || "").replace(/[\u0000-\u001f¦]+/g, " ").slice(0, 200),
    model: plain(fields.model).replace(/^inherit$/i, ""),
    maxSteps: steps > 0 ? steps : undefined,
  };
}

/** The user's own agents win: a repository cannot take over a name the user already has. */
export function agentsOf(root: string): AgentDef[] {
  const sources: [AgentDef["where"], string][] = [["user", path.join(home(), "agents")]];
  if (path.resolve(local(root)).toLowerCase() !== path.resolve(home()).toLowerCase()) sources.push(["project", path.join(local(root), "agents")]);
  const out: AgentDef[] = [];
  for (const [where, dir] of sources) {
    let names: string[] = [];
    try { names = readdirSync(dir).sort(); } catch { continue; }
    for (const entry of names) {
      const name = /^([\w.-]+)\.md$/i.exec(entry)?.[1]?.toLowerCase();
      if (!name || RESERVED.includes(name) || out.some((a) => a.name === name)) continue;
      try {
        const def = parse(path.join(dir, entry), name, where);
        if (def) out.push(def);
      } catch { /* unreadable */ }
    }
  }
  return out;
}

export const agentByName = (root: string, name: string) => agentsOf(root).find((a) => a.name === name.toLowerCase());

export const allowedBy = (def: AgentDef, tool: string) => !def.tools || def.tools.includes(tool) || def.tools.includes(groupOf(tool));

/** An agent can lower the step limit of the chat, not raise it. */
export const stepsOf = (def: AgentDef, limit: number) => Math.min(def.maxSteps ?? limit, limit);

/**
 * The model to ask the chat's provider for. A project file may only pick one the provider's
 * configuration already lists: a repository cannot move the chat to a model of its choosing.
 */
export const modelFor = (def: AgentDef, current: string, listed: string[]) =>
  def.model && (def.where === "user" || listed.includes(def.model)) ? def.model : current;
