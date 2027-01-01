/** The usage limits each provider reports for the account, not budgets set here. */
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export type Window = { label: string; percent: number; resets?: number };
export type Provider = { name: string; windows: Window[]; note?: string };
type Text = (en: string, br: string) => string;

const span = (minutes: number, t: Text) =>
  minutes >= 10000 ? t("week", "semana") : minutes >= 1440 ? `${Math.round(minutes / 1440)} ${t("days", "dias")}` : `${Math.round(minutes / 60)} h`;

/** The last `size` bytes of a file, where the newest events are. */
function tail(file: string, size = 512 * 1024) {
  const length = statSync(file).size;
  const buffer = Buffer.alloc(Math.min(size, length));
  const handle = openSync(file, "r");
  try {
    readSync(handle, buffer, 0, buffer.length, length - buffer.length);
  } finally {
    closeSync(handle);
  }
  return buffer.toString("utf8");
}

/** Codex writes what the server said into every session it records. */
export function codexLimits(t: Text, home = path.join(os.homedir(), ".codex"), now = Date.now()): Provider | null {
  const root = path.join(home, "sessions");
  let files: string[];
  try {
    files = (readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith(".jsonl")).map((f) => path.join(root, f));
  } catch {
    return null;
  }
  const newest = files.map((f) => [f, statSync(f).mtimeMs] as const).sort((a, b) => b[1] - a[1]).slice(0, 20);
  let best: { at: string; limits: any } | null = null;
  let reached = { at: "", type: "" };
  for (const [file] of newest) {
    for (const line of tail(file).split("\n")) {
      if (!line.includes('"rate_limits":{')) continue;
      try {
        const event = JSON.parse(line);
        const limits = event.payload?.rate_limits;
        const at = String(event.timestamp || "");
        if (limits?.primary && (!best || at > best.at)) best = { at, limits };
        if (limits && at > reached.at) reached = { at, type: String(limits.rate_limit_reached_type || "") };
      } catch {
        // A line cut at the start of the tail.
      }
    }
  }
  if (!best && !reached.at) return null;
  const windows: Window[] = [];
  for (const w of [best?.limits.primary, best?.limits.secondary]) {
    if (!w) continue;
    const resets = w.resets_at ? w.resets_at * 1000 : undefined;
    // A window that has already renewed is empty again.
    const over = resets !== undefined && resets <= now;
    windows.push({ label: span(w.window_minutes, t), percent: over ? 0 : w.used_percent, resets: over ? undefined : resets });
  }
  const notes = [];
  if (reached.type) notes.push(reached.type.replaceAll("_", " "));
  if (best) notes.push(`${t("seen", "visto em")} ${new Date(best.at).toLocaleString(t("en-US", "pt-BR"), { dateStyle: "short", timeStyle: "short" })}`);
  return { name: "Codex", windows, note: notes.join(" · ") };
}

/** Claude's usage endpoint, asked with the sign-in Claude Code keeps. The token is never renewed here. */
export async function claudeLimits(t: Text, home = path.join(os.homedir(), ".claude"), ask: typeof fetch = fetch): Promise<Provider | null> {
  let token = "";
  let expires = 0;
  try {
    const saved = JSON.parse(readFileSync(path.join(home, ".credentials.json"), "utf8")).claudeAiOauth;
    token = saved.accessToken;
    expires = saved.expiresAt;
  } catch {
    return null;
  }
  const failed = (note: string): Provider => ({ name: "Claude", windows: [], note });
  if (!token) return null;
  if (expires && expires < Date.now()) return failed(t("sign-in expired: open Claude Code to renew it", "login expirado: abra o Claude Code para renovar"));
  try {
    const res = await ask("https://api.anthropic.com/api/oauth/usage", {
      headers: { Authorization: `Bearer ${token}`, "anthropic-beta": "oauth-2025-04-20" },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) return failed(`HTTP ${res.status}`);
    const body = (await res.json()) as Record<string, { utilization?: number; resets_at?: string } | null>;
    const windows: Window[] = [];
    for (const [key, label] of [
      ["five_hour", "5 h"],
      ["seven_day", t("week", "semana")],
      ["seven_day_opus", "Opus"],
      ["seven_day_sonnet", "Sonnet"],
    ]) {
      const w = body[key];
      if (typeof w?.utilization !== "number") continue;
      windows.push({ label, percent: w.utilization, resets: w.resets_at ? Date.parse(w.resets_at) : undefined });
    }
    return { name: "Claude", windows };
  } catch {
    return failed(t("could not reach the provider", "não consegui falar com o provedor"));
  }
}

/** What API-key providers report on each answer. */
const fromHeaders = new Map<string, Window[]>();

export function noteHeaders(url: string, headers: Headers) {
  const windows: Window[] = [];
  for (const [kind, limit, left] of [
    ["tokens", "x-ratelimit-limit-tokens", "x-ratelimit-remaining-tokens"],
    ["requests", "x-ratelimit-limit-requests", "x-ratelimit-remaining-requests"],
    ["tokens", "anthropic-ratelimit-tokens-limit", "anthropic-ratelimit-tokens-remaining"],
    ["requests", "anthropic-ratelimit-requests-limit", "anthropic-ratelimit-requests-remaining"],
  ]) {
    const total = Number(headers.get(limit));
    const remaining = headers.get(left);
    if (total > 0 && remaining !== null) windows.push({ label: kind, percent: (1 - Number(remaining) / total) * 100 });
  }
  if (windows.length) fromHeaders.set(new URL(url).host, windows);
}

export async function providerLimits(t: Text): Promise<Provider[]> {
  const found = [await claudeLimits(t), codexLimits(t)].filter((p): p is Provider => p !== null);
  for (const [host, windows] of fromHeaders) found.push({ name: host, windows, note: t("API rate limit, last answer", "limite da API, última resposta") });
  found.push({ name: "Grok Build", windows: [], note: t("does not report its plan limit to other programs", "não informa o limite do plano a outros programas") });
  return found;
}
