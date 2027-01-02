/**
 * Git actions of the Git view: stage, unstage, commit, push and pull request.
 * Only the interface sends these. Commit, push and pull request are planned first; running one
 * needs the token of the plan the user saw, and it is refused if the repository changed since.
 * Programs are started without a shell, and nothing here forces a push.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";

export type Request = {
  action: string;
  root: string;
  pt: boolean;
  path?: string;
  op?: string;
  message?: string;
  token?: string;
};

export type Reply = {
  ok: boolean;
  op: string;
  note: string;
  /** What will happen, one line each; set when a confirmation is wanted. */
  plan: string;
  token: string;
};

type Plan = { lines: string[]; token: string; run: () => Promise<string> };

function exec(program: string, args: string[], cwd: string, timeout = 60000) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_EDITOR: "true", GH_PROMPT_DISABLED: "1" };
  return new Promise<{ code: number; out: string; err: string }>((resolve) => {
    const child = spawn(program, args, { cwd, env, windowsHide: true, timeout, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => { out = (out + d).slice(-200000); });
    child.stderr.on("data", (d) => { err = (err + d).slice(-20000); });
    child.on("error", (e) => resolve({ code: -1, out, err: e.message }));
    child.on("close", (code) => resolve({ code: code ?? -1, out, err }));
  });
}

const git = (root: string, args: string[], timeout?: number) =>
  exec("git", ["--literal-pathspecs", "-c", "core.quotepath=false", ...args], root, timeout);

/** The lines of a failure that say why. */
function reason(r: { out: string; err: string }) {
  const lines = `${r.err}\n${r.out}`.split("\n").map((l) => l.trim()).filter(Boolean);
  const telling = lines.filter((l) => /error|fatal|rejected|denied|failed|conflict/i.test(l) && !l.startsWith("hint:"));
  return (telling.length ? telling : lines).slice(0, 3).join(" | ").slice(0, 300);
}

async function must(root: string, args: string[], timeout?: number) {
  const r = await git(root, args, timeout);
  if (r.code !== 0) throw new Error(reason(r) || `git ${args[0]} failed`);
  return r.out.replace(/\s+$/, "");
}

const optional = async (root: string, args: string[]) => {
  const r = await git(root, args);
  return r.code === 0 ? r.out.trim() : "";
};

function hash(...parts: string[]) {
  return createHash("sha256").update(parts.join("\0")).digest("hex").slice(0, 20);
}

function some(lines: string[], t: (en: string, pt: string) => string, most = 12) {
  const shown = lines.slice(0, most).map((l) => "  " + l.replace(/\t/g, " "));
  if (lines.length > most) shown.push(t(`  … and ${lines.length - most} more`, `  … e mais ${lines.length - most}`));
  return shown;
}

