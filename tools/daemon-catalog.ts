/** Catálogo grok-agents local (sessões, pipe, modelos). */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HOME = process.env.USERPROFILE || process.env.HOME || os.homedir();
export const DAEMON_HOME = path.join(HOME, ".grok", "agent-host-daemon");

export type DaemonSession = {
  sessionId: string;
  title: string;
  workspacePaths: string[];
  updatedAtMs: number;
  isArchived: boolean;
};

export function readPipePath(): string | null {
  const log = path.join(DAEMON_HOME, "daemon.log");
  if (!fs.existsSync(log)) return null;
  const tail = fs.readFileSync(log, "utf8").slice(-200_000);
  const m =
    tail.match(/listening unix:\/\/([^\s]+)/i) ||
    tail.match(/unix:\/\/(\\\\\.\\pipe\\[^\s]+)/i);
  if (m) return m[1].replace(/\//g, "\\");
  const pipe = tail.match(/grok-build-desktop-[a-z0-9]+/i);
  return pipe ? `\\\\.\\pipe\\${pipe[0]}` : null;
}

export function daemonOnline(): boolean {
  try {
    const log = path.join(DAEMON_HOME, "daemon.log");
    if (!fs.existsSync(log)) return false;
    const st = fs.statSync(log);
    return Date.now() - st.mtimeMs < 120_000;
  } catch {
    return false;
  }
}

export function listSessions(): DaemonSession[] {
  const dir = path.join(DAEMON_HOME, "sessions");
  if (!fs.existsSync(dir)) return [];
  const out: DaemonSession[] = [];
  for (const id of fs.readdirSync(dir)) {
    const metaPath = path.join(dir, id, "meta.json");
    if (!fs.existsSync(metaPath)) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
      out.push({
        sessionId: String(meta.sessionId || id),
        title: String(meta.title || id),
        workspacePaths: Array.isArray(meta.workspacePaths) ? (meta.workspacePaths as string[]) : [],
        updatedAtMs: Number(meta.updatedAtMs) || 0,
        isArchived: !!meta.isArchived,
      });
    } catch {
      /* skip */
    }
  }
  out.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  return out;
}

export function sessionForWorkspace(workspace: string | undefined): DaemonSession | null {
  if (!workspace) return null;
  const norm = (p: string) => path.normalize(p).toLowerCase().replace(/\//g, "\\");
  const want = norm(workspace);
  for (const s of listSessions()) {
    for (const wp of s.workspacePaths) {
      if (norm(wp) === want) return s;
    }
  }
  return null;
}

export function defaultModelCatalog(): string[] {
  return [
    "grok-4.7-high",
    "grok-4.7-high-fast",
    "grok-4.7-medium-fast",
    "composer-2.5",
    "composer-2.5-fast",
    "claude-sonnet-5-6-high",
    "gpt-6.2-sol-high",
  ];
}

export function catalogSnapshot(workspace: string) {
  return {
    online: daemonOnline(),
    pipe: readPipePath(),
    sessions: listSessions().slice(0, 40),
    workspaceSession: sessionForWorkspace(workspace),
    models: defaultModelCatalog(),
    daemonHome: DAEMON_HOME,
  };
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const ws = process.argv[2] || process.cwd();
  console.log(JSON.stringify(catalogSnapshot(ws), null, 2));
}