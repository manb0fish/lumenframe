// Prints one SHA-256 for the whole built player (dist), so two builds can be compared across machines.
// node scripts/dist-hash.mjs [dir] [--files]
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const dir = process.argv.slice(2).find(a => !a.startsWith("--")) ?? "dist";
const files = fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter(e => e.isFile())
  .map(e => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join("/")).sort();
const lines = files.map(f => `${crypto.createHash("sha256").update(fs.readFileSync(path.join(dir, f))).digest("hex")}  ${f}`);
if (process.argv.includes("--files")) console.log(lines.join("\n"));
console.log(`${crypto.createHash("sha256").update(lines.join("\n")).digest("hex")}  ${files.length} files in ${dir}`);
