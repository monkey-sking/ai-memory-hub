import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket from "ws";
import CDPBridge from "../src/cdp-bridge.js";

const CLI_ENTRYPOINT = fileURLToPath(new URL("../src/index.js", import.meta.url));

function createTempMemoryDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amh-cdp-bridge-test-"));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

async function startBridge(t, options = {}) {
  const memoryDir = options.memoryDir || createTempMemoryDir(t);
  const bridge = new CDPBridge(0, memoryDir, options);
  bridge.start();
  await new Promise((resolve) => bridge.wss.once("listening", resolve));
  t.after(async () => {
    await new Promise((resolve) => {
      bridge.wss.once("close", resolve);
      bridge.stop();
    });
  });
  const address = bridge.wss.address();
  return { bridge, memoryDir, address };
}

function connectExpectFailure(url, wsOptions = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, wsOptions);
    let settled = false;
    ws.once("open", () => {
      if (!settled) {
        settled = true;
        ws.close();
        reject(new Error("Expected WebSocket connection to be rejected, but it opened"));
      }
    });
    ws.once("unexpected-response", (_req, res) => {
      if (!settled) {
        settled = true;
        res.resume();
        resolve({ statusCode: res.statusCode, statusMessage: res.statusMessage });
      }
    });
    ws.once("error", (err) => {
      if (!settled) {
        settled = true;
        resolve({ error: err });
      }
    });
  });
}

function connectExpectOpen(t, url, wsOptions = {}) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, wsOptions);
    ws.once("open", () => {
      t.after(() => {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close();
        }
      });
      resolve(ws);
    });
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      reject(new Error(`Unexpected HTTP response ${res.statusCode} ${res.statusMessage}`));
    });
    ws.once("error", reject);
  });
}

function sendRpc(ws, payload) {
  return new Promise((resolve, reject) => {
    ws.once("message", (data) => {
      try {
        resolve(JSON.parse(data.toString()));
      } catch (err) {
        reject(err);
      }
    });
    ws.send(JSON.stringify(payload));
  });
}

test("CDP bridge creates a normalized file-change event for task updates", () => {
  const bridge = new CDPBridge(0, "C:/amh-test-memory");

  assert.deepEqual(
    bridge.createFileChangeEvent("tasks/events.jsonl", "change", "2026-07-31T10:00:00.000Z"),
    {
      type: "amh.file-change",
      kind: "task",
      source: "tasks/events.jsonl",
      eventType: "change",
      sequence: 1,
      ts: "2026-07-31T10:00:00.000Z"
    }
  );
});

test("CDP bridge classifies radio and task files for subscribers", () => {
  const bridge = new CDPBridge(0, "C:/amh-test-memory");

  assert.equal(bridge.getWatchedFileKind("radio/messages.jsonl"), "radio");
  assert.equal(bridge.getWatchedFileKind("tasks/events.jsonl"), "task");
  assert.equal(bridge.getWatchedFileKind("inbox/events.jsonl"), "memory");
  assert.equal(bridge.getWatchedFileKind("other.jsonl"), null);
});

test("CDP bridge binds to 127.0.0.1 by default and generates a session token", async (t) => {
  const { bridge, address } = await startBridge(t);

  assert.equal(address.address, "127.0.0.1");
  assert.equal(typeof bridge.authToken, "string");
  assert.ok(bridge.authToken.length >= 32);
});

test("CDP bridge rejects missing or invalid authentication tokens with 401", async (t) => {
  const { address } = await startBridge(t, { token: "super-secret-cdp-token" });
  const baseUrl = `ws://127.0.0.1:${address.port}`;

  const missingToken = await connectExpectFailure(baseUrl);
  assert.equal(missingToken.statusCode, 401);

  const wrongBearer = await connectExpectFailure(baseUrl, {
    headers: { Authorization: "Bearer wrong-token" }
  });
  assert.equal(wrongBearer.statusCode, 401);

  const wrongQuery = await connectExpectFailure(`${baseUrl}/?token=wrong-token`);
  assert.equal(wrongQuery.statusCode, 401);
});

