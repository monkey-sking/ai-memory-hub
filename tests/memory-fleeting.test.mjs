import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const binPath = path.join(repoRoot, "src", "index.js");

function runAmh(args, memoryDir) {
  return execFileSync(process.execPath, [binPath, ...args], {
    encoding: "utf8",
    env: { ...process.env, AI_MEMORY_DIR: memoryDir, AMH_MEMORY_DIR: memoryDir }
  });
}

test("fleeting memories stay isolated from formal search/BOOTSTRAP until promoted or discarded", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amh-fleeting-test-"));
  const memoryDir = path.join(tmpDir, ".ai-memory");
  try {
    runAmh(["init"], memoryDir);

    // 1. Record one formal memory + two fleeting memories (including one tagged startup!)
    runAmh(["record", "Formal verified cache convention", "--source", "codex", "--kind", "preference", "--project", "alpha"], memoryDir);
    const fl1Out = runAmh([
      "record",
      "Tentative untrusted hypothesis about zeta-cache-token",
      "--source", "gemini",
      "--kind", "note",
      "--project", "alpha",
      "--tags", "startup,critical",
      "--fleeting"
    ], memoryDir);
    assert.match(fl1Out, /\[fleeting\]/);

    runAmh([
      "memory", "fleeting", "add",
      "Discardable fleeting scratchpad omega-throwaway",
      "--source", "claude",
      "--project", "alpha"
    ], memoryDir);

    // Pre-sync: fleeting list already sees both pending items
    const preList = JSON.parse(runAmh(["memory", "fleeting", "list", "--json"], memoryDir));
    assert.equal(preList.length, 2);

    // Sync inbox -> ledger + rebuild BOOTSTRAP / MEMORY / FTS5
    runAmh(["sync"], memoryDir);

    // 2. Formal BOOTSTRAP.md and MEMORY.md MUST NOT contain fleeting thoughts
    const bootstrapText = fs.readFileSync(path.join(memoryDir, "BOOTSTRAP.md"), "utf8");
    const memoryMdText = fs.readFileSync(path.join(memoryDir, "MEMORY.md"), "utf8");
    assert.doesNotMatch(bootstrapText, /zeta-cache-token/);
    assert.doesNotMatch(memoryMdText, /zeta-cache-token/);
    assert.match(memoryMdText, /Formal verified cache convention/);

    // 3. Default formal search MUST NOT return fleeting records
    const formalSearch = JSON.parse(runAmh(["search", "zeta-cache-token", "--no-track", "--json"], memoryDir));
    assert.equal(formalSearch.length, 0);

    // Explicit --state fleeting and --include-fleeting MUST find it
    const fleetingSearch = JSON.parse(runAmh(["search", "zeta-cache-token", "--state", "fleeting", "--no-track", "--json"], memoryDir));
    assert.equal(fleetingSearch.length, 1);
    assert.match(fleetingSearch[0].text, /zeta-cache-token/);

    const allSearch = JSON.parse(runAmh(["search", "zeta-cache-token", "--include-fleeting", "--no-track", "--json"], memoryDir));
    assert.equal(allSearch.length, 1);

    // 4. Post-sync fleeting list shows both synced records
    const postList = JSON.parse(runAmh(["memory", "fleeting", "list", "--project", "alpha", "--json"], memoryDir));
    assert.equal(postList.length, 2);
    const keepItem = postList.find((item) => item.text.includes("zeta-cache-token"));
    const dropItem = postList.find((item) => item.text.includes("omega-throwaway"));
    assert.ok(keepItem && dropItem);

    // 5. Promote keepItem -> formal active memory with kind=correction (ledger stays append-only)
    const ledgerBefore = fs.readFileSync(path.join(memoryDir, "memories", "ledger.jsonl"), "utf8");
    const promoted = JSON.parse(runAmh([
      "memory", "fleeting", "promote",
      "--id", keepItem.id,
      "--kind", "correction",
      "--reason", "human verified",
      "--by", "runking"
    ], memoryDir));
    assert.equal(promoted.ok, true);
    assert.equal(promoted.state, "active");
    assert.equal(promoted.kind, "correction");
    const ledgerAfter = fs.readFileSync(path.join(memoryDir, "memories", "ledger.jsonl"), "utf8");
    assert.equal(ledgerAfter, ledgerBefore, "promote must be append-only via operations.jsonl");

    // Promoted item now appears in formal search & is gone from fleeting list
    const formalAfterPromote = JSON.parse(runAmh(["search", "zeta-cache-token", "--no-track", "--json"], memoryDir));
    assert.equal(formalAfterPromote.length, 1);
    assert.equal(formalAfterPromote[0].kind, "correction");

    // 6. Discard dropItem -> hidden from both fleeting list and formal search
    const discarded = JSON.parse(runAmh([
      "memory", "fleeting", "discard",
      "--id", dropItem.id,
      "--reason", "no longer needed"
    ], memoryDir));
    assert.equal(discarded.ok, true);
    assert.equal(discarded.state, "archived");

    const remainingFleeting = JSON.parse(runAmh(["memory", "fleeting", "list", "--json"], memoryDir));
    assert.equal(remainingFleeting.length, 0);
    const discardedSearch = JSON.parse(runAmh(["search", "omega-throwaway", "--no-track", "--json"], memoryDir));
    assert.equal(discardedSearch.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("memory fleeting promote auto-syncs an unsynced fleeting inbox item cleanly", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amh-fleeting-unsynced-"));
  const memoryDir = path.join(tmpDir, ".ai-memory");
  try {
    runAmh(["init"], memoryDir);
    runAmh(["memory", "fleeting", "add", "Direct unsynced insight theta-42", "--source", "codex"], memoryDir);
    const items = JSON.parse(runAmh(["memory", "fleeting", "list", "--json"], memoryDir));
    assert.equal(items.length, 1);
    assert.equal(items[0].synced, false);

    // Promote directly using the pre-sync event ID without manually running sync first
    const res = JSON.parse(runAmh(["memory", "fleeting", "promote", "--id", items[0].id], memoryDir));
    assert.equal(res.ok, true);
    assert.equal(res.state, "active");

    const found = JSON.parse(runAmh(["search", "theta-42", "--no-track", "--json"], memoryDir));
    assert.equal(found.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("HTTP dashboard fleeting endpoints stage, list, promote, and discard memories", async () => {
  const { spawn } = await import("node:child_process");
  const net = await import("node:net");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amh-fleeting-http-"));
  const memoryDir = path.join(tmpDir, ".ai-memory");
  let proc = null;
  try {
    runAmh(["init"], memoryDir);
    const port = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, "127.0.0.1", () => {
        const p = srv.address().port;
        srv.close(() => resolve(p));
      });
      srv.on("error", reject);
    });
    proc = spawn(process.execPath, [binPath, "app", "--host", "127.0.0.1", "--port", String(port)], {
      env: { ...process.env, AI_MEMORY_DIR: memoryDir, AMH_MEMORY_DIR: memoryDir },
      stdio: ["ignore", "pipe", "pipe"]
    });
    const base = `http://127.0.0.1:${port}`;
    let token = "";
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`${base}/`);
        if (r.ok) {
          const html = await r.text();
          const match = html.match(/<meta\s+name="amh-session-token"\s+content="([^"]+)"\s*\/?>/i);
          if (match) {
            token = match[1];
            break;
          }
        }
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    assert.ok(token, "expected dashboard session token in HTML");
    const apiHeaders = { "X-AMH-Token": token };

    // 1. Stage via POST /api/record with fleeting=true
    const recRes = await fetch(`${base}/api/record`, {
      method: "POST",
      headers: { ...apiHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ text: "HTTP fleeting thought kappa-99", source: "organon", kind: "note", fleeting: true })
    });
    const recJson = await recRes.json();
    assert.equal(recRes.status, 200);
    assert.equal(recJson.ok, true);
    assert.equal(recJson.fleeting, true);

    // 2. List via GET /api/memory/fleeting
    const listRes = await fetch(`${base}/api/memory/fleeting`, { headers: apiHeaders });
    const listJson = await listRes.json();
    assert.equal(listJson.ok, true);
    assert.equal(listJson.items.length, 1);
    const flId = listJson.items[0].id;

    // 3. Formal /api/fts?type=memory MUST NOT include fleeting; /api/fts?type=fleeting MUST include it
    const formalFts = await (await fetch(`${base}/api/fts?q=kappa-99&type=memory`, { headers: apiHeaders })).json();
    assert.equal(formalFts.results.length, 0);
    const flFts = await (await fetch(`${base}/api/fts?q=kappa-99&type=fleeting`, { headers: apiHeaders })).json();
    assert.equal(flFts.results.length, 1);

    // 4. Promote via POST /api/memory/fleeting/promote
    const promRes = await fetch(`${base}/api/memory/fleeting/promote`, {
      method: "POST",
      headers: { ...apiHeaders, "Content-Type": "application/json" },
      body: JSON.stringify({ id: flId, kind: "decision", reason: "approved in review" })
    });
    const promJson = await promRes.json();
    assert.equal(promRes.status, 200);
    assert.equal(promJson.ok, true);
    assert.equal(promJson.state, "active");

    // Now formal /api/fts?type=memory finds it and fleeting list is empty
    const listAfter = await (await fetch(`${base}/api/memory/fleeting`, { headers: apiHeaders })).json();
    assert.equal(listAfter.items.length, 0);
    const formalAfter = await (await fetch(`${base}/api/fts?q=kappa-99&type=memory`, { headers: apiHeaders })).json();
    assert.equal(formalAfter.results.length, 1);
    assert.equal(formalAfter.results[0].kind, "decision");
  } finally {
    if (proc) {
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 150));
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
