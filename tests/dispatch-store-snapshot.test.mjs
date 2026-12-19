import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildDispatchJobs,
  buildRetryDispatchJobs,
  createDispatchStoreSnapshot,
  executeDispatch,
  executeDispatchRetry,
  markTimedOutRelayStatuses,
  rebuildDispatchJobFromRelay
} from "../src/lib/dispatch-orchestration.js";
import { isRadioLinkedToClosedSource } from "../src/lib/entity-repo.js";
import { isRadioTargetingClosedSession, readLatestRelayStatusBySource } from "../src/lib/io.js";

function writeJsonl(file, items) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, items.map((item) => JSON.stringify(item)).join("\n") + (items.length ? "\n" : ""), "utf8");
}

function withTempHub(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amh-dispatch-snapshot-test-"));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

async function countStoreReads(memoryDir, fn) {
  const counts = {
    tasksEvents: 0,
    workflowsEvents: 0,
    sessions: 0,
    radioMessages: 0
  };
  const originalReadFileSync = fs.readFileSync;
  fs.readFileSync = function instrumentedReadFileSync(filePath, ...args) {
    const p = String(filePath || "");
    if (p.startsWith(memoryDir)) {
      if (p.endsWith(path.join("tasks", "events.jsonl"))) {
        counts.tasksEvents += 1;
      } else if (p.endsWith(path.join("workflows", "events.jsonl"))) {
        counts.workflowsEvents += 1;
      } else if (p.endsWith(path.join("context", "sessions.jsonl"))) {
        counts.sessions += 1;
      } else if (p.endsWith(path.join("radio", "messages.jsonl"))) {
        counts.radioMessages += 1;
      }
    }
    return originalReadFileSync.call(this, filePath, ...args);
  };
  try {
    const result = await fn();
    return { result, counts };
  } finally {
    fs.readFileSync = originalReadFileSync;
  }
}

function seedDispatchHub(dir, { messageCount, retryCount = 0, timedOutCount = 0 }) {
  const baseMs = Date.UTC(2026, 2, 1, 0, 0, 0);

  const sessions = [
    { id: "sess-closed", tool: "codex", state: "active", ts: new Date(baseMs).toISOString() },
    { id: "sess-closed", tool: "codex", state: "completed", ts: new Date(baseMs + 1000).toISOString() },
    { id: "sess-reopened", tool: "codex", state: "completed", ts: new Date(baseMs + 2000).toISOString() },
    { id: "sess-reopened", tool: "codex", state: "active", ts: new Date(baseMs + 3000).toISOString() }
  ];
  writeJsonl(path.join(dir, "context", "sessions.jsonl"), sessions);

  const taskEvents = [
    {
      id: "evt-t-closed",
      entity: "task",
      type: "task.upsert",
      action: "upsert",
      ts: new Date(baseMs).toISOString(),
      record: {
        id: "task-closed",
        title: "Closed task",
        project: "demo",
        assignee: "codex",
        status: "done",
        createdAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString()
      }
    },
    {
      id: "evt-t-open",
      entity: "task",
      type: "task.upsert",
      action: "upsert",
      ts: new Date(baseMs + 1000).toISOString(),
      record: {
        id: "task-open",
        title: "Open task",
        project: "demo",
        assignee: "codex",
        status: "open",
        createdAt: new Date(baseMs + 1000).toISOString(),
        updatedAt: new Date(baseMs + 1000).toISOString()
      }
    }
  ];
  writeJsonl(path.join(dir, "tasks", "events.jsonl"), taskEvents);

  const workflowEvents = [
    {
      id: "evt-w-closed",
      entity: "workflow",
      type: "workflow.upsert",
      action: "upsert",
      ts: new Date(baseMs).toISOString(),
      record: {
        id: "wf-closed",
        title: "Closed workflow",
        project: "demo",
        status: "cancelled",
        createdAt: new Date(baseMs).toISOString(),
        updatedAt: new Date(baseMs).toISOString()
      }
    },
    {
      id: "evt-w-open",
      entity: "workflow",
      type: "workflow.upsert",
      action: "upsert",
      ts: new Date(baseMs + 1000).toISOString(),
      record: {
        id: "wf-open",
        title: "Open workflow",
        project: "demo",
        status: "open",
        createdAt: new Date(baseMs + 1000).toISOString(),
        updatedAt: new Date(baseMs + 1000).toISOString()
      }
    }
  ];
  writeJsonl(path.join(dir, "workflows", "events.jsonl"), workflowEvents);

  const messages = [];
  for (let i = 0; i < messageCount; i += 1) {
    const ts = new Date(baseMs + (i + 10) * 1000).toISOString();
    let to = "codex";
    let thread = `thread-${i}`;
    let replyTo = "";
    if (i % 5 === 0) {
      to = "session:codex:sess-closed";
    } else if (i % 5 === 1) {
      thread = "task-closed";
    } else if (i % 5 === 2) {
      replyTo = "wf-closed";
    } else if (i % 5 === 3) {
      to = "session:codex:sess-reopened";
      thread = "task-open";
    } else {
      thread = "wf-open";
    }
    messages.push({
      id: `msg-${i}`,
      ts,
      from: "claude",
      to,
      type: "request",
      text: `Request ${i}`,
      thread,
      replyTo,
      project: "demo"
    });
  }
  writeJsonl(path.join(dir, "radio", "messages.jsonl"), messages);

  const relayStatuses = [];
  const pastRetryAt = new Date(Date.now() - 60_000).toISOString();
  for (let i = 0; i < retryCount; i += 1) {
    const msgId = `msg-${i % messageCount}`;
    relayStatuses.push({
      id: `relay-retry-${i}`,
      ts: new Date(baseMs + i * 1000).toISOString(),
      threadKey: `codex:demo:${msgId}:${i}`,
      sourceKind: "radio",
      sourceId: msgId,
      dispatchId: `radio:${msgId}`,
      state: "failed",
      attempt: 1,
      maxRetries: 3,
      nextRetryAt: pastRetryAt,
      project: "demo",
      tool: "codex",
      thread: msgId
    });
  }

  const staleDispatchedAt = new Date(Date.now() - 600_000).toISOString();
  for (let i = 0; i < timedOutCount; i += 1) {
    const msgId = `msg-${i % messageCount}`;
    relayStatuses.push({
      id: `relay-timeout-${i}`,
      ts: staleDispatchedAt,
      dispatchedAt: staleDispatchedAt,
      ackTimeout: 5000,
      threadKey: `codex:demo:timeout:${i}`,
      sourceKind: "radio",
      sourceId: msgId,
      dispatchId: `radio:${msgId}`,
      state: "dispatched",
      attempt: 1,
      maxRetries: 3,
      project: "demo",
      tool: "codex",
      thread: msgId
    });
  }

  if (relayStatuses.length > 0) {
    writeJsonl(path.join(dir, "state", "relay-status.jsonl"), relayStatuses);
  }
}

test("executeDispatch keeps store reads constant as radio message count grows", async () => {
  await withTempHub(async (smallDir) => {
    seedDispatchHub(smallDir, { messageCount: 10 });
    const small = await countStoreReads(smallDir, () =>
      executeDispatch(smallDir, { run: false, to: "codex", project: "demo", limit: 5 })
    );

    await withTempHub(async (largeDir) => {
      seedDispatchHub(largeDir, { messageCount: 120 });
      const large = await countStoreReads(largeDir, () =>
        executeDispatch(largeDir, { run: false, to: "codex", project: "demo", limit: 5 })
      );

      assert.equal(small.result.length, 5);
      assert.equal(large.result.length, 5);
      assert.ok(large.counts.tasksEvents <= 2, `expected <= 2 tasks/events.jsonl reads, got ${large.counts.tasksEvents}`);
      assert.ok(large.counts.workflowsEvents <= 2, `expected <= 2 workflows/events.jsonl reads, got ${large.counts.workflowsEvents}`);
      assert.ok(large.counts.sessions <= 1, `expected <= 1 context/sessions.jsonl reads, got ${large.counts.sessions}`);
      assert.ok(large.counts.radioMessages <= 1, `expected <= 1 radio/messages.jsonl reads, got ${large.counts.radioMessages}`);
      assert.deepEqual(large.counts, small.counts);
    });
  });
});

test("executeDispatchRetry keeps store reads constant as retry candidate count grows", async () => {
  await withTempHub(async (smallDir) => {
    seedDispatchHub(smallDir, { messageCount: 50, retryCount: 5 });
    const small = await countStoreReads(smallDir, () =>
      executeDispatchRetry(smallDir, { run: false, to: "codex", project: "demo", limit: 10 })
    );

    await withTempHub(async (largeDir) => {
      seedDispatchHub(largeDir, { messageCount: 50, retryCount: 40 });
      const large = await countStoreReads(largeDir, () =>
        executeDispatchRetry(largeDir, { run: false, to: "codex", project: "demo", limit: 10 })
      );

      assert.ok(small.result.length > 0);
      assert.equal(large.result.length, 10);
      assert.ok(large.counts.tasksEvents <= 2, `expected <= 2 tasks/events.jsonl reads, got ${large.counts.tasksEvents}`);
      assert.ok(large.counts.workflowsEvents <= 2, `expected <= 2 workflows/events.jsonl reads, got ${large.counts.workflowsEvents}`);
      assert.ok(large.counts.sessions <= 1, `expected <= 1 context/sessions.jsonl reads, got ${large.counts.sessions}`);
      assert.equal(large.counts.radioMessages, 1, `expected 1 radio/messages.jsonl read, got ${large.counts.radioMessages}`);
    });
  });
});

test("markTimedOutRelayStatuses keeps closed-source store reads bounded as timed-out count grows", async () => {
  await withTempHub(async (dir) => {
    // 25 unique radio messages, all timed out in relay-status.jsonl
    seedDispatchHub(dir, { messageCount: 25, timedOutCount: 25 });
    const { result, counts } = await countStoreReads(dir, () =>
      markTimedOutRelayStatuses(dir, { to: "codex", project: "demo" })
    );

    assert.equal(result.length, 25);
    assert.ok(counts.tasksEvents <= 2, `expected <= 2 tasks/events.jsonl reads, got ${counts.tasksEvents}`);
    assert.ok(counts.workflowsEvents <= 2, `expected <= 2 workflows/events.jsonl reads, got ${counts.workflowsEvents}`);
    assert.ok(counts.sessions <= 1, `expected <= 1 context/sessions.jsonl reads, got ${counts.sessions}`);
  });
});

test("snapshot lookups match non-snapshot helpers and preserve backward compatibility", async () => {
  await withTempHub(async (dir) => {
    seedDispatchHub(dir, { messageCount: 15, retryCount: 15 });
    const snapshot = createDispatchStoreSnapshot(dir);
    const messages = snapshot.getRadioMessages();

    for (const message of messages) {
      assert.equal(
        isRadioTargetingClosedSession(dir, message, snapshot),
        isRadioTargetingClosedSession(dir, message),
        `session check mismatch for ${message.id}`
      );
      assert.equal(
        isRadioLinkedToClosedSource(dir, message, snapshot),
        isRadioLinkedToClosedSource(dir, message),
        `closed-source check mismatch for ${message.id}`
      );
    }

    // Verify last-entry-wins session semantics explicitly
    assert.equal(
      isRadioTargetingClosedSession(dir, { to: "session:codex:sess-closed" }, snapshot),
      true
    );
    assert.equal(
      isRadioTargetingClosedSession(dir, { to: "session:codex:sess-reopened" }, snapshot),
      false
    );

    // Verify rebuildDispatchJobFromRelay equivalence for radio, task, and workflow entries
    const entries = [
      { sourceKind: "radio", sourceId: "msg-0", tool: "codex" }, // closed session
      { sourceKind: "radio", sourceId: "msg-1", tool: "codex" }, // closed task
      { sourceKind: "radio", sourceId: "msg-2", tool: "codex" }, // closed workflow
      { sourceKind: "radio", sourceId: "msg-3", tool: "codex" }, // open reopened session + open task
      { sourceKind: "radio", sourceId: "msg-4", tool: "codex" }, // open workflow
      { sourceKind: "task", sourceId: "task-closed", tool: "codex" },
      { sourceKind: "task", sourceId: "task-open", tool: "codex" },
      { sourceKind: "workflow", sourceId: "wf-closed", tool: "codex" },
      { sourceKind: "workflow", sourceId: "wf-open", tool: "codex" }
    ];
    for (const entry of entries) {
      assert.deepEqual(
        rebuildDispatchJobFromRelay(dir, entry, { snapshot }),
        rebuildDispatchJobFromRelay(dir, entry),
        `rebuildDispatchJobFromRelay mismatch for ${entry.sourceKind}:${entry.sourceId}`
      );
    }

    // Verify buildDispatchJobs ordering (newest ts first), closed-source exclusion, and limit truncation
    const jobsLimit3 = buildDispatchJobs(dir, { to: "codex", project: "demo", limit: 3, force: true });
    assert.equal(jobsLimit3.length, 3);
    // Out of 15 messages (0..14), open indices are 3,4,8,9,13,14 -> descending: msg-14, msg-13, msg-9
    assert.deepEqual(
      jobsLimit3.map((job) => job.refId),
      ["msg-14", "msg-13", "msg-9"]
    );

    // Verify buildRetryDispatchJobs skips closed sources and respects limit
    const relayState = readLatestRelayStatusBySource(dir);
    const retryJobs = buildRetryDispatchJobs(dir, relayState, { to: "codex", project: "demo", limit: 3 });
    assert.equal(retryJobs.length, 3);
    for (const job of retryJobs) {
      assert.ok(
        ["msg-3", "msg-4", "msg-8", "msg-9", "msg-13", "msg-14"].includes(job.refId),
        `unexpected closed source in retry jobs: ${job.refId}`
      );
    }
  });
});

test("snapshot.setTask updates in-memory closed state and snapshots do not leak across passes", async () => {
  await withTempHub(async (dir) => {
    seedDispatchHub(dir, { messageCount: 5 });
    const snapshot = createDispatchStoreSnapshot(dir);

    assert.equal(snapshot.isTaskClosed("task-open"), false);
    snapshot.setTask({ ...snapshot.getTaskById("task-open"), status: "done" });
    assert.equal(snapshot.isTaskClosed("task-open"), true);
    assert.equal(
      isRadioLinkedToClosedSource(dir, { to: "codex", thread: "task-open" }, snapshot),
      true
    );

    // A separate executeDispatch pass sees fresh disk state (task-open is still open on disk)
    const jobsBefore = await executeDispatch(dir, { run: false, to: "codex", project: "demo", limit: 10 });
    assert.ok(jobsBefore.some((job) => job.refId === "msg-3"));

    // Closing sess-reopened on disk between passes is immediately reflected in the next pass
    fs.appendFileSync(
      path.join(dir, "context", "sessions.jsonl"),
      JSON.stringify({ id: "sess-reopened", tool: "codex", state: "completed", ts: new Date().toISOString() }) + "\n",
      "utf8"
    );
    const jobsAfter = await executeDispatch(dir, { run: false, to: "codex", project: "demo", limit: 10 });
    assert.ok(!jobsAfter.some((job) => job.refId === "msg-3"));
  });
});
