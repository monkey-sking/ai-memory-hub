import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import {
  appendWorkflowNodeEvent,
  readProjects,
  readTasks,
  readWorkflows,
  writeProjects,
  writeTasks,
  writeWorkflows
} from "../src/lib/entity-repo.js";
import {
  appendEntityRecord,
  createEntityEvent,
  deleteEntityRecord,
  getEntityEventsFile,
  getEntityProjectionFile,
  getEntityProjectionMetaFile,
  materializeEntityProjection,
  readEntityEvents,
  readEntityProjectionMeta,
  replayEntityEvents
} from "../src/lib/entity-store.js";
import {
  getProjectEventStoreDefinition,
  getTaskEventStoreDefinition,
  getWorkflowEventStoreDefinition
} from "../src/lib/entity-models.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "src", "index.js");

function withTempHub(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amh-proj-ckpt-"));
  try {
    return fn(dir);
  } finally {
    try {
      // Restore permissions in case a read-only test tightened them.
      const tasksDir = path.join(dir, "tasks");
      if (fs.existsSync(tasksDir)) {
        fs.chmodSync(tasksDir, 0o700);
      }
    } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function spyEventsAccess(eventsFile, fn) {
  const target = path.resolve(eventsFile);
  const origReadFileSync = fs.readFileSync;
  const origOpenSync = fs.openSync;
  let readFileCount = 0;
  let openCount = 0;

  fs.readFileSync = function wrappedReadFileSync(file, ...args) {
    if (typeof file === "string" && path.resolve(file) === target) {
      readFileCount += 1;
    }
    return origReadFileSync.call(this, file, ...args);
  };
  fs.openSync = function wrappedOpenSync(file, ...args) {
    if (typeof file === "string" && path.resolve(file) === target) {
      openCount += 1;
    }
    return origOpenSync.call(this, file, ...args);
  };

  try {
    const result = fn();
    return { result, readFileCount, openCount };
  } finally {
    fs.readFileSync = origReadFileSync;
    fs.openSync = origOpenSync;
  }
}

function makeTask(id, title, overrides = {}) {
  return {
    id,
    title,
    status: "open",
    priority: "P1",
    project: "ai-memory-hub",
    createdBy: "test",
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    ...overrides
  };
}

function makeWorkflow(id, title, overrides = {}) {
  return {
    id,
    title,
    status: "open",
    priority: "P1",
    project: "ai-memory-hub",
    createdBy: "test",
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    ...overrides
  };
}

function makeProject(id, name, overrides = {}) {
  return {
    id,
    name,
    displayName: name,
    status: "active",
    type: "tool",
    createdAt: "2026-09-01T00:00:00.000Z",
    updatedAt: "2026-09-01T00:00:00.000Z",
    ...overrides
  };
}

test("synced readTasks, readWorkflows, and readProjects hit fast path with zero events.jsonl reads", () => {
  withTempHub((memoryDir) => {
    const taskDef = getTaskEventStoreDefinition();
    const workflowDef = getWorkflowEventStoreDefinition();
    const projectDef = getProjectEventStoreDefinition();

    writeTasks(memoryDir, [makeTask("t1", "Task One"), makeTask("t2", "Task Two")]);
    writeWorkflows(memoryDir, [makeWorkflow("w1", "Workflow One")]);
    writeProjects(memoryDir, [makeProject("p1", "Project One")]);

    assert.ok(readEntityProjectionMeta(memoryDir, taskDef), "task checkpoint exists");
    assert.ok(readEntityProjectionMeta(memoryDir, workflowDef), "workflow checkpoint exists");
    assert.ok(readEntityProjectionMeta(memoryDir, projectDef), "project checkpoint exists");

    const taskSpy = spyEventsAccess(getEntityEventsFile(memoryDir, taskDef), () => readTasks(memoryDir));
    assert.equal(taskSpy.readFileCount, 0, "readTasks should not readFileSync events.jsonl");
    assert.equal(taskSpy.openCount, 0, "readTasks should not openSync events.jsonl");
    assert.deepEqual(
      taskSpy.result,
      replayEntityEvents(readEntityEvents(memoryDir, taskDef), taskDef)
    );

    const wfSpy = spyEventsAccess(getEntityEventsFile(memoryDir, workflowDef), () => readWorkflows(memoryDir));
    assert.equal(wfSpy.readFileCount, 0, "readWorkflows should not readFileSync events.jsonl");
    assert.equal(wfSpy.openCount, 0, "readWorkflows should not openSync events.jsonl");
    assert.deepEqual(
      wfSpy.result,
      replayEntityEvents(readEntityEvents(memoryDir, workflowDef), workflowDef)
    );

    const projSpy = spyEventsAccess(getEntityEventsFile(memoryDir, projectDef), () => readProjects(memoryDir));
    assert.equal(projSpy.readFileCount, 0, "readProjects should not readFileSync events.jsonl");
    assert.equal(projSpy.openCount, 0, "readProjects should not openSync events.jsonl");
    assert.deepEqual(
      projSpy.result,
      replayEntityEvents(readEntityEvents(memoryDir, projectDef), projectDef)
    );
  });
});

test("external append to events.jsonl uses incremental tail replay without full read and preserves order", () => {
  withTempHub((memoryDir) => {
    const def = getTaskEventStoreDefinition();
    const eventsFile = getEntityEventsFile(memoryDir, def);

    appendEntityRecord(memoryDir, def, makeTask("a", "Task A", { updatedAt: "2026-09-01T01:00:00.000Z" }));
    appendEntityRecord(memoryDir, def, makeTask("b", "Task B", { updatedAt: "2026-09-01T01:01:00.000Z" }));
    appendEntityRecord(memoryDir, def, makeTask("c", "Task C", { updatedAt: "2026-09-01T01:02:00.000Z" }));

    const metaBefore = readEntityProjectionMeta(memoryDir, def);
    assert.ok(metaBefore);

    // Externally append: update 'a' (must stay at index 0), delete 'b', add 'd', recreate 'b' (moves to end).
    const tailLines = [
      createEntityEvent(def, "upsert", makeTask("a", "Task A Updated", { status: "done", updatedAt: "2026-09-01T02:00:00.000Z" })),
      createEntityEvent(def, "delete", { id: "b" }),
      createEntityEvent(def, "upsert", makeTask("d", "Task D", { updatedAt: "2026-09-01T02:01:00.000Z" })),
      createEntityEvent(def, "upsert", makeTask("b", "Task B Recreated", { updatedAt: "2026-09-01T02:02:00.000Z" }))
    ].map((ev) => JSON.stringify(ev)).join("\n") + "\n";

    fs.appendFileSync(eventsFile, tailLines, "utf8");

    const tailSpy = spyEventsAccess(eventsFile, () => readTasks(memoryDir));
    assert.equal(tailSpy.readFileCount, 0, "incremental tail replay must not full-read events.jsonl");
    assert.equal(tailSpy.openCount, 1, "incremental tail replay should open events.jsonl once for tail bytes");

    const expected = replayEntityEvents(readEntityEvents(memoryDir, def), def);
    assert.deepEqual(tailSpy.result, expected);
    assert.deepEqual(tailSpy.result.map((t) => t.id), ["a", "c", "d", "b"]);
    assert.equal(tailSpy.result[0].title, "Task A Updated");
    assert.equal(tailSpy.result[0].status, "done");

    const metaAfter = readEntityProjectionMeta(memoryDir, def);
    assert.ok(metaAfter.events.size > metaBefore.events.size);

    // Next read must hit the fast path with zero events.jsonl access.
    const fastSpy = spyEventsAccess(eventsFile, () => readTasks(memoryDir));
    assert.equal(fastSpy.readFileCount, 0);
    assert.equal(fastSpy.openCount, 0);
    assert.deepEqual(fastSpy.result, expected);
  });
});

test("materializeEntityProjection refreshes checkpoint even when projection bytes already match", () => {
  withTempHub((memoryDir) => {
    const def = getTaskEventStoreDefinition();
    const eventsFile = getEntityEventsFile(memoryDir, def);

    appendEntityRecord(memoryDir, def, makeTask("t1", "Task One"));
    const meta1 = readEntityProjectionMeta(memoryDir, def);

    // Append a non-entity marker so projection bytes stay identical, then re-materialize.
    fs.appendFileSync(eventsFile, `${JSON.stringify({ entity: "compaction", type: "compaction.end", entityId: "s1" })}\n`, "utf8");
    materializeEntityProjection(memoryDir, def);

    const meta2 = readEntityProjectionMeta(memoryDir, def);
    assert.ok(meta2.events.size > meta1.events.size, "checkpoint must advance to new events.jsonl size");

    const fastSpy = spyEventsAccess(eventsFile, () => readTasks(memoryDir));
    assert.equal(fastSpy.readFileCount, 0);
    assert.equal(fastSpy.openCount, 0);
  });
});

test("manual edit or deletion of tasks.jsonl triggers full replay and heals projection", () => {
  withTempHub((memoryDir) => {
    const def = getTaskEventStoreDefinition();
    const eventsFile = getEntityEventsFile(memoryDir, def);
    const projectionFile = getEntityProjectionFile(memoryDir, def);

    appendEntityRecord(memoryDir, def, makeTask("t1", "Original Title"));
    const expected = replayEntityEvents(readEntityEvents(memoryDir, def), def);

    // 1. Manually corrupt/edit tasks.jsonl
    fs.writeFileSync(projectionFile, `${JSON.stringify(makeTask("t1", "Tampered Title"))}\n`, "utf8");
    const editSpy = spyEventsAccess(eventsFile, () => readTasks(memoryDir));
    assert.equal(editSpy.readFileCount, 1, "tampered projection must trigger full replay");
    assert.deepEqual(editSpy.result, expected);

    // Projection and checkpoint are healed -> next read hits fast path
    const healedSpy = spyEventsAccess(eventsFile, () => readTasks(memoryDir));
    assert.equal(healedSpy.readFileCount, 0);
    assert.equal(healedSpy.openCount, 0);
    assert.deepEqual(healedSpy.result, expected);

    // 2. Delete tasks.jsonl completely
    fs.unlinkSync(projectionFile);
    const delSpy = spyEventsAccess(eventsFile, () => readTasks(memoryDir));
    assert.equal(delSpy.readFileCount, 1, "deleted projection must trigger full replay");
    assert.deepEqual(delSpy.result, expected);
    assert.ok(fs.existsSync(projectionFile), "deleted projection should be healed");

    const afterDelFastSpy = spyEventsAccess(eventsFile, () => readTasks(memoryDir));
    assert.equal(afterDelFastSpy.readFileCount, 0);
    assert.equal(afterDelFastSpy.openCount, 0);
  });
});

test("truncating or replacing events.jsonl triggers full replay and restores exact state", () => {
  withTempHub((memoryDir) => {
    const def = getTaskEventStoreDefinition();
    const eventsFile = getEntityEventsFile(memoryDir, def);

    appendEntityRecord(memoryDir, def, makeTask("t1", "Task One", { updatedAt: "2026-09-01T01:00:00.000Z" }));
    appendEntityRecord(memoryDir, def, makeTask("t2", "Task Two", { updatedAt: "2026-09-01T02:00:00.000Z" }));

    // Truncate events.jsonl back to just the first line
    const firstLine = `${fs.readFileSync(eventsFile, "utf8").split("\n")[0]}\n`;
    fs.writeFileSync(eventsFile, firstLine, "utf8");

    const truncSpy = spyEventsAccess(eventsFile, () => readTasks(memoryDir));
    assert.equal(truncSpy.readFileCount, 1, "truncated events.jsonl must trigger full replay");
    assert.deepEqual(truncSpy.result.map((t) => t.id), ["t1"]);

    // Replace events.jsonl via rename (new inode) with a larger file
    const tmpFile = `${eventsFile}.new`;
    const newEvents = [
      createEntityEvent(def, "upsert", makeTask("t1", "Task One", { updatedAt: "2026-09-01T01:00:00.000Z" })),
      createEntityEvent(def, "upsert", makeTask("t3", "Task Three Longer Title", { updatedAt: "2026-09-01T03:00:00.000Z" }))
    ].map((e) => JSON.stringify(e)).join("\n") + "\n";
    fs.writeFileSync(tmpFile, newEvents, "utf8");
    fs.renameSync(tmpFile, eventsFile);

    const replaceSpy = spyEventsAccess(eventsFile, () => readTasks(memoryDir));
    assert.equal(replaceSpy.readFileCount, 1, "inode change must trigger full replay");
    assert.deepEqual(replaceSpy.result.map((t) => t.id), ["t1", "t3"]);
  });
});

test("amh compact --apply refreshes checkpoint after trailing markers so next read hits fast path", () => {
  withTempHub((memoryDir) => {
    const def = getTaskEventStoreDefinition();
    const eventsFile = getEntityEventsFile(memoryDir, def);

    // Create multiple superseded events so compact has work to fold.
    for (let i = 1; i <= 5; i += 1) {
      appendEntityRecord(memoryDir, def, makeTask("t1", `Task v${i}`, {
        updatedAt: `2026-09-01T0${i}:00:00.000Z`
      }));
    }
    appendEntityRecord(memoryDir, def, makeTask("t2", "Task Two", {
      updatedAt: "2026-09-01T06:00:00.000Z"
    }));

    const res = spawnSync(process.execPath, [cliPath, "compact", "--entity", "task", "--apply", "--no-backup"], {
      cwd: repoRoot,
      env: { ...process.env, AI_MEMORY_DIR: memoryDir },
      encoding: "utf8",
      windowsHide: true
    });
    assert.equal(res.status, 0, `compact failed: ${res.stderr}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.entities[0].applied, true);

    // Checkpoint must match post-marker events.jsonl size.
    const meta = readEntityProjectionMeta(memoryDir, def);
    const stat = fs.statSync(eventsFile);
    assert.equal(meta.events.size, stat.size);
    assert.equal(meta.events.ino, stat.ino);

    // Next readTasks must hit fast path with zero reads of events.jsonl.
    const fastSpy = spyEventsAccess(eventsFile, () => readTasks(memoryDir));
    assert.equal(fastSpy.readFileCount, 0, "post-compact readTasks should not read events.jsonl");
    assert.equal(fastSpy.openCount, 0, "post-compact readTasks should not open events.jsonl");
    assert.deepEqual(
      fastSpy.result,
      replayEntityEvents(readEntityEvents(memoryDir, def), def)
    );
    assert.deepEqual(fastSpy.result.map((t) => t.id), ["t1", "t2"]);
    assert.equal(fastSpy.result[0].title, "Task v5");
  });
});

test("readWorkflows preserves derived status calculation on fast path", () => {
  withTempHub((memoryDir) => {
    const def = getWorkflowEventStoreDefinition();
    const eventsFile = getEntityEventsFile(memoryDir, def);

    writeWorkflows(memoryDir, [makeWorkflow("wf1", "Derived WF", { usesDerivedStatus: true, status: "open" })]);
    appendWorkflowNodeEvent(memoryDir, {
      workflowId: "wf1",
      nodeId: "node-1",
      slug: "step-1",
      role: "executor",
      status: "running",
      ts: "2026-09-01T01:00:00.000Z"
    });

    const wfSpy = spyEventsAccess(eventsFile, () => readWorkflows(memoryDir));
    assert.equal(wfSpy.readFileCount, 0);
    assert.equal(wfSpy.openCount, 0);
    assert.equal(wfSpy.result.length, 1);
    assert.equal(wfSpy.result[0].status, "in_progress");
    assert.equal(wfSpy.result[0].derivedStatus, "in_progress");
  });
});

test("readTasks succeeds via fallback replay on read-only entity directory and with AMH_SQLITE_DUALWRITE=0", () => {
  withTempHub((memoryDir) => {
    const prevEnv = process.env.AMH_SQLITE_DUALWRITE;
    process.env.AMH_SQLITE_DUALWRITE = "0";
    try {
      const def = getTaskEventStoreDefinition();
      appendEntityRecord(memoryDir, def, makeTask("t1", "Task One"));
      deleteEntityRecord(memoryDir, def, "non-existent");

      // Remove checkpoint and make tasks dir read-only (skip chmod assertion if running as root).
      const metaFile = getEntityProjectionMetaFile(memoryDir, def);
      fs.unlinkSync(metaFile);
      const tasksDir = path.join(memoryDir, "tasks");
      fs.chmodSync(tasksDir, 0o555);
      try {
        const tasks = readTasks(memoryDir);
        assert.equal(tasks.length, 1);
        assert.equal(tasks[0].id, "t1");
      } finally {
        fs.chmodSync(tasksDir, 0o700);
      }
    } finally {
      if (prevEnv === undefined) {
        delete process.env.AMH_SQLITE_DUALWRITE;
      } else {
        process.env.AMH_SQLITE_DUALWRITE = prevEnv;
      }
    }
  });
});
