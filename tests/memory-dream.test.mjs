import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  extractConcreteLocalPaths,
  runDreamAnalysis,
  selectDreamCandidates
} from "../src/lib/memory-dream.js";
import { buildMemoryIndex, renderBootstrapSnapshot } from "../src/lib/memory-index.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "src", "index.js");

function runCli(memoryDir, args, extraEnv = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    env: {
      ...process.env,
      AI_MEMORY_DIR: memoryDir,
      AMH_ORGANON_ENABLED: "0",
      ...extraEnv
    },
    encoding: "utf8",
    windowsHide: true
  });
}

function runCliAsync(memoryDir, args, extraEnv = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: repoRoot,
      env: {
        ...process.env,
        AI_MEMORY_DIR: memoryDir,
        AMH_ORGANON_ENABLED: "0",
        ...extraEnv
      },
      windowsHide: true
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString("utf8"); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString("utf8"); });
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

async function appendJsonl(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, JSON.stringify(value) + "\n", "utf8");
}

async function snapshotDir(rootDir) {
  const out = {};
  async function walk(dir) {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      const rel = path.relative(rootDir, full);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const content = await fs.readFile(full);
        out[rel] = crypto.createHash("sha256").update(content).digest("hex");
      }
    }
  }
  await walk(rootDir);
  return out;
}

