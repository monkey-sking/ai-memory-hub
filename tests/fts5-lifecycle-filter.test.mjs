import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  computeSearchSourcesFingerprint,
  createSearchDb,
  getIndexStats,
  querySearchIndex,
  rebuildIndexDetailed
} from "../src/fts5-search.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "src", "index.js");

const runCli = (dir, args) => spawnSync(process.execPath, [cliPath, ...args], {
  cwd: repoRoot,
  env: { ...process.env, AI_MEMORY_DIR: dir, AMH_MEMORY_DIR: dir },
  encoding: "utf8",
  windowsHide: true
});

async function writeJsonl(filePath, items) {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(
    filePath,
    items.map((item) => JSON.stringify(item)).join("\n") + (items.length ? "\n" : ""),
    "utf8"
  );
}

function buildLifecycleFixture() {
  const pastIso = "2020-01-01T00:00:00.000Z";
  const futureIso = "2099-01-01T00:00:00.000Z";

  const ledger = [
    {
      id: "cor-active",
      localEventId: "cor-active",
      kind: "correction",
      project: "organon",
      tags: ["safety"],
      text: "Active correction rule: 必须保留活跃规则",
      ts: "2026-12-06T01:00:00.000Z",
      metadata: { kind: "correction", project: "organon", expiresAt: futureIso }
    },
    {
      id: "cor-revoked-op",
      localEventId: "cor-revoked-op",
      kind: "correction",
      project: "organon",
      text: "Revoked via operations correction rule",
      ts: "2026-12-06T01:01:00.000Z",
      metadata: { kind: "correction", project: "organon" }
    },
    {
      id: "cor-revoked-state",
      localEventId: "cor-revoked-state",
      kind: "correction",
      project: "organon",
      text: "Revoked via inline lifecycle state correction rule",
      ts: "2026-12-06T01:02:00.000Z",
      lifecycle: { state: "revoked" },
      metadata: { kind: "correction", project: "organon" }
    },
    {
      id: "cor-superseded-op",
      localEventId: "cor-superseded-op",
      kind: "correction",
      project: "organon",
      text: "Superseded via operations correction rule",
      ts: "2026-12-06T01:03:00.000Z",
      metadata: { kind: "correction", project: "organon" }
    },
    {
      id: "cor-superseded-flag",
      localEventId: "cor-superseded-flag",
      kind: "correction",
      project: "organon",
      text: "Superseded via boolean flag correction rule",
      ts: "2026-12-06T01:04:00.000Z",
      superseded: true,
      metadata: { kind: "correction", project: "organon", superseded: true }
    },
    {
      id: "cor-superseded-ref-target",
      localEventId: "cor-superseded-ref-target",
      kind: "correction",
      project: "organon",
      text: "Superseded via refs link target correction rule",
      ts: "2026-12-06T01:05:00.000Z",
      metadata: { kind: "correction", project: "organon" }
    },
    {
      id: "cor-superseder",
      localEventId: "cor-superseder",
      kind: "correction",
      project: "organon",
      text: "Active replacement correction rule",
      ts: "2026-12-06T01:06:00.000Z",
      metadata: {
        kind: "correction",
        project: "organon",
        supersedes: ["cor-superseded-ref-target"]
      }
    },
    {
      id: "cor-archived-op",
      localEventId: "cor-archived-op",
      kind: "correction",
      project: "organon",
      text: "Archived via operations correction rule",
      ts: "2026-12-06T01:07:00.000Z",
      metadata: { kind: "correction", project: "organon" }
    },
    {
      id: "cor-stale",
      localEventId: "cor-stale",
      kind: "correction",
      project: "organon",
      text: "Stale lifecycle correction rule",
      ts: "2026-12-06T01:08:00.000Z",
      metadata: { kind: "correction", project: "organon", lifecycle: { state: "stale" } }
    },
    {
      id: "cor-expired",
      localEventId: "cor-expired",
      kind: "correction",
      project: "organon",
      text: "Expired formal correction rule",
      ts: "2026-12-06T01:09:00.000Z",
      metadata: { kind: "correction", project: "organon", expiresAt: pastIso }
    },
    {
      id: "fl-active",
      localEventId: "fl-active",
      kind: "note",
      project: "organon",
      text: "Non-expired fleeting scratchpad note",
      ts: "2026-12-06T01:10:00.000Z",
      metadata: {
        kind: "note",
        project: "organon",
        expiresAt: futureIso,
        lifecycle: { state: "fleeting" }
      }
    },
    {
      id: "fl-expired",
      localEventId: "fl-expired",
      kind: "note",
      project: "organon",
      text: "Expired fleeting scratchpad note",
      ts: "2026-12-06T01:11:00.000Z",
      metadata: {
        kind: "note",
        project: "organon",
        expiresAt: pastIso,
        lifecycle: { state: "fleeting" }
      }
    }
  ];

  const operations = [
    {
      id: "op-1",
      ts: "2026-12-06T02:00:00.000Z",
      action: "revoke",
      target: { recordId: "cor-revoked-op" },
      reason: "unsafe"
    },
    {
      id: "op-2",
      ts: "2026-12-06T02:01:00.000Z",
      action: "supersede",
      target: { recordId: "cor-superseded-op" },
      reason: "replaced"
    },
    {
      id: "op-3",
      ts: "2026-12-06T02:02:00.000Z",
      action: "archive",
      target: { recordId: "cor-archived-op" },
      reason: "obsolete"
    }
  ];

  return { ledger, operations };
}

