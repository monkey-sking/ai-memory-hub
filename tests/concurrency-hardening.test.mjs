import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  acquireLock,
  releaseLock,
  withHubLock,
  readLockFile,
  updateNotificationStatus,
  updateDispatchQueueEntry,
  writeToolDeclaration,
  removeToolDeclaration,
  readNotifications,
  readDispatchQueue,
  readToolDeclarations
} from "../src/lib/io.js";
import { createDaemonCycleRunner, createDaemonWatchers } from "../src/commands/daemon.js";
import { writeFileAtomic } from "../src/atomic-write.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "src", "index.js");
const ioModuleUrl = pathToFileURL(path.join(repoRoot, "src", "lib", "io.js")).href;
const radioModuleUrl = pathToFileURL(path.join(repoRoot, "src", "lib", "radio-messages.js")).href;
const eventWriterUrl = pathToFileURL(path.join(repoRoot, "src", "event-writer.js")).href;

async function withTempHub(fn) {
  const memoryDir = await fsp.mkdtemp(path.join(os.tmpdir(), "amh-hardening-"));
  try {
    const init = spawnSync(process.execPath, [cliPath, "init"], {
      cwd: repoRoot,
      env: { ...process.env, AI_MEMORY_DIR: memoryDir },
      encoding: "utf8",
      windowsHide: true
    });
    assert.equal(init.status, 0, init.stderr || init.stdout);
    await fn(memoryDir);
  } finally {
    await fsp.rm(memoryDir, { recursive: true, force: true });
  }
}

function spawnNodeAsync(args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: repoRoot,
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("error", reject);
    child.on("close", (code) => resolve({ status: code, stdout, stderr }));
  });
}

async function createSlowCodexRunner(memoryDir, logFile, lockStatusFile) {
  const binDir = path.join(memoryDir, "fake-bin");
  await fsp.mkdir(binDir, { recursive: true });
  const runnerScript = path.join(binDir, "slow-codex.mjs");
  const hubLockPath = path.join(memoryDir, "locks", "hub.lock");
  await fsp.writeFile(runnerScript, [
    'import fs from "node:fs";',
    'const input = fs.readFileSync(0, "utf8");',
    "const args = process.argv.slice(2);",
    'if (args.includes("--version")) { console.log("fake-codex 1.0.0"); process.exit(0); }',
    'if (args.includes("--help")) { console.log("fake codex help"); process.exit(0); }',
    `const hubLockExists = fs.existsSync(${JSON.stringify(hubLockPath)});`,
    `fs.appendFileSync(${JSON.stringify(lockStatusFile)}, JSON.stringify({ pid: process.pid, hubLockExists }) + "\\n", "utf8");`,
    "Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);",
    `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ pid: process.pid, ts: Date.now() }) + "\\n", "utf8");`,
    'console.log("completed:" + process.pid);'
  ].join("\n"), "utf8");

  if (process.platform === "win32") {
    await fsp.writeFile(
      path.join(binDir, "codex.cmd"),
      `@echo off\r\n"${process.execPath}" "${runnerScript}" %*\r\n`,
      "utf8"
    );
  } else {
    const runnerPath = path.join(binDir, "codex");
    await fsp.writeFile(
      runnerPath,
      `#!/bin/sh\nexec "${process.execPath}" "${runnerScript}" "$@"\n`,
      "utf8"
    );
    await fsp.chmod(runnerPath, 0o755);
  }
  return binDir;
}

function prependPath(binDir) {
  const current = process.env.Path || process.env.PATH || "";
  const value = `${binDir}${path.delimiter}${current}`;
  return { PATH: value, Path: value };
}

