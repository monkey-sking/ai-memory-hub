import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { createDashboardRealtimeApi } from "../src/dashboard/realtime.js";

class FakeSocket extends EventEmitter {
  writes = [];
  destroyed = false;
  writable = true;
  setNoDelay() {}
  setKeepAlive() {}
  write(value) { this.writes.push(String(value)); }
  end() {}
  destroy() {
    this.destroyed = true;
    this.writable = false;
  }
}

function createTestApi(onSnapshotRead) {
  const empty = () => ({});
  return createDashboardRealtimeApi({
    dashboardBackups: { getDashboardBackups: empty },
    dashboardAgentSessions: { getDashboardAgentSessions: empty },
    dashboardCollaboration: { getDashboardCollaboration: empty },
    dashboardDispatch: { getDashboardDispatch: empty },
    dashboardMemory: { getDashboardMemory: empty },
    dashboardMetrics: { calculateMetrics: empty },
    dashboardProjects: { getDashboardProjects: empty },
    dashboardRadio: { getDashboardRadio: empty },
    dashboardSettings: { getDashboardSettings: empty },
    dashboardTasks: {
      getDashboardTasks: () => {
        onSnapshotRead?.();
        return { tasks: [], messages: [] };
      }
    },
    dashboardTools: { getDashboardTools: empty },
    dashboardWorktrees: { getDashboardWorktrees: empty },
    dashboardWorkflows: { getDashboardWorkflows: empty },
    getStatusObject: empty
  });
}