/** Where the current branch is pushed to. */
async function destination(root: string, t: (en: string, pt: string) => string) {
  const branch = await optional(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!branch) throw new Error(t("HEAD is detached: check out a branch first", "HEAD solto: entre em uma branch antes"));
  const head = await optional(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  if (!head) throw new Error(t("There is no commit yet", "Ainda não há commit"));
  const remotes = (await optional(root, ["remote"])).split("\n").filter(Boolean);
  const tracked = await optional(root, ["config", `branch.${branch}.remote`]);
  const merge = await optional(root, ["config", `branch.${branch}.merge`]);
  const upstream = remotes.includes(tracked) && merge.startsWith("refs/heads/");
  const remote = upstream ? tracked : remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : "";
  if (!remote) throw new Error(t("No remote to push to (git remote add origin <url>)", "Sem remoto para enviar (git remote add origin <url>)"));
  const target = upstream ? merge.slice("refs/heads/".length) : branch;
  const url = (await optional(root, ["remote", "get-url", "--push", remote])).replace(/\/\/[^/@]*@/, "//");
  const known = await optional(root, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${target}`]);
  return { branch, head, remote, target, url, upstream, known };
}

async function planCommit(root: string, message: string, t: (en: string, pt: string) => string): Promise<Plan> {
  if (!message) throw new Error(t("Write a commit message", "Escreva a mensagem do commit"));
  if (await optional(root, ["diff", "--name-only", "--diff-filter=U"])) throw new Error(t("Resolve the merge conflicts first", "Resolva os conflitos antes"));
  const staged = (await optional(root, ["diff", "--cached", "--name-status"])).split("\n").filter(Boolean);
  const merging = await optional(root, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"]);
  if (!staged.length && !merging) throw new Error(t("Nothing is staged: press Space on a file, or a for all", "Nada no stage: tecle Espaço em um arquivo, ou a para todos"));
  const branch = (await optional(root, ["symbolic-ref", "--quiet", "--short", "HEAD"])) || "HEAD";
  const token = hash("commit", branch, await optional(root, ["rev-parse", "--verify", "--quiet", "HEAD"]), await must(root, ["write-tree"]), message);
  return {
    token,
    lines: [t(`Commit ${staged.length} staged file(s) to ${branch}`, `Commit de ${staged.length} arquivo(s) no stage em ${branch}`), `"${message}"`, ...some(staged, t)],
    run: async () => {
      await must(root, ["commit", "-q", "-m", message], 180000);
      return t("Committed ", "Commit feito: ") + (await optional(root, ["log", "-1", "--format=%h %s"]));
    },
  };
}

async function planPush(root: string, t: (en: string, pt: string) => string): Promise<Plan> {
  const d = await destination(root, t);
  const range = d.known ? [`${d.known}..${d.head}`] : [d.head, "--not", `--remotes=${d.remote}`];
  const commits = (await optional(root, ["log", "--format=%h %s", ...range])).split("\n").filter(Boolean);
  if (d.known === d.head && d.upstream) throw new Error(t("Nothing to push", "Nada para enviar"));
  return {
    token: hash("push", d.branch, d.head, d.remote, d.target, d.url, d.known),
    lines: [
      t(`Push ${d.branch} to ${d.remote}/${d.target}`, `Enviar ${d.branch} para ${d.remote}/${d.target}`) + (d.known ? "" : t(" (new branch)", " (branch nova)")),
      d.url,
      t(`${commits.length} commit(s), never forced:`, `${commits.length} commit(s), nunca forçado:`),
      ...some(commits, t),
    ],
    run: async () => {
      // An explicit refspec without "+": a configured forcing refspec does not apply.
      await must(root, ["push", "--porcelain", ...(d.upstream ? [] : ["-u"]), d.remote, `refs/heads/${d.branch}:refs/heads/${d.target}`], 180000);
      return t(`Pushed to ${d.remote}/${d.target}`, `Enviado para ${d.remote}/${d.target}`);
    },
  };
}

async function planPr(root: string, title: string, t: (en: string, pt: string) => string): Promise<Plan> {
  if (!title) throw new Error(t("Write a title for the pull request", "Escreva o título do pull request"));
  const d = await destination(root, t);
  if (!d.upstream || d.known !== d.head) throw new Error(t("Push the branch first (p)", "Envie a branch antes (p)"));
  if ((await exec("gh", ["--version"], root, 15000)).code !== 0) throw new Error(t("GitHub CLI (gh) was not found", "GitHub CLI (gh) não encontrado"));
  const base = (await optional(root, ["symbolic-ref", "--quiet", "--short", `refs/remotes/${d.remote}/HEAD`])).slice(d.remote.length + 1);
  if (base === d.target) throw new Error(t(`${d.target} is the default branch: create another branch for a pull request`, `${d.target} é a branch padrão: crie outra branch para o pull request`));
  const commits = (await optional(root, ["log", "--format=- %s", ...(base ? [`refs/remotes/${d.remote}/${base}..${d.head}`] : ["-1", d.head])])).slice(0, 4000);
  return {
    token: hash("pr", d.head, d.remote, d.target, d.url, base, title, commits),
    lines: [
      t(`Open a pull request: ${d.target} into ${base || "the default branch"}`, `Abrir pull request: ${d.target} para ${base || "a branch padrão"}`),
      d.url,
      `"${title}"`,
      t("Description:", "Descrição:"),
      ...some(commits.split("\n"), t),
    ],
    run: async () => {
      const r = await exec("gh", ["pr", "create", "--head", d.target, ...(base ? ["--base", base] : []), "--title", title, "--body", commits], root, 120000);
      if (r.code !== 0) throw new Error(reason(r) || "gh pr create failed");
      return t("Pull request: ", "Pull request: ") + (r.out.trim().split("\n").pop() || "");
    },
  };
}

async function stage(root: string, action: string, file: string) {
  if (action === "stageAll") return void (await must(root, ["add", "-A", "--", "."]));
  if (action === "stage") return void (await must(root, ["add", "-A", "--", file]));
  const paths = action === "unstageAll" ? ["."] : [file];
  // A renamed file has two names in the index; both leave it together.
  if (action === "unstage") {
    const renames = (await optional(root, ["diff", "--cached", "--name-status", "-M", "--relative", "-z"])).split("\0");
    for (let i = 0; i + 2 < renames.length; i++) if (/^R\d+$/.test(renames[i]) && renames[i + 2] === file) paths.push(renames[i + 1]);
  }
  const born = await optional(root, ["rev-parse", "--verify", "--quiet", "HEAD"]);
  await must(root, born ? ["restore", "--staged", "--", ...paths] : ["rm", "--cached", "-r", "-q", "--", ...paths]);
}

export async function gitAction(req: Request): Promise<Reply> {
  const t = (en: string, pt: string) => (req.pt ? pt : en);
  const op = req.op || req.action;
  const done = (ok: boolean, note: string, plan = "", token = ""): Reply => ({ ok, op, note, plan, token });
  try {
    if (["stage", "unstage", "stageAll", "unstageAll"].includes(req.action)) {
      await stage(req.root, req.action, req.path || "");
      return done(true, "");
    }
    if (req.action !== "plan" && req.action !== "run") return done(false, "git?");
    const message = (req.message || "").trim();
    const make = () =>
      op === "commit" ? planCommit(req.root, message, t) : op === "push" ? planPush(req.root, t) : op === "pr" ? planPr(req.root, message, t) : Promise.reject(new Error("git?"));
    const plan = await make();
    if (req.action === "plan") return done(true, "", plan.lines.join("\n"), plan.token);
    if (req.token !== plan.token) {
      return done(false, t("The repository changed: review and confirm again", "O repositório mudou: confira e confirme de novo"), plan.lines.join("\n"), plan.token);
    }
    return done(true, await plan.run());
  } catch (e) {
    return done(false, e instanceof Error ? e.message : String(e));
  }
}
