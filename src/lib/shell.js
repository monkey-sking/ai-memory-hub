// 从 src/index.js 下沉的通用工具函数（v3.0 重构 P0-2）。
// 这些函数不依赖 index.js 内部的任何其他符号，可安全复用。

import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { buildWorktreeSnapshot } from "../worktree-snapshot.js";

export const WORKTREE_LOG_LIMIT = 20;
export const WORKTREE_LOG_FORMAT = "%H%x09%h%x09%an%x09%aI%x09%s";
export const WORKTREE_LOG_ARGS = ["log", "-n", String(WORKTREE_LOG_LIMIT), `--format=${WORKTREE_LOG_FORMAT}`];

export function quoteWindowsCmdArg(value) {
  const text = String(value ?? "");
  if (!text) {
    return "\"\"";
  }
  return `"${text.replace(/"/g, "\"\"").replace(/[%^&|<>()]/g, "^$&")}"`;
}

export function escapeForWindowsCmd(value) {
  return String(value || "")
    .replace(/"/g, '""')
    .replace(/%/g, "%%");
}

export function quoteWindowsCommandArg(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`;
}

export function quoteShellArg(value) {
  const raw = String(value);
  return /\s/.test(raw) ? `"${raw.replace(/"/g, '\\"')}"` : raw;
}

export function classifyCommandPath(file) {
  const ext = path.extname(String(file || "")).toLowerCase();
  if (ext === ".exe" || ext === ".com") return "executable";
  if (ext === ".cmd") return "cmd-shim";
  if (ext === ".bat") return "cmd-script";
  if (ext === ".ps1") return "powershell-shim";
  return ext ? "file" : "native";
}

export function shellQuote(value) {
  return `'${String(value || "").replace(/'/g, "'\\''")}'`;
}

export function getRunnerDoctorWarnings(runner) {
  const warnings = [];
  if (!runner.available) {
    warnings.push(runner.sharedStateOnly
      ? "Shared-state-only: dispatch will not launch this tool directly."
      : runner.reason || "Runner is unavailable.");
    return warnings;
  }
  if (process.platform === "win32") {
    const resolved = runner.resolvedCommands || [];
    if (resolved.some((item) => classifyCommandPath(item) === "powershell-shim")) {
      warnings.push("PowerShell .ps1 shim is present in PATH; this runner resolved a safer .cmd/.exe/native command for automation.");
    }
    if (runner.commandKind === "powershell-shim") {
      warnings.push("Unsafe for automation: only a PowerShell .ps1 shim was found.");
    }
    if (runner.usesShell) {
      const promptHint = runner.promptMode === "stdin"
        ? "prompt payload remains on stdin"
        : `prompt mode remains ${runner.promptMode || "argv"}`;
      warnings.push(`Uses cmd.exe only to execute a .cmd/.bat shim; ${promptHint}.`);
    }
  }
  if (runner.promptMode && runner.promptMode !== "stdin") {
    warnings.push(`Prompt mode is ${runner.promptMode}; long prompts may need temp-file escaping.`);
  }
  return warnings;
}