test("dashboard websocket handshake does not duplicate the initial full snapshot", () => {
  let snapshotReads = 0;
  const api = createTestApi(() => { snapshotReads += 1; });
  const socket = new FakeSocket();
  const token = "a".repeat(64);
  const realtime = api.createDashboardRealtime("memory", { sessionToken: token });
  realtime.handleUpgrade({
    url: `/ws?token=${token}`,
    headers: {
      host: "127.0.0.1:38787",
      origin: "http://127.0.0.1:38787",
      upgrade: "websocket",
      "sec-websocket-key": "test-key"
    }
  }, socket, "127.0.0.1", 38787);
  assert.equal(socket.destroyed, false);
  assert.equal(socket.writes.length, 2);
  assert.match(socket.writes[0], /101 Switching Protocols/);
  assert.match(socket.writes[1], /"type":"hello"/);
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
    headers: {
      host: "127.0.0.1:38787",
      origin: "http://127.0.0.1:38787",
      upgrade: "websocket",
      "sec-websocket-key": "test-key"
    }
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

test("dashboard websocket allows localhost and IPv6 loopback origins on the exact bound port", () => {
  const api = createTestApi();
  const token = "b".repeat(64);
  const realtime = api.createDashboardRealtime("memory", { sessionToken: token });

  for (const [hostHeader, originHeader] of [
    ["localhost:38787", "http://localhost:38787"],
    ["[::1]:38787", "http://[::1]:38787"],
    ["127.0.0.1:38787", "http://localhost:38787"]
  ]) {
    const socket = new FakeSocket();
    realtime.handleUpgrade({
      url: `/ws?token=${token}`,
      headers: {
        host: hostHeader,
        origin: originHeader,
        upgrade: "websocket",
        "sec-websocket-key": "test-key"
      }
    }, socket, "127.0.0.1", 38787);
    assert.equal(socket.destroyed, false, `expected ${hostHeader} / ${originHeader} to succeed`);
    assert.match(socket.writes[0], /101 Switching Protocols/);
  }
  realtime.close();
});

test("dashboard websocket allows authenticated non-browser loopback clients without Origin header", () => {
  // Non-browser local clients (e.g. Node CLI / test harnesses) may omit Origin.
  // They are allowed only when Host matches the bound loopback host:port AND a valid session token is supplied.
  const api = createTestApi();
  const token = "c".repeat(64);
  const realtime = api.createDashboardRealtime("memory", { sessionToken: token });
  const socket = new FakeSocket();
  realtime.handleUpgrade({
    url: `/ws?token=${token}`,
    headers: {
      host: "127.0.0.1:38787",
      upgrade: "websocket",
      "sec-websocket-key": "test-key"
    }
  }, socket, "127.0.0.1", 38787);
  assert.equal(socket.destroyed, false);
  assert.match(socket.writes[0], /101 Switching Protocols/);
  realtime.close();
});

test("dashboard websocket supports Sec-WebSocket-Protocol token authentication", () => {
  const api = createTestApi();
  const token = "d".repeat(64);
  const realtime = api.createDashboardRealtime("memory", { sessionToken: token });
  const socket = new FakeSocket();
  realtime.handleUpgrade({
    url: "/ws",
    headers: {
      host: "127.0.0.1:38787",
      origin: "http://127.0.0.1:38787",
      "sec-websocket-protocol": `amh-token.${token}`,
      upgrade: "websocket",
      "sec-websocket-key": "test-key"
    }
  }, socket, "127.0.0.1", 38787);
  assert.equal(socket.destroyed, false);
  assert.match(socket.writes[0], /101 Switching Protocols/);
  assert.match(socket.writes[0], new RegExp(`Sec-WebSocket-Protocol: amh-token\\.${token}`));
  realtime.close();
});

test("dashboard websocket rejects cross-origin, null-origin, cross-site, and mismatched-host upgrades with 403", () => {
  let snapshotReads = 0;
  const api = createTestApi(() => { snapshotReads += 1; });
  const token = "e".repeat(64);
  const realtime = api.createDashboardRealtime("memory", { sessionToken: token });

  const rejectedCases = [
    {
      label: "cross-origin Origin header",
      headers: {
        host: "127.0.0.1:38787",
        origin: "https://example.invalid",
        upgrade: "websocket",
        "sec-websocket-key": "test-key"
      }
    },
    {
      label: "wrong port in Origin header",
      headers: {
        host: "127.0.0.1:38787",
        origin: "http://127.0.0.1:38788",
        upgrade: "websocket",
        "sec-websocket-key": "test-key"
      }
    },
    {
      label: "opaque null Origin header",
      headers: {
        host: "127.0.0.1:38787",
        origin: "null",
        upgrade: "websocket",
        "sec-websocket-key": "test-key"
      }
    },
    {
      label: "DNS-rebound Host header",
      headers: {
        host: "rebind.example.invalid:38787",
        origin: "http://127.0.0.1:38787",
        upgrade: "websocket",
        "sec-websocket-key": "test-key"
      }
    },
    {
      label: "missing Host header",
      headers: {
        origin: "http://127.0.0.1:38787",
        upgrade: "websocket",
        "sec-websocket-key": "test-key"
      }
    },
    {
      label: "mismatched Host port",
      headers: {
        host: "127.0.0.1:9999",
        origin: "http://127.0.0.1:38787",
        upgrade: "websocket",
        "sec-websocket-key": "test-key"
      }
    },
    {
      label: "Sec-Fetch-Site: cross-site",
      headers: {
        host: "127.0.0.1:38787",
        origin: "http://127.0.0.1:38787",
        "sec-fetch-site": "cross-site",
        upgrade: "websocket",
        "sec-websocket-key": "test-key"
      }
    }
  ];

  for (const testCase of rejectedCases) {
    const socket = new FakeSocket();
    realtime.handleUpgrade({
      url: `/ws?token=${token}`,
      headers: testCase.headers
    }, socket, "127.0.0.1", 38787);
    assert.equal(socket.destroyed, true, `${testCase.label} should destroy socket`);
    assert.match(socket.writes[0] || "", /^HTTP\/1\.1 403 Forbidden/, `${testCase.label} should return 403`);
  }

  // None of the rejected sockets should have joined clients.
  realtime.broadcastSnapshot("verify-no-clients");
  assert.equal(snapshotReads, 0);
  realtime.close();
});

test("dashboard websocket rejects missing or invalid session tokens with 401", () => {
  let snapshotReads = 0;
  const api = createTestApi(() => { snapshotReads += 1; });
  const token = "f".repeat(64);
  const realtime = api.createDashboardRealtime("memory", { sessionToken: token });

  for (const url of ["/ws", "/ws?token=wrong-token"]) {
    const socket = new FakeSocket();
    realtime.handleUpgrade({
      url,
      headers: {
        host: "127.0.0.1:38787",
        origin: "http://127.0.0.1:38787",
        upgrade: "websocket",
        "sec-websocket-key": "test-key"
      }
    }, socket, "127.0.0.1", 38787);
    assert.equal(socket.destroyed, true);
    assert.match(socket.writes[0] || "", /^HTTP\/1\.1 401 Unauthorized/);
  }

  realtime.broadcastSnapshot("verify-no-clients");
  assert.equal(snapshotReads, 0);
  realtime.close();
});
