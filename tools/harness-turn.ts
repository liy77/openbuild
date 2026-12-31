/** Eventos de turn estilo Moonfall harness → JSON para o TUI. */

export type HarnessEvent =
  | { kind: "text"; text: string }
  | { kind: "note"; about: string; detail: string }
  | { kind: "edit"; edit: unknown }
  | { kind: "status"; line: string }
  | { kind: "done"; text: string }
  | { kind: "error"; message: string }
  | { kind: "catalog"; body: unknown };

export function normalizeHarnessEvent(msg: Record<string, unknown>): HarnessEvent | null {
  if (!msg || typeof msg !== "object") return null;
  const ev = msg.event;
  if (ev === "token") return { kind: "text", text: String(msg.text || "") };
  if (ev === "note") {
    return {
      kind: "note",
      about: String(msg.about || ""),
      detail: String(msg.detail || msg.text || ""),
    };
  }
  if (ev === "edit") return { kind: "edit", edit: msg.edit || msg };
  if (ev === "status") return { kind: "status", line: String(msg.line || msg.text || "") };
  if (ev === "done") return { kind: "done", text: String(msg.text || "") };
  if (ev === "error") return { kind: "error", message: String(msg.message || msg) };
  if (ev === "pong") return { kind: "status", line: "pong" };
  if (ev === "catalog") return { kind: "catalog", body: msg };
  return { kind: "status", line: JSON.stringify(msg).slice(0, 200) };
}

export function formatNoteLine(note: { about?: string; detail?: string }): string {
  const about = note.about ? `${note.about}: ` : "";
  return `[${about}${(note.detail || "").trim()}]`.trim();
}