async function withTempWorkspace(fn) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "amh-dream-test-"));
  const memoryDir = path.join(root, "hub");
  const fakeHome = path.join(root, "home");
  await fs.mkdir(memoryDir, { recursive: true });
  await fs.mkdir(fakeHome, { recursive: true });
  try {
    return await fn({ root, memoryDir, fakeHome });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("bounded incremental selection selects startup, Top-N core, recent working, and recent turns only", async () => {
  const now = new Date("2026-12-14T12:00:00.000Z");
  const recentIso = "2026-12-13T12:00:00.000Z";
  const oldIso = "2026-11-01T12:00:00.000Z";

  const records = [
    // Startup record
    {
      id: "startup-1",
      ts: oldIso,
      source: "codex",
      kind: "workflow",
      layer: "core",
      importance: 75,
      accessHeat: 0,
      project: "alpha",
      tags: ["startup"],
      text: "Startup rule for alpha repository."
    },
    // 5 core records with varying importance + accessHeat
    ...Array.from({ length: 5 }, (_, i) => ({
      id: `core-${i + 1}`,
      ts: oldIso,
      source: "codex",
      kind: "preference",
      layer: "core",
      importance: 70 + i * 2,
      accessHeat: i === 4 ? 10 : 0,
      project: "alpha",
      tags: ["core-item"],
      text: `Core rule number ${i + 1} for alpha deployment.`
    })),
    // Recent working record (within 7 days)
    {
      id: "working-recent",
      ts: recentIso,
      source: "gemini",
      kind: "project",
      layer: "working",
      importance: 55,
      accessHeat: 0,
      project: "alpha",
      tags: ["recent"],
      text: "Recent working decision on alpha cache invalidation."
    },
    // Old working record (outside 7 days -> must be excluded)
    {
      id: "working-old",
      ts: oldIso,
      source: "gemini",
      kind: "project",
      layer: "working",
      importance: 55,
      accessHeat: 0,
      project: "alpha",
      tags: ["old"],
      text: "Stale working note from over a month ago."
    },
    // Other project record (must be excluded when project filter is set)
    {
      id: "beta-core",
      ts: recentIso,
      source: "codex",
      kind: "preference",
      layer: "core",
      importance: 99,
      accessHeat: 10,
      project: "beta",
      tags: ["other"],
      text: "Core rule for beta project."
    },
    // Captured turns (must NEVER appear in candidates; recent turn appears in recentTurns)
    {
      id: "turn-recent",
      localEventId: "capture:gemini:abc:1",
      ts: recentIso,
      source: "gemini",
      kind: "turn",
      layer: "working",
      importance: 60,
      project: "",
      tags: ["auto-capture"],
      text: "User asked about alpha cache invalidation and deployment rules."
    },
    {
      id: "turn-old",
      localEventId: "capture:gemini:abc:0",
      ts: oldIso,
      source: "gemini",
      kind: "turn",
      layer: "archive",
      importance: 30,
      project: "",
      tags: ["auto-capture"],
      text: "Old conversation turn outside recent window."
    }
  ];

  const selected = selectDreamCandidates(records, {
    limit: 2,
    recentDays: 7,
    project: "alpha",
    now
  });

  const candidateIds = selected.candidates.map((c) => c.recordId);
  assert.ok(candidateIds.includes("startup-1"), "startup record should be included");
  assert.ok(candidateIds.includes("core-5"), "highest importance+heat core record should be included");
  assert.ok(candidateIds.includes("core-4"), "second highest core record should be included");
  assert.ok(!candidateIds.includes("core-1"), "lower-ranked core record beyond --limit should be excluded");
  assert.ok(candidateIds.includes("working-recent"), "recent working record should be included");
  assert.ok(!candidateIds.includes("working-old"), "working record older than recentDays should be excluded");
  assert.ok(!candidateIds.includes("beta-core"), "other project record should be excluded");
  assert.ok(!candidateIds.includes("turn-recent"), "captured turn must not enter candidates");

  assert.deepEqual(
    selected.recentTurns.map((t) => t.id),
    ["turn-recent"],
    "only recent captured turns should load as transcript evidence"
  );
});

test("extractConcreteLocalPaths skips placeholders, globs, URLs, and slash tokens while catching concrete paths", async () => {
  await withTempWorkspace(async ({ fakeHome }) => {
    const sample = [
      "Run ~/.dsh/skills/kb/kb.sh and check ~/dev/missing-repo/index.js.",
      "Skip templates like ~/dev/<repo>/run.sh, ~/.dsh/skills/.../kb.sh, ~/dev/*.sh, and $HOME/foo.",
      "Skip URLs https://example.com/Users/demo/file.js and slash prose direct/setapp.",
      "Keep macOS spaced paths like /Library/Application Support/ExampleApp/config.lcf and Chinese parens（~/.config/missing/SKILL.md）."
    ].join(" ");

    const extracted = extractConcreteLocalPaths(sample, { homeDir: fakeHome });
    const rawPaths = extracted.map((item) => item.raw);

    assert.ok(rawPaths.includes("~/.dsh/skills/kb/kb.sh"));
    assert.ok(rawPaths.includes("~/dev/missing-repo/index.js"));
    assert.ok(rawPaths.includes("/Library/Application Support/ExampleApp/config.lcf"));
    assert.ok(rawPaths.includes("~/.config/missing/SKILL.md"));
    assert.ok(!rawPaths.some((p) => p.includes("<repo>")), "placeholder <repo> must be skipped");
    assert.ok(!rawPaths.some((p) => p.includes("...")), "ellipsis path must be skipped");
    assert.ok(!rawPaths.some((p) => p.includes("*")), "glob path must be skipped");
    assert.ok(!rawPaths.some((p) => p.includes("example.com")), "URL must be skipped");
    assert.ok(!rawPaths.some((p) => p.includes("setapp")), "slash prose must be skipped");
  });
});

test("Stage 1 deterministic detectors catch stale-path, outdated-declaration, duplicate-or-conflict, bootstrap-bloat, and transcript grounding", async () => {
  await withTempWorkspace(async ({ memoryDir, fakeHome }) => {
    // Create one existing script so we verify existing paths are NOT flagged
    const existingScript = path.join(fakeHome, "scripts", "alive.sh");
    await fs.mkdir(path.dirname(existingScript), { recursive: true });
    await fs.writeFile(existingScript, "#!/bin/sh\necho ok\n", "utf8");

    // Seed live tool declaration for gemini so legacy model declaration is flagged
    await appendJsonl(path.join(memoryDir, "state", "tool-declarations.jsonl"), {
      tool: "gemini",
      by: "gemini",
      models: ["gemini-3.8-flash-high", "claude-opus-5-5-high"],
      strengths: ["architecture"],
      updatedAt: "2026-12-10T00:00:00.000Z"
    });

    const longStartupText =
      "Startup architecture checklist for payments-service: " +
      "verify idempotent webhook keys, audit schema migrations, preserve append-only ledger invariants, " +
      "check dual-write sqlite mirrors, verify fallback gateways, validate deterministic replay snapshots, " +
      "confirm structured tags, enforce immutable audit logs, verify backup retention policies, " +
      "and validate release signing artifacts before shipping any cross-tool handoff to production.";
    assert.ok(longStartupText.length > 360);

    const ledger = [
      // 1. Stale operational path -> archive (high confidence)
      {
        id: "rec-stale-op",
        ts: "2026-12-01T00:00:00.000Z",
        source: "codex",
        text: "Run ~/.dsh/skills/obsolete-kb/kb.sh after every release build to upload docs.",
        metadata: { kind: "workflow", project: "docs-ops", tags: ["kb-script"] }
      },
      // 2. Existing local path -> must NOT be flagged as stale-path
      {
        id: "rec-alive-path",
        ts: "2026-12-02T00:00:00.000Z",
        source: "codex",
        text: "Verify release checklist via ~/scripts/alive.sh before tagging.",
        metadata: { kind: "workflow", project: "docs-ops", tags: ["alive-script"] }
      },
      // 3. Outdated declaration (explicitly superseded by rec-new-gate)
      {
        id: "rec-old-gate",
        ts: "2026-10-01T00:00:00.000Z",
        source: "codex",
        text: "Only run opensource-first evaluation for large standalone projects.",
        metadata: { kind: "correction", project: "", tags: ["opensource-first", "research"] }
      },
      {
        id: "rec-new-gate",
        ts: "2026-12-07T00:00:00.000Z",
        source: "gemini",
        text: "Research-first gate expanded (supersedes narrow opensource-first scope): research before any reusable feature or UI redesign.",
        metadata: { kind: "correction", project: "", tags: ["opensource-first", "research"] }
      },
      // 4. Outdated live tool declaration (drifted legacy model list)
      {
        id: "rec-old-gemini-decl",
        ts: "2026-08-26T00:00:00.000Z",
        source: "manual",
        text: "Antigravity (gemini) 正式接入 AMH。已注册 agent、声明模型（gemini-2.5-pro、claude-sonnet-4-5）。",
        metadata: { kind: "workflow", project: "ai-memory-hub", tags: ["startup", "gemini", "integration"] }
      },
      // 5. Sibling declaration for different tool (codebuddy) -> must NOT supersede gemini
      {
        id: "rec-codebuddy-decl",
        ts: "2026-09-01T00:00:00.000Z",
        source: "manual",
        text: "CodeBuddy Code agent 正式接入 AMH。已注册 agent(codebuddy)、声明模型 deepseek-v4-flash。",
        metadata: { kind: "workflow", project: "ai-memory-hub", tags: ["codebuddy", "integration"] }
      },
      // 6. Near-duplicate pair (older should be superseded by newer)
      {
        id: "rec-dup-old",
        ts: "2026-11-10T00:00:00.000Z",
        source: "codex",
        text: "Payments webhook retries must deduplicate on unique webhook_event_id before mutating balances.",
        metadata: { kind: "workflow", project: "payments", tags: ["stripe", "webhook"] }
      },
      {
        id: "rec-dup-new",
        ts: "2026-12-05T00:00:00.000Z",
        source: "gemini",
        text: "Payments webhook retries must deduplicate on unique webhook_event_id before mutating balances in production.",
        metadata: { kind: "workflow", project: "payments", tags: ["stripe", "webhook"] }
      },
      // 7. Conflicting active core policies in same project -> review
      {
        id: "rec-conflict-old",
        ts: "2026-11-12T00:00:00.000Z",
        source: "codex",
        text: "Always enable automatic audio chime alerts during openGym workout timer countdowns.",
        metadata: { kind: "preference", project: "opengym", tags: ["audio", "timer"] }
      },
      {
        id: "rec-conflict-new",
        ts: "2026-12-10T00:00:00.000Z",
        source: "codex",
        text: "Never enable automatic audio chime alerts during openGym workout timer countdowns; keep muted.",
        metadata: { kind: "preference", project: "opengym", tags: ["audio", "timer"] }
      },
      // 8. Startup bloat (> 360 chars)
      {
        id: "rec-bloat",
        ts: "2026-12-08T00:00:00.000Z",
        source: "codex",
        text: longStartupText,
        metadata: { kind: "workflow", project: "payments", tags: ["startup"] }
      },
      // 9. Recent captured turn transcript for evidence grounding
      {
        id: "turn-grounding-1",
        localEventId: "capture:gemini:session1:0",
        ts: "2026-12-13T10:00:00.000Z",
        source: "gemini",
        text: "We deleted ~/.dsh/skills/obsolete-kb/kb.sh and migrated docs-ops to the new pipeline; also expanded opensource-first research-first gate.",
        metadata: { kind: "turn", project: "", tags: ["auto-capture"] }
      }
    ];

    const report = await runDreamAnalysis({
      ledger,
      config: { memoryDir, sync: {} },
      options: {
        homeDir: fakeHome,
        now: new Date("2026-12-14T12:00:00.000Z"),
        limit: 25,
        recentDays: 7
      }
    });

    const staleOp = report.findings.find((f) => f.recordId === "rec-stale-op" && f.type === "stale-path");
    assert.ok(staleOp, "should flag missing ~/.dsh/skills/obsolete-kb/kb.sh");
    assert.equal(staleOp.suggestedAction, "archive");
    assert.equal(staleOp.confidence, "high");
    assert.ok(staleOp.evidenceTurns.some((t) => t.id === "turn-grounding-1"), "should attach matching transcript turn");

    const aliveFinding = report.findings.find((f) => f.recordId === "rec-alive-path" && f.type === "stale-path");
    assert.equal(aliveFinding, undefined, "existing local script must not be flagged");

    const oldGate = report.findings.find((f) => f.recordId === "rec-old-gate" && f.type === "outdated-declaration");
    assert.ok(oldGate, "should detect explicitly superseded opensource-first correction");
    assert.equal(oldGate.supersededBy, "rec-new-gate");
    assert.equal(oldGate.suggestedAction, "supersede");

    const oldGemini = report.findings.find((f) => f.recordId === "rec-old-gemini-decl" && f.type === "outdated-declaration");
    assert.ok(oldGemini, "should detect live tool declaration drift for gemini");
    assert.equal(oldGemini.subtype, "stale-tool-declaration");
    assert.notEqual(oldGemini.supersededBy, "rec-codebuddy-decl", "codebuddy must not supersede gemini");

    const dupOld = report.findings.find((f) => f.recordId === "rec-dup-old" && f.type === "duplicate-or-conflict");
    assert.ok(dupOld, "should detect near-duplicate record");
    assert.equal(dupOld.subtype, "near-duplicate");
    assert.equal(dupOld.supersededBy, "rec-dup-new");
    assert.equal(dupOld.suggestedAction, "supersede");

    const conflictOld = report.findings.find((f) => f.recordId === "rec-conflict-old" && f.type === "duplicate-or-conflict");
    assert.ok(conflictOld, "should detect opposing polarity policy conflict");
    assert.equal(conflictOld.subtype, "potential-conflict");
    assert.equal(conflictOld.suggestedAction, "review");

    const bloat = report.findings.find((f) => f.recordId === "rec-bloat" && f.type === "bootstrap-bloat");
    assert.ok(bloat, "should flag startup-eligible entry > 360 chars");
    assert.equal(bloat.suggestedAction, "review");
    assert.ok(bloat.details.charLength > 360);
  });
});

test("CLI dream --dry-run touches 0 bytes, and --apply appends operations and updates BOOTSTRAP.md without mutating ledger.jsonl", async () => {
  await withTempWorkspace(async ({ memoryDir, fakeHome }) => {
    const env = { HOME: fakeHome };
    assert.equal(runCli(memoryDir, ["init"], env).status, 0);

    const inbox = path.join(memoryDir, "inbox", "events.jsonl");
    await appendJsonl(inbox, {
      id: "stale-startup-1",
      ts: "2026-12-01T00:00:00.000Z",
      source: "codex",
      text: "Startup helper script lives at ~/.dsh/skills/removed/kb.sh for ops.",
      metadata: { kind: "workflow", project: "ops", tags: ["startup", "kb"] }
    });
    await appendJsonl(inbox, {
      id: "dup-older",
      ts: "2026-12-02T00:00:00.000Z",
      source: "codex",
      text: "Always validate release artifact signatures before uploading TestFlight builds to App Store Connect.",
      metadata: { kind: "workflow", project: "release", tags: ["startup", "signing"] }
    });
    await appendJsonl(inbox, {
      id: "dup-newer",
      ts: "2026-12-10T00:00:00.000Z",
      source: "codex",
      text: "Always validate release artifact signatures before uploading TestFlight builds to App Store Connect.",
      metadata: { kind: "workflow", project: "release", tags: ["startup", "signing"] }
    });
    assert.equal(runCli(memoryDir, ["sync"], env).status, 0);

    const beforeSnapshot = await snapshotDir(memoryDir);
    const ledgerBefore = await fs.readFile(path.join(memoryDir, "memories", "ledger.jsonl"), "utf8");

    // 1. Default invocation is dry-run and must touch 0 bytes
    const dryRunRes = runCli(memoryDir, ["dream", "--json"], env);
    assert.equal(dryRunRes.status, 0, dryRunRes.stderr || dryRunRes.stdout);
    const dryReport = JSON.parse(dryRunRes.stdout);
    assert.equal(dryReport.ok, true);
    assert.equal(dryReport.dryRun, true);
    assert.equal(dryReport.apply, false);
    assert.ok(dryReport.summary.plannedOperations >= 2, "should plan archive + supersede operations");

    const afterDrySnapshot = await snapshotDir(memoryDir);
    assert.deepEqual(afterDrySnapshot, beforeSnapshot, "dry-run must modify 0 bytes in hub directory");

    // 2. --apply appends to memories/operations.jsonl, preserves ledger.jsonl, and updates BOOTSTRAP.md
    const applyRes = runCli(memoryDir, ["dream", "--apply", "--json"], env);
    assert.equal(applyRes.status, 0, applyRes.stderr || applyRes.stdout);
    const applyReport = JSON.parse(applyRes.stdout);
    assert.equal(applyReport.ok, true);
    assert.equal(applyReport.apply, true);
    assert.ok(applyReport.appliedCount >= 2);
    assert.equal(applyReport.rebuilt, true);

    const ledgerAfter = await fs.readFile(path.join(memoryDir, "memories", "ledger.jsonl"), "utf8");
    assert.equal(ledgerAfter, ledgerBefore, "dream --apply must NEVER mutate memories/ledger.jsonl");

    const opsText = await fs.readFile(path.join(memoryDir, "memories", "operations.jsonl"), "utf8");
    const ops = opsText.trim().split(/\r?\n/).map(JSON.parse);
    assert.ok(ops.some((op) => op.action === "archive" && op.source === "memory-dream"));
    assert.ok(ops.some((op) => op.action === "supersede" && op.source === "memory-dream" && op.refs?.supersededBy?.length === 1));

    const bootstrapAfter = await fs.readFile(path.join(memoryDir, "BOOTSTRAP.md"), "utf8");
    assert.doesNotMatch(bootstrapAfter, /removed\/kb\.sh/, "archived stale startup record must disappear from BOOTSTRAP.md");
    assert.match(bootstrapAfter, /## Memory Map \(On-Demand Pointers\)/, "BOOTSTRAP.md should contain Memory Map");
    assert.match(bootstrapAfter, /ai-memory-hub search "release" --limit 8/, "Memory Map should include project search pointer");

    const indexAfter = JSON.parse(await fs.readFile(path.join(memoryDir, "memories", "index.json"), "utf8"));
    const staleRecord = indexAfter.records.find((r) => r.localEventId === "stale-startup-1");
    const dupOlder = indexAfter.records.find((r) => r.localEventId === "dup-older");
    assert.equal(staleRecord?.metadata?.lifecycle?.state, "archived");
    assert.equal(dupOlder?.metadata?.lifecycle?.state, "superseded");

    // 3. Re-running --apply is idempotent (0 new operations)
    const secondApplyRes = runCli(memoryDir, ["dream", "--apply", "--json"], env);
    assert.equal(secondApplyRes.status, 0, secondApplyRes.stderr || secondApplyRes.stdout);
    const secondReport = JSON.parse(secondApplyRes.stdout);
    assert.equal(secondReport.appliedCount, 0, "second --apply run should be idempotent");
  });
});

test("CLI dream --llm calls local OpenAI-compatible gateway and degrades gracefully on failure or invalid JSON", async () => {
  await withTempWorkspace(async ({ memoryDir, fakeHome }) => {
    const env = { HOME: fakeHome };
    assert.equal(runCli(memoryDir, ["init"], env).status, 0);

    const inbox = path.join(memoryDir, "inbox", "events.jsonl");
    await appendJsonl(inbox, {
      id: "llm-cand-1",
      ts: "2026-12-01T00:00:00.000Z",
      source: "codex",
      text: "Legacy script at ~/.dsh/skills/gone/kb.sh handles release notes.",
      metadata: { kind: "workflow", project: "release", tags: ["startup"] }
    });
    await appendJsonl(inbox, {
      id: "turn-llm-1",
      localEventId: "capture:codex:s1:0",
      ts: new Date().toISOString(),
      source: "codex",
      text: "Removed legacy release notes script ~/.dsh/skills/gone/kb.sh from workspace.",
      metadata: { kind: "turn", project: "", tags: ["auto-capture"] }
    });
    assert.equal(runCli(memoryDir, ["sync"], env).status, 0);

    const ledgerLines = (await fs.readFile(path.join(memoryDir, "memories", "ledger.jsonl"), "utf8"))
      .trim()
      .split(/\r?\n/)
      .map(JSON.parse);
    const candRecord = ledgerLines.find((r) => r.localEventId === "llm-cand-1");
    assert.ok(candRecord?.id);

    // Case 1: Mock valid OpenAI-compatible HTTP server
    let receivedBody = null;
    const okServer = http.createServer(async (req, res) => {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      receivedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify([
                  {
                    recordId: candRecord.id,
                    action: "archive",
                    reason: "Confirmed removed by recent transcript evidence.",
                    evidenceTurnIds: ["turn-llm-1"]
                  }
                ])
              }
            }
          ]
        })
      );
    });

    await new Promise((resolve) => okServer.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = okServer.address();
      const gatewayUrl = `http://127.0.0.1:${port}/v1/chat/completions`;
      const res = await runCliAsync(
        memoryDir,
        ["dream", "--dry-run", "--llm", "--gateway", gatewayUrl, "--model", "mock-dream-model", "--json"],
        env
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const report = JSON.parse(res.stdout);
      assert.equal(report.llmStatus, "ok");
      assert.equal(report.llmModel, "mock-dream-model");
      assert.equal(report.llmDecisions.length, 1);
      assert.equal(report.llmDecisions[0].recordId, candRecord.id);
      assert.equal(report.llmDecisions[0].action, "archive");
      assert.equal(receivedBody?.model, "mock-dream-model");
      assert.ok(receivedBody?.messages?.[1]?.content?.includes(candRecord.id));
    } finally {
      await new Promise((resolve) => okServer.close(resolve));
    }

    // Case 2: Mock server returning invalid JSON -> graceful fallback preserving Stage 1 findings
    const badServer = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ choices: [{ message: { content: "not valid json at all" } }] }));
    });
    await new Promise((resolve) => badServer.listen(0, "127.0.0.1", resolve));
    try {
      const { port } = badServer.address();
      const res = await runCliAsync(
        memoryDir,
        ["dream", "--dry-run", "--llm", "--gateway", `http://127.0.0.1:${port}/v1/chat/completions`, "--json"],
        env
      );
      assert.equal(res.status, 0, res.stderr || res.stdout);
      const report = JSON.parse(res.stdout);
      assert.equal(report.llmStatus, "fallback");
      assert.ok(report.findings.some((f) => f.type === "stale-path"), "Stage 1 findings must remain intact on invalid LLM JSON");
    } finally {
      await new Promise((resolve) => badServer.close(resolve));
    }

    // Case 3: Unreachable gateway -> graceful fallback preserving Stage 1 findings
    const closedServer = http.createServer();
    await new Promise((resolve) => closedServer.listen(0, "127.0.0.1", resolve));
    const unreachablePort = closedServer.address().port;
    await new Promise((resolve) => closedServer.close(resolve));

    const unreachableRes = await runCliAsync(
      memoryDir,
      ["dream", "--dry-run", "--llm", "--gateway", `http://127.0.0.1:${unreachablePort}/v1/chat/completions`, "--json"],
      env
    );
    assert.equal(unreachableRes.status, 0, unreachableRes.stderr || unreachableRes.stdout);
    const unreachableReport = JSON.parse(unreachableRes.stdout);
    assert.equal(unreachableReport.llmStatus, "fallback");
    assert.ok(
      unreachableReport.findings.some((f) => f.type === "stale-path"),
      "Stage 1 findings must remain intact when gateway is unreachable"
    );
  });
});

