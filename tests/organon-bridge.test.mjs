import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { createSearchDb, querySearchIndex, rebuildIndex } from "../src/fts5-search.js";
import { renderDispatchPrompt } from "../src/lib/dispatch-run.js";
import {
  fetchOrganonRoleBrief,
  isOrganonBridgeEnabled,
  mapAmhRoleToOrganonRole,
  resetOrganonBridgeCache
} from "../src/lib/organon-bridge.js";

test("querySearchIndex supports BM25 CJK detokenization and filter-only kind lookup", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "amh-fts-query-"));
  try {
    await fs.mkdir(path.join(dir, "memories"), { recursive: true });
    await fs.writeFile(
      path.join(dir, "memories", "ledger.jsonl"),
      [
        JSON.stringify({
          id: "c1",
          kind: "correction",
          project: "organon",
          tags: ["safety", "workflow"],
          text: "禁止直接编辑账本文件，必须通过CLI记录",
          ts: "2026-12-06T01:00:00.000Z"
        }),
        JSON.stringify({
          id: "t1",
          kind: "turn",
          project: "ai-memory-hub",
          tags: ["auto-capture"],
          text: "Protocol bridge connects AMH state plane with Organon read plane",
          ts: "2026-12-06T01:05:00.000Z"
        })
      ].join("\n") + "\n",
      "utf8"
    );

    const db = createSearchDb(dir);
    try {
      rebuildIndex(db, dir);

      const corr = querySearchIndex(db, { entityType: "memory", kind: "correction", limit: 10 });
      assert.equal(corr.count, 1);
      assert.equal(corr.results[0].entityId, "c1");
      assert.match(corr.results[0].content, /禁止直接编辑账本文件/);

      const fts = querySearchIndex(db, { query: "Protocol bridge", entityType: "memory", limit: 10 });
      assert.equal(fts.count, 1);
      assert.equal(fts.results[0].entityId, "t1");
    } finally {
      db.close();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("organon-bridge role mapping, opt-out, and dispatch prompt rendering", () => {
  resetOrganonBridgeCache();
  assert.equal(mapAmhRoleToOrganonRole("executor"), "builder");
  assert.equal(mapAmhRoleToOrganonRole("reviewer"), "verifier");
  assert.equal(mapAmhRoleToOrganonRole("planner"), "auditor");
  assert.equal(mapAmhRoleToOrganonRole("observer"), "investigator");

  assert.equal(isOrganonBridgeEnabled({ AMH_ORGANON_ENABLED: "0" }), false);
  assert.equal(isOrganonBridgeEnabled({ AMH_ORGANON_ENABLED: "1" }), true);
  assert.equal(fetchOrganonRoleBrief(process.cwd(), { env: { AMH_ORGANON_ENABLED: "0" } }), "");

  const withoutBrief = renderDispatchPrompt("/tmp/hub", {
    tool: "codex",
    project: "demo",
    kind: "task",
    refId: "t-1",
    text: "Fix login bug"
  });
  assert.doesNotMatch(withoutBrief, /Organon role context:/);

  const withBrief = renderDispatchPrompt("/tmp/hub", {
    tool: "codex",
    project: "demo",
    kind: "task",
    refId: "t-1",
    text: "Fix login bug",
    organonBrief: "# Role: builder\n- Guard: npm test"
  });
  assert.match(withBrief, /Organon role context:/);
  assert.match(withBrief, /# Role: builder/);
});
