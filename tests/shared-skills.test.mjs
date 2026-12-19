import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import {
  SKILL_REGISTRY_VERSION,
  hashSkillContent,
  importSharedSkill,
  listSharedSkillPackages,
  normalizeSkillId,
  readSkillPackage,
  validateSkillPackage
} from "../src/shared-skills.js";
import {
  SkillSourceValidationError,
  buildGitCloneArgs,
  prepareSkillSource,
  validateGitSkillRef,
  validateGitSkillSource
} from "../src/shared-skill-sources.js";
import { listSkills, searchSkills } from "../src/skill-registry.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = path.join(repoRoot, "src", "index.js");

async function withTempDir(fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "amh-shared-skills-"));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("normalizes safe skill ids and rejects unsafe ids", () => {
  assert.equal(normalizeSkillId("systematic-debugging"), "systematic-debugging");
  assert.throws(() => normalizeSkillId("../secret"), /skill id/i);
  assert.throws(() => normalizeSkillId("Bad Skill"), /skill id/i);
});

test("hashSkillContent is a stable sha256 digest", () => {
  const expected = `sha256:${crypto.createHash("sha256").update("hello", "utf8").digest("hex")}`;
  assert.equal(hashSkillContent("hello"), expected);
  assert.equal(hashSkillContent("hello"), hashSkillContent("hello"));
});

test("validates and imports an immutable skill package", async () => {
  await withTempDir(async (dir) => {
    const source = path.join(dir, "source", "browser");
    const memoryDir = path.join(dir, "memory");
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, "SKILL.md"), "# Browser\n\nUse the browser safely.\n", "utf8");

    const validation = await validateSkillPackage(source);
    assert.equal(validation.valid, true);
    assert.equal(validation.id, "browser");

    const imported = await importSharedSkill(memoryDir, source, { version: "1.2.0", source: { kind: "local", location: source } });
    assert.equal(imported.id, "browser");
    assert.equal(imported.version, "1.2.0");
    assert.equal(imported.registryVersion, SKILL_REGISTRY_VERSION);
    assert.match(imported.contentHash, /^sha256:/);
    assert.equal(await fs.readFile(path.join(imported.packagePath, "SKILL.md"), "utf8"), "# Browser\n\nUse the browser safely.\n");

    const listed = await listSharedSkillPackages(memoryDir);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, "browser");
    assert.deepEqual(await readSkillPackage(imported.packagePath), {
      id: "browser",
      version: "1.2.0",
      contentHash: imported.contentHash,
      packagePath: imported.packagePath
    });
  });
});

test("imports the complete skill payload including references and supporting files", async () => {
  await withTempDir(async (dir) => {
    const source = path.join(dir, "source", "research");
    const memoryDir = path.join(dir, "memory");
    await fs.mkdir(path.join(source, "references", "examples"), { recursive: true });
    await fs.writeFile(path.join(source, "SKILL.md"), "# Research\nRead the references.\n", "utf8");
    await fs.writeFile(path.join(source, "references", "guide.md"), "# Guide\n", "utf8");
    await fs.writeFile(path.join(source, "references", "examples", "sample.json"), "{\"ok\":true}\n", "utf8");
    await fs.writeFile(path.join(source, ".env"), "TOKEN=do-not-copy\n", "utf8");

    const imported = await importSharedSkill(memoryDir, source, { version: "1.0.0" });
    assert.equal(await fs.readFile(path.join(imported.packagePath, "references", "guide.md"), "utf8"), "# Guide\n");
    assert.equal(await fs.readFile(path.join(imported.packagePath, "references", "examples", "sample.json"), "utf8"), "{\"ok\":true}\n");
    await assert.rejects(() => fs.access(path.join(imported.packagePath, ".env")), { code: "ENOENT" });
  });
});

test("reimporting identical content is idempotent and conflicting content is retained", async () => {
  await withTempDir(async (dir) => {
    const source = path.join(dir, "source", "browser");
    const memoryDir = path.join(dir, "memory");
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, "SKILL.md"), "# Browser\n", "utf8");
    const first = await importSharedSkill(memoryDir, source, { version: "1.0.0" });
    const second = await importSharedSkill(memoryDir, source, { version: "1.0.0" });
    assert.equal(second.packagePath, first.packagePath);
    await fs.writeFile(path.join(source, "SKILL.md"), "# Browser changed\n", "utf8");
    const conflict = await importSharedSkill(memoryDir, source, { version: "1.0.0" });
    assert.notEqual(conflict.contentHash, first.contentHash);
    assert.equal(conflict.conflict, true);
    assert.equal((await listSharedSkillPackages(memoryDir)).length, 2);
  });
});

test("canonical registry packages are visible to the skill registry and search", async () => {
  await withTempDir(async (dir) => {
    const source = path.join(dir, "source", "browser");
    const memoryDir = path.join(dir, "memory");
    await fs.mkdir(source, { recursive: true });
    await fs.writeFile(path.join(source, "SKILL.md"), "# Browser\n\nSafe navigation.\n", "utf8");
    await importSharedSkill(memoryDir, source, { version: "1.0.0" });
    const listed = listSkills(memoryDir).filter((item) => item.source === "registry");
    assert.equal(listed.length, 1);
    assert.equal(listed[0].version, "1.0.0");
    assert.equal(searchSkills(memoryDir, "navigation").length, 1);
  });
});

