// Summary of memory.mjs runs: node tests/e2e/memsum.mjs label [label...]
// Renderer private bytes (mean of the 3 s before each mark, and peak), frames dropped and late per phase, decoder heap.
import fs from "node:fs";
import path from "node:path";

const OUT = path.join(import.meta.dirname, "..", "results");
for (const label of process.argv.slice(2)) for (const r of JSON.parse(fs.readFileSync(path.join(OUT, `mem-${label}.json`), "utf8"))) {
  const at = (m, w = 4000) => {
    const s = r.samples.filter(x => x.t <= m.t + 500 && x.t > m.t - w).map(x => Math.max(0, ...x.procs.filter(p => p.type === "renderer").map(p => p.priv)));
    return s.length ? Math.round(s.reduce((a, b) => a + b, 0) / s.length) : NaN;
  };
  const peak = Math.round(Math.max(...r.samples.map(x => Math.max(0, ...x.procs.filter(p => p.type === "renderer").map(p => p.priv)))));
  const R = m => m.stats?.render ?? {}, num = (m, k) => R(m).counts?.[k] ?? R(m)[k] ?? NaN;
  const parts = [];
  for (let k = 1; k < r.marks.length; k++) {
    const a = r.marks[k - 1], b = r.marks[k], d = b.stats?.decode;
    parts.push(`${b.name} ${at(b)}MB drop ${num(b, "dropped") - num(a, "dropped")} late ${num(b, "lateChanges") - num(a, "lateChanges")}${d?.wasmMB ? ` heap ${d.wasmMB.toFixed(0)}/${d.wasmUsedMB?.toFixed(0)}` : ""}`);
  }
  console.log(`${label} ${r.path} peak ${peak}: ${parts.join(" | ")}`);
}