test("rebuildIndexDetailed excludes revoked, superseded, archived, stale, and expired memories from querySearchIndex", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "amh-fts-lifecycle-"));
  try {
    const { ledger, operations } = buildLifecycleFixture();
    await writeJsonl(path.join(dir, "memories", "ledger.jsonl"), ledger);
    await writeJsonl(path.join(dir, "memories", "operations.jsonl"), operations);

    const db = createSearchDb(dir);
    try {
      const rebuild = rebuildIndexDetailed(db, dir);
      assert.equal(rebuild.skipped, false);
      assert.equal(rebuild.indexed, 3, "only 2 active formal memories + 1 non-expired fleeting memory should be indexed");

      // Verify 8-column schema is preserved unchanged
      const cols = db.prepare("PRAGMA table_info(search_index)").all().map((row) => row.name);
      assert.deepEqual(cols, ["entity_type", "entity_id", "title", "content", "kind", "project", "tags", "ts"]);

      const stats = getIndexStats(db);
      assert.equal(stats.schemaVersion, "2");
      assert.equal(stats.byType.memory, 2);
      assert.equal(stats.byType.fleeting, 1);

      // Filter-only correction query returns only active corrections
      const corrections = querySearchIndex(db, { entityType: "memory", kind: "correction", limit: 20 });
      assert.deepEqual(
        corrections.results.map((r) => r.entityId).sort(),
        ["cor-active", "cor-superseder"]
      );

      // Full-text query for inactive terms returns zero hits
      for (const term of ["Revoked", "Superseded", "Archived", "Stale", "Expired"]) {
        const res = querySearchIndex(db, { query: term, entityType: "memory", limit: 20 });
        assert.equal(res.count, 0, `inactive term "${term}" must not appear in memory FTS5 hits`);
      }

      // CJK BM25 search still works for active formal memories
      const cjk = querySearchIndex(db, { query: "活跃规则", entityType: "memory", limit: 10 });
      assert.equal(cjk.count, 1);
      assert.equal(cjk.results[0].entityId, "cor-active");
      assert.match(cjk.results[0].content, /必须保留活跃规则/);

      // Fleeting lane keeps non-expired fleeting and omits expired fleeting
      const fleeting = querySearchIndex(db, { entityType: "fleeting", limit: 20 });
      assert.deepEqual(fleeting.results.map((r) => r.entityId), ["fl-active"]);
    } finally {
      db.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("GET /api/fts returns only active corrections and excludes all inactive lifecycle states", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "amh-fts-http-lifecycle-"));
  let proc = null;
  try {
    assert.equal(runCli(dir, ["init"]).status, 0);
    const { ledger, operations } = buildLifecycleFixture();
    await writeJsonl(path.join(dir, "memories", "ledger.jsonl"), ledger);
    await writeJsonl(path.join(dir, "memories", "operations.jsonl"), operations);
    assert.equal(runCli(dir, ["search", "rebuild"]).status, 0);

    const port = await new Promise((resolve, reject) => {
      const srv = net.createServer();
      srv.listen(0, "127.0.0.1", () => {
        const p = srv.address().port;
        srv.close(() => resolve(p));
      });
      srv.on("error", reject);
    });

    proc = spawn(process.execPath, [cliPath, "app", "--host", "127.0.0.1", "--port", String(port)], {
      cwd: repoRoot,
      env: { ...process.env, AI_MEMORY_DIR: dir, AMH_MEMORY_DIR: dir },
      stdio: ["ignore", "pipe", "pipe"]
    });

    const base = `http://127.0.0.1:${port}`;
    let token = "";
    for (let i = 0; i < 50; i++) {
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
    assert.ok(token, "dashboard HTTP server failed to start");
    const authHeaders = { "x-amh-token": token };

    const corrRes = await fetch(`${base}/api/fts?type=memory&kind=correction&limit=50`, { headers: authHeaders });
    assert.equal(corrRes.status, 200);
    const corrJson = await corrRes.json();
    assert.equal(corrJson.ok, true);
    assert.deepEqual(
      corrJson.results.map((r) => r.entityId).sort(),
      ["cor-active", "cor-superseder"]
    );

    const flRes = await fetch(`${base}/api/fts?type=fleeting&limit=50`, { headers: authHeaders });
    assert.equal(flRes.status, 200);
    const flJson = await flRes.json();
    assert.deepEqual(flJson.results.map((r) => r.entityId), ["fl-active"]);
  } finally {
    if (proc) {
      proc.kill("SIGTERM");
      await new Promise((r) => setTimeout(r, 150));
    }
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("rebuildIndexDetailed with ifChanged: true rebuilds existing v1 database once and then skips", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "amh-fts-v1-upgrade-"));
  try {
    const { ledger, operations } = buildLifecycleFixture();
    await writeJsonl(path.join(dir, "memories", "ledger.jsonl"), ledger);
    await writeJsonl(path.join(dir, "memories", "operations.jsonl"), operations);

    // Construct a pre-upgrade v1 database with matching source_fingerprint and leaked inactive rows
    const dbPath = path.join(dir, "search-index.db");
    const v1Db = new DatabaseSync(dbPath);
    try {
      v1Db.exec(`
        CREATE VIRTUAL TABLE search_index USING fts5(
          entity_type, entity_id, title, content, kind, project, tags, ts,
          tokenize='unicode61'
        );
        CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT);
      `);
      const fp = computeSearchSourcesFingerprint(dir);
      v1Db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("schema_version", "1");
      v1Db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("source_fingerprint", fp);
      v1Db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run("total_indexed", "2");
      v1Db.prepare(
        "INSERT INTO search_index (entity_type, entity_id, title, content, kind, project, tags, ts) VALUES (?, ?, '', ?, 'correction', 'organon', '', '2026-12-06T01:00:00.000Z')"
      ).run("memory", "cor-revoked-op", "Revoked via operations correction rule");
      v1Db.prepare(
        "INSERT INTO search_index (entity_type, entity_id, title, content, kind, project, tags, ts) VALUES (?, ?, '', ?, 'correction', 'organon', '', '2026-12-06T01:00:00.000Z')"
      ).run("memory", "cor-active", "Active correction rule");
    } finally {
      v1Db.close();
    }

    const db = createSearchDb(dir);
    try {
      assert.equal(getIndexStats(db).schemaVersion, "1", "precondition: existing DB is v1");

      // First call with ifChanged: true must detect v1 -> v2 and rebuild once
      const first = rebuildIndexDetailed(db, dir, { ifChanged: true });
      assert.equal(first.skipped, false, "v1 index must trigger automatic rebuild even when fingerprint matches");
      assert.equal(first.indexed, 3);
      assert.equal(getIndexStats(db).schemaVersion, "2");

      const afterUpgrade = querySearchIndex(db, { entityType: "memory", kind: "correction", limit: 20 });
      assert.deepEqual(
        afterUpgrade.results.map((r) => r.entityId).sort(),
        ["cor-active", "cor-superseder"]
      );

      // Second call with ifChanged: true must skip since version is now v2 and sources are unchanged
      const second = rebuildIndexDetailed(db, dir, { ifChanged: true });
      assert.equal(second.skipped, true, "second ifChanged rebuild on v2 DB with unchanged sources must skip");
      assert.equal(second.indexed, 3);
    } finally {
      db.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("warnIfIndexBehind compares against visible ledger records and does not false-warn when most records are archived or superseded", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "amh-fts-warn-visible-"));
  try {
    assert.equal(runCli(dir, ["init"]).status, 0);

    // 1 active record + 6 inactive records (archived/superseded/revoked) in ledger
    const ledger = [
      {
        id: "active-1",
        localEventId: "active-1",
        schemaVersion: 2,
        ts: "2026-12-06T01:00:00.000Z",
        indexedAt: "2026-12-06T01:00:00.000Z",
        source: "codex",
        text: "Visible active guideline alpha",
        kind: "correction",
        project: "organon",
        tags: [],
        scope: "",
        refs: {},
        confidence: 1,
        device: "test",
        metadata: { kind: "correction", project: "organon" }
      },
      ...Array.from({ length: 3 }, (_, i) => ({
        id: `archived-${i}`,
        localEventId: `archived-${i}`,
        schemaVersion: 2,
        ts: "2026-12-06T01:01:00.000Z",
        indexedAt: "2026-12-06T01:01:00.000Z",
        source: "codex",
        text: `Archived rule ${i}`,
        kind: "correction",
        project: "organon",
        tags: [],
        scope: "",
        refs: {},
        confidence: 1,
        device: "test",
        metadata: { kind: "correction", project: "organon", lifecycle: { state: "archived" } }
      })),
      ...Array.from({ length: 3 }, (_, i) => ({
        id: `superseded-${i}`,
        localEventId: `superseded-${i}`,
        schemaVersion: 2,
        ts: "2026-12-06T01:02:00.000Z",
        indexedAt: "2026-12-06T01:02:00.000Z",
        source: "codex",
        text: `Superseded rule ${i}`,
        kind: "correction",
        project: "organon",
        tags: [],
        scope: "",
        refs: {},
        confidence: 1,
        device: "test",
        superseded: true,
        metadata: { kind: "correction", project: "organon", superseded: true }
      }))
    ];
    await writeJsonl(path.join(dir, "memories", "ledger.jsonl"), ledger);
    assert.equal(runCli(dir, ["search", "rebuild"]).status, 0);

    // Only 1 of 7 ledger rows is indexed (the 1 visible record) -> must NOT emit false stale warning
    const cleanSearch = runCli(dir, ["search", "guideline alpha", "--no-track"]);
    assert.equal(cleanSearch.status, 0, cleanSearch.stderr || cleanSearch.stdout);
    assert.doesNotMatch(cleanSearch.stderr, /FTS5 index looks stale/, "must not false-warn when inactive records dominate ledger");
    assert.match(cleanSearch.stdout, /Visible active guideline alpha/);

    // Now append 4 unindexed ACTIVE records -> 1 indexed vs 5 visible -> MUST warn
    const unindexedActive = Array.from({ length: 4 }, (_, i) => ({
      id: `active-new-${i}`,
      localEventId: `active-new-${i}`,
      schemaVersion: 2,
      ts: "2026-12-06T01:05:00.000Z",
      indexedAt: "2026-12-06T01:05:00.000Z",
      source: "codex",
      text: `Unindexed active guideline ${i}`,
      kind: "correction",
      project: "organon",
      tags: [],
      scope: "",
      refs: {},
      confidence: 1,
      device: "test",
      metadata: { kind: "correction", project: "organon" }
    }));
    await writeJsonl(path.join(dir, "memories", "ledger.jsonl"), [...ledger, ...unindexedActive]);

    const laggingSearch = runCli(dir, ["search", "guideline alpha", "--no-track"]);
    assert.equal(laggingSearch.status, 0, laggingSearch.stderr || laggingSearch.stdout);
    assert.match(laggingSearch.stderr, /FTS5 index looks stale/, "must still warn when index lags visible ledger records");
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