test("validateGitSkillSource allows https:// URLs and rejects leading-dash flags and unsafe protocols", () => {
  assert.equal(
    validateGitSkillSource("https://github.com/example/skill-repo.git"),
    "https://github.com/example/skill-repo.git"
  );
  assert.equal(
    validateGitSkillSource("https://github.com/example/skill-repo"),
    "https://github.com/example/skill-repo"
  );

  const rejectedSources = [
    "--invalid-inert-option.git",
    "--upload-pack=touch /tmp/pwned",
    "-u",
    "http://github.com/example/skill-repo.git",
    "ssh://git@github.com/example/skill-repo.git",
    "git@github.com:example/skill-repo.git",
    "file:///tmp/repo.git",
    "git://github.com/example/skill-repo.git",
    "ext::sh -c id",
    "https://",
    "https://github.com/example/skill repo.git",
    "https://github.com/example/skill-repo.git\n--upload-pack=id"
  ];
  for (const source of rejectedSources) {
    assert.throws(
      () => validateGitSkillSource(source),
      (error) => error instanceof SkillSourceValidationError && error.code === "INVALID_SKILL_SOURCE",
      `expected rejection for source: ${source}`
    );
  }
});

test("validateGitSkillRef allows safe refs including slashes and rejects flags, whitespace, and control chars", () => {
  assert.equal(validateGitSkillRef(""), "");
  assert.equal(validateGitSkillRef(undefined), "");
  assert.equal(validateGitSkillRef("main"), "main");
  assert.equal(validateGitSkillRef("release/v1"), "release/v1");
  assert.equal(validateGitSkillRef("v1.2.3-rc.1"), "v1.2.3-rc.1");

  const rejectedRefs = [
    "-b",
    "--upload-pack=id",
    "main --upload-pack=id",
    " release/v1",
    "release/v1 ",
    "main\nfoo",
    "main\tfoo",
    "main\x00foo"
  ];
  for (const ref of rejectedRefs) {
    assert.throws(
      () => validateGitSkillRef(ref),
      (error) => error instanceof SkillSourceValidationError && error.code === "INVALID_SKILL_SOURCE",
      `expected rejection for ref: ${JSON.stringify(ref)}`
    );
  }
});

test("buildGitCloneArgs terminates git options with -- before positional arguments", () => {
  assert.deepEqual(
    buildGitCloneArgs("https://github.com/example/skill-repo.git", "/tmp/work"),
    ["clone", "--depth", "1", "--", "https://github.com/example/skill-repo.git", "/tmp/work"]
  );
  assert.deepEqual(
    buildGitCloneArgs("https://github.com/example/skill-repo.git", "/tmp/work", "release/v1"),
    ["clone", "--depth", "1", "--branch", "release/v1", "--", "https://github.com/example/skill-repo.git", "/tmp/work"]
  );
});

test("prepareSkillSource rejects injected git options and non-https URLs while keeping local directories working", async () => {
  await withTempDir(async (dir) => {
    const memoryDir = path.join(dir, "memory");
    const localSkill = path.join(dir, "local-skill");
    await fs.mkdir(localSkill, { recursive: true });
    await fs.writeFile(path.join(localSkill, "SKILL.md"), "# Local Skill\n", "utf8");

    const prepared = await prepareSkillSource(memoryDir, localSkill);
    try {
      assert.equal(prepared.source.kind, "local");
      assert.equal(prepared.path, path.resolve(localSkill));
    } finally {
      await prepared.cleanup();
    }

    await assert.rejects(
      () => prepareSkillSource(memoryDir, "--invalid-inert-option.git"),
      (error) => error instanceof SkillSourceValidationError && error.code === "INVALID_SKILL_SOURCE"
    );
    await assert.rejects(
      () => prepareSkillSource(memoryDir, "http://example.com/skill.git"),
      (error) => error instanceof SkillSourceValidationError && error.code === "INVALID_SKILL_SOURCE"
    );
    await assert.rejects(
      () => prepareSkillSource(memoryDir, "ssh://git@example.com/skill.git"),
      (error) => error instanceof SkillSourceValidationError && error.code === "INVALID_SKILL_SOURCE"
    );
    await assert.rejects(
      () => prepareSkillSource(memoryDir, "git@example.com:org/skill.git"),
      (error) => error instanceof SkillSourceValidationError && error.code === "INVALID_SKILL_SOURCE"
    );
    await assert.rejects(
      () => prepareSkillSource(memoryDir, "https://example.com/skill.git", { ref: "--upload-pack=id" }),
      (error) => error instanceof SkillSourceValidationError && error.code === "INVALID_SKILL_SOURCE"
    );
    await assert.rejects(
      () => prepareSkillSource(memoryDir, localSkill, { ref: "-evil" }),
      (error) => error instanceof SkillSourceValidationError && error.code === "INVALID_SKILL_SOURCE"
    );
  });
});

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

