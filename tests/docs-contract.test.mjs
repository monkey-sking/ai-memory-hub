import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { runDocsContractCheck } from "../scripts/check-docs-contract.js";
import { renderInstallSnippet } from "../src/lib/tool-detection.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");

function copyFixtureRepo(overrides = {}) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amh-docs-contract-"));
  const dirsToLink = ["src", "recipes"];
  for (const dir of dirsToLink) {
    fs.symlinkSync(path.join(REPO_ROOT, dir), path.join(tmpDir, dir), "dir");
  }
  fs.mkdirSync(path.join(tmpDir, "docs"), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, "templates"), { recursive: true });

  for (const rel of ["README.md", "README.zh-CN.md", "docs/CLI.md", "docs/handoff-bus-sync-model.md"]) {
    const dest = path.join(tmpDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, overrides[rel] ?? fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"), "utf8");
  }
  for (const entry of fs.readdirSync(path.join(REPO_ROOT, "templates"))) {
    if (!entry.endsWith(".md")) continue;
    const rel = path.join("templates", entry);
    fs.writeFileSync(
      path.join(tmpDir, rel),
      overrides[rel] ?? fs.readFileSync(path.join(REPO_ROOT, rel), "utf8"),
      "utf8"
    );
  }
  return tmpDir;
}

test("docs contract check passes on repository docs and templates", () => {
  const result = runDocsContractCheck({ repoRoot: REPO_ROOT });
  assert.equal(result.ok, true, `Expected zero violations, got:\n${result.errors.join("\n")}`);
  assert.ok(result.stats.docsChecked >= 4);
  assert.ok(result.stats.commandsChecked > 0);
  assert.ok(result.stats.recipesChecked > 0);
  assert.equal(result.stats.templatesChecked, 12);
});

test("docs contract check fails on nonexistent CLI command, subcommand, or unsupported flag", () => {
  const fixture = copyFixtureRepo({
    "docs/CLI.md": [
      "```bash",
      "ai-memory-hub handoff start --work-id task:1",
      "ai-memory-hub radio mark-delivered --id msg-1",
      "ai-memory-hub radio list --project demo",
      "ai-memory-hub rpc send --to codex --method ping",
      "ai-memory-hub rpc respond --id req-1 --result '{}'",
      "ai-memory-hub memory op create --action annotate --record r1 --reason test --patch @p.json",
      "```"
    ].join("\n")
  });
  try {
    const result = runDocsContractCheck({ repoRoot: fixture });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("handoff")));
    assert.ok(result.errors.some((e) => e.includes("radio mark-delivered")));
    assert.ok(result.errors.some((e) => e.includes("--project")));
    assert.ok(result.errors.some((e) => e.includes("rpc send")));
    assert.ok(result.errors.some((e) => e.includes("--result")));
    assert.ok(result.errors.some((e) => e.includes("--patch")));
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test("docs contract check fails on nonexistent HTTP API route and recipe", () => {
  const fixture = copyFixtureRepo({
    "docs/CLI.md": [
      "### POST /api/handoff/start",
      "",
      "```bash",
      "ai-memory-hub recipe create --recipe implement-and-review --tools planner:claude",
      "```"
    ].join("\n")
  });
  try {
    const result = runDocsContractCheck({ repoRoot: fixture });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("/api/handoff/start")));
    assert.ok(result.errors.some((e) => e.includes("implement-and-review")));
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test("docs contract check fails when a host template instructs direct inbox/events.jsonl edits", () => {
  const fixture = copyFixtureRepo({
    "templates/CLAUDE.md": [
      "{{SHARED_SKILL_LAYER}}",
      "",
      "Append a JSON line to `{{MEMORY_DIR}}/inbox/events.jsonl`."
    ].join("\n")
  });
  try {
    const result = runDocsContractCheck({ repoRoot: fixture });
    assert.equal(result.ok, false);
    assert.ok(result.errors.some((e) => e.includes("templates/CLAUDE.md") && e.includes("inbox/events.jsonl")));
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test("all host templates render via renderInstallSnippet without conflicting direct-edit instructions", () => {
  const templatesDir = path.join(REPO_ROOT, "templates");
  const mdFiles = fs.readdirSync(templatesDir)
    .filter((file) => file.endsWith(".md") && file !== "shared-skill-layer.md")
    .sort();

  assert.equal(mdFiles.length, 12);

  for (const file of mdFiles) {
    const template = fs.readFileSync(path.join(templatesDir, file), "utf8");
    const rendered = renderInstallSnippet(
      { tool: "codex", template },
      "/tmp/amh-test-memory"
    );

    assert.ok(rendered.includes("AI_MEMORY_HUB_SHARED_SKILL_LAYER v1"), `${file}: missing rendered shared skill layer marker`);
    assert.ok(rendered.includes("/tmp/amh-test-memory/BOOTSTRAP.md"), `${file}: missing BOOTSTRAP.md startup rule`);
    assert.ok(rendered.includes("ai-memory-hub record"), `${file}: missing CLI record write rule`);
    assert.ok(!rendered.includes("{{SHARED_SKILL_LAYER}}"), `${file}: unresolved {{SHARED_SKILL_LAYER}}`);
    assert.ok(!rendered.includes("{{MEMORY_DIR}}"), `${file}: unresolved {{MEMORY_DIR}}`);
    assert.ok(!/(?:append|write|追加到)[^\n]*inbox\/events\.jsonl/i.test(rendered), `${file}: instructs direct inbox/events.jsonl edit`);
    assert.ok(!/>>[^\n]*inbox\/events\.jsonl/i.test(rendered), `${file}: redirects shell output into inbox/events.jsonl`);
    assert.ok(!/\bcat\s+[^\n]*MEMORY\.md\b/i.test(rendered), `${file}: instructs cat MEMORY.md directly`);
  }
});
