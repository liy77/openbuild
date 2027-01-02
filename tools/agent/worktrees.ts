/**
 * Optional git worktree per conversation, off by default (/worktree). The agent, its checkpoints,
 * permissions and the Git view then work in that folder instead of the project's.
 * Nothing here discards uncommitted work unless the user typed "discard".
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, realpathSync, rmdirSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { home, readJson, writeJson } from "./store.js";

export type Worktree = {
  thread: string;
  /** The project folder as the app names it. */
  project: string;
  /** Top of the project's repository. */
  repo: string;
  /** Top of the worktree, and the project's place inside the repository. */
  dir: string;
  sub: string;
  branch: string;
  /** Branch the worktree started from, and is merged back into. */
  base: string;
};

const file = () => path.join(home(), "worktrees.json");
// Outside ~/.openbuild, where every write would ask.
const folder = () => path.join(homedir(), "openbuild-worktrees");
export const worktrees = () => readJson<{ list?: Worktree[] }>(file(), {}).list ?? [];
const save = (list: Worktree[]) => writeJson(file(), { list });

const same = (a: string, b: string) => {
  const key = (p: string) => {
    let full = path.resolve(p);
    try { full = realpathSync.native(full); } catch { /* missing */ }
    return process.platform === "win32" ? full.toLowerCase() : full;
  };
  return key(a) === key(b);
};

const dirOf = (w: Worktree) => path.join(w.dir, w.sub);

/** Where a conversation works. A worktree that vanished is an error, never a silent fall back. */
export function chatDir(project: string, thread: string, pt = false) {
  const w = thread ? worktrees().find((x) => x.thread === thread) : undefined;
  if (!w) return project;
  if (!existsSync(dirOf(w))) throw new Error(`${pt ? "O worktree desta conversa sumiu" : "The worktree of this conversation is gone"}: ${dirOf(w)} (/worktree remove)`);
  return dirOf(w);
}

/** The project a worktree folder belongs to, so that its permission rules keep applying. */
export function ownerOf(root: string) {
  return worktrees().find((w) => same(dirOf(w), root))?.project ?? root;
}