test("CDP bridge rejects untrusted Origin and Host headers with 403 even with a valid token", async (t) => {
  const token = "super-secret-cdp-token";
  const { address } = await startBridge(t, { token });
  const baseUrl = `ws://127.0.0.1:${address.port}`;

  const externalOrigin = await connectExpectFailure(baseUrl, {
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: "https://evil.example"
    }
  });
  assert.equal(externalOrigin.statusCode, 403);

  const nullOrigin = await connectExpectFailure(baseUrl, {
    headers: {
      Authorization: `Bearer ${token}`,
      Origin: "null"
    }
  });
  assert.equal(nullOrigin.statusCode, 403);

  const badHost = await connectExpectFailure(baseUrl, {
    headers: {
      Host: "evil.example:9222",
      Authorization: `Bearer ${token}`
    }
  });
  assert.equal(badHost.statusCode, 403);
});

test("CDP bridge allows authenticated local clients with omitted or loopback Origin", async (t) => {
  const token = "super-secret-cdp-token";
  const { address, memoryDir } = await startBridge(t, { token });
  const baseUrl = `ws://127.0.0.1:${address.port}`;

  // Non-browser local CLI client (omitted Origin + Bearer token)
  const cliWs = await connectExpectOpen(t, baseUrl, {
    headers: { Authorization: `Bearer ${token}` }
  });
  const cliResp = await sendRpc(cliWs, {
    jsonrpc: "2.0",
    id: 1,
    method: "AMH.register",
    params: { tool: "codex", version: "1.0.0" }
  });
  assert.equal(cliResp.result.registered, true);
  assert.equal(cliResp.result.tool, "codex");
  assert.equal(cliResp.result.memoryDir, memoryDir);

  // Local browser client (loopback Origin + query token)
  const browserWs = await connectExpectOpen(t, `${baseUrl}/?token=${encodeURIComponent(token)}`, {
    headers: { Origin: "http://127.0.0.1:3000" }
  });
  const browserResp = await sendRpc(browserWs, {
    jsonrpc: "2.0",
    id: 2,
    method: "AMH.register",
    params: { tool: "dashboard" }
  });
  assert.equal(browserResp.result.registered, true);
  assert.equal(browserResp.result.tool, "dashboard");
});

test("CDP bridge passes argument arrays directly to execFileSync with shell: false", async (t) => {
  const calls = [];
  const fakeExecFileSync = (file, args, options) => {
    calls.push({ file, args, options });
    return JSON.stringify({ ok: true });
  };

  const token = "exec-test-token";
  const { address, memoryDir } = await startBridge(t, {
    token,
    execFileSync: fakeExecFileSync
  });

  const ws = await connectExpectOpen(t, `ws://127.0.0.1:${address.port}`, {
    headers: { Authorization: `Bearer ${token}` }
  });

  await sendRpc(ws, {
    jsonrpc: "2.0",
    id: 1,
    method: "AMH.register",
    params: { tool: "claude" }
  });

  const shellPayload = "fix $(touch /tmp/pwned) && `id`; echo hacked";
  const createResp = await sendRpc(ws, {
    jsonrpc: "2.0",
    id: 2,
    method: "AMH.task.create",
    params: {
      title: shellPayload,
      project: "amh;rm -rf /",
      priority: "high"
    }
  });
  assert.deepEqual(createResp.result, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, process.execPath);
  assert.deepEqual(calls[0].args, [
    CLI_ENTRYPOINT,
    "task",
    "add",
    shellPayload,
    "--from",
    "claude",
    "--priority",
    "high",
    "--project",
    "amh;rm -rf /"
  ]);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.env.AI_MEMORY_DIR, memoryDir);

  const radioResp = await sendRpc(ws, {
    jsonrpc: "2.0",
    id: 3,
    method: "AMH.radio.send",
    params: {
      to: "codex",
      text: "hello $(whoami) | cat /etc/passwd",
      type: "handoff"
    }
  });
  assert.deepEqual(radioResp.result, { ok: true });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[1].args, [
    CLI_ENTRYPOINT,
    "radio",
    "send",
    "--from",
    "claude",
    "--to",
    "codex",
    "--text",
    "hello $(whoami) | cat /etc/passwd",
    "--type",
    "handoff"
  ]);
  assert.equal(calls[1].options.shell, false);
});