test("renderBootstrapSnapshot renders Memory Map pointers, active layer counts, and truncates bloated startup lines", async () => {
  await withTempWorkspace(async ({ memoryDir }) => {
    const bloatedText =
      "Startup architecture policy: " +
      "never bypass verification gates or edit ledger files directly; ".repeat(10);
    assert.ok(bloatedText.length > 400);

    const ledger = [
      {
        id: "boot-1",
        ts: "2026-12-10T00:00:00.000Z",
        source: "codex",
        text: bloatedText,
        metadata: { kind: "workflow", project: "alpha-app", tags: ["startup"] }
      },
      {
        id: "work-1",
        ts: "2026-12-11T00:00:00.000Z",
        source: "gemini",
        text: "Project alpha-app uses strict TypeScript checks in CI.",
        metadata: { kind: "project", project: "alpha-app", tags: ["ci"] }
      },
      {
        id: "work-2",
        ts: "2026-12-12T00:00:00.000Z",
        source: "gemini",
        text: "Project beta-tool publishes releases with reproducible checksums.",
        metadata: { kind: "project", project: "beta-tool", tags: ["release"] }
      },
      {
        id: "arch-1",
        ts: "2026-12-09T00:00:00.000Z",
        source: "codex",
        text: "Raw capture note without high importance.",
        metadata: { kind: "raw", project: "", tags: [] }
      }
    ];

    const config = { memoryDir, sync: {} };
    const index = buildMemoryIndex(ledger, config);
    const bootstrap = renderBootstrapSnapshot(index, config);

    assert.match(bootstrap, /# AI Memory Hub Bootstrap/);
    assert.match(bootstrap, /## Startup Essentials/);
    assert.match(bootstrap, /## Memory Map \(On-Demand Pointers\)/);
    assert.match(bootstrap, /Active memory: 4 visible \(core: 1, working: 2, archive: 1; total indexed: 4\)\./);
    assert.match(bootstrap, /`alpha-app` \(2\) — `ai-memory-hub search "alpha-app" --limit 8`/);
    assert.match(bootstrap, /`beta-tool` \(1\) — `ai-memory-hub search "beta-tool" --limit 8`/);

    const startupLine = bootstrap
      .split("\n")
      .find((line) => line.includes("Startup architecture policy:"));
    assert.ok(startupLine, "startup line should render");
    assert.ok(startupLine.endsWith("..."), "bloated startup line (>360 chars) should be cleanly truncated");
    assert.ok(startupLine.length < 480, "truncated startup line including metadata should stay compact");
  });
});

test("Shared Skill Layer template includes purpose-driven recording guidance", async () => {
  await withTempWorkspace(async ({ memoryDir, fakeHome }) => {
    const res = runCli(memoryDir, ["install", "--tool", "gemini"], { HOME: fakeHome });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.match(res.stdout, /AI_MEMORY_HUB_SHARED_SKILL_LAYER v1/);
    assert.match(
      res.stdout,
      /Record by purpose, not exhaustively: skip transient repo\/git\/screen state readable directly from files; only record cross-session decisions, constraints, and verified lessons\./
    );
  });
});