function git(cwd: string, args: string[]) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true" };
  return new Promise<{ code: number; out: string; err: string }>((resolve) => {
    const child = spawn("git", ["-c", "core.quotepath=false", ...args], { cwd, env, windowsHide: true, timeout: 180000, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("error", (e) => resolve({ code: -1, out, err: e.message }));
    child.on("close", (code) => resolve({ code: code ?? -1, out, err }));
  });
}

async function must(cwd: string, args: string[]) {
  const r = await git(cwd, args);
  if (r.code !== 0) throw new Error((r.err || r.out).trim().split("\n").slice(-3).join(" | ") || `git ${args[0]} failed`);
  return r.out.replace(/\s+$/, "");
}

const optional = async (cwd: string, args: string[]) => {
  const r = await git(cwd, args);
  return r.code === 0 ? r.out.trim() : "";
};

/** Generated folders that may go with a worktree without asking. */
const JUNK = /(^|\/)(node_modules|__pycache__|\.venv|target)\//;
const nul = async (cwd: string, args: string[]) => (await must(cwd, args)).split("\0").filter(Boolean);

/** What would be lost with the folder: changed, new and (hand made) ignored files. */
async function uncommitted(dir: string) {
  const entries = await nul(dir, ["status", "--porcelain", "-z", "--no-renames", "--untracked-files=all", "--ignored"]);
  return entries.filter((e) => !(e.startsWith("!!") && JUNK.test(e.slice(3)))).map((e) => e.slice(3));
}

const listed = (files: string[]) => files.slice(0, 4).join(", ") + (files.length > 4 ? ` +${files.length - 4}` : "");

/** Links that lead out are removed first, so that deleting the folder never follows one. */
function unlinkOutward(top: string, at = top) {
  for (const name of readdirSync(at)) {
    const full = path.join(at, name);
    const info = lstatSync(full);
    if (info.isSymbolicLink()) {
      let target = "";
      try { target = realpathSync.native(full); } catch { /* dangling */ }
      if (!target || path.relative(realpathSync.native(top), target).startsWith("..") || path.isAbsolute(path.relative(realpathSync.native(top), target))) {
        try { unlinkSync(full); } catch { rmdirSync(full); }
      }
    } else if (info.isDirectory()) unlinkOutward(top, full);
  }
}

type T = (en: string, pt: string) => string;

async function create(project: string, thread: string, t: T) {
  const have = worktrees().find((w) => w.thread === thread);
  if (have) return t(`This chat already works in ${dirOf(have)} (${have.branch})`, `Esta conversa já trabalha em ${dirOf(have)} (${have.branch})`);
  const top = await optional(project, ["rev-parse", "--show-toplevel"]);
  if (!top) throw new Error(t("The project is not a Git repository", "O projeto não é um repositório Git"));
  const repo = path.resolve(top);
  if (!(await optional(repo, ["rev-parse", "--verify", "--quiet", "HEAD"]))) throw new Error(t("Make a first commit before using a worktree", "Faça um primeiro commit antes de usar um worktree"));
  const base = await optional(repo, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!base) throw new Error(t("HEAD is detached: check out a branch first", "HEAD solto: entre em uma branch antes"));
  const sub = (await optional(project, ["rev-parse", "--show-prefix"])).replace(/\/$/, "");
  const id = thread.replace(/[^\w-]/g, "") || `t${Date.now()}`;
  let name = id;
  for (let n = 2; (await optional(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/openbuild/${name}`])) || existsSync(path.join(folder(), `${path.basename(repo)}-${name}`)); n++) name = `${id}-${n}`;
  const dir = path.join(folder(), `${path.basename(repo)}-${name}`);
  const branch = `openbuild/${name}`;
  mkdirSync(folder(), { recursive: true });
  await must(repo, ["worktree", "add", "-b", branch, dir, "HEAD"]);
  mkdirSync(path.join(dir, sub), { recursive: true });
  save([...worktrees(), { thread, project, repo, dir, sub, branch, base }]);
  const left = (await optional(repo, ["status", "--porcelain"])).split("\n").filter(Boolean).length;
  return t(`This chat now works in ${dir} on ${branch}`, `Esta conversa agora trabalha em ${dir} na ${branch}`)
    + (left ? t(` · ${left} uncommitted file(s) of the project are not in it`, ` · ${left} arquivo(s) sem commit do projeto não estão nela`) : "");
}

async function merge(w: Worktree, commit: boolean, t: T) {
  if (!existsSync(w.dir)) throw new Error(t("The worktree folder is gone", "A pasta do worktree sumiu"));
  if ((await optional(w.dir, ["symbolic-ref", "--quiet", "--short", "HEAD"])) !== w.branch) throw new Error(t(`The worktree is no longer on ${w.branch}`, `O worktree não está mais na ${w.branch}`));
  if ((await optional(w.repo, ["symbolic-ref", "--quiet", "--short", "HEAD"])) !== w.base) throw new Error(t(`Check out ${w.base} in the project first`, `Entre na ${w.base} no projeto antes`));
  const merging = async () => !!(await optional(w.repo, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]));
  if (await merging()) throw new Error(t("The project has a merge in progress", "O projeto tem um merge em andamento"));
  if (await optional(w.repo, ["status", "--porcelain", "--untracked-files=no"])) throw new Error(t("Commit the project's own changes first", "Faça antes o commit das mudanças do projeto"));
  const changed = await nul(w.dir, ["diff", "--name-only", "-z", "HEAD"]);
  // OpenBuild's own screenshots and artifacts are not committed for the user.
  const fresh = (await nul(w.dir, ["ls-files", "-z", "--others", "--exclude-standard", "--full-name", ":/"])).filter((f) => !/(^|\/)\.openbuild\//.test(f));
  const pending = [...changed, ...fresh];
  if (pending.length) {
    if (!commit) return t(`Uncommitted in the worktree: ${listed(pending)}. /worktree merge commit commits and merges them`, `Sem commit no worktree: ${listed(pending)}. /worktree merge commit faz o commit e o merge`);
    await must(w.dir, ["add", "-u", "--", ":/"]);
    for (let i = 0; i < fresh.length; i += 50) await must(w.dir, ["--literal-pathspecs", "add", "--", ...fresh.slice(i, i + 50).map((f) => path.join(w.dir, f))]);
    await must(w.dir, ["commit", "-q", "-m", `OpenBuild worktree ${w.branch}`]);
  }
  const count = Number(await must(w.repo, ["rev-list", "--count", `HEAD..refs/heads/${w.branch}`]));
  if (!count) return t("Nothing to merge", "Nada para juntar");
  const r = await git(w.repo, ["merge", "--no-edit", w.branch]);
  if (r.code !== 0) {
    const conflicts = (await optional(w.repo, ["diff", "--name-only", "--diff-filter=U"])).split("\n").filter(Boolean);
    if (await merging()) await must(w.repo, ["merge", "--abort"]);
    const why = conflicts.length ? t(`conflicts in ${listed(conflicts)}`, `conflitos em ${listed(conflicts)}`) : (r.err || r.out).trim().split("\n")[0];
    throw new Error(t(`Not merged, project left as it was: ${why}`, `Sem merge, o projeto ficou como estava: ${why}`));
  }
  return t(`Merged ${count} commit(s) into ${w.base}. /worktree remove cleans up`, `${count} commit(s) juntados na ${w.base}. /worktree remove limpa`);
}

async function remove(w: Worktree, discard: boolean, t: T) {
  const forget = () => save(worktrees().filter((x) => x.thread !== w.thread));
  if (existsSync(w.dir)) {
    const lost = await uncommitted(w.dir);
    if (lost.length && !discard) return t(`Not removed, uncommitted: ${listed(lost)}. /worktree merge commit keeps them; /worktree remove discard deletes them`, `Não removido, sem commit: ${listed(lost)}. /worktree merge commit os guarda; /worktree remove discard os apaga`);
    // Commits on no branch would be lost with the folder.
    if (!(await optional(w.dir, ["branch", "--contains", "HEAD", "--format=%(refname)"])).includes("refs/heads/")) await must(w.dir, ["branch", `openbuild/rescue-${Date.now()}`, "HEAD"]);
    unlinkOutward(w.dir);
    await must(w.repo, ["worktree", "remove", ...(discard ? ["--force"] : []), w.dir]);
  } else if (existsSync(w.repo)) {
    await git(w.repo, ["worktree", "prune"]);
  }
  forget();
  // -d only deletes a branch that is already merged.
  const deleted = existsSync(w.repo) && (await git(w.repo, ["branch", "-d", w.branch])).code === 0;
  return t("Worktree removed; this chat works in the project again", "Worktree removido; a conversa volta a trabalhar no projeto")
    + (deleted ? "" : t(` · branch ${w.branch} kept (not merged)`, ` · branch ${w.branch} mantida (sem merge)`));
}

/** One line for each worktree of this project's repository. */
async function list(project: string, thread: string, t: T) {
  const repo = await optional(project, ["rev-parse", "--show-toplevel"]);
  const mine = worktrees().filter((w) => (repo && same(w.repo, repo)) || same(w.project, project));
  const lines: string[] = [];
  for (const w of mine) {
    let state = t("folder gone", "pasta sumiu");
    if (existsSync(w.dir)) {
      const dirty = (await uncommitted(w.dir)).length;
      const ahead = await optional(w.repo, ["rev-list", "--count", `${w.base}..refs/heads/${w.branch}`]);
      state = t(`${dirty} uncommitted, ${ahead || "?"} commit(s) to merge into ${w.base}`, `${dirty} sem commit, ${ahead || "?"} commit(s) para juntar na ${w.base}`);
    }
    lines.push(`${w.thread === thread ? "▸ " : "  "}${w.thread}  ${w.branch} · ${state}`, `      ${dirOf(w)}`);
  }
  if (!lines.length) lines.push(t("No worktrees. /worktree gives this chat its own", "Sem worktrees. /worktree cria um para esta conversa"));
  else lines.push("", "/worktree merge [commit] [id] · /worktree remove [discard] [id]");
  return lines;
}

/** Rows "thread¦folder¦branch" the app keeps to know where each chat works. */
export const worktreeRows = () => worktrees().map((w) => `${w.thread}¦${dirOf(w)}¦${w.branch}`).join("\n");

export async function worktreeAction(req: { words: string; project: string; thread: string; pt: boolean; busy: (thread: string) => boolean }) {
  const t: T = (en, pt) => (req.pt ? pt : en);
  const [verb = "new", ...rest] = req.words.trim().split(/\s+/).filter(Boolean);
  try {
    if (verb === "list") return { note: "", list: (await list(req.project, req.thread, t)).join("\n") };
    if (!["new", "merge", "remove"].includes(verb)) return { note: t("Use /worktree [list | merge [commit] | remove [discard]]", "Use /worktree [list | merge [commit] | remove [discard]]"), list: "" };
    const flag = verb === "merge" ? "commit" : "discard";
    const id = rest.find((w) => w !== flag) || req.thread;
    if (req.busy(id)) return { note: t("Wait for the answer to finish, or press Esc", "Espere a resposta terminar ou aperte Esc"), list: "" };
    if (verb === "new") return { note: await create(req.project, req.thread, t), list: "" };
    const w = worktrees().find((x) => x.thread === id);
    if (!w) return { note: t("No worktree there (/worktree list)", "Não há worktree aí (/worktree list)"), list: "" };
    return { note: await (verb === "merge" ? merge(w, rest.includes(flag), t) : remove(w, rest.includes(flag), t)), list: "" };
  } catch (e) {
    return { note: `✗ ${(e as Error).message}`, list: "" };
  }
}
