import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  memoryVersionCommitCommand,
  memoryVersionLogCommand,
  memoryVersionRollbackCommand,
  memoryVersionStatusCommand,
} from "../src/commands/memory.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "src", "index.js");

function createTempGitMemoryDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "amh-memver-sec-"));
  const memDir = path.join(root, "memory");
  fs.mkdirSync(memDir, { recursive: true });
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  execFileSync("git", ["init"], { cwd: memDir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "AMH Test"], { cwd: memDir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "amh-test@example.com"], { cwd: memDir, stdio: "pipe" });
  fs.writeFileSync(path.join(memDir, "notes.txt"), "v1\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: memDir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: memDir, stdio: "pipe" });

  return { root, memDir };
}

function makeDeps(memDir) {
  return {
    loadConfig: () => ({ memoryDir: memDir }),
    ensureHub: () => {},
  };
}

function captureLog(fn) {
  const lines = [];
  const orig = console.log;
  const origExitCode = process.exitCode;
  console.log = (...args) => lines.push(args.join(" "));
  try {
    fn();
  } finally {
    console.log = orig;
    process.exitCode = origExitCode;
  }
  return lines.join("\n");
}

function runCli(memDir, args) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd: repoRoot,
    env: { ...process.env, AI_MEMORY_DIR: memDir },
    encoding: "utf8",
  });
}

