/** Token ledger, spending limits and context budget, kept in ~/.openbuild/usage.json. */
import path from "node:path";
import { providerLimits, type Provider } from "./limits.js";
import { home, prefs, readJson, writeJson } from "./store.js";

export type Spent = { in: number; out: number; requests: number };
export type Ledger = { days: Record<string, Record<string, Spent>> };

const file = () => path.join(home(), "usage.json");
export const ledger = (): Ledger => {
  const l = readJson<Ledger>(file(), { days: {} });
  return l.days ? l : { days: {} };
};

export function day(at = new Date()) {
  const two = (n: number) => String(n).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
}

/** Tokens used since the app opened. */
let session = 0;
export const sessionTotal = () => session;

export function record(provider: string, input: number, output: number) {
  const l = ledger();
  const today = (l.days[day()] ??= {});
  const s = (today[provider] ??= { in: 0, out: 0, requests: 0 });
  s.in += input;
  s.out += output;
  s.requests += 1;
  session += input + output;
  // Three months are enough for the chart and keep the file small.
  for (const old of Object.keys(l.days).sort().slice(0, -90)) delete l.days[old];
  writeJson(file(), l);
}

export const total = (d: Record<string, Spent> | undefined) => Object.values(d || {}).reduce((n, s) => n + s.in + s.out, 0);
export const today = () => total(ledger().days[day()]);

/** Which limit is used up, if any. */
export function exceeded() {
  const p = prefs();
  if (p.dailyLimit && today() >= p.dailyLimit) return "daily";
  if (p.sessionLimit && session >= p.sessionLimit) return "session";
  return "";
}

/** About four characters a token; an image counts as 1500. */
export function estimate(value: unknown): number {
  if (typeof value === "string") return Math.ceil(value.length / 4);
  if (Array.isArray(value)) return value.reduce((n: number, v) => n + estimate(v), 0);
  if (value && typeof value === "object") {
    const v = value as Record<string, unknown>;
    if (v.type === "image" || v.type === "image_url") return 1500;
    return Object.values(v).reduce<number>((n, x) => n + estimate(x), 0);
  }
  return 0;
}

const WINDOWS: [RegExp, number][] = [
  [/claude-(fable|opus|sonnet|haiku-5)/, 1_000_000],
  [/claude/, 200_000],
  [/gpt-4\.1/, 1_000_000],
  [/gpt-6|gpt-5|o4-/, 400_000],
  [/gemini/, 1_000_000],
  [/grok-3/, 131_000],
  [/grok|composer/, 256_000],
];
export const windowFor = (model: string) => WINDOWS.find(([re]) => re.test(model.toLowerCase()))?.[1] ?? 128_000;

/** Drops the oldest messages until the history fits in `budget` tokens. */
export function fit<T extends { role: string; content: unknown }>(history: T[], budget: number) {
  const kept = [...history];
  let size = estimate(kept.map((m) => m.content));
  while (kept.length > 1 && (size > budget || kept[0].role !== "user")) size -= estimate(kept.shift()!.content);
  return { kept, dropped: history.length - kept.length };
}

export const short = (n: number) => (n >= 1e6 ? `${+(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${+(n / 1e3).toFixed(1)}k` : String(n));

/** A bar of eighth blocks, `ratio` from 0 to 1. */
export function bar(ratio: number, width: number) {
  const eighths = Math.round(Math.min(Math.max(ratio, 0), 1) * width * 8);
  const full = "█".repeat(Math.floor(eighths / 8));
  const rest = eighths % 8 ? " ▏▎▍▌▋▊▉"[eighths % 8] : "";
  return (full + rest).padEnd(width, "·");
}

/** "500k", "2m", "0" or "off" as a number of tokens; NaN when it is none of these. */
export function parseLimit(text: string) {
  const t = text.trim().toLowerCase();
  if (t === "off") return 0;
  const m = t.match(/^(\d+(?:\.\d+)?)\s*([km]?)$/);
  return m ? Math.round(Number(m[1]) * (m[2] === "m" ? 1e6 : m[2] === "k" ? 1e3 : 1)) : NaN;
}

export const LIMIT_STEPS = [0, 100_000, 250_000, 500_000, 1_000_000, 2_000_000, 5_000_000, 10_000_000];
export const nextStep = (n: number) => LIMIT_STEPS.find((s) => s > n) ?? 0;

type Row = [kind: "h" | "i" | "a" | "d" | "g" | "w" | "e", id: string, label: string];

