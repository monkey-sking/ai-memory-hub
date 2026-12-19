import {
  DEFAULT_WORKTREE_CONCURRENCY,
  buildWorktreeProjection,
  collectUniqueWorktrees,
  finalizeWorktreeEntry,
  mapWithConcurrency
} from "./worktrees.js";
import { buildWorktreeSnapshot } from "../worktree-snapshot.js";

export function createDashboardWorktreesApi({
  readTasks,
  readWorkflows,
  readLatestRelayStatusByThread,
  readDispatchRuns,
  inspect,
  inspectAsync,
  snapshot = (value) => value,
  buildAdapters = () => ({}),
  concurrency = DEFAULT_WORKTREE_CONCURRENCY
}) {
  function getDashboardWorktrees(memoryDir) {
    return {
      worktrees: buildWorktreeProjection({
        tasks: readTasks(memoryDir),
        workflows: readWorkflows(memoryDir),
        relay: Object.values(readLatestRelayStatusByThread(memoryDir)),
        dispatchRuns: readDispatchRuns(memoryDir),
        inspect
      }).map((worktree) => {
        const next = snapshot(worktree);
        return { ...worktree, ...next, adapters: buildAdapters({ worktree: { ...worktree, ...next }, remote: next.remote || worktree.remote || {} }) };
      })
    };
  }

  async function getDashboardWorktreesAsync(memoryDir, options = {}) {
    const entries = collectUniqueWorktrees({
      tasks: readTasks(memoryDir),
      workflows: readWorkflows(memoryDir),
      relay: Object.values(readLatestRelayStatusByThread(memoryDir)),
      dispatchRuns: readDispatchRuns(memoryDir)
    });
    const runInspect = typeof inspectAsync === "function"
      ? inspectAsync
      : (typeof inspect === "function" ? inspect : (value) => value);
    const limit = options.concurrency ?? concurrency ?? DEFAULT_WORKTREE_CONCURRENCY;

    const worktrees = await mapWithConcurrency(entries, limit, async (entry) => {
      let collected;
      try {
        collected = await runInspect(entry);
      } catch {
        collected = { ...entry, exists: false, diffStatus: "", diffStat: "", log: "" };
      }
      const projected = finalizeWorktreeEntry(entry, collected);
      const hasCollectedLog = Boolean(collected && Object.prototype.hasOwnProperty.call(collected, "log"));
      const next = hasCollectedLog
        ? buildWorktreeSnapshot(projected, {
            exists: projected.exists,
            diffStatus: collected.diffStatus,
            diffStat: collected.diffStat,
            log: collected.log
          })
        : await snapshot(projected);
      const merged = { ...projected, ...next };
      return {
        ...merged,
        adapters: buildAdapters({ worktree: merged, remote: next.remote || projected.remote || {} })
      };
    });

    return { worktrees };
  }

  return { getDashboardWorktrees, getDashboardWorktreesAsync };
}

