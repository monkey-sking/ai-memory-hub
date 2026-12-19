import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { performance } from "node:perf_hooks";
import test from "node:test";
import {
  WORKTREE_LOG_LIMIT,
  collectDashboardWorktreeAsync,
  inspectDashboardWorktree,
  resolveGitProcessCommand,
  runGit,
  snapshotDashboardWorktree
} from "../src/lib/shell.js";
import { createDashboardWorktreesApi } from "../src/dashboard/worktrees-api.js";

function createTempGitRepoWithWorktrees({ commitCount = 25, worktreeCount = 1 } = {}) {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), "amh-wt-async-"));
  const repoDir = path.join(rootDir, "repo");
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ["init", "-b", "main"]);
  runGit(repoDir, ["config", "user.name", "Test User"]);
  runGit(repoDir, ["config", "user.email", "test@example.com"]);

  for (let i = 1; i <= commitCount; i++) {
    fs.writeFileSync(path.join(repoDir, "file.txt"), `commit ${i}\n`, "utf8");
    runGit(repoDir, ["add", "file.txt"]);
    runGit(repoDir, ["commit", "-m", `Commit number ${i}`]);
  }
  const baseHead = runGit(repoDir, ["rev-parse", "HEAD"]);

  const worktrees = [];
  for (let i = 1; i <= worktreeCount; i++) {
    const wtPath = path.join(rootDir, `wt-${i}`);
    const branch = `amh/test/wt-${i}`;
    runGit(repoDir, ["worktree", "add", "-b", branch, wtPath]);
    fs.writeFileSync(path.join(wtPath, "file.txt"), `modified in wt ${i}\n`, "utf8");
    worktrees.push({
      id: `wt-${i}`,
      enabled: true,
      repoRoot: repoDir,
      root: rootDir,
      path: wtPath,
      branch,
      base: baseHead,
      head: baseHead
    });
  }

  return {
    rootDir,
    repoDir,
    worktrees,
    cleanup: () => fs.rmSync(rootDir, { recursive: true, force: true })
  };
}

test("collectDashboardWorktreeAsync and getDashboardWorktreesAsync run at most 4 git commands per worktree with no duplicate status or diff", async () => {
  const commandsByPath = new Map();
  const fakeRunGitAsync = async (repoDir, args) => {
    const list = commandsByPath.get(repoDir) || [];
    list.push(args.join(" "));
    commandsByPath.set(repoDir, list);
    if (args[0] === "rev-parse") return { ok: true, exitCode: 0, stdout: "head123\n", stderr: "" };
    if (args[0] === "status") return { ok: true, exitCode: 0, stdout: " M src/app.js\n", stderr: "" };
    if (args[0] === "diff") return { ok: true, exitCode: 0, stdout: " src/app.js | 2 +-\n", stderr: "" };
    if (args[0] === "log") {
      return {
        ok: true,
        exitCode: 0,
        stdout: "head123\thead123\tAlice\t2026-08-03T10:00:00Z\tLatest change\n",
        stderr: ""
      };
    }
    return { ok: false, exitCode: 1, stdout: "", stderr: "unexpected" };
  };

  const api = createDashboardWorktreesApi({
    readTasks: () => [
      { id: "task-1", sessionId: "s1", project: "amh", worktree: { id: "wt-1", path: "/fake/wt-1", base: "base000", head: "head123" } },
      { id: "task-2", sessionId: "s2", project: "amh", worktree: { id: "wt-2", path: "/fake/wt-2", base: "base000", head: "head123" } }
    ],
    readWorkflows: () => [],
    readLatestRelayStatusByThread: () => ({}),
    readDispatchRuns: () => [],
    inspect: (v) => v,
    inspectAsync: (wt) => collectDashboardWorktreeAsync(wt, {
      access: async () => {},
      runGitAsync: fakeRunGitAsync
    }),
    snapshot: () => {
      throw new Error("sync snapshot should not run when collectDashboardWorktreeAsync provides collected outputs");
    },
    buildAdapters: ({ worktree }) => ({ kind: "test", id: worktree.id })
  });

  const result = await api.getDashboardWorktreesAsync("memory");
  assert.equal(result.worktrees.length, 2);

  for (const wtPath of ["/fake/wt-1", "/fake/wt-2"]) {
    const cmds = commandsByPath.get(wtPath) || [];
    assert.equal(cmds.length, 4, `expected 4 git commands for ${wtPath}, got ${cmds.length}`);
    assert.equal(cmds.filter((c) => c === "status --short").length, 1);
    assert.equal(cmds.filter((c) => c === "diff --stat").length, 1);
    assert.equal(cmds.filter((c) => c === "rev-parse HEAD").length, 1);
    assert.equal(cmds.filter((c) => c.startsWith("log -n 20 --format=")).length, 1);
  }

  assert.equal(result.worktrees[0].commits.length, 1);
  assert.deepEqual(result.worktrees[0].commits[0], {
    hash: "head123",
    short: "head123",
    author: "Alice",
    authoredAt: "2026-08-03T10:00:00Z",
    subject: "Latest change"
  });
  assert.equal(Object.prototype.hasOwnProperty.call(result.worktrees[0], "log"), false);
  assert.deepEqual(result.worktrees[0].adapters, { kind: "test", id: "wt-1" });
});

