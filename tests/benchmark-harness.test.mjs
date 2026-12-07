import assert from "node:assert/strict";
import test from "node:test";
import { renderMarkdown, runBenchmark } from "../benchmarks/compare_baselines.mjs";

test("reproducible AMH baseline benchmark and trust proofs pass", () => {
  const res = runBenchmark();

  // 1. All automated trust proofs must pass strictly
  const tp = res.trust_proofs;
  assert.equal(tp.readonly_audit_zero_bytes_modified, true);
  assert.equal(tp.initial_sqlite_verify_consistent, true);
  assert.equal(tp.sqlite_drift_detected_exit_2, true);
  assert.equal(tp.sqlite_resync_recovered_exit_0, true);
  assert.equal(tp.secret_blocked_from_ledger, true);
  assert.equal(tp.human_inspectable_jsonl, true);

  // 2. Startup compaction & cross-tool recall / coordination
  const amh = res.baselines.D_amh;
  const flat = res.baselines.B_flat_markdown;
  assert.ok(amh.startup_tokens < flat.startup_tokens, "BOOTSTRAP.md should be smaller than full MEMORY.md");
  assert.ok(amh.cross_tool_hits >= 7, `Expected >=7/8 EN+CJK cross-tool FTS5 hits, got ${amh.cross_tool_hits}`);
  assert.equal(amh.handoff_hits, 3, `Expected 3/3 handoff checks, got ${JSON.stringify(amh.handoff_checks)}`);

  // 3. Honest limitation bucket must run and render transparently
  assert.equal(amh.paraphrase_details.length, 3);
  const md = renderMarkdown(res);
  assert.match(md, /A\. Single-Tool Native Memory/);
  assert.match(md, /D\. AI Memory Hub/);
  assert.match(md, /honest FTS5 limit/);
});
