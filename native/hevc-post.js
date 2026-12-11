// Lazy pthread pool management for 2 ms in-place thread-count switching without leaking workers.
if (typeof PThread !== "undefined" && !ENVIRONMENT_IS_PTHREAD) {
  const _origReturn = PThread.returnWorkerToPool;
  const _origTerm = PThread.terminateAllThreads;
  let _idleWaiters = [];
  const _flushIdle = () => {
    if (_idleWaiters.length) for (const r of _idleWaiters.splice(0)) r();
  };
  PThread.returnWorkerToPool = (worker) => {
    _origReturn(worker);
    if (Object.keys(PThread.pthreads).length === 0) _flushIdle();
  };
  PThread.terminateAllThreads = () => {
    _origTerm();
    _flushIdle();
  };
  Module["waitIdle"] = () => {
    if (Object.keys(PThread.pthreads).length === 0) return Promise.resolve();
    return new Promise(r => _idleWaiters.push(r));
  };
  Module["ensureThreads"] = async (target) => {
    const have = PThread.unusedWorkers.length + Object.keys(PThread.pthreads).length;
    const add = target - have;
    if (add <= 0) return;
    const added = [];
    for (let i = 0; i < add; i++) added.push(PThread.allocateUnusedWorker());
    await Promise.all(added.map(w => PThread.loadWasmModuleToWorker(w)));
  };
  Module["threadPoolCount"] = () => PThread.unusedWorkers.length + Object.keys(PThread.pthreads).length;
}
