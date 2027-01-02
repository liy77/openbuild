// npx tsx --test tools/agent/voice.test.ts
// No microphone: a silent WAV stands in for it and a local server for the provider.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(path.join(tmpdir(), "openbuild-voice-test-"));
process.env.USERPROFILE = process.env.HOME = dir;
const { voice, voiceMode, oneLine } = await import("./voice.js");
type Event = import("./voice.js").VoiceEvent;

const wav = Buffer.alloc(44 + 3200);
wav.write("RIFF");
wav.writeUInt32LE(wav.length - 8, 4);
wav.write("WAVEfmt ", 8);
[16, 0x10001, 16000, 32000, 0x100002].forEach((v, i) => wav.writeUInt32LE(v, 16 + i * 4));
wav.write("data", 36);
wav.writeUInt32LE(3200, 40);
process.env.OPENBUILD_VOICE_WAVE = path.join(dir, "in.wav");
writeFileSync(process.env.OPENBUILD_VOICE_WAVE, wav);

const seen: { auth?: string; body: string; url?: string }[] = [];
const server = createServer((req, res) => {
  const parts: Buffer[] = [];
  req.on("data", (d) => parts.push(d));
  req.on("end", () => {
    seen.push({ auth: req.headers.authorization, body: Buffer.concat(parts).toString("latin1"), url: req.url });
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ text: "hello\nfrom the mock" }));
  });
});
await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
const provider = { id: "mock", label: "Mock", baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1` };
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

const events: Event[] = [];
const emit = (e: Event) => void events.push(e);
const recording = async () => {
  while (!events.some((e) => e.state === "recording")) await new Promise((r) => setTimeout(r, 20));
};

test("off by default: nothing starts", async () => {
  assert.equal(voiceMode(), "off");
  await voice({ action: "start", provider, apiKey: "test", emit });
  assert.equal(events.length, 1);
  assert.equal(events[0].state, "idle");
});

test("provider mode returns the text, on one line", { skip: process.platform !== "win32" }, async () => {
  await voice({ action: "mode", value: "provider", emit });
  events.length = 0;
  const run = voice({ action: "start", provider, apiKey: "test-key", emit });
  await recording();
  assert.equal(seen.length, 0, "nothing is sent while recording");
  await voice({ action: "stop", emit });
  await run;
  assert.deepEqual(events.map((e) => e.state), ["recording", "transcribing", "idle"]);
  assert.equal(events.at(-1)!.text, "hello from the mock");
  assert.equal(seen[0].url, "/v1/audio/transcriptions");
  assert.equal(seen[0].auth, "Bearer test-key");
  assert.match(seen[0].body, /whisper-1/);
});

test("cancel sends nothing", { skip: process.platform !== "win32" }, async () => {
  events.length = 0;
  const sent = seen.length;
  const run = voice({ action: "start", provider, apiKey: "test-key", emit });
  await recording();
  await voice({ action: "cancel", emit });
  await run;
  assert.equal(seen.length, sent);
  assert.ok(!events.some((e) => e.text));
});

test("a provider that cannot transcribe is refused before recording", { skip: process.platform !== "win32" }, async () => {
  events.length = 0;
  await voice({ action: "start", provider: { ...provider, wire: "anthropic_messages" }, apiKey: "k", emit });
  assert.deepEqual(events.map((e) => e.state), ["idle"]);
  assert.equal(oneLine(" a\r\nb "), "a b");
});