/** The Usage tab: limits, the last seven days and today by provider. */
/** The account limits of each provider, as the provider reports them. */
function providerRows(pt: boolean, providers: Provider[], now: Date): Row[] {
  const t = (en: string, br: string) => (pt ? br : en);
  const rows: Row[] = [["h", "", t("PROVIDER LIMITS", "LIMITES DOS PROVEDORES")]];
  for (const p of providers) {
    rows.push(["d", "", p.note ? `${p.name}  (${p.note})` : p.name]);
    for (const w of p.windows) {
      const kind = w.percent >= 90 ? "e" : w.percent >= 70 ? "w" : "g";
      let reset = "";
      if (w.resets) {
        const minutes = Math.max(Math.round((w.resets - now.getTime()) / 60000), 0);
        const left = minutes >= 2880 ? `${Math.round(minutes / 1440)} d` : minutes >= 60 ? `${Math.floor(minutes / 60)} h ${minutes % 60} min` : `${minutes} min`;
        reset = `  ${t("resets in", "renova em")} ${left}`;
      }
      rows.push([kind, "", `  ${w.label.padEnd(9)} ${bar(w.percent / 100, 24)}  ${Math.round(w.percent)}%${reset}`]);
    }
  }
  rows.push(["h", "", ""]);
  return rows;
}

export async function usageRows(pt: boolean, now = new Date(), providers?: Provider[]): Promise<Row[]> {
  const t = (en: string, br: string) => (pt ? br : en);
  const p = prefs();
  const l = ledger();
  const rows = providerRows(pt, providers ?? (await providerLimits(t)), now);
  const limitRow = (label: string, used: number, limit: number): Row => {
    const ratio = limit ? used / limit : 0;
    const kind = ratio >= 0.9 ? "e" : ratio >= 0.7 ? "w" : "g";
    const text = limit ? `${bar(ratio, 24)}  ${Math.round(ratio * 100)}%  ${short(used)} / ${short(limit)}` : `${short(used)} ${t("tokens · no limit", "tokens · sem limite")}`;
    return [kind, "", `${label.padEnd(9)} ${text}`];
  };
  const used = total(l.days[day(now)]);
  rows.push(["h", "", t("MY BUDGETS", "MEUS TETOS")]);
  rows.push(limitRow(t("Today", "Hoje"), used, p.dailyLimit));
  rows.push(limitRow(t("Session", "Sessão"), session, p.sessionLimit));
  rows.push(["a", "set:dailyLimit", `${t("Daily limit", "Limite diário")}: ${p.dailyLimit ? short(p.dailyLimit) : t("off", "desligado")}   ${t("(click to change)", "(clique para mudar)")}`]);
  rows.push(["a", "set:sessionLimit", `${t("Session limit", "Limite da sessão")}: ${p.sessionLimit ? short(p.sessionLimit) : t("off", "desligado")}`]);
  rows.push(["d", "", t("Or type /limit 750k (daily) or /limit session 200k in the chat.", "Ou digite /limit 750k (diário) ou /limit session 200k no chat.")]);
  rows.push(["h", "", ""], ["h", "", t("LAST 7 DAYS", "ÚLTIMOS 7 DIAS")]);
  const days = Array.from({ length: 7 }, (_, i) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6 + i));
  const values = days.map((d) => total(l.days[day(d)]));
  const most = Math.max(...values, 1);
  days.forEach((d, i) => rows.push(["d", "", `${d.toLocaleDateString(pt ? "pt-BR" : "en-US", { weekday: "short" }).padEnd(5)} ${bar(values[i] / most, 28)} ${short(values[i])}`]));
  rows.push(["h", "", ""], ["h", "", t("TODAY BY PROVIDER", "HOJE POR PROVEDOR")]);
  const by = Object.entries(l.days[day(now)] || {}).sort((a, b) => b[1].in + b[1].out - a[1].in - a[1].out);
  for (const [name, s] of by) rows.push(["d", "", `${name.padEnd(12)} ↑ ${short(s.in).padStart(7)}  ↓ ${short(s.out).padStart(7)}  ${s.requests} ${t("requests", "pedidos")}`]);
  if (!by.length) rows.push(["d", "", t("Nothing used today.", "Nada usado hoje.")]);
  // At today's pace, when the daily limit ends.
  const hours = now.getHours() + now.getMinutes() / 60;
  if (p.dailyLimit && used > 0 && used < p.dailyLimit && hours > 0.5) {
    const left = (p.dailyLimit - used) / (used / hours);
    if (left < 24 - hours) rows.push(["w", "", t(`At this pace the daily limit ends in ${left.toFixed(1)} h.`, `Neste ritmo o limite diário acaba em ${left.toFixed(1)} h.`)]);
  }
  rows.push(["h", "", ""], ["d", "", t("Counted on this computer, from what each API reports.", "Contado neste computador, pelo que cada API informa.")]);
  return rows;
}
