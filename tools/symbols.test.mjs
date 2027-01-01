// node --test tools/symbols.test.mjs
// Interface text keeps to symbols of one stable cell: no emoji, no variation selectors.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const banned = /[\p{Extended_Pictographic}\u{FE0F}\u{29C9}\u{1F000}-\u{1FAFF}]/u;

function* files(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* files(full);
    else if (/\.(mika|ts|mjs)$/.test(entry.name)) yield full;
  }
}

test("no emoji in src or tools", () => {
  const found = [];
  for (const dir of ["src", "tools"]) {
    for (const file of files(path.join(root, dir))) {
      if (file.endsWith("symbols.test.mjs")) continue;
      readFileSync(file, "utf8").split("\n").forEach((line, i) => {
        const hit = banned.exec(line);
        if (hit) found.push(`${path.relative(root, file)}:${i + 1} U+${hit[0].codePointAt(0).toString(16)}`);
      });
    }
  }
  assert.deepEqual(found, []);
});