test("releaseLock verifies token and PID so a slow owner cannot unlink a replacement lock", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "amh-lock-token-"));
  try {
    const lockPath = path.join(dir, "locks", "hub.lock");
    const first = acquireLock(lockPath, "slow-owner", 5000);
    assert.ok(first.token);

    const onDisk1 = readLockFile(lockPath);
    assert.equal(onDisk1.token, first.token);
    assert.equal(onDisk1.pid, process.pid);

    // Simulate first lock becoming stale and being reaped/replaced by a second owner
    const stalePayload = {
      ...onDisk1,
      createdAt: new Date(Date.now() - 10_000).toISOString()
    };
    writeFileAtomic(lockPath, JSON.stringify(stalePayload, null, 2));

    const second = acquireLock(lockPath, "new-owner", 2000);
    assert.ok(second.token);
    assert.notEqual(second.token, first.token);

    // Slow first owner tries to release -> MUST fail and leave second owner's lock intact
    assert.equal(releaseLock(lockPath, "slow-owner", first.token), false);
    assert.equal(releaseLock(lockPath, "slow-owner"), false);
    assert.equal(releaseLock(lockPath, "new-owner", second.token, process.pid + 1), false);

    const stillThere = readLockFile(lockPath);
    assert.equal(stillThere.token, second.token);
    assert.equal(stillThere.owner, "new-owner");

    // Legitimate second owner releases cleanly
    assert.equal(releaseLock(lockPath, "new-owner", second.token), true);
    assert.equal(fs.existsSync(lockPath), false);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("verified stale lock reaping handles concurrent contenders safely", async () => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "amh-stale-reap-"));
  try {
    const lockDir = path.join(dir, "locks");
    await fsp.mkdir(lockDir, { recursive: true });
    const lockPath = path.join(lockDir, "hub.lock");
    await fsp.writeFile(lockPath, JSON.stringify({
      owner: "crashed-owner",
      pid: 999999,
      token: "dead-token",
      createdAt: new Date(Date.now() - 60_000).toISOString()
    }), "utf8");

    const script = `
      import { withHubLock } from ${JSON.stringify(ioModuleUrl)};
      import fs from "node:fs";
      import path from "node:path";
      const dir = process.argv[1];
      const workerId = process.argv[2];
      const counterFile = path.join(dir, "counter.txt");
      withHubLock(dir, "worker-" + workerId, () => {
        const current = fs.existsSync(counterFile) ? Number(fs.readFileSync(counterFile, "utf8")) : 0;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
        fs.writeFileSync(counterFile, String(current + 1), "utf8");
      }, 5000);
    `;

    const workers = Array.from({ length: 6 }, (_, i) =>
      spawnNodeAsync(["--input-type=module", "-e", script, dir, String(i)])
    );
    const results = await Promise.all(workers);
    for (const r of results) {
      assert.equal(r.status, 0, r.stderr || r.stdout);
    }
    assert.equal(Number(await fsp.readFile(path.join(dir, "counter.txt"), "utf8")), 6);
    const leftovers = await fsp.readdir(lockDir);
    assert.deepEqual(leftovers, []);
  } finally {
    await fsp.rm(dir, { recursive: true, force: true });
  }
});