test("getDashboardWorktreesAsync enforces bounded concurrency and preserves deterministic order", async () => {
  let inFlight = 0;
  let maxInFlight = 0;
  const tasks = Array.from({ length: 8 }, (_, index) => ({
    id: `task-${index}`,
    worktree: { id: `wt-${index}`, path: `/fake/wt-${index}`, base: "base", head: `head-${index}` }
  }));

  const api = createDashboardWorktreesApi({
    readTasks: () => tasks,
    readWorkflows: () => [],
    readLatestRelayStatusByThread: () => ({}),
    readDispatchRuns: () => [],
    inspect: (v) => v,
    inspectAsync: async (wt) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      const index = Number(wt.id.split("-")[1]);
      await new Promise((resolve) => setTimeout(resolve, (8 - index) * 4));
      inFlight -= 1;
      return { ...wt, exists: true, diffStatus: "", diffStat: "", log: "" };
    },
    concurrency: 4
  });

  const result = await api.getDashboardWorktreesAsync("memory");
  assert.ok(maxInFlight <= 4, `expected maxInFlight <= 4, got ${maxInFlight}`);
  assert.ok(maxInFlight >= 2, `expected concurrent execution, got maxInFlight=${maxInFlight}`);
  assert.deepEqual(
    result.worktrees.map((wt) => wt.id),
    tasks.map((task) => task.worktree.id)
  );
});

test("collectDashboardWorktreeAsync handles missing paths, disabled worktrees, and non-git directories safely", async () => {
  const nonGitDir = fs.mkdtempSync(path.join(os.tmpdir(), "amh-nongit-"));
  try {
    const missing = await collectDashboardWorktreeAsync({ id: "missing", path: path.join(nonGitDir, "does-not-exist") });
    assert.equal(missing.exists, false);
    assert.equal(missing.log, "");

    let gitCallsForDisabled = 0;
    const disabled = await collectDashboardWorktreeAsync(
      { id: "disabled", path: nonGitDir, enabled: false },
      {
        runGitAsync: async () => {
          gitCallsForDisabled += 1;
          return { ok: true, exitCode: 0, stdout: "", stderr: "" };
        }
      }
    );
    assert.equal(disabled.exists, true);
    assert.equal(gitCallsForDisabled, 0);

    const nonGit = await collectDashboardWorktreeAsync({ id: "nongit", path: nonGitDir, enabled: true });
    assert.equal(nonGit.exists, true);
    assert.equal(nonGit.head, "");
    assert.equal(nonGit.diffStatus, "");
    assert.equal(nonGit.log, "");
  } finally {
    fs.rmSync(nonGitDir, { recursive: true, force: true });
  }
});

