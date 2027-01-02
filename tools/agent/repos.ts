/**
 * Extra repository folders of a project. Only the user adds them (/repo), and the list lives in
 * ~/.openbuild/repos, never in the project, so a cloned repository cannot widen what the agent reaches.
 */
import { createHash } from "node:crypto";
import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { home, readJson, writeJson } from "./store.js";
import { ownerOf } from "./worktrees.js";

const MOST = 8;
const win = process.platform === "win32";

/** Links resolved, also for a file not created yet. A link that leads nowhere is refused. */
export function realOf(file: string): string {
  try { return realpathSync.native(file); } catch {
    let link = false;
    try { link = lstatSync(file).isSymbolicLink(); } catch {}
    if (link) throw new Error("the path goes through a broken link");
    const up = path.dirname(file);
    return up === file ? file : path.join(realOf(up), path.basename(file));
  }
}

export function within(folder: string, file: string) {
  const rel = path.relative(folder, file);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

const overlaps = (a: string, b: string) => within(a, b) || within(b, a);
const same = (a: string, b: string) => path.relative(a, b) === "";

export const reposDir = () => path.join(home(), "repos");

export function reposFile(project: string) {
  // A worktree of the project shares its list.
  const full = realOf(path.resolve(ownerOf(path.resolve(project))));
  const key = createHash("sha256").update(win ? full.toLowerCase() : full).digest("hex").slice(0, 24);
  return path.join(reposDir(), `${key}.json`);
}

/** Why a folder cannot be added, or "". */
function refused(project: string, dir: string, pt: boolean) {
  const t = (en: string, br: string) => (pt ? br : en);
  try { if (!statSync(dir).isDirectory()) return t("Not a folder", "Não é uma pasta"); }
  catch { return t("Folder not found", "Pasta não encontrada"); }
  if (same(path.dirname(dir), dir) || within(dir, realOf(homedir()))) return t("A whole drive or the home folder cannot be added", "Não dá para adicionar um disco inteiro ou a pasta do usuário");
  if (overlaps(dir, realOf(home()))) return t("OpenBuild's own folder cannot be added", "A pasta do próprio OpenBuild não pode ser adicionada");
  if (overlaps(dir, realOf(path.resolve(project)))) return t("That folder overlaps the project", "Essa pasta se sobrepõe ao projeto");
  return "";
}

const saved = (project: string): string[] => {
  const list = readJson<{ repos?: unknown }>(reposFile(project), {}).repos;
  return Array.isArray(list) ? list.filter((r): r is string => typeof r === "string" && path.isAbsolute(r)) : [];
};

/** The extra folders in effect: what was saved and still passes the same checks. */
export function listRepos(project: string): string[] {
  try {
    // A folder since replaced by a link elsewhere is no longer the one the user added.
    return saved(project).filter((dir) => !refused(project, dir, false) && same(realOf(dir), dir)).slice(0, MOST);
  } catch {
    return [];
  }
}

/**
 * The workspace or extra folder that holds `p` (relative paths start at the workspace), and the
 * full path; null when it is in neither. In an extra folder, links may not lead out of it.
 */
export function locate(root: string, p: unknown): { repo: string; full: string } | null {
  const base = path.resolve(root);
  const full = path.resolve(base, String(p ?? "."));
  if (within(base, full)) return { repo: base, full };
  for (const repo of listRepos(base)) {
    if (within(repo, full) && within(repo, realOf(full))) return { repo, full };
  }
  return null;
}

export function addRepo(project: string, input: string, pt: boolean) {
  const t = (en: string, br: string) => (pt ? br : en);
  const typed = input.trim().replace(/^"(.*)"$/, "$1").replace(/^~(?=$|[\\/])/, () => homedir());
  if (!typed) return t("Use /repo add <folder>", "Use /repo add <pasta>");
  const dir = realOf(path.resolve(project, typed));
  const why = refused(project, dir, pt);
  if (why) return `${why}: ${dir}`;
  const list = listRepos(project);
  if (list.some((r) => overlaps(r, dir))) return t("That folder overlaps one already added", "Essa pasta se sobrepõe a uma já adicionada");
  if (list.length >= MOST) return t(`At most ${MOST} folders`, `No máximo ${MOST} pastas`);
  writeJson(reposFile(project), { project: path.resolve(project), repos: [...list, dir] });
  return t(`Added: ${dir}`, `Adicionada: ${dir}`);
}

/** By full path or by folder name. */
export function removeRepo(project: string, input: string, pt: boolean) {
  const t = (en: string, br: string) => (pt ? br : en);
  const typed = input.trim().replace(/^"(.*)"$/, "$1");
  const fold = (s: string) => (win ? s.toLowerCase() : s);
  const list = saved(project);
  const full = typed ? path.resolve(project, typed) : "";
  let hit = list.filter((r) => fold(r) === fold(full));
  if (!hit.length) hit = list.filter((r) => fold(path.basename(r)) === fold(typed));
  if (hit.length !== 1) return hit.length ? t("Several have that name: give the full path", "Há várias com esse nome: informe o caminho completo") : t("Not in the list", "Não está na lista");
  writeJson(reposFile(project), { project: path.resolve(project), repos: list.filter((r) => r !== hit[0]) });
  return t(`Removed: ${hit[0]}`, `Removida: ${hit[0]}`);
}

/** The "repos" command of the interface; the reply goes to the Git view. */
export function reposCommand(msg: Record<string, unknown>) {
  const project = String(msg.workspace || process.cwd());
  const pt = msg.lang === "pt";
  const value = String(msg.path || "");
  let note = "";
  let ok = true;
  try {
    if (msg.action === "add") note = addRepo(project, value, pt);
    else if (msg.action === "remove") note = removeRepo(project, value, pt);
    else if (msg.action === "show") note = listRepos(project).join("  ·  ") || (pt ? "Nenhum repositório extra: /repo add <pasta>" : "No extra repository: /repo add <folder>");
  } catch (e) {
    ok = false;
    note = `✗ ${(e as Error).message}`;
  }
  return { event: "git", op: "repos", ok, workspace: project, note, repos: listRepos(project).join("\n") };
}
