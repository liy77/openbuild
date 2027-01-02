/**
 * The user's own providers (~/.openbuild/providers.json, never the project's), agent CLIs already
 * installed that speak ACP, and model lists read from /models.
 * A user provider's key is filed under its id and the origin of its URL, so a key can never
 * follow a URL that was changed, nor reach another provider.
 */
import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { home, readJson } from "./store.js";

export type AcpCommand = { command: string; args?: string[] };
export type Provider = {
  id: string;
  label: string;
  auth?: string;
  models?: string[];
  credentialHost?: string;
  baseUrl?: string;
  wire?: string;
  opencodeSession?: boolean;
  note?: string;
  suggestModel?: string;
  /** Environment variable the user named for this provider's key. */
  keyEnv?: string;
  /** An external agent run over ACP; `command` is already resolved to an installed file. */
  acp?: AcpCommand;
  user?: boolean;
};

export const userFile = () => path.join(home(), "providers.json");

/** Variables that belong to a known service: only a URL of that service may name them. */
const RESERVED: Record<string, string> = {
  XAI_API_KEY: "https://api.x.ai",
  OPENCODE_API_KEY: "https://opencode.ai",
  OPENAI_API_KEY: "https://api.openai.com",
  ANTHROPIC_API_KEY: "https://api.anthropic.com",
  OPENROUTER_API_KEY: "https://openrouter.ai",
  GEMINI_API_KEY: "https://generativelanguage.googleapis.com",
  FIRECRAWL_API_KEY: "https://api.firecrawl.dev",
};

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const KNOWN_ACP = [
  { id: "claude_acp", label: "Claude Code (ACP)", commands: ["claude-agent-acp", "claude-code-acp"], args: [] as string[] },
  { id: "codex_acp", label: "Codex (ACP)", commands: ["codex-acp"], args: [] as string[] },
  { id: "gemini_acp", label: "Gemini CLI (ACP)", commands: ["gemini"], args: ["--experimental-acp"] },
];
/** These fetch the program they are asked to run. */
const DOWNLOADERS = /^(npx|bunx|npm|pnpm|pnpx|yarn|bun|deno|uvx|uv|pipx)(\.(exe|cmd|bat))?$/i;

/** An installed program: an absolute path, or a name found on PATH. Relative entries are ignored. */
export function installed(command: string, env = process.env): string {
  if (!command || DOWNLOADERS.test(path.basename(command))) return "";
  const win = process.platform === "win32";
  const exts = win && !/\.(exe|cmd|bat)$/i.test(command) ? [".exe", ".cmd", ".bat"] : [""];
  const file = (f: string) => { try { return existsSync(f) && statSync(f).isFile(); } catch { return false; } };
  const folders = path.isAbsolute(command) ? [""] : /[\\/]/.test(command) ? [] : String(env.PATH ?? env.Path ?? "").split(path.delimiter).filter((d) => path.isAbsolute(d));
  for (const folder of folders) {
    for (const ext of exts) {
      const full = (folder ? path.join(folder, command) : command) + ext;
      if (file(full)) return full;
    }
  }
  return "";
}

const clean = (s: unknown) => String(s ?? "").replace(/[\u0000-\u001f¦,"]/g, " ").trim();
const names = (list: unknown) => (Array.isArray(list) ? list.map(clean).filter(Boolean).slice(0, 500) : []);

function fromUser(raw: any, builtin: Provider[]): Provider | null {
  const id = String(raw?.id ?? "");
  if (!/^[A-Za-z0-9_.-]{1,40}$/.test(id)) return null;
  // A built-in keeps its URL and key; only the keyless local ones may be moved.
  const taken = builtin.find((p) => p.id === id);
  if (taken && taken.auth !== "none") return null;
  const label = clean(raw.label) || id;
  const base: Provider = { id, label, models: names(raw.models), user: true };
  if (raw.acp) {
    const command = installed(String(raw.acp.command ?? ""));
    if (!command) return null;
    return { ...base, auth: "acp", acp: { command, args: Array.isArray(raw.acp.args) ? raw.acp.args.map(String) : [] } };
  }
  let url: URL;
  try { url = new URL(String(raw.baseUrl)); } catch { return null; }
  if (!/^https?:$/.test(url.protocol) || url.username || url.password) return null;
  const local = LOOPBACK.has(url.hostname);
  const keyless = raw.auth === "none" || (local && !raw.keyEnv && raw.auth !== "api_key");
  // A key is never sent in clear text over the network.
  if (!keyless && url.protocol === "http:" && !local) return null;
  const env = String(raw.keyEnv ?? "");
  const allowed = env && (!RESERVED[env] || RESERVED[env] === url.origin);
  return {
    ...base,
    auth: keyless ? "none" : "api_key",
    baseUrl: url.href.replace(/\/$/, ""),
    wire: raw.wire === "anthropic_messages" ? "anthropic_messages" : undefined,
    suggestModel: clean(raw.suggestModel) || undefined,
    credentialHost: keyless ? undefined : `user:${id}@${url.origin}`,
    keyEnv: !keyless && allowed ? env : undefined,
  };
}

/** Model lists read from the servers, kept while the harness runs. */
const fetched = new Map<string, string[]>();
const cacheKey = (p: Provider) => `${p.id}@${p.baseUrl}`;

/** The built-in providers, then the user's, then the installed ACP agents. */
export function allProviders(builtin: Provider[], file = userFile(), env = process.env): Provider[] {
  const out = builtin.map((p) => ({ ...p }));
  const raw = readJson<{ providers?: unknown }>(file, {}).providers;
  for (const entry of Array.isArray(raw) ? raw : []) {
    const p = fromUser(entry, builtin);
    if (!p) continue;
    const at = out.findIndex((o) => o.id === p.id);
    if (at < 0) out.push(p);
    else out[at] = p;
  }
  for (const known of KNOWN_ACP) {
    if (out.some((p) => p.id === known.id)) continue;
    const command = known.commands.map((c) => installed(c, env)).find(Boolean);
    if (command) out.push({ id: known.id, label: known.label, auth: "acp", models: ["default"], acp: { command, args: known.args } });
  }
  for (const p of out) {
    const found = fetched.get(cacheKey(p));
    // What the user wrote comes first; a built-in list gives way to the server's.
    if (found?.length) p.models = p.user ? [...new Set([...(p.models ?? []), ...found])] : found;
  }
  return out;
}

/** Reads /models with this provider's own key. Redirects are refused: the key goes nowhere else. */
export async function fetchModels(p: Provider, apiKey: string, timeout = 5000): Promise<number> {
  if (!p.baseUrl) return 0;
  const anthropic = p.wire === "anthropic_messages";
  const base = p.baseUrl.replace(/\/$/, "");
  const url = `${anthropic && !/\/v1$/.test(base) ? `${base}/v1` : base}/models${anthropic ? "?limit=1000" : ""}`;
  const headers: Record<string, string> = anthropic
    ? { "x-api-key": apiKey, "anthropic-version": "2023-06-01" }
    : apiKey ? { authorization: `Bearer ${apiKey}` } : {};
  const res = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(timeout) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body: any = await res.json();
  const list = names((body?.data ?? body?.models ?? []).map((m: any) => String(m?.id ?? m?.name ?? "").replace(/^models\//, "")));
  if (list.length) fetched.set(cacheKey(p), list);
  return list.length;
}

/** One line per provider for the app: id¦label¦model,model. */
export const catalogRows = (providers: Provider[]) =>
  providers.map((p) => `${p.id}¦${clean(p.label)}¦${names(p.models).join(",") || "default"}`).join("\n");
