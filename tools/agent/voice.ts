/**
 * Voice input, off until the user picks a mode. "windows" is the recogniser Windows ships
 * (the audio stays on this computer); "provider" records a WAV and sends it to the selected
 * provider's /audio/transcriptions. Either way the text only goes back to the app, which puts
 * it in the chat box: nothing here sends a message.
 * OPENBUILD_VOICE_WAVE names a file to use instead of the microphone (tests).
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { Provider } from "./providers.js";
import { prefs, savePrefs } from "./store.js";

export type VoiceEvent = { state: "recording" | "transcribing" | "idle"; via?: string; text?: string; note?: string };
export type VoiceRequest = {
  action: string;
  value?: string;
  lang?: string;
  provider?: Provider;
  apiKey?: string;
  emit: (event: VoiceEvent) => void;
};

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "voice.ps1");

type Session = { child: ChildProcess; cancelled: boolean };
let current: Session | null = null;

/** One of off, windows, provider. */
export function voiceMode(): "off" | "windows" | "provider" {
  const mode = prefs().voice;
  return mode === "windows" || mode === "provider" ? mode : "off";
}

/** Whether this provider can be asked to transcribe at all; the reason when it cannot. */
export function cannotTranscribe(p: Provider | undefined, apiKey: string, pt: boolean): string {
  if (!p?.baseUrl || p.wire === "anthropic_messages" || p.acp) {
    const name = p?.label ?? "?";
    return pt ? `${name} não transcreve áudio: escolha outro provedor (/provider) ou /voice windows` : `${name} cannot transcribe audio: pick another provider (/provider) or /voice windows`;
  }
  if (!apiKey && p.auth !== "none") return pt ? `Sem chave para ${p.label}: /key` : `No API key for ${p.label}: /key`;
  return "";
}