test("memory version commit treats shell metacharacters literally without executing commands", (t) => {
  const { root, memDir } = createTempGitMemoryDir(t);
  const canarySub = path.join(root, "canary-sub");
  const canaryTick = path.join(root, "canary-tick");
  const canarySemi = path.join(root, "canary-semi");

  const payload = `snapshot $(touch ${canarySub}) \`touch ${canaryTick}\`; touch ${canarySemi}\nline2 "quoted" 'single' $HOME`;
  fs.writeFileSync(path.join(memDir, "notes.txt"), "v2\n", "utf8");

  const out = captureLog(() => {
    memoryVersionCommitCommand(["--message", payload], makeDeps(memDir));
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.message, payload);

  assert.equal(fs.existsSync(canarySub), false, "command substitution must not execute");
  assert.equal(fs.existsSync(canaryTick), false, "backtick substitution must not execute");
  assert.equal(fs.existsSync(canarySemi), false, "semicolon command must not execute");

  const actualMsg = execFileSync("git", ["log", "-1", "--format=%B"], {
    cwd: memDir,
    encoding: "utf8",
  }).trimEnd();
  assert.equal(actualMsg, payload);
});

test("memory version rollback blocks shell injection and does not stash working tree on invalid target", (t) => {
  const { root, memDir } = createTempGitMemoryDir(t);
  const canary = path.join(root, "canary-rollback");

  fs.writeFileSync(path.join(memDir, "notes.txt"), "dirty-uncommitted\n", "utf8");
  const out = captureLog(() => {
    memoryVersionRollbackCommand(["--to", `HEAD; touch ${canary}; #`], makeDeps(memDir));
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.error);
  assert.equal(fs.existsSync(canary), false, "rollback target must not execute shell commands");
  assert.equal(fs.readFileSync(path.join(memDir, "notes.txt"), "utf8"), "dirty-uncommitted\n");
});

test("memory version rollback rejects leading-dash targets to block git flag injection", (t) => {
  const { memDir } = createTempGitMemoryDir(t);
  const deps = makeDeps(memDir);

  assert.throws(
    () => memoryVersionRollbackCommand(["--to", "-f"], deps),
    /must not start with '-'/i
  );
  assert.throws(
    () => memoryVersionRollbackCommand(["-f"], deps),
    /must not start with '-'/i
  );
  assert.throws(
    () => memoryVersionRollbackCommand(["--to", "--theirs"], deps),
    /Usage:/i
  );
});

test("memory version rollback succeeds for a valid commit hash", (t) => {
  const { memDir } = createTempGitMemoryDir(t);
  const deps = makeDeps(memDir);
  const v1Hash = execFileSync("git", ["rev-parse", "HEAD"], { cwd: memDir, encoding: "utf8" }).trim();

  fs.writeFileSync(path.join(memDir, "notes.txt"), "v2\n", "utf8");
  captureLog(() => memoryVersionCommitCommand(["--message", "second commit"], deps));
  assert.equal(fs.readFileSync(path.join(memDir, "notes.txt"), "utf8"), "v2\n");

  const out = captureLog(() => memoryVersionRollbackCommand(["--to", v1Hash], deps));
  const parsed = JSON.parse(out);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.rolledBackTo, v1Hash);
  assert.equal(fs.readFileSync(path.join(memDir, "notes.txt"), "utf8"), "v1\n");
});

test("memory version log rejects shell injection and non-positive-integer --limit values", (t) => {
  const { root, memDir } = createTempGitMemoryDir(t);
  const deps = makeDeps(memDir);
  const canary = path.join(root, "canary-log");

  assert.throws(
    () => memoryVersionLogCommand(["--limit", `1; touch ${canary}`], deps),
    /--limit must be a positive integer/i
  );
  assert.equal(fs.existsSync(canary), false, "log --limit must not execute shell commands");

  for (const bad of ["0", "-1", "abc", "1.5"]) {
    assert.throws(
      () => memoryVersionLogCommand(["--limit", bad], deps),
      /--limit must be a positive integer/i
    );
  }
  assert.throws(
    () => memoryVersionLogCommand(["--limit"], deps),
    /--limit requires a positive integer/i
  );
  assert.throws(
    () => memoryVersionLogCommand(["--limit", "--all"], deps),
    /--limit requires a positive integer/i
  );
});

test("memory version log and status preserve expected JSON output for valid inputs", (t) => {
  const { memDir } = createTempGitMemoryDir(t);
  const deps = makeDeps(memDir);

  fs.writeFileSync(path.join(memDir, "notes.txt"), "v2\n", "utf8");
  captureLog(() => memoryVersionCommitCommand(["--message", "second commit"], deps));

  const statusOut = captureLog(() => memoryVersionStatusCommand([], deps));
  const status = JSON.parse(statusOut);
  assert.equal(status.gitRepo, true);
  assert.equal(status.hasChanges, false);
  assert.equal(status.changedFiles, 0);
  assert.match(status.head, /^[0-9a-f]{40}$/);

  const defaultLog = JSON.parse(captureLog(() => memoryVersionLogCommand([], deps)));
  assert.equal(defaultLog.length, 2);
  assert.equal(defaultLog[0].message, "second commit");
  assert.equal(defaultLog[1].message, "initial commit");

  const limitedLog = JSON.parse(captureLog(() => memoryVersionLogCommand(["--limit", "1"], deps)));
  assert.equal(limitedLog.length, 1);
  assert.equal(limitedLog[0].message, "second commit");
});

test("CLI memory version commands create zero canary files on injection payloads", (t) => {
  const { root, memDir } = createTempGitMemoryDir(t);
  const canaryCommit = path.join(root, "cli-canary-commit");
  const canaryRollback = path.join(root, "cli-canary-rollback");
  const canaryLog = path.join(root, "cli-canary-log");

  fs.writeFileSync(path.join(memDir, "notes.txt"), "cli-change\n", "utf8");

  const commitRes = runCli(memDir, [
    "memory", "version", "commit", "--message", `snapshot $(touch ${canaryCommit})`,
  ]);
  assert.equal(commitRes.status, 0, commitRes.stderr);
  assert.equal(fs.existsSync(canaryCommit), false);

  const rollbackRes = runCli(memDir, [
    "memory", "version", "rollback", "--to", `HEAD; touch ${canaryRollback}; #`,
  ]);
  assert.equal(fs.existsSync(canaryRollback), false);
  assert.equal(JSON.parse(rollbackRes.stdout).ok, false);

  const logRes = runCli(memDir, [
    "memory", "version", "log", "--limit", `1; touch ${canaryLog}`,
  ]);
  assert.notEqual(logRes.status, 0);
  assert.equal(fs.existsSync(canaryLog), false);
});
