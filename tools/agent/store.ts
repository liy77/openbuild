/** Arquivos do OpenBuild: ~/.openbuild e <projeto>/.openbuild. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";

export const home = () => path.join(homedir(), ".openbuild");
export const local = (root: string) => path.join(root, ".openbuild");

export function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return fallback; }
}

export function writeJson(file: string, value: unknown) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n", "utf8");
}

export function ensure(file: string, value: unknown) {
  if (!existsSync(file)) writeJson(file, value);
  return file;
}

export type Prefs = {
  /** Extensões ligadas ou desligadas pelo usuário. */
  enabled: Record<string, boolean>;
  maxSteps: number;
  suggest?: boolean;
  /** Token limits; 0 is no limit. */
  dailyLimit: number;
  sessionLimit: number;
  instructions: boolean;
  /** Format what the agent writes; off by default. */
  format?: boolean;
  /** Voice input; off by default. */
  voice?: "off" | "windows" | "provider";
  voiceLang?: string;
  voiceModel?: string;
  /** The user's own formatter commands by extension, e.g. {".lua": ["stylua", "{file}"]}. */
  formatters?: Record<string, string[]>;
  defaultMode: "plan" | "ask" | "auto";
  /** Automações agendadas ligadas, por id. */
  scheduled: Record<string, boolean>;
  /** Local webhook trigger; off unless enabled. The token is in webhook-token.txt. */
  webhook?: { enabled: boolean; port: number };
};

export function prefs(): Prefs {
  return { enabled: {}, dailyLimit: 0, sessionLimit: 0, maxSteps: 30, instructions: true, defaultMode: "ask", scheduled: {}, ...readJson(path.join(home(), "settings.json"), {}) };
}

export function savePrefs(p: Prefs) {
  writeJson(path.join(home(), "settings.json"), p);
}