async function waitForAppServer(port, child) {
  const url = `http://127.0.0.1:${port}/`;
  for (let attempt = 0; attempt < 50; attempt++) {
    if (child.exitCode !== null) {
      throw new Error(`app server exited early with code ${child.exitCode}`);
    }
    try {
      const res = await fetch(url);
      if (res.ok) {
        const html = await res.text();
        const match = html.match(/<meta\s+name="amh-session-token"\s+content="([^"]+)"\s*\/?>/i);
        if (match) return match[1];
      }
    } catch {
      // retry until listening
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("app server did not start");
}

async function stopAppServer(child) {
  if (child.exitCode !== null) return;
  child.kill();
  await Promise.race([
    once(child, "exit"),
    new Promise((resolve) => setTimeout(resolve, 3000))
  ]);
}

test("POST /api/skills/install rejects cross-origin/text-plain requests and returns HTTP 400 for invalid git sources and refs", async () => {
  await withTempDir(async (dir) => {
    const memoryDir = path.join(dir, "memory");
    const init = spawnSync(process.execPath, [cliPath, "init"], {
      cwd: repoRoot,
      env: { ...process.env, AI_MEMORY_DIR: memoryDir },
      encoding: "utf8",
      windowsHide: true
    });
    assert.equal(init.status, 0, init.stderr || init.stdout);

    const localSkill = path.join(dir, "local-skill");
    await fs.mkdir(localSkill, { recursive: true });
    await fs.writeFile(path.join(localSkill, "SKILL.md"), "# Local HTTP Skill\n", "utf8");

    const port = await getFreePort();
    const child = spawn(process.execPath, [cliPath, "app", "--host", "127.0.0.1", "--port", String(port)], {
      cwd: repoRoot,
      env: { ...process.env, AI_MEMORY_DIR: memoryDir },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true
    });
    try {
      const token = await waitForAppServer(port, child);
      const authHeaders = { "x-amh-token": token };
      const endpoint = `http://127.0.0.1:${port}/api/skills/install`;

      // Cross-origin text/plain request (CSRF + git option injection vector) must be rejected before git runs
      const crossOriginRes = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Origin": "https://untrusted.example",
          "Content-Type": "text/plain",
          ...authHeaders
        },
        body: JSON.stringify({ source: "--invalid-inert-option.git" })
      });
      assert.equal(crossOriginRes.status, 403);

      // text/plain without Origin must be rejected with 415
      const textPlainRes = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "text/plain", ...authHeaders },
        body: JSON.stringify({ source: localSkill })
      });
      assert.equal(textPlainRes.status, 415);

      // Leading-dash source with application/json must return HTTP 400 without raw git error output
      const dashSourceRes = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ source: "--invalid-inert-option.git" })
      });
      assert.equal(dashSourceRes.status, 400);
      const dashSourceBody = await dashSourceRes.json();
      assert.doesNotMatch(String(dashSourceBody.error || ""), /unknown option/i);

      // Non-https protocol must return HTTP 400
      const httpSourceRes = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ source: "http://example.com/skill.git" })
      });
      assert.equal(httpSourceRes.status, 400);

      // Leading-dash ref must return HTTP 400
      const dashRefRes = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...authHeaders },
        body: JSON.stringify({ source: "https://example.com/skill.git", ref: "--upload-pack=id" })
      });
      assert.equal(dashRefRes.status, 400);

      // Same-origin local directory install with application/json still works
      const validRes = await fetch(endpoint, {
        method: "POST",
        headers: {
          "Origin": `http://127.0.0.1:${port}`,
          "Content-Type": "application/json",
          ...authHeaders
        },
        body: JSON.stringify({ source: localSkill })
      });
      assert.equal(validRes.status, 200);
      const validBody = await validRes.json();
      assert.equal(validBody.ok, true);
      assert.equal(validBody.imported.id, "local-skill");
    } finally {
      await stopAppServer(child);
    }
  });
});

test("CLI skill install rejects leading-dash sources, non-https URLs, and invalid refs without invoking git", async () => {
  await withTempDir(async (dir) => {
    const memoryDir = path.join(dir, "memory");
    const run = (args) => spawnSync(process.execPath, [cliPath, ...args], {
      cwd: repoRoot,
      env: { ...process.env, AI_MEMORY_DIR: memoryDir },
      encoding: "utf8",
      windowsHide: true
    });
    assert.equal(run(["init"]).status, 0);

    const dashSource = run(["skill", "install", "--path", "--invalid-inert-option.git"]);
    assert.notEqual(dashSource.status, 0);
    assert.doesNotMatch(dashSource.stderr, /unknown option/i);

    const dashRef = run(["skill", "install", "--path", "https://example.com/skill.git", "--ref", "--upload-pack=id"]);
    assert.notEqual(dashRef.status, 0);
    assert.match(dashRef.stderr, /Invalid Skill git ref/i);

    const httpSource = run(["skill", "install", "--path", "http://example.com/skill.git"]);
    assert.notEqual(httpSource.status, 0);
    assert.match(httpSource.stderr, /only https:\/\//i);
  });
});
