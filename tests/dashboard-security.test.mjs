import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  extractWebSocketToken,
  generateDashboardSessionToken,
  injectSessionTokenIntoHtml,
  isAllowedHost,
  isAllowedOrigin,
  isCrossSiteFetch,
  isJsonContentType,
  isValidSessionToken
} from "../src/lib/dashboard-security.js";
import { readRequestJson } from "../src/lib/util.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "src", "index.js");

function runCli(memoryDir, args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    env: {
      ...process.env,
      AI_MEMORY_DIR: memoryDir
    },
    encoding: "utf8",
    windowsHide: true
  });
}

async function withHub(fn) {
  const memoryDir = await fs.mkdtemp(path.join(repoRoot, ".tmp-amh-security-test-"));
  try {
    const init = runCli(memoryDir, ["init"]);
    assert.equal(init.status, 0, init.stderr || init.stdout);
    await fn(memoryDir);
  } finally {
    await fs.rm(memoryDir, { recursive: true, force: true });
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForServerAndToken(port, child) {
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (child.exitCode !== null) {
      throw new Error(`dashboard exited early with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${port}/`);
      if (res.ok) {
        const html = await res.text();
        const match = html.match(/<meta\s+name="amh-session-token"\s+content="([^"]+)"\s*\/?>/i);
        assert.ok(match, "dashboard HTML should contain amh-session-token meta tag");
        return match[1];
      }
    } catch {
      // retry until listening
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("dashboard server did not start");
}

async function stopServer(child) {
  if (child.exitCode !== null) return;
  child.kill();
  await Promise.race([
    once(child, "exit"),
    new Promise((resolve) => setTimeout(resolve, 3000))
  ]);
}

function rawHttpRequest({ port, method = "GET", reqPath = "/", headers = {}, body = "" }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port,
      method,
      path: reqPath,
      headers
    }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function rawWebSocketUpgrade({ port, reqPath = "/ws", hostHeader, originHeader, extraHeaders = [] }) {
  const socket = net.connect({ host: "127.0.0.1", port });
  await once(socket, "connect");
  const key = crypto.randomBytes(16).toString("base64");
  const lines = [
    `GET ${reqPath} HTTP/1.1`,
    ...(hostHeader !== undefined ? [`Host: ${hostHeader}`] : []),
    "Upgrade: websocket",
    "Connection: Upgrade",
    ...(originHeader !== undefined ? [`Origin: ${originHeader}`] : []),
    ...extraHeaders,
    `Sec-WebSocket-Key: ${key}`,
    "Sec-WebSocket-Version: 13",
    "",
    ""
  ];
  socket.write(lines.join("\r\n"));

  const response = await new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => reject(new Error("timed out reading ws upgrade response")), 3000);
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.includes("\r\n\r\n")) {
        clearTimeout(timer);
        resolve(buffer.split("\r\n\r\n", 1)[0]);
      }
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(buffer);
    });
  });

  socket.destroy();
  return response;
}

test("dashboard-security helpers validate Host, Origin, Sec-Fetch-Site, Content-Type, and session tokens", () => {
  const token = generateDashboardSessionToken();
  assert.match(token, /^[0-9a-f]{64}$/);
  assert.equal(isValidSessionToken(token, token), true);
  assert.equal(isValidSessionToken(token.slice(0, -1) + "0", token), false);
  assert.equal(isValidSessionToken("", token), false);
  assert.equal(isValidSessionToken(null, token), false);

  assert.equal(isAllowedHost("127.0.0.1:38787", "127.0.0.1", 38787), true);
  assert.equal(isAllowedHost("localhost:38787", "127.0.0.1", 38787), true);
  assert.equal(isAllowedHost("[::1]:38787", "127.0.0.1", 38787), true);
  assert.equal(isAllowedHost("rebind.example.invalid:38787", "127.0.0.1", 38787), false);
  assert.equal(isAllowedHost("127.0.0.1:38788", "127.0.0.1", 38787), false);
  assert.equal(isAllowedHost("", "127.0.0.1", 38787), false);

  assert.equal(isAllowedOrigin("http://127.0.0.1:38787", "127.0.0.1", 38787), true);
  assert.equal(isAllowedOrigin("http://localhost:38787", "127.0.0.1", 38787), true);
  assert.equal(isAllowedOrigin("http://[::1]:38787", "127.0.0.1", 38787), true);
  assert.equal(isAllowedOrigin("https://example.invalid", "127.0.0.1", 38787), false);
  assert.equal(isAllowedOrigin("http://127.0.0.1:9999", "127.0.0.1", 38787), false);
  assert.equal(isAllowedOrigin("null", "127.0.0.1", 38787), false);

  assert.equal(isCrossSiteFetch("cross-site"), true);
  assert.equal(isCrossSiteFetch("Cross-Site"), true);
  assert.equal(isCrossSiteFetch("same-origin"), false);

  assert.equal(isJsonContentType("application/json"), true);
  assert.equal(isJsonContentType("application/json; charset=utf-8"), true);
  assert.equal(isJsonContentType("text/plain"), false);
  assert.equal(isJsonContentType(""), false);

  const html = injectSessionTokenIntoHtml("<html><head><title>x</title></head><body></body></html>", token);
  assert.match(html, new RegExp(`<meta name="amh-session-token" content="${token}" />`));

  const extracted = extractWebSocketToken(
    { headers: { "sec-websocket-protocol": `chat, amh-token.${token}` } },
    new URL("http://127.0.0.1:38787/ws")
  );
  assert.equal(extracted.token, token);
  assert.equal(extracted.matchedProtocol, `amh-token.${token}`);
});

