import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { exportMemoryBundle, importMemoryBundle, planImportMemoryBundle } from "../src/data-port.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "src", "index.js");

async function withTempMemoryDir(fn) {
  const parentDir = await fs.mkdtemp(path.join(os.tmpdir(), "amh-data-port-test-"));
  const memoryDir = path.join(parentDir, "memory");
  await fs.mkdir(memoryDir, { recursive: true });
  try {
    await fn(memoryDir, parentDir);
  } finally {
    await fs.rm(parentDir, { recursive: true, force: true });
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

async function waitForServer(port, child) {
  const url = `http://127.0.0.1:${port}/`;
  for (let attempt = 0; attempt < 50; attempt++) {
    if (child.exitCode !== null) {
      throw new Error(`dashboard exited early with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(url);
      if (res.ok) {
        const html = await res.text();
        const match = html.match(/<meta\s+name="amh-session-token"\s+content="([^"]+)"\s*\/?>/i);
        if (match) return match[1];
      }
    } catch {
      // retry until server is ready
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

test("exportMemoryBundle excludes credentials directory while exporting regular memory files", async () => {
  await withTempMemoryDir(async (memoryDir) => {
    await fs.mkdir(path.join(memoryDir, "credentials", "nested"), { recursive: true });
    await fs.writeFile(
      path.join(memoryDir, "credentials", "profiles.json"),
      JSON.stringify({ version: 1, profiles: { demo: { id: "demo", secret: "aesgcm:iv:tag:ct" } } }),
      "utf8"
    );
    await fs.writeFile(
      path.join(memoryDir, "credentials", "nested", "extra.json"),
      JSON.stringify({ token: "inert-nested-secret" }),
      "utf8"
    );

    await fs.mkdir(path.join(memoryDir, "ledger"), { recursive: true });
    await fs.writeFile(
      path.join(memoryDir, "ledger", "events.jsonl"),
      `${JSON.stringify({ id: "evt-1", text: "regular memory entry" })}\n`,
      "utf8"
    );

    const bundle = exportMemoryBundle(memoryDir);
    const keys = Object.keys(bundle.stores);

    assert.equal(bundle.format, "amh-port");
    assert.ok(keys.includes("ledger/events.jsonl"), "regular memory files should be exported");
    assert.equal(
      keys.some((k) => k === "credentials/profiles.json" || k.startsWith("credentials/")),
      false,
      "credentials files must not be exported"
    );
    assert.equal(JSON.stringify(bundle).includes("aesgcm:"), false);
    assert.equal(JSON.stringify(bundle).includes("inert-nested-secret"), false);
  });
});

test("planImportMemoryBundle and importMemoryBundle skip credentials and denied paths on POSIX and Windows separators", async () => {
  await withTempMemoryDir(async (memoryDir) => {
    const existingCredPath = path.join(memoryDir, "credentials", "profiles.json");
    const originalCredContent = JSON.stringify({ version: 1, profiles: { local: { id: "local", envVar: "LOCAL_ENV" } } });
    await fs.mkdir(path.dirname(existingCredPath), { recursive: true });
    await fs.writeFile(existingCredPath, originalCredContent, "utf8");

    const bundle = {
      format: "amh-port",
      version: 1,
      stores: {
        "credentials/profiles.json": { bytes: 20, content: '{"profiles":{"pwn":1}}' },
        "credentials\\profiles.json": { bytes: 20, content: '{"profiles":{"win":1}}' },
        "credentials/nested/token.json": { bytes: 15, content: '{"token":"bad"}' },
        "state/runtime.json": { bytes: 10, content: '{"ok":true}' },
        "search-index.db": { bytes: 4, content: "noop" },
        "ledger/events.jsonl": { bytes: 38, content: '{"id":"evt-2","text":"imported note"}\n' }
      }
    };

    const planResult = planImportMemoryBundle(memoryDir, bundle);
    assert.equal(planResult.ok, true);

    const byRel = new Map(planResult.plan.map((item) => [item.rel, item]));
    for (const deniedKey of [
      "credentials/profiles.json",
      "credentials\\profiles.json",
      "credentials/nested/token.json",
      "state/runtime.json",
      "search-index.db"
    ]) {
      assert.deepEqual(byRel.get(deniedKey), {
        rel: deniedKey,
        skipped: true,
        reason: "denied path"
      });
    }
    assert.equal(byRel.get("ledger/events.jsonl")?.skipped, undefined);
    assert.equal(byRel.get("ledger/events.jsonl")?.changed, true);

    const applied = importMemoryBundle(memoryDir, bundle, { apply: true });
    assert.equal(applied.ok, true);
    assert.equal(applied.applied, true);
    assert.equal(applied.written, 1);

    // Existing credentials/profiles.json must remain untouched
    assert.equal(await fs.readFile(existingCredPath, "utf8"), originalCredContent);
    // Nested credential and denied state files must not be created
    await assert.rejects(fs.access(path.join(memoryDir, "credentials", "nested", "token.json")));
    await assert.rejects(fs.access(path.join(memoryDir, "state", "runtime.json")));
    await assert.rejects(fs.access(path.join(memoryDir, "search-index.db")));
    // Regular memory file must be imported
    assert.equal(
      await fs.readFile(path.join(memoryDir, "ledger", "events.jsonl"), "utf8"),
      '{"id":"evt-2","text":"imported note"}\n'
    );
  });
});

test("GET /api/data/export and POST /api/data/import never leak or overwrite credential profiles", async () => {
  await withTempMemoryDir(async (memoryDir) => {
    const env = {
      ...process.env,
      AI_MEMORY_DIR: memoryDir,
      AMH_CREDENTIAL_KEY: "test-inert-credential-key"
    };

    const init = spawnSync(process.execPath, [cliPath, "init"], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
      windowsHide: true
    });
    assert.equal(init.status, 0, init.stderr || init.stdout);

    const port = await getFreePort();
    const child = spawn(process.execPath, [cliPath, "app", "--host", "127.0.0.1", "--port", String(port), "--no-open"], {
      cwd: repoRoot,
      env,
      stdio: "ignore",
      windowsHide: true
    });

    try {
      const token = await waitForServer(port, child);
      const authHeaders = { "x-amh-token": token };

      // Create an inert credential profile via POST /api/credentials
      const createRes = await fetch(`http://127.0.0.1:${port}/api/credentials`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({
          id: "inert-profile",
          label: "Inert Test Profile",
          kind: "secret",
          envVar: "INERT_ENV_VAR",
          value: "inert-marker-value"
        })
      });
      assert.equal(createRes.status, 200);
      const created = await createRes.json();
      assert.equal(created.ok, true);

      // Verify credentials/profiles.json exists on disk before exporting
      const credFilePath = path.join(memoryDir, "credentials", "profiles.json");
      const originalCredText = await fs.readFile(credFilePath, "utf8");
      assert.ok(originalCredText.includes("inert-profile"));

      // GET /api/data/export must never include credentials/profiles.json or any credentials/* key
      const exportRes = await fetch(`http://127.0.0.1:${port}/api/data/export`, { headers: authHeaders });
      assert.equal(exportRes.status, 200);
      const bundle = await exportRes.json();
      const leakedKeys = Object.keys(bundle.stores || {}).filter(
        (k) => k === "credentials/profiles.json" || k.startsWith("credentials/")
      );
      assert.deepEqual(leakedKeys, []);
      assert.equal(JSON.stringify(bundle).includes("aesgcm:"), false);
      assert.equal(JSON.stringify(bundle).includes("inert-marker-value"), false);

      // POST /api/data/import with a crafted bundle containing credentials/profiles.json must skip it
      const craftedBundle = {
        format: "amh-port",
        version: 1,
        stores: {
          "credentials/profiles.json": { bytes: 24, content: '{"version":1,"profiles":{}}' },
          "credentials\\profiles.json": { bytes: 24, content: '{"version":1,"profiles":{}}' },
          "notes/import-check.txt": { bytes: 11, content: "hello world" }
        }
      };

      const dryRunRes = await fetch(`http://127.0.0.1:${port}/api/data/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ apply: false, bundle: craftedBundle })
      });
      assert.equal(dryRunRes.status, 200);
      const dryRun = await dryRunRes.json();
      assert.equal(dryRun.ok, true);
      assert.equal(dryRun.applied, false);
      assert.deepEqual(
        dryRun.plan.find((item) => item.rel === "credentials/profiles.json"),
        { rel: "credentials/profiles.json", skipped: true, reason: "denied path" }
      );
      assert.deepEqual(
        dryRun.plan.find((item) => item.rel === "credentials\\profiles.json"),
        { rel: "credentials\\profiles.json", skipped: true, reason: "denied path" }
      );

      const applyRes = await fetch(`http://127.0.0.1:${port}/api/data/import`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ apply: true, bundle: craftedBundle })
      });
      assert.equal(applyRes.status, 200);
      const applied = await applyRes.json();
      assert.equal(applied.ok, true);
      assert.equal(applied.applied, true);
      assert.equal(applied.written, 1);

      // Credential file on disk must remain completely unchanged
      assert.equal(await fs.readFile(credFilePath, "utf8"), originalCredText);
      // Non-denied file should have been imported
      assert.equal(await fs.readFile(path.join(memoryDir, "notes", "import-check.txt"), "utf8"), "hello world");
    } finally {
      await stopServer(child);
    }
  });
});
