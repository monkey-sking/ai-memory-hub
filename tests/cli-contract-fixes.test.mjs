import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "src", "index.js");

function runCli(memoryDir, args, extraNodeArgs = []) {
  const result = spawnSync(process.execPath, [...extraNodeArgs, cliPath, ...args], {
    cwd: repoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      AI_MEMORY_DIR: memoryDir,
    },
  });
  return result;
}

function withTempHub(fn) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amh-cli-contract-"));
  const memoryDir = path.join(tmp, "hub");
  try {
    return fn({ tmp, memoryDir });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

test("CLI starts and runs non-SQLite commands when node:sqlite and nunjucks are unavailable", () => {
  withTempHub(({ tmp, memoryDir }) => {
    const hookFile = path.join(tmp, "block-optional-modules.mjs");
    fs.writeFileSync(
      hookFile,
      [
        'import { registerHooks } from "node:module";',
        "registerHooks({",
        "  resolve(specifier, context, nextResolve) {",
        '    if (specifier === "node:sqlite" || specifier === "nunjucks") {',
        '      const err = new Error(`Blocked optional module: ${specifier}`);',
        '      err.code = "ERR_MODULE_NOT_FOUND";',
        "      throw err;",
        "    }",
        "    return nextResolve(specifier, context);",
        "  },",
        "});",
      ].join("\n"),
      "utf8"
    );

    const hookImportArg = `--import=${pathToFileURL(hookFile).href}`;
    const helpRes = runCli(memoryDir, ["help"], [hookImportArg]);
    assert.equal(helpRes.status, 0, `help should succeed without node:sqlite/nunjucks: ${helpRes.stderr}`);

    const recordRes = runCli(memoryDir, ["record", "--fleeting", "offline note"], [hookImportArg]);
    assert.equal(recordRes.status, 0, `record --fleeting should succeed without node:sqlite/nunjucks: ${recordRes.stderr}`);
    assert.match(recordRes.stdout, /Recorded memory event: .* \[fleeting\]/);

    const eventsFile = path.join(memoryDir, "inbox", "events.jsonl");
    const recorded = JSON.parse(fs.readFileSync(eventsFile, "utf8").trim().split("\n")[0]);
    assert.equal(recorded.text, "offline note");
  });
});

test("record --fleeting and search --json preserve positional arguments after boolean flags", () => {
  withTempHub(({ memoryDir }) => {
    const rec = runCli(memoryDir, ["record", "--fleeting", "my fleeting note"]);
    assert.equal(rec.status, 0, rec.stderr);
    assert.match(rec.stdout, /Recorded memory event: .* \[fleeting\]/);

    const eventsFile = path.join(memoryDir, "inbox", "events.jsonl");
    const event = JSON.parse(fs.readFileSync(eventsFile, "utf8").trim().split("\n")[0]);
    assert.equal(event.text, "my fleeting note");
    assert.equal(event.metadata?.lifecycle?.state, "fleeting");

    const recFormal = runCli(memoryDir, ["record", "--project=demo", "searchable alpha token"]);
    assert.equal(recFormal.status, 0, recFormal.stderr);

    const syncRes = runCli(memoryDir, ["sync"]);
    assert.equal(syncRes.status, 0, syncRes.stderr);

    const searchRes = runCli(memoryDir, ["search", "--json", "searchable"]);
    assert.equal(searchRes.status, 0, searchRes.stderr);
    const parsed = JSON.parse(searchRes.stdout);
    assert.ok(Array.isArray(parsed), "search --json should output a JSON array");
    assert.ok(
      parsed.some((item) => String(item.text || item.content || "").includes("searchable alpha token")),
      "search --json should find the recorded memory"
    );
  });
});

test("memory version subcommands exit with code 1 and preserve JSON error output on failure", () => {
  withTempHub(({ memoryDir }) => {
    fs.mkdirSync(memoryDir, { recursive: true });

    const statusRes = runCli(memoryDir, ["memory", "version", "status"]);
    assert.equal(statusRes.status, 1, "memory version status should exit 1 outside a git repo");
    const statusJson = JSON.parse(statusRes.stdout);
    assert.equal(statusJson.gitRepo, false);
    assert.ok(statusJson.error);

    const commitRes = runCli(memoryDir, ["memory", "version", "commit", "snapshot"]);
    assert.equal(commitRes.status, 1, "memory version commit should exit 1 outside a git repo");
    const commitJson = JSON.parse(commitRes.stdout);
    assert.equal(commitJson.ok, false);
    assert.ok(commitJson.error);

    const rollbackRes = runCli(memoryDir, ["memory", "version", "rollback", "--to", "HEAD"]);
    assert.equal(rollbackRes.status, 1, "memory version rollback should exit 1 outside a git repo");
    const rollbackJson = JSON.parse(rollbackRes.stdout);
    assert.equal(rollbackJson.ok, false);
    assert.ok(rollbackJson.error);

    const logRes = runCli(memoryDir, ["memory", "version", "log"]);
    assert.equal(logRes.status, 1, "memory version log should exit 1 outside a git repo");
    const logJson = JSON.parse(logRes.stdout);
    assert.ok(logJson.error);
  });
});

test("dispatch progress exits with code 1 and preserves JSON error output when no relay entry matches", () => {
  withTempHub(({ memoryDir }) => {
    const res = runCli(memoryDir, ["dispatch", "progress", "--ref-id", "nonexistent-ref-123"]);
    assert.equal(res.status, 1, "dispatch progress should exit 1 when no relay entry matches");
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.found, false);
    assert.equal(payload.query?.refId, "nonexistent-ref-123");
  });
});

test("task purge releases hub.lock and exits with code 1 when title confirmation fails", () => {
  withTempHub(({ memoryDir }) => {
    const addRes = runCli(memoryDir, ["task", "add", "Purge Target Task"]);
    assert.equal(addRes.status, 0, addRes.stderr);
    const created = JSON.parse(addRes.stdout);

    const cancelRes = runCli(memoryDir, ["task", "status", created.id, "cancelled"]);
    assert.equal(cancelRes.status, 0, cancelRes.stderr);

    const purgeRes = runCli(memoryDir, ["task", "purge", "--id", created.id, "--confirm", "Wrong Title"]);
    assert.equal(purgeRes.status, 1, "task purge should exit 1 on confirmation mismatch");
    const jsonMatch = purgeRes.stderr.match(/\{[\s\S]*\}/);
    assert.ok(jsonMatch, `expected JSON error payload on stderr, got: ${purgeRes.stderr}`);
    const errPayload = JSON.parse(jsonMatch[0]);
    assert.equal(errPayload.error, true);
    assert.equal(errPayload.taskId, created.id);

    const lockPath = path.join(memoryDir, "locks", "hub.lock");
    assert.equal(fs.existsSync(lockPath), false, "hub.lock must be released after failed task purge confirmation");

    const purgePositional = runCli(memoryDir, ["task", "purge", "--force", created.id, "--confirm", "Still Wrong"]);
    assert.equal(purgePositional.status, 1, "task purge --force <id> should still resolve positional id");
    assert.equal(fs.existsSync(lockPath), false, "hub.lock must be released after positional task purge failure");
  });
});