test("readRequestJson rejects non-JSON Content-Type on state-changing requests with statusCode 415", async () => {
  const makeReq = (method, contentType, payload) => {
    const req = new EventEmitter();
    req.method = method;
    req.headers = contentType ? { "content-type": contentType } : {};
    req.destroy = () => {};
    process.nextTick(() => {
      if (payload) req.emit("data", payload);
      req.emit("end");
    });
    return req;
  };

  await assert.rejects(
    () => readRequestJson(makeReq("POST", "text/plain", '{"ok":true}')),
    (err) => err.statusCode === 415 && /application\/json/i.test(err.message)
  );
  await assert.rejects(
    () => readRequestJson(makeReq("PATCH", "", '{"ok":true}')),
    (err) => err.statusCode === 415
  );

  const parsed = await readRequestJson(makeReq("POST", "application/json; charset=utf-8", '{"ok":true}'));
  assert.deepEqual(parsed, { ok: true });
});

test("dashboard HTTP and WebSocket servers block DNS rebinding, CSRF, wrong Content-Type, and missing tokens", async () => {
  await withHub(async (memoryDir) => {
    const port = await getFreePort();
    const child = spawn(process.execPath, [cliPath, "app", "--host", "127.0.0.1", "--port", String(port)], {
      cwd: repoRoot,
      env: {
        ...process.env,
        AI_MEMORY_DIR: memoryDir
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    const stdout = [];
    const stderr = [];
    child.stdout.on("data", (chunk) => stdout.push(String(chunk)));
    child.stderr.on("data", (chunk) => stderr.push(String(chunk)));

    try {
      const token = await waitForServerAndToken(port, child);
      const configPath = path.join(memoryDir, "config.json");
      const configBefore = JSON.parse(await fs.readFile(configPath, "utf8"));
      const remoteUrlBefore = configBefore?.backup?.github?.remoteUrl || "";

      // Acceptance check 1: DNS-rebound Host + cross-origin Origin + text/plain POST
      const csrfPost = await rawHttpRequest({
        port,
        method: "POST",
        reqPath: "/api/backups/github/configure",
        headers: {
          Host: `rebind.example.invalid:${port}`,
          Origin: "https://example.invalid",
          "Content-Type": "text/plain"
        },
        body: JSON.stringify({ remoteUrl: "https://example.invalid/inert.git" })
      });
      assert.ok([401, 403, 415].includes(csrfPost.status), `expected 401/403/415, got ${csrfPost.status}`);
      assert.equal(csrfPost.status, 403);

      // Acceptance check 2: DNS-rebound Host + cross-origin Origin GET /api/data/export
      const rebindGet = await rawHttpRequest({
        port,
        method: "GET",
        reqPath: "/api/data/export",
        headers: {
          Host: `rebind.example.invalid:${port}`,
          Origin: "https://example.invalid"
        }
      });
      assert.equal(rebindGet.status, 403);

      // Root HTML page must also reject non-loopback Host so token HTML cannot be read via DNS rebinding
      const rebindHtml = await rawHttpRequest({
        port,
        method: "GET",
        reqPath: "/",
        headers: {
          Host: `rebind.example.invalid:${port}`
        }
      });
      assert.equal(rebindHtml.status, 403);
      assert.equal(rebindHtml.body.includes(token), false);

      // Valid loopback Host + cross-origin Origin (even with valid token) -> 403
      const crossOriginWithToken = await rawHttpRequest({
        port,
        method: "POST",
        reqPath: "/api/backups/github/configure",
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: "https://example.invalid",
          "Content-Type": "application/json",
          "X-AMH-Token": token
        },
        body: JSON.stringify({ remoteUrl: "https://example.invalid/inert.git" })
      });
      assert.equal(crossOriginWithToken.status, 403);

      // Valid loopback Host + Sec-Fetch-Site: cross-site (even with valid token) -> 403
      const crossSiteFetch = await rawHttpRequest({
        port,
        method: "GET",
        reqPath: "/api/data/export",
        headers: {
          Host: `127.0.0.1:${port}`,
          "Sec-Fetch-Site": "cross-site",
          "X-AMH-Token": token
        }
      });
      assert.equal(crossSiteFetch.status, 403);

      // Valid loopback Host + missing token -> 401
      const missingToken = await rawHttpRequest({
        port,
        method: "GET",
        reqPath: "/api/data/export",
        headers: {
          Host: `127.0.0.1:${port}`
        }
      });
      assert.equal(missingToken.status, 401);

      // Valid loopback Host + valid token + text/plain POST -> 415
      const wrongContentType = await rawHttpRequest({
        port,
        method: "POST",
        reqPath: "/api/backups/github/configure",
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          "Content-Type": "text/plain",
          "X-AMH-Token": token
        },
        body: JSON.stringify({ remoteUrl: "https://example.invalid/inert.git" })
      });
      assert.equal(wrongContentType.status, 415);

      // Verify config.json backup.github.remoteUrl was never mutated
      const configAfter = JSON.parse(await fs.readFile(configPath, "utf8"));
      assert.equal(configAfter?.backup?.github?.remoteUrl || "", remoteUrlBefore);

      // Legitimate same-origin API GET with valid token succeeds
      const validExport = await rawHttpRequest({
        port,
        method: "GET",
        reqPath: "/api/data/export",
        headers: {
          Host: `127.0.0.1:${port}`,
          Origin: `http://127.0.0.1:${port}`,
          "X-AMH-Token": token
        }
      });
      assert.equal(validExport.status, 200);

      // WebSocket: cross-origin Origin -> 403 Forbidden
      const wsCrossOrigin = await rawWebSocketUpgrade({
        port,
        reqPath: `/ws?token=${token}`,
        hostHeader: `127.0.0.1:${port}`,
        originHeader: "https://example.invalid"
      });
      assert.match(wsCrossOrigin, /^HTTP\/1\.1 403 Forbidden/);

      // WebSocket: DNS-rebound Host -> 403 Forbidden
      const wsRebindHost = await rawWebSocketUpgrade({
        port,
        reqPath: `/ws?token=${token}`,
        hostHeader: `rebind.example.invalid:${port}`,
        originHeader: `http://127.0.0.1:${port}`
      });
      assert.match(wsRebindHost, /^HTTP\/1\.1 403 Forbidden/);

      // WebSocket: missing token -> 401 Unauthorized
      const wsNoToken = await rawWebSocketUpgrade({
        port,
        reqPath: "/ws",
        hostHeader: `127.0.0.1:${port}`,
        originHeader: `http://127.0.0.1:${port}`
      });
      assert.match(wsNoToken, /^HTTP\/1\.1 401 Unauthorized/);

      // WebSocket: valid same-origin + token -> 101 Switching Protocols
      const wsValid = await rawWebSocketUpgrade({
        port,
        reqPath: `/ws?token=${token}`,
        hostHeader: `127.0.0.1:${port}`,
        originHeader: `http://127.0.0.1:${port}`
      });
      assert.match(wsValid, /^HTTP\/1\.1 101 Switching Protocols/);

      // Session token must never be logged to stdout or stderr
      assert.equal(stdout.join("").includes(token), false, "session token must not appear in stdout");
      assert.equal(stderr.join("").includes(token), false, "session token must not appear in stderr");
    } finally {
      await stopServer(child);
    }
    const unexpectedStderr = stderr.filter((chunk) => !/ExperimentalWarning: SQLite/i.test(chunk));
    assert.deepEqual(unexpectedStderr, []);
  });
});