test("resolveGitProcessCommand caches resolved binary keyed by override and PATH", () => {
  const prevOverride = process.env.AI_MEMORY_HUB_GIT_COMMAND;
  try {
    process.env.AI_MEMORY_HUB_GIT_COMMAND = "/custom/git-a";
    const first = resolveGitProcessCommand();
    const second = resolveGitProcessCommand();
    assert.equal(first, second);
    assert.equal(first.command, "/custom/git-a");

    process.env.AI_MEMORY_HUB_GIT_COMMAND = "/custom/git-b";
    const third = resolveGitProcessCommand();
    assert.notEqual(third, first);
    assert.equal(third.command, "/custom/git-b");
  } finally {
    if (prevOverride === undefined) {
      delete process.env.AI_MEMORY_HUB_GIT_COMMAND;
    } else {
      process.env.AI_MEMORY_HUB_GIT_COMMAND = prevOverride;
    }
  }
});

test("getDashboardWorktreesAsync caps parsed commits at 20 structured entries and matches sync payload schema", async () => {
  const fixture = createTempGitRepoWithWorktrees({ commitCount: 25, worktreeCount: 2 });
  try {
    const readers = {
      readTasks: () => fixture.worktrees.map((wt, idx) => ({ id: `task-${idx + 1}`, sessionId: `s-${idx + 1}`, project: "amh", worktree: wt })),
      readWorkflows: () => [],
      readLatestRelayStatusByThread: () => ({}),
      readDispatchRuns: () => []
    };
    const api = createDashboardWorktreesApi({
      ...readers,
      inspect: inspectDashboardWorktree,
      inspectAsync: collectDashboardWorktreeAsync,
      snapshot: snapshotDashboardWorktree,
      buildAdapters: ({ worktree }) => ({ branch: worktree.branch })
    });

    const syncResult = api.getDashboardWorktrees("memory");
    const asyncResult = await api.getDashboardWorktreesAsync("memory");

    assert.equal(asyncResult.worktrees.length, 2);
    for (const wt of asyncResult.worktrees) {
      assert.equal(wt.commits.length, WORKTREE_LOG_LIMIT);
      assert.match(wt.commits[0].hash, /^[0-9a-f]{40}$/);
      assert.ok(wt.commits[0].short.length >= 7);
      assert.equal(wt.commits[0].author, "Test User");
      assert.ok(wt.commits[0].authoredAt.length > 0);
      assert.equal(wt.commits[0].subject, "Commit number 25");
      assert.equal(wt.dirty, true);
      assert.equal(wt.reviewReady, true);
    }

    assert.deepEqual(asyncResult, syncResult);
  } finally {
    fixture.cleanup();
  }
});

test("getDashboardWorktreesAsync does not block the event loop across 5 real worktrees", async () => {
  const fixture = createTempGitRepoWithWorktrees({ commitCount: 30, worktreeCount: 5 });
  try {
    const api = createDashboardWorktreesApi({
      readTasks: () => fixture.worktrees.map((wt, idx) => ({ id: `task-${idx + 1}`, sessionId: `s-${idx + 1}`, project: "amh", worktree: wt })),
      readWorkflows: () => [],
      readLatestRelayStatusByThread: () => ({}),
      readDispatchRuns: () => [],
      inspect: inspectDashboardWorktree,
      inspectAsync: collectDashboardWorktreeAsync,
      snapshot: snapshotDashboardWorktree
    });

    // Warm git path cache once before measuring event-loop lag.
    resolveGitProcessCommand();

    let maxLagMs = 0;
    let lastTick = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const lag = Math.max(0, now - lastTick - 5);
      if (lag > maxLagMs) maxLagMs = lag;
      lastTick = now;
    }, 5);

    try {
      const result = await api.getDashboardWorktreesAsync("memory");
      assert.equal(result.worktrees.length, 5);
      for (const wt of result.worktrees) {
        assert.equal(wt.exists, true);
        assert.equal(wt.commits.length, 20);
      }
    } finally {
      clearInterval(timer);
    }

    assert.ok(maxLagMs < 25, `expected max event-loop stall < 25 ms, measured ${maxLagMs.toFixed(2)} ms`);
  } finally {
    fixture.cleanup();
  }
});