export function runGit(repoDir, args) {
  const r = spawnSync("git", args, { cwd: repoDir, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(r.stderr || r.stdout || "").trim().slice(0, 300)}`);
  return r.stdout.trim();
}

export function resolveCommandPaths(commandName) {
  const name = String(commandName || "").trim();
  if (!name) {
    return [];
  }
  if (path.isAbsolute(name) || /[\\/]/.test(name)) {
    return fs.existsSync(name) ? [path.resolve(name)] : [];
  }
  if (process.platform === "win32") {
    const result = spawnSync("where.exe", [name], {
      encoding: "utf8",
      windowsHide: true
    });
    if (result.status !== 0) {
      return [];
    }
    return String(result.stdout || "")
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
  }
  // Test harnesses and cross-platform launchers may provide a Windows-style
  // PATH while running under Node on macOS/Linux. Resolve those shims without
  // requiring the host shell to understand the foreign separator.
  const foreignPath = String(process.env.PATH || "")
    .split(/[;:]/)
    .filter(Boolean);
  const foreignMatches = [];
  for (const directory of foreignPath) {
    for (const suffix of ["", ".cmd", ".exe"]) {
      const candidate = path.join(directory, `${name}${suffix}`);
      if (fs.existsSync(candidate) && !foreignMatches.includes(candidate)) {
        foreignMatches.push(candidate);
      }
    }
  }
  if (foreignMatches.length) return foreignMatches;
  const result = spawnSync("sh", ["-c", `command -v ${shellQuote(name)}`], {
    encoding: "utf8",
    windowsHide: true
  });
  if (result.status !== 0) {
    return [];
  }
  return String(result.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function commandPathPriority(file) {
  const kind = classifyCommandPath(file);
  if (kind === "executable") return 0;
  if (kind === "native") return process.platform === "win32" ? 30 : 5;
  if (kind === "cmd-shim") return 10;
  if (kind === "cmd-script") return 12;
  if (kind === "powershell-shim") return 90;
  return 50;
}

export function shouldUseShellForCommand(file) {
  if (process.platform !== "win32") {
    return false;
  }
  const kind = classifyCommandPath(file);
  return kind === "cmd-shim" || kind === "cmd-script";
}

export function buildWindowsCmdLine(command, args = []) {
  return [command, ...(args || [])].map(quoteWindowsCmdArg).join(" ");
}

let cachedGitProcessCommand = null;

export function resolveGitProcessCommand() {
  const override = String(process.env.AI_MEMORY_HUB_GIT_COMMAND || "").trim();
  const pathEnv = String(process.env.PATH || "");
  const cacheKey = `${override}\0${pathEnv}`;
  if (cachedGitProcessCommand && cachedGitProcessCommand.key === cacheKey) {
    return cachedGitProcessCommand.value;
  }
  const command = override || resolveCommandPaths("git")
    .find((file) => classifyCommandPath(file) !== "powershell-shim") || "git";
  const value = Object.freeze({
    command,
    usesShell: shouldUseShellForCommand(command)
  });
  cachedGitProcessCommand = { key: cacheKey, value };
  return value;
}

export function commandExists(commandName) {
  return resolveCommandPaths(commandName).length > 0;
}

export function choosePreferredCommandPath(paths) {
  return [...new Set((paths || []).filter(Boolean))]
    .sort((a, b) => commandPathPriority(a) - commandPathPriority(b))[0] || "";
}

export function resolveRunnerCommand(profile) {
  const candidates = profile.commandCandidates || [profile.command].filter(Boolean);
  const allPaths = [];
  for (const candidate of candidates) {
    for (const found of resolveCommandPaths(candidate)) {
      if (!allPaths.includes(found)) {
        allPaths.push(found);
      }
    }
  }
  if (process.platform === "win32" && profile.windowsExeFromCmd) {
    const found = allPaths.find((item) => classifyCommandPath(item) === "cmd-shim");
    if (found) {
      const exe = path.join(path.dirname(found), profile.windowsExeFromCmd);
      if (fs.existsSync(exe) && !allPaths.includes(exe)) {
        allPaths.push(exe);
      }
    }
  }
  const pathValue = choosePreferredCommandPath(allPaths);
  return {
    name: pathValue ? path.basename(pathValue) : "",
    path: pathValue,
    kind: pathValue ? classifyCommandPath(pathValue) : "",
    allPaths
  };
}

export function buildRunnerInvocation(runner, args = []) {
  const useCmdLauncher = process.platform === "win32" && runner.usesShell;
  const command = useCmdLauncher ? buildWindowsCmdLine(runner.command, args) : runner.command;
  const commandArgs = useCmdLauncher ? [] : args;
  return {
    command: runner.commandName || runner.command || "",
    args: args.map((arg) => String(arg)),
    commandLine: [command, ...commandArgs].filter(Boolean).join(" "),
    usesShell: useCmdLauncher
  };
}

export function runProcess(command, args, options = {}) {
  const useWindowsShellLauncher = process.platform === "win32" && options.shell;
  const spawnCommand = useWindowsShellLauncher ? buildWindowsCmdLine(command, args) : command;
  const spawnArgs = useWindowsShellLauncher ? [] : args;
  const result = spawnSync(spawnCommand, spawnArgs, {
    encoding: "utf8",
    windowsHide: true,
    shell: Boolean(options.shell)
  });
  const output = {
    ok: result.status === 0,
    exitCode: result.status ?? 1,
    stdout: result.stdout || "",
    stderr: result.stderr || "",
    command: `${command} ${args.map(quoteShellArg).join(" ")}`
  };
  if (!output.ok && !options.allowFailure) {
    throw new Error(`${command} failed (${output.exitCode}): ${output.stderr || output.stdout || result.error?.message || ""}`.trim());
  }
  return output;
}

export function runProcessAsync(command, args = [], options = {}) {
  const normalizedArgs = Array.isArray(args) ? args : [];
  const useWindowsShellLauncher = process.platform === "win32" && options.shell;
  const spawnCommand = useWindowsShellLauncher ? buildWindowsCmdLine(command, normalizedArgs) : command;
  const spawnArgs = useWindowsShellLauncher ? [] : normalizedArgs;
  const formattedCommand = `${command} ${normalizedArgs.map(quoteShellArg).join(" ")}`;

  return new Promise((resolve, reject) => {
    let settled = false;
    let stdout = "";
    let stderr = "";
    let child;

    try {
      child = spawn(spawnCommand, spawnArgs, {
        windowsHide: true,
        shell: Boolean(options.shell),
        stdio: ["ignore", "pipe", "pipe"]
      });
    } catch (error) {
      const output = {
        ok: false,
        exitCode: 1,
        stdout: "",
        stderr: error?.message || "",
        command: formattedCommand
      };
      if (options.allowFailure) {
        resolve(output);
      } else {
        reject(new Error(`${command} failed (${output.exitCode}): ${output.stderr}`.trim()));
      }
      return;
    }

    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      const output = {
        ok: false,
        exitCode: 1,
        stdout,
        stderr: stderr || error?.message || "",
        command: formattedCommand
      };
      if (options.allowFailure) {
        resolve(output);
      } else {
        reject(new Error(`${command} failed (${output.exitCode}): ${output.stderr || output.stdout}`.trim()));
      }
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      const output = {
        ok: code === 0,
        exitCode: code ?? 1,
        stdout,
        stderr,
        command: formattedCommand
      };
      if (!output.ok && !options.allowFailure) {
        reject(new Error(`${command} failed (${output.exitCode}): ${output.stderr || output.stdout}`.trim()));
        return;
      }
      resolve(output);
    });
  });
}

export function runGitCommand(repoDir, args, options = {}) {
  const git = resolveGitProcessCommand();
  return runProcess(git.command, ["-C", repoDir, ...args], {
    ...options,
    shell: git.usesShell
  });
}

export const DEFAULT_GIT_CONCURRENCY = 4;

function createConcurrencyLimiter(limit) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= limit || queue.length === 0) return;
    active += 1;
    const { fn, resolve, reject } = queue.shift();
    Promise.resolve()
      .then(fn)
      .then(resolve, reject)
      .finally(() => {
        active -= 1;
        next();
      });
  };
  return (fn) => new Promise((resolve, reject) => {
    queue.push({ fn, resolve, reject });
    next();
  });
}

const limitGitSubprocess = createConcurrencyLimiter(DEFAULT_GIT_CONCURRENCY);

export function runGitCommandAsync(repoDir, args, options = {}) {
  return limitGitSubprocess(() => {
    const git = resolveGitProcessCommand();
    return runProcessAsync(git.command, ["-C", repoDir, ...args], {
      ...options,
      shell: git.usesShell
    });
  });
}

export function collectDispatchWorktreeReviewMetadata(worktree) {
  if (!worktree?.enabled || !worktree.path) {
    return worktree || null;
  }
  const head = runGitCommand(worktree.path, ["rev-parse", "HEAD"], { allowFailure: true }).stdout.trim() || worktree.head || "";
  const status = runGitCommand(worktree.path, ["status", "--short"], { allowFailure: true }).stdout.trim();
  const diffStat = runGitCommand(worktree.path, ["diff", "--stat"], { allowFailure: true }).stdout.trim();
  return {
    ...worktree,
    head,
    diffStatus: status,
    diffStat,
    hasChanges: Boolean(status || diffStat)
  };
}

export function ensureGitIdentity(repoDir) {
  const name = runGitCommand(repoDir, ["config", "user.name"], { allowFailure: true });
  if (!name.ok || !name.stdout.trim()) {
    runGitCommand(repoDir, ["config", "user.name", "AI Memory Hub"]);
  }
  const email = runGitCommand(repoDir, ["config", "user.email"], { allowFailure: true });
  if (!email.ok || !email.stdout.trim()) {
    runGitCommand(repoDir, ["config", "user.email", "ai-memory-hub@localhost"]);
  }
}

export function inspectDashboardWorktree(worktree) {
  if (!worktree?.path || !fs.existsSync(worktree.path)) {
    return { ...worktree, exists: false };
  }
  const reviewed = collectDispatchWorktreeReviewMetadata(worktree);
  return {
    ...reviewed,
    exists: true,
    dirty: Boolean(reviewed.hasChanges)
  };
}

export function resolveGitRepositoryRoot(startDir) {
  const result = runGitCommand(startDir, ["rev-parse", "--show-toplevel"]);
  const root = result.stdout.trim();
  if (!root) {
    throw new Error("Unable to resolve git repository root for isolated dispatch worktree.");
  }
  return path.resolve(root);
}

export async function collectDashboardWorktreeAsync(worktree, options = {}) {
  if (!worktree?.path) {
    return { ...(worktree || {}), exists: false, diffStatus: "", diffStat: "", log: "" };
  }
  const accessFn = typeof options.access === "function" ? options.access : fs.promises.access;
  let exists = false;
  try {
    await accessFn(worktree.path);
    exists = true;
  } catch {
    exists = false;
  }
  if (!exists) {
    return { ...worktree, exists: false, diffStatus: "", diffStat: "", log: "" };
  }
  if (worktree.enabled === false) {
    return {
      ...worktree,
      exists: true,
      dirty: Boolean(worktree.hasChanges),
      diffStatus: worktree.diffStatus || "",
      diffStat: worktree.diffStat || "",
      log: ""
    };
  }
  const runGitAsync = typeof options.runGitAsync === "function" ? options.runGitAsync : runGitCommandAsync;
  const [headResult, statusResult, diffStatResult, logResult] = await Promise.all([
    runGitAsync(worktree.path, ["rev-parse", "HEAD"], { allowFailure: true }),
    runGitAsync(worktree.path, ["status", "--short"], { allowFailure: true }),
    runGitAsync(worktree.path, ["diff", "--stat"], { allowFailure: true }),
    runGitAsync(worktree.path, WORKTREE_LOG_ARGS, { allowFailure: true })
  ]);
  const head = String(headResult?.stdout || "").trim() || worktree.head || "";
  const status = String(statusResult?.stdout || "").trim();
  const diffStat = String(diffStatResult?.stdout || "").trim();
  const log = String(logResult?.stdout || "");
  const hasChanges = Boolean(status || diffStat);
  return {
    ...worktree,
    exists: true,
    head,
    diffStatus: status,
    diffStat,
    log,
    hasChanges,
    dirty: hasChanges
  };
}

export function snapshotDashboardWorktree(worktree) {
  if (!worktree?.path || !fs.existsSync(worktree.path)) {
    return buildWorktreeSnapshot(worktree, { exists: false });
  }
  return buildWorktreeSnapshot(worktree, {
    exists: true,
    runGit: (command) => {
      const args = command === "log" ? WORKTREE_LOG_ARGS : command.split(" ");
      return runGitCommand(worktree.path, args, { allowFailure: true }).stdout;
    }
  });
}