test("concurrent updateRadioMessage and appends retain 100% of updates and messages", async () => {
  await withTempHub(async (memoryDir) => {
    const radioFile = path.join(memoryDir, "radio", "messages.jsonl");
    const seedCount = 12;
    const seedLines = Array.from({ length: seedCount }, (_, i) => JSON.stringify({
      id: `msg-${i}`,
      ts: new Date().toISOString(),
      from: "claude",
      to: "codex",
      type: "note",
      text: `seed-${i}`,
      deliveryState: "pending"
    }));
    await fsp.writeFile(radioFile, `${seedLines.join("\n")}\n`, "utf8");

    const updateScript = `
      import { updateRadioMessage } from ${JSON.stringify(radioModuleUrl)};
      const dir = process.argv[1];
      const id = process.argv[2];
      updateRadioMessage(dir, id, { deliveryState: "acked", progressStatus: "updated-" + id });
    `;
    const appendScript = `
      import { withHubLock } from ${JSON.stringify(ioModuleUrl)};
      import { appendJsonl } from ${JSON.stringify(eventWriterUrl)};
      import path from "node:path";
      const dir = process.argv[1];
      const id = process.argv[2];
      withHubLock(dir, "radio-append", () => {
        appendJsonl(path.join(dir, "radio", "messages.jsonl"), {
          id,
          ts: new Date().toISOString(),
          from: "codex",
          to: "all",
          type: "note",
          text: "concurrent-" + id
        });
      });
    `;

    const jobs = [];
    for (let i = 0; i < seedCount; i += 1) {
      jobs.push(spawnNodeAsync(["--input-type=module", "-e", updateScript, memoryDir, `msg-${i}`]));
    }
    const appendCount = 6;
    for (let i = 0; i < appendCount; i += 1) {
      jobs.push(spawnNodeAsync(["--input-type=module", "-e", appendScript, memoryDir, `appended-${i}`]));
    }

    const results = await Promise.all(jobs);
    for (const r of results) {
      assert.equal(r.status, 0, r.stderr || r.stdout);
    }

    const finalLines = (await fsp.readFile(radioFile, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.equal(finalLines.length, seedCount + appendCount);
    for (let i = 0; i < seedCount; i += 1) {
      const item = finalLines.find((m) => m.id === `msg-${i}`);
      assert.ok(item, `missing seed msg-${i}`);
      assert.equal(item.deliveryState, "acked");
      assert.equal(item.progressStatus, `updated-msg-${i}`);
    }
    for (let i = 0; i < appendCount; i += 1) {
      const item = finalLines.find((m) => m.id === `appended-${i}`);
      assert.ok(item, `missing appended-${i}`);
    }
  });
});

test("concurrent taskArchiveCommand and task add preserve 100% of active tasks", async () => {
  await withTempHub(async (memoryDir) => {
    const oldTs = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000).toISOString();
    const eventsFile = path.join(memoryDir, "tasks", "events.jsonl");
    const oldEvents = [];
    for (let i = 0; i < 4; i += 1) {
      const id = `old-task-${i}`;
      oldEvents.push(JSON.stringify({
        id: `ev-${id}`,
        ts: oldTs,
        entityType: "task",
        entityId: id,
        operation: "upsert",
        payload: {
          id,
          title: `Old done task ${i}`,
          status: "done",
          createdAt: oldTs,
          updatedAt: oldTs,
          completedAt: oldTs
        }
      }));
    }
    await fsp.writeFile(eventsFile, `${oldEvents.join("\n")}\n`, "utf8");

    const archiveProc = spawnNodeAsync([cliPath, "task", "archive", "--days", "30"], { AI_MEMORY_DIR: memoryDir });
    const addCount = 5;
    const addProcs = Array.from({ length: addCount }, (_, i) =>
      spawnNodeAsync([cliPath, "task", "add", `Concurrent task ${i}`, "--project", "stress"], { AI_MEMORY_DIR: memoryDir })
    );

    const [archiveRes, ...addResults] = await Promise.all([archiveProc, ...addProcs]);
    assert.equal(archiveRes.status, 0, archiveRes.stderr || archiveRes.stdout);
    for (const res of addResults) {
      assert.equal(res.status, 0, res.stderr || res.stdout);
    }

    const listRes = spawnSync(process.execPath, [cliPath, "task", "list", "--json"], {
      cwd: repoRoot,
      env: { ...process.env, AI_MEMORY_DIR: memoryDir },
      encoding: "utf8",
      windowsHide: true
    });
    assert.equal(listRes.status, 0, listRes.stderr || listRes.stdout);
    const activeTasks = JSON.parse(listRes.stdout);
    for (let i = 0; i < addCount; i += 1) {
      assert.ok(activeTasks.some((t) => t.title === `Concurrent task ${i}`), `missing Concurrent task ${i}`);
    }
    for (let i = 0; i < 4; i += 1) {
      assert.equal(activeTasks.some((t) => t.id === `old-task-${i}`), false, `old-task-${i} should be archived`);
    }
  });
});

test("JSONL rewrite helpers use hub lock and support nested withHubLock re-entrancy", async () => {
  await withTempHub(async (memoryDir) => {
    const notifFile = path.join(memoryDir, "notifications", "notifications.jsonl");
    await fsp.mkdir(path.dirname(notifFile), { recursive: true });
    await fsp.writeFile(notifFile, `${JSON.stringify({ id: "n1", status: "pending", deliveredTo: [] })}\n`, "utf8");

    const queueFile = path.join(memoryDir, "dispatch", "queue.jsonl");
    await fsp.mkdir(path.dirname(queueFile), { recursive: true });
    await fsp.writeFile(queueFile, `${JSON.stringify({ id: "q1", status: "queued" })}\n`, "utf8");

    // Nested inside withHubLock must not deadlock
    withHubLock(memoryDir, "nested-test", () => {
      updateNotificationStatus(memoryDir, "n1", "delivered", ["codex"]);
      updateDispatchQueueEntry(memoryDir, "q1", { status: "running" });
      writeToolDeclaration(memoryDir, { tool: "codex", models: ["o3"], strengths: ["code"], updatedAt: new Date().toISOString() });
      assert.equal(readToolDeclarations(memoryDir).length, 1);
      assert.equal(removeToolDeclaration(memoryDir, "codex"), true);
    });

    assert.equal(readNotifications(memoryDir)[0].status, "delivered");
    assert.equal(readDispatchQueue(memoryDir)[0].status, "running");
    assert.equal(readToolDeclarations(memoryDir).length, 0);
  });
});

test("parallel executeDispatch runs a pending job exactly once and releases hub.lock during runner execution", async () => {
  await withTempHub(async (memoryDir) => {
    const runLog = path.join(memoryDir, "runner-exec.jsonl");
    const lockLog = path.join(memoryDir, "runner-lock-check.jsonl");
    const binDir = await createSlowCodexRunner(memoryDir, runLog, lockLog);

    const radioFile = path.join(memoryDir, "radio", "messages.jsonl");
    await fsp.writeFile(radioFile, `${JSON.stringify({
      id: "parallel-job-1",
      ts: new Date().toISOString(),
      from: "claude",
      to: "codex",
      type: "request",
      text: "Run once only",
      project: "p1"
    })}\n`, "utf8");

    const env = { AI_MEMORY_DIR: memoryDir, ...prependPath(binDir) };
    const procs = Array.from({ length: 3 }, () =>
      spawnNodeAsync([cliPath, "dispatch", "--run", "--to", "codex", "--project", "p1"], env)
    );
    const results = await Promise.all(procs);
    for (const r of results) {
      assert.equal(r.status, 0, r.stderr || r.stdout);
    }

    const runs = (await fsp.readFile(runLog, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(runs.length, 1, `expected job to run once, ran ${runs.length} times`);

    const lockChecks = (await fsp.readFile(lockLog, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(lockChecks.length, 1);
    assert.equal(lockChecks[0].hubLockExists, false, "hub.lock must NOT be held while external runner executes");
  });
});

test("parallel executeDispatchRetry runs a due retry job exactly once and releases hub.lock during runner execution", async () => {
  await withTempHub(async (memoryDir) => {
    const runLog = path.join(memoryDir, "retry-exec.jsonl");
    const lockLog = path.join(memoryDir, "retry-lock-check.jsonl");
    const binDir = await createSlowCodexRunner(memoryDir, runLog, lockLog);

    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const radioFile = path.join(memoryDir, "radio", "messages.jsonl");
    await fsp.writeFile(radioFile, `${JSON.stringify({
      id: "retry-job-1",
      ts: pastIso,
      from: "claude",
      to: "codex",
      type: "request",
      text: "Retry once only",
      project: "p1",
      deliveryState: "failed"
    })}\n`, "utf8");

    const relayFile = path.join(memoryDir, "state", "relay-status.jsonl");
    await fsp.mkdir(path.dirname(relayFile), { recursive: true });
    await fsp.writeFile(relayFile, `${JSON.stringify({
      id: "relay-1",
      ts: pastIso,
      sourceKind: "radio",
      sourceId: "retry-job-1",
      dispatchId: "radio:retry-job-1",
      tool: "codex",
      project: "p1",
      state: "failed",
      attempt: 1,
      maxRetries: 3,
      nextRetryAt: pastIso,
      ackTimeout: 300000
    })}\n`, "utf8");

    const env = { AI_MEMORY_DIR: memoryDir, ...prependPath(binDir) };
    const procs = Array.from({ length: 3 }, () =>
      spawnNodeAsync([cliPath, "dispatch", "retry", "--run", "--to", "codex", "--project", "p1"], env)
    );
    const results = await Promise.all(procs);
    for (const r of results) {
      assert.equal(r.status, 0, r.stderr || r.stdout);
    }

    const runs = (await fsp.readFile(runLog, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(runs.length, 1, `expected retry job to run once, ran ${runs.length} times`);

    const lockChecks = (await fsp.readFile(lockLog, "utf8")).trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
    assert.equal(lockChecks.length, 1);
    assert.equal(lockChecks[0].hubLockExists, false, "hub.lock must NOT be held while retry runner executes");
  });
});

test("createDaemonCycleRunner prevents overlap and coalesces concurrent triggers into one follow-up cycle", async () => {
  let active = 0;
  let maxConcurrent = 0;
  let runs = 0;
  let releaseFirst;
  const firstStarted = new Promise((resolve) => {
    releaseFirst = resolve;
  });
  let finishFirst;
  const waitFirst = new Promise((resolve) => {
    finishFirst = resolve;
  });

  const runCycle = createDaemonCycleRunner(async () => {
    runs += 1;
    active += 1;
    maxConcurrent = Math.max(maxConcurrent, active);
    if (runs === 1) {
      releaseFirst();
      await waitFirst;
    } else {
      await new Promise((r) => setTimeout(r, 15));
    }
    active -= 1;
  });

  const firstPromise = runCycle();
  await firstStarted;

  // Trigger multiple overlapping calls (simulating setInterval + fs.watch bursts)
  await Promise.all([runCycle(), runCycle(), runCycle(), runCycle()]);
  finishFirst();
  await firstPromise;

  assert.equal(maxConcurrent, 1, "cycles must never overlap");
  assert.equal(runs, 2, "concurrent triggers during an active cycle must coalesce into at most one follow-up cycle");
});

test("createDaemonWatchers keeps firing across repeated writeFileAtomic rewrites and filters by filename", async () => {
  const memoryDir = await fsp.mkdtemp(path.join(os.tmpdir(), "amh-daemon-watch-"));
  const seen = [];
  const watchers = createDaemonWatchers(memoryDir, (fileName, fullPath) => {
    seen.push({ fileName, fullPath });
  });

  try {
    assert.equal(watchers.length, 3);
    const targets = [
      path.join(memoryDir, "radio", "messages.jsonl"),
      path.join(memoryDir, "tasks", "events.jsonl"),
      path.join(memoryDir, "inbox", "events.jsonl")
    ];

    // Write an unrelated file that should be ignored by filename filter
    await fsp.writeFile(path.join(memoryDir, "radio", "unrelated.tmp"), "ignore", "utf8");

    for (let round = 1; round <= 3; round += 1) {
      const before = seen.length;
      for (const file of targets) {
        writeFileAtomic(file, `{"round":${round}}\n`, "utf8");
      }
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        const recent = seen.slice(before).map((e) => e.fullPath);
        if (targets.every((t) => recent.includes(t))) {
          break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
      const recent = seen.slice(before).map((e) => e.fullPath);
      for (const t of targets) {
        assert.ok(recent.includes(t), `round ${round}: expected watcher event for ${t}`);
      }
    }

    assert.equal(seen.some((e) => e.fileName === "unrelated.tmp"), false);
  } finally {
    for (const w of watchers) {
      try { w.close(); } catch {}
    }
    await fsp.rm(memoryDir, { recursive: true, force: true });
  }
});
