import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

function sourceId(value) {
  return crypto.createHash("sha256").update(String(value), "utf8").digest("hex").slice(0, 16);
}

async function findSkillDirectory(root) {
  const direct = path.join(root, "SKILL.md");
  if (await fs.access(direct).then(() => true).catch(() => false)) return root;
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === ".git" || entry.name === "node_modules") continue;
    const found = await findSkillDirectory(path.join(root, entry.name));
    if (found) return found;
  }
  return null;
}

const CONTROL_OR_WHITESPACE_RE = /[\s\u0000-\u001f\u007f]/;
const WINDOWS_DRIVE_PATH_RE = /^[a-z]:[\\/]/i;
const REMOTE_OR_GIT_SOURCE_RE = /^(?:[a-z][a-z0-9+.-]*:|git@)/i;

export class SkillSourceValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = "SkillSourceValidationError";
    this.code = "INVALID_SKILL_SOURCE";
    this.statusCode = 400;
  }
}

export function validateGitSkillSource(source) {
  const value = String(source || "").trim();
  if (!value) {
    throw new SkillSourceValidationError("Skill source is required");
  }
  if (value.startsWith("-")) {
    throw new SkillSourceValidationError("Invalid Skill source: source cannot start with '-'");
  }
  if (CONTROL_OR_WHITESPACE_RE.test(value)) {
    throw new SkillSourceValidationError("Invalid Skill source: URL cannot contain whitespace or control characters");
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new SkillSourceValidationError(`Invalid Skill git source URL: ${value}`);
  }
  if (parsed.protocol !== "https:" || !parsed.hostname) {
    throw new SkillSourceValidationError(`Unsupported Skill git source protocol: only https:// URLs are allowed`);
  }
  return value;
}

export function validateGitSkillRef(ref) {
  if (ref === undefined || ref === null || ref === "") {
    return "";
  }
  if (typeof ref !== "string") {
    throw new SkillSourceValidationError("Invalid Skill git ref: ref must be a string");
  }
  if (ref.startsWith("-")) {
    throw new SkillSourceValidationError("Invalid Skill git ref: ref cannot start with '-'");
  }
  if (CONTROL_OR_WHITESPACE_RE.test(ref)) {
    throw new SkillSourceValidationError("Invalid Skill git ref: ref cannot contain whitespace or control characters");
  }
  return ref;
}

export function buildGitCloneArgs(source, work, ref = "") {
  const validatedSource = validateGitSkillSource(source);
  const validatedRef = validateGitSkillRef(ref);
  const args = ["clone", "--depth", "1"];
  if (validatedRef) {
    args.push("--branch", validatedRef);
  }
  args.push("--", validatedSource, work);
  return args;
}

export async function prepareSkillSource(memoryDir, source, { ref = "" } = {}) {
  const value = String(source || "").trim();
  if (!value) throw new SkillSourceValidationError("Skill source is required");
  if (value.startsWith("-")) {
    throw new SkillSourceValidationError("Invalid Skill source: source cannot start with '-'");
  }
  const validatedRef = validateGitSkillRef(ref);
  const resolved = path.resolve(value);
  const stat = await fs.stat(resolved).catch(() => null);
  if (stat?.isDirectory()) return { path: resolved, source: { kind: "local", location: resolved }, cleanup: async () => {} };
  if (stat?.isFile() && path.extname(resolved).toLowerCase() === ".zip") {
    const work = await fs.mkdtemp(path.join(os.tmpdir(), `amh-skill-${sourceId(resolved)}-`));
    try {
      await execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "Expand-Archive", "-LiteralPath", resolved, "-DestinationPath", work, "-Force"], { windowsHide: true });
      const skillPath = await findSkillDirectory(work);
      if (!skillPath) throw new Error(`ZIP does not contain a Skill package: ${resolved}`);
      return { path: skillPath, source: { kind: "zip", location: resolved }, cleanup: () => fs.rm(work, { recursive: true, force: true }) };
    } catch (error) {
      await fs.rm(work, { recursive: true, force: true });
      throw error;
    }
  }
  if ((!WINDOWS_DRIVE_PATH_RE.test(value) && REMOTE_OR_GIT_SOURCE_RE.test(value)) || value.endsWith(".git")) {
    const validatedSource = validateGitSkillSource(value);
    const work = await fs.mkdtemp(path.join(os.tmpdir(), `amh-skill-git-${sourceId(validatedSource)}-`));
    try {
      const args = buildGitCloneArgs(validatedSource, work, validatedRef);
      await execFileAsync("git", args, { windowsHide: true, maxBuffer: 1024 * 1024 });
      const skillPath = await findSkillDirectory(work);
      if (!skillPath) throw new Error(`Git source does not contain a Skill package: ${validatedSource}`);
      return { path: skillPath, source: { kind: "git", location: validatedSource, ref: validatedRef || "HEAD" }, cleanup: () => fs.rm(work, { recursive: true, force: true }) };
    } catch (error) {
      await fs.rm(work, { recursive: true, force: true });
      throw error;
    }
  }
  throw new SkillSourceValidationError(`Unsupported Skill source: ${value}`);
}

export async function withPreparedSkillSource(memoryDir, source, options, handler) {
  const prepared = await prepareSkillSource(memoryDir, source, options);
  try {
    return await handler(prepared);
  } finally {
    await prepared.cleanup();
  }
}
