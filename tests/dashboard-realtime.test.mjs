import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createDashboardRealtimeApi } from "../src/dashboard/realtime.js";

class FakeSocket extends EventEmitter {
  writes = [];
  setNoDelay() {}
  setKeepAlive() {}
  write(value) { this.writes.push(String(value)); }
  end() {}
}

test("dashboard websocket handshake does not duplicate the initial full snapshot", () => {
  const empty = () => ({ });
  let snapshotReads = 0;
  const api = createDashboardRealtimeApi({
    dashboardBackups: { getDashboardBackups: empty },
    dashboardAgentSessions: { getDashboardAgentSessions: empty },
    dashboardCollaboration: { getDashboardCollaboration: empty },
    dashboardDispatch: { getDashboardDispatch: empty },
    dashboardMemory: { getDashboardMemory: empty },
    dashboardMetrics: { calculateMetrics: empty },
    dashboardProjects: { getDashboardProjects: empty },
    dashboardRadio: { getDashboardRadio: empty },
    dashboardSettings: { getDashboardSettings: empty },
    dashboardTasks: { getDashboardTasks: () => { snapshotReads += 1; return { tasks: [], messages: [] }; } },
    dashboardTools: { getDashboardTools: empty },
    dashboardWorktrees: { getDashboardWorktrees: empty },
    dashboardWorkflows: { getDashboardWorkflows: empty },
    getStatusObject: empty
  });
  const socket = new FakeSocket();
  const realtime = api.createDashboardRealtime("memory");
  realtime.handleUpgrade({
    url: "/ws",
    headers: { upgrade: "websocket", "sec-websocket-key": "test-key" }
  }, socket, "127.0.0.1", 38787);
  assert.equal(socket.writes.length, 1);
  assert.match(socket.writes[0], /101 Switching Protocols/);
  assert.doesNotMatch(socket.writes.join(""), /snapshot/);
  assert.equal(snapshotReads, 0);
  realtime.close();
});

test("broadcastSnapshot coalesces overlapping async refreshes into one in-flight plus one follow-up", async () => {
  const empty = () => ({});
  let asyncCalls = 0;
  let releaseFirst;
  const firstPending = new Promise((resolve) => {
    releaseFirst = resolve;
  });

  const api = createDashboardRealtimeApi({
    dashboardBackups: { getDashboardBackups: empty },
    dashboardAgentSessions: { getDashboardAgentSessions: empty },
    dashboardCollaboration: { getDashboardCollaboration: empty },
    dashboardDispatch: { getDashboardDispatch: empty },
    dashboardMemory: { getDashboardMemory: empty },
    dashboardMetrics: { calculateMetrics: empty },
    dashboardProjects: { getDashboardProjects: empty },
    dashboardRadio: { getDashboardRadio: empty },
    dashboardSettings: { getDashboardSettings: empty },
    dashboardTasks: { getDashboardTasks: () => ({ tasks: [], messages: [] }) },
    dashboardTools: { getDashboardTools: empty },
    dashboardWorktrees: {
      getDashboardWorktrees: () => ({ worktrees: [] }),
      getDashboardWorktreesAsync: async () => {
        asyncCalls += 1;
        if (asyncCalls === 1) {
          await firstPending;
        }
        return { worktrees: [{ id: `wt-${asyncCalls}` }] };
      }
    },
    dashboardWorkflows: { getDashboardWorkflows: empty },
    getStatusObject: empty
  });

  const socket = new FakeSocket();
  socket.writable = true;
  const realtime = api.createDashboardRealtime("memory");
  realtime.handleUpgrade({
    url: "/ws",
    headers: { upgrade: "websocket", "sec-websocket-key": "test-key" }
  }, socket, "127.0.0.1", 38787);

  const p1 = realtime.broadcastSnapshot("change-1");
  const p2 = realtime.broadcastSnapshot("change-2");
  const p3 = realtime.broadcastSnapshot("change-3");
  const p4 = realtime.broadcastSnapshot("change-4");

  assert.equal(asyncCalls, 1);
  releaseFirst();
  await Promise.all([p1, p2, p3, p4]);

  assert.equal(asyncCalls, 2);
  const combinedWrites = socket.writes.join("");
  assert.match(combinedWrites, /"reason":"change-1"/);
  assert.match(combinedWrites, /"reason":"change-4"/);
  assert.doesNotMatch(combinedWrites, /"reason":"change-2"/);
  assert.doesNotMatch(combinedWrites, /"reason":"change-3"/);
  realtime.close();
});