export async function transcribe(p: Provider, apiKey: string, audio: Uint8Array, model: string, language: string, signal = AbortSignal.timeout(60000)): Promise<string> {
  const form = new FormData();
  form.set("file", new Blob([audio as Uint8Array<ArrayBuffer>], { type: "audio/wav" }), "voice.wav");
  form.set("model", model || (p.baseUrl!.startsWith("https://api.openai.com/") ? "gpt-4o-mini-transcribe" : "whisper-1"));
  if (language) form.set("language", language.slice(0, 2));
  // Redirects are refused: the key and the audio go nowhere else.
  const res = await fetch(`${p.baseUrl!.replace(/\/$/, "")}/audio/transcriptions`, {
    method: "POST",
    headers: apiKey ? { authorization: `Bearer ${apiKey}` } : {},
    body: form,
    redirect: "error",
    signal,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = (await res.json()) as { text?: unknown };
  return String(body.text ?? "");
}

/** One line, without control characters: it goes into a one-line box. */
export const oneLine = (text: string) => text.replace(/[\u0000-\u001f\u007f]+/g, " ").trim().slice(0, 4000);

export function stopVoice() {
  if (!current) return;
  current.cancelled = true;
  current.child.kill();
  current = null;
}

function describeMode(pt: boolean): string {
  const mode = voiceMode();
  if (mode === "windows") return pt ? "Voz: reconhecimento do Windows (o áudio fica neste computador). F9 grava" : "Voice: Windows recognition (audio stays on this computer). F9 records";
  if (mode === "provider") return pt ? "Voz: o áudio vai para o provedor selecionado. F9 grava" : "Voice: audio is sent to the selected provider. F9 records";
  return pt ? "Voz desligada. /voice windows (local) ou /voice provider (envia o áudio ao provedor)" : "Voice input is off. /voice windows (local) or /voice provider (sends audio to the provider)";
}

/** "off", "windows [culture]" or "provider [model]". */
export function setVoice(value: string, pt: boolean): string {
  const [mode, extra = ""] = value.trim().split(/\s+/);
  const p = prefs();
  if (mode !== "off" && mode !== "windows" && mode !== "provider") return pt ? "use /voice off, /voice windows [pt-BR] ou /voice provider [modelo]" : "use /voice off, /voice windows [en-US] or /voice provider [model]";
  p.voice = mode;
  if (mode === "windows") p.voiceLang = extra || undefined;
  if (mode === "provider") p.voiceModel = extra || undefined;
  savePrefs(p);
  if (mode === "off") stopVoice();
  return describeMode(pt);
}

export async function voice(req: VoiceRequest): Promise<void> {
  const pt = req.lang === "pt";
  const { emit, action } = req;
  if (action === "mode") return emit({ state: "idle", note: setVoice(String(req.value || ""), pt) });
  if (action === "cancel") {
    if (!current) return;
    stopVoice();
    return emit({ state: "idle", note: pt ? "Gravação descartada" : "Recording discarded" });
  }
  if (action === "stop") {
    current?.child.stdin?.write("stop\n");
    return;
  }
  const mode = voiceMode();
  if (mode === "off") return emit({ state: "idle", note: describeMode(pt) });
  if (current) return;
  const wave = process.env.OPENBUILD_VOICE_WAVE ?? "";
  if (process.platform !== "win32") return emit({ state: "idle", note: pt ? "A voz só funciona no Windows por enquanto" : "Voice input works only on Windows for now" });
  if (mode === "provider") {
    const why = cannotTranscribe(req.provider, req.apiKey ?? "", pt);
    if (why) return emit({ state: "idle", note: why });
  }
  const p = prefs();
  const dir = mode === "provider" ? await mkdtemp(path.join(tmpdir(), "openbuild-voice-")) : "";
  const out = dir ? path.join(dir, "voice.wav") : "";
  const shell = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, "-Mode", mode === "windows" ? "windows" : "record", "-Culture", p.voiceLang || (pt ? "pt-BR" : "en-US")];
  if (out) args.push("-Out", out);
  if (wave) args.push("-Wave", wave);
  const child = spawn(shell, args, { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
  const session: Session = { child, cancelled: false };
  current = session;
  const via = mode === "windows" ? "windows" : req.provider!.label;
  child.stdin!.on("error", () => {});
  let last = "";
  createInterface({ input: child.stdout! }).on("line", (line) => {
    if (session.cancelled) return;
    if (line === "READY") emit({ state: "recording", via });
    else if (/^(TEXT|ERROR|NORECOGNIZER)\b/.test(line)) last = line;
  });
  try {
    await new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", () => resolve());
    });
    if (session.cancelled) return;
    if (last.startsWith("NORECOGNIZER")) {
      const have = last.slice(13) || (pt ? "nenhum" : "none");
      const want = p.voiceLang || (pt ? "pt-BR" : "en-US");
      return emit({ state: "idle", note: pt ? `O Windows não tem reconhecimento para ${want} (instalados: ${have}). Adicione o idioma no Windows ou use /voice provider` : `Windows has no speech recognizer for ${want} (installed: ${have}). Add the language in Windows or use /voice provider` });
    }
    if (!last.startsWith("TEXT")) throw new Error(last.slice(6) || (pt ? "o gravador parou" : "the recorder stopped"));
    let text = Buffer.from(last.slice(5), "base64").toString("utf8");
    if (mode === "provider") {
      emit({ state: "transcribing", via });
      text = await transcribe(req.provider!, req.apiKey ?? "", await readFile(out), p.voiceModel || "", "");
      // Cancelled while the provider was answering.
      if (session.cancelled) return;
    }
    text = oneLine(text);
    emit({ state: "idle", text, note: text ? (pt ? "Revise o texto e aperte Enter para enviar" : "Review the text and press Enter to send") : pt ? "Nada foi reconhecido" : "Nothing was recognised" });
  } catch (e) {
    if (!session.cancelled) emit({ state: "idle", note: `✗ ${(pt ? "voz: " : "voice: ") + String((e as Error).message || e).slice(0, 120)}` });
  } finally {
    if (current === session) current = null;
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