test("CDP bridge real execAMH invocation does not evaluate shell metacharacters", (t) => {
  const memoryDir = createTempMemoryDir(t);
  const markerFile = path.join(memoryDir, "cmdi-marker");
  const bridge = new CDPBridge(0, memoryDir, { token: "real-exec-token" });

  // Run an actual CLI command through execAMH with a shell command substitution payload.
  bridge.execAMH("search", `$(node -e "require('fs').writeFileSync('${markerFile}', 'pwned')")`);

  assert.equal(fs.existsSync(markerFile), false);
});

test("CDP bridge rejects option-injection and invalid RPC parameters before spawning CLI", async (t) => {
  const calls = [];
  const fakeExecFileSync = (file, args, options) => {
    calls.push({ file, args, options });
    return JSON.stringify({ ok: true });
  };

  const token = "validation-test-token";
  const { address } = await startBridge(t, {
    token,
    execFileSync: fakeExecFileSync
  });

  const ws = await connectExpectOpen(t, `ws://127.0.0.1:${address.port}`, {
    headers: { Authorization: `Bearer ${token}` }
  });

  const invalidCases = [
    {
      id: 1,
      method: "AMH.task.create",
      params: { title: "--project=injected" }
    },
    {
      id: 2,
      method: "AMH.memory.read",
      params: { query: "-flag" }
    },
    {
      id: 3,
      method: "AMH.memory.read",
      params: { limit: -5 }
    },
    {
      id: 4,
      method: "AMH.radio.list",
      params: { limit: 999999 }
    },
    {
      id: 5,
      method: "AMH.task.update",
      params: { taskId: "task-1", note: "--by" }
    },
    {
      id: 6,
      method: "AMH.task.update",
      params: { taskId: "task-1" }
    },
    {
      id: 7,
      method: "AMH.dispatch",
      params: { to: "--all" }
    },
    {
      id: 8,
      method: "AMH.register",
      params: { tool: "--from" }
    }
  ];

  for (const testCase of invalidCases) {
    const resp = await sendRpc(ws, { jsonrpc: "2.0", ...testCase });
    assert.equal(resp.error?.code, -32602, `Expected -32602 for ${testCase.method}`);
  }

  assert.equal(calls.length, 0);
});

test("CDP bridge handleMemoryWrite writes to this.memoryDir and runs sync via execFileSync", async (t) => {
  const calls = [];
  const fakeExecFileSync = (file, args, options) => {
    calls.push({ file, args, options });
    return JSON.stringify({ synced: true });
  };

  const token = "memory-write-token";
  const { address, memoryDir } = await startBridge(t, {
    token,
    execFileSync: fakeExecFileSync
  });

  const ws = await connectExpectOpen(t, `ws://127.0.0.1:${address.port}`, {
    headers: { Authorization: `Bearer ${token}` }
  });

  await sendRpc(ws, {
    jsonrpc: "2.0",
    id: 1,
    method: "AMH.register",
    params: { tool: "gemini" }
  });

  const resp = await sendRpc(ws, {
    jsonrpc: "2.0",
    id: 2,
    method: "AMH.memory.write",
    params: { text: "Remember to validate inputs", kind: "note", metadata: { tag: "security" } }
  });

  assert.deepEqual(resp.result, { written: true });
  const inboxPath = path.join(memoryDir, "inbox", "events.jsonl");
  const lines = fs.readFileSync(inboxPath, "utf8").trim().split("\n");
  assert.equal(lines.length, 1);
  const written = JSON.parse(lines[0]);
  assert.equal(written.source, "gemini");
  assert.equal(written.text, "Remember to validate inputs");
  assert.deepEqual(written.metadata, { kind: "note", tag: "security" });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, [CLI_ENTRYPOINT, "sync"]);
});
