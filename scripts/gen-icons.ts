import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(
  fs.readFileSync(path.join(root, "config/cursor-file-icons.json"), "utf8"),
) as { extensions: Record<string, { glyph?: number; color?: string }> };
const ex = manifest.extensions;

const prefer = [
  "mika", "crs", "ast", "mui", "kson", "rs", "toml", "json", "ts", "tsx", "js", "jsx",
  "md", "yaml", "yml", "py", "go", "css", "html", "svg", "png", "wasm", "cs", "cpp", "c",
  "gitignore", "dockerfile", "lock", "mocidad.project", "mikasa.toml",
];

const lines: string[] = [];
lines.push("// Gerado por scripts/gen-icons.ts — glifos Grok Build (cursor-file-icons.otf)");
lines.push('import util from "./util.mika"');
lines.push("");
lines.push("pub class FileIcon {");
lines.push("    glyph: string");
lines.push("    color: string");
lines.push("}");
lines.push("");

for (const ext of prefer) {
  const ic = ex[ext] ?? ex[`@${ext}`];
  if (!ic || !ic.glyph) continue;
  const ch = String.fromCodePoint(ic.glyph);
  const esc = ch.replace("\\", "\\\\").replace("\"", "\\\"");
  lines.push(`func FileIcon icon_${ext.replace(/[^a-z0-9]/gi, "_")}() {`);
  lines.push(`    return FileIcon { glyph: "${esc}", color: "${ic.color}" }`);
  lines.push("}");
  lines.push("");
}

lines.push("pub func FileIcon for_name(name: string) {");
lines.push("    ext = util.extension(util.file_name(name))");
for (const ext of prefer) {
  if (!ex[ext]) continue;
  lines.push(`    if ext == "${ext}" { return icon_${ext.replace(/[^a-z0-9]/gi, "_")}() }`);
}
lines.push(`    if name == "mikasa.toml" { return icon_toml() }`);
lines.push(`    if name == "mocidad.project" || name == "app.bundle" { return icon_mui() }`);
lines.push('    return FileIcon { glyph: "\uEA7B", color: "#AAAAAA" }');
lines.push("}");

fs.writeFileSync(path.join(root, "src/icons_cursor.mika"), lines.join("\n") + "\n");
console.log("wrote", path.join(root, "src/icons_cursor.mika"));