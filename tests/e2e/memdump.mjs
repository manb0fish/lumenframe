// Chrome's own memory accounting (memory-infra): one global dump, summed per process and top-level allocator.
// Used by memory.mjs; GPU memory comes from here because Windows reports none per process on some machines (the test VM).
export async function memoryDump(cdp, level = "detailed") {
  const events = [];
  const onData = d => events.push(...d.value);
  cdp.on("Tracing.dataCollected", onData);
  const done = new Promise(r => cdp.once("Tracing.tracingComplete", r));
  await cdp.send("Tracing.start", { transferMode: "ReportEvents", traceConfig: { includedCategories: ["disabled-by-default-memory-infra"], excludedCategories: ["*"], memoryDumpConfig: { triggers: [] } } });
  const r = await cdp.send("Tracing.requestMemoryDump", { deterministic: false, levelOfDetail: level });
  await cdp.send("Tracing.end");
  await done;
  cdp.off("Tracing.dataCollected", onData);
  if (!r.success) return null;
  const names = new Map(); // pid -> process label
  for (const e of events) if (e.ph === "M" && e.name === "process_labels" || e.name === "process_name") names.set(e.pid, (names.get(e.pid) ?? "") + (e.args?.name ?? e.args?.labels ?? ""));
  const out = {};
  for (const e of events) {
    if (e.ph !== "v" || !e.args?.dumps?.allocators) continue;
    const proc = out[e.pid] ??= { name: names.get(e.pid) ?? "", total: e.args.dumps.process_totals ? parseInt(e.args.dumps.process_totals.private_footprint_bytes ?? "0", 16) / 1048576 : null, alloc: {} };
    for (const [k, v] of Object.entries(e.args.dumps.allocators)) {
      const size = v.attrs?.size ? parseInt(v.attrs.size.value, 16) / 1048576 : 0;
      // three levels deep (partition_alloc/partitions/array_buffer), skipping ids
      if ((k.split("/").length <= 3 || k.startsWith("partition_alloc/allocated_objects/partitions/")) && size && !/0x[0-9a-f]|\/[0-9a-f]{12,}/i.test(k)) proc.alloc[k] = Math.max(proc.alloc[k] ?? 0, size);
    }
  }
  return out;
}
