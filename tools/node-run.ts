import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { fileURLToPath } from "node:url";

const toolsDir = path.dirname(fileURLToPath(import.meta.url));
export const projectRoot = path.join(toolsDir, "..");

export function tsxExecutable(): string {
  const win = path.join(projectRoot, "node_modules", ".bin", "tsx.cmd");
  const posix = path.join(projectRoot, "node_modules", ".bin", "tsx");
  if (process.platform === "win32" && fs.existsSync(win)) return win;
  if (fs.existsSync(posix)) return posix;
  return "npx";
}

export function toolScript(name: string): string {
  return path.join(toolsDir, name);
}

export function spawnTool(
  scriptInTools: string,
  extraArgs: string[] = [],
  opts: SpawnOptions = {},
): ChildProcess {
  const script = toolScript(scriptInTools);
  const tsx = tsxExecutable();
  const args = tsx === "npx" ? ["--yes", "tsx", script, ...extraArgs] : [script, ...extraArgs];
  const cmd = tsx === "npx" ? "npx" : tsx;
  return spawn(cmd, args, {
    stdio: ["pipe", "pipe", "inherit"],
    env: process.env,
    shell: process.platform === "win32",
    ...opts,
  });
}