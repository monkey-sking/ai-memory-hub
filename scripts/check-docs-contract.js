#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, "..");

const DEFAULT_DOC_FILES = [
  "README.md",
  "README.zh-CN.md",
  "docs/CLI.md",
  "docs/handoff-bus-sync-model.md"
];

const SHELL_FENCE_LANGS = new Set(["bash", "sh", "shell", "zsh"]);

function readText(filePath) {
  return fs.readFileSync(filePath, "utf8");
}

function extractFunctionBody(source, fnName) {
  const signatureRe = new RegExp(`(?:export\\s+)?(?:async\\s+)?function\\s+${fnName}\\s*\\([^)]*\\)\\s*\\{`);
  const match = signatureRe.exec(source);
  if (!match) return "";
  let depth = 0;
  let start = match.index + match[0].length - 1;
  for (let i = start; i < source.length; i += 1) {
    const ch = source[i];
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(start, i + 1);
      }
    }
  }
  return "";
}

function extractFlagsFromSource(source) {
  const flags = new Set();
  for (const m of source.matchAll(/(?:getOption|hasFlag|hasOption)\s*\([^,]+,\s*["'](--[a-z0-9-]+)["']\)/g)) {
    flags.add(m[1]);
  }
  return flags;
}

function extractSwitchOrIfActions(body, varNames = ["action", "subcommand", "sub"]) {
  const actions = new Set();
  for (const m of body.matchAll(/case\s+["']([a-z0-9-]+)["']\s*:/g)) {
    actions.add(m[1]);
  }
  const varPattern = varNames.join("|");
  const eqRe = new RegExp(`(?:${varPattern})\\s*===?\\s*["']([a-z0-9-]+)["']`, "g");
  for (const m of body.matchAll(eqRe)) {
    actions.add(m[1]);
  }
  const neqRe = new RegExp(`(?:${varPattern})\\s*!==?\\s*["']([a-z0-9-]+)["']`, "g");
  for (const m of body.matchAll(neqRe)) {
    actions.add(m[1]);
  }
  return actions;
}

export function loadCliContract(repoRoot) {
  const indexSource = readText(path.join(repoRoot, "src", "index.js"));
  const topCommands = new Set();
  const switchMatch = indexSource.match(/switch\s*\(command\)\s*\{([\s\S]*?)default:/);
  if (switchMatch) {
    for (const m of switchMatch[1].matchAll(/case\s+["']([^"']+)["']\s*:/g)) {
      topCommands.add(m[1]);
    }
  }

  const commandSpecs = [
    { cmd: "radio", file: "src/commands/radio.js", fn: "radioCommand" },
    { cmd: "rpc", file: "src/commands/rpc.js", fn: "rpcCommand" },
    { cmd: "role", file: "src/commands/role.js", fn: "roleCommand" },
    { cmd: "roles", file: "src/commands/role.js", fn: "roleCommand" },
    { cmd: "team", file: "src/commands/team.js", fn: "teamCommand" },
    { cmd: "teams", file: "src/commands/team.js", fn: "teamCommand" },
    { cmd: "memory", file: "src/commands/memory.js", fn: "memoryCommand" },
    { cmd: "session", file: "src/commands/session.js", fn: "sessionCommand" },
    { cmd: "recipe", file: "src/commands/recipe.js", fn: "recipeCommand" }
  ];

  const subcommands = new Map();
  const sourcesByFile = new Map();

  for (const spec of commandSpecs) {
    const absFile = path.join(repoRoot, spec.file);
    if (!fs.existsSync(absFile)) continue;
    const src = sourcesByFile.get(spec.file) ?? readText(absFile);
    sourcesByFile.set(spec.file, src);
    const body = extractFunctionBody(src, spec.fn);
    const actions = extractSwitchOrIfActions(body);
    if (actions.size > 0) {
      subcommands.set(spec.cmd, actions);
    }
  }

  // Nested subcommands & handler-level flag contracts
  const radioSrc = sourcesByFile.get("src/commands/radio.js") ?? "";
  const rpcSrc = sourcesByFile.get("src/commands/rpc.js") ?? "";
  const memorySrc = sourcesByFile.get("src/commands/memory.js") ?? "";

  const nestedSubcommands = new Map();
  const memoryOpBody = extractFunctionBody(memorySrc, "memoryOperationCommand");
  if (memoryOpBody) {
    nestedSubcommands.set("memory op", extractSwitchOrIfActions(memoryOpBody, ["action"]));
  }

  const flagContracts = new Map([
    ["radio list", extractFlagsFromSource(extractFunctionBody(radioSrc, "radioListCommand"))],
    ["rpc call", extractFlagsFromSource(extractFunctionBody(rpcSrc, "rpcCallCommand"))],
    ["rpc respond", extractFlagsFromSource(extractFunctionBody(rpcSrc, "rpcRespondCommand"))],
    ["rpc pending", extractFlagsFromSource(extractFunctionBody(rpcSrc, "rpcPendingCommand"))],
    ["memory op create", extractFlagsFromSource(memoryOpBody)]
  ]);

  return { topCommands, subcommands, nestedSubcommands, flagContracts };
}

export function loadApiRoutes(repoRoot) {
  const appSource = readText(path.join(repoRoot, "src", "commands", "app.js"));
  const exact = new Set();
  const prefixes = new Set();
  const patterns = [];

  for (const m of appSource.matchAll(/url\.pathname\s*===\s*["'](\/api\/[^"']+)["']/g)) {
    exact.add(m[1]);
  }
  for (const m of appSource.matchAll(/\[([^\]]*\/api\/[^\]]*)\]\.includes\(\s*url\.pathname\s*\)/g)) {
    for (const rm of m[1].matchAll(/["'](\/api\/[^"']+)["']/g)) {
      exact.add(rm[1]);
    }
  }
  for (const m of appSource.matchAll(/url\.pathname\.startsWith\(\s*["'](\/api\/[^"']+)["']\s*\)/g)) {
    prefixes.add(m[1]);
  }
  for (const m of appSource.matchAll(/url\.pathname\.match\(\s*\/(\^\\\/api\\\/[^/]+)\/\s*\)/g)) {
    try {
      patterns.push(new RegExp(m[1]));
    } catch {
      // ignore non-standard regex literal
    }
  }

  return { exact, prefixes, patterns };
}

function isKnownApiRoute(route, apiContract) {
  const clean = route.replace(/[?#].*$/, "").replace(/\/+$/, "") || "/";
  if (apiContract.exact.has(clean)) return true;
  for (const prefix of apiContract.prefixes) {
    if (clean.startsWith(prefix)) return true;
  }
  for (const pattern of apiContract.patterns) {
    if (pattern.test(clean)) return true;
  }
  return false;
}

export function loadRecipes(repoRoot) {
  const recipesDir = path.join(repoRoot, "recipes");
  const names = new Set();
  if (!fs.existsSync(recipesDir)) return names;
  for (const entry of fs.readdirSync(recipesDir)) {
    if (!entry.endsWith(".json")) continue;
    const stem = entry.slice(0, -".json".length);
    names.add(stem);
    try {
      const parsed = JSON.parse(readText(path.join(recipesDir, entry)));
      if (parsed && typeof parsed.name === "string" && parsed.name.trim()) {
        names.add(parsed.name.trim());
      }
    } catch {
      // ignore malformed json here; recipe validation handles schema
    }
  }
  return names;
}

function tokenizeShellCommand(commandLine) {
  const tokens = [];
  let current = "";
  let quote = "";
  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];
    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < commandLine.length) {
        current += commandLine[i + 1];
        i += 1;
      } else if (ch === quote) {
        quote = "";
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    if (ch === "#") {
      break;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function cleanToken(token) {
  return token.replace(/^\[+/, "").replace(/\]+$/, "");
}

function isPlaceholder(token) {
  return !token || token.startsWith("<") || token.startsWith("[") || token.includes("|") || token.startsWith("$");
}

function checkDocument(relPath, content, cliContract, apiContract, recipes, stats) {
  const errors = [];
  const lines = content.split(/\r?\n/);
  let inPlannedDesign = false;
  let inFence = false;
  let fenceLang = "";
  let pendingLine = "";
  let pendingStartLine = 0;

  const inspectJoinedShellLine = (rawCmd, lineNum) => {
    const trimmed = rawCmd.trim();
    if (!trimmed || trimmed.startsWith("#")) return;

    // Check curl HTTP /api/* invocations in shell blocks
    for (const urlMatch of trimmed.matchAll(/https?:\/\/[^/\s"']+(\/api\/[a-zA-Z0-9_/:.-]+)/g)) {
      const route = urlMatch[1];
      if (route.includes("*") || route.includes("<")) continue;
      stats.routesChecked += 1;
      if (!isKnownApiRoute(route, apiContract)) {
        errors.push(`${relPath}:${lineNum}: undocumented/nonexistent API route "${route}"`);
      }
    }

    const tokens = tokenizeShellCommand(trimmed);
    const binIdx = tokens.findIndex((t) => t === "ai-memory-hub" || t === "amh");
    if (binIdx === -1 || binIdx + 1 >= tokens.length) return;

    const cmdTokens = tokens.slice(binIdx + 1);
    const topCmd = cleanToken(cmdTokens[0]);
    if (isPlaceholder(topCmd) || topCmd.startsWith("-")) return;

    stats.commandsChecked += 1;
    if (!cliContract.topCommands.has(topCmd)) {
      errors.push(`${relPath}:${lineNum}: nonexistent CLI command "ai-memory-hub ${topCmd}"`);
      return;
    }

    const sub = cmdTokens.length > 1 ? cleanToken(cmdTokens[1]) : "";
    const allowedSubs = cliContract.subcommands.get(topCmd);
    if (allowedSubs && sub && !sub.startsWith("-") && !isPlaceholder(sub)) {
      if (!allowedSubs.has(sub)) {
        errors.push(`${relPath}:${lineNum}: nonexistent CLI subcommand "ai-memory-hub ${topCmd} ${sub}" (allowed: ${[...allowedSubs].sort().join(", ")})`);
        return;
      }
    }

    const sub2 = cmdTokens.length > 2 ? cleanToken(cmdTokens[2]) : "";
    const nestedKey = sub ? `${topCmd} ${sub}` : "";
    const allowedNested = cliContract.nestedSubcommands.get(nestedKey);
    if (allowedNested && sub2 && !sub2.startsWith("-") && !isPlaceholder(sub2)) {
      if (!allowedNested.has(sub2)) {
        errors.push(`${relPath}:${lineNum}: nonexistent CLI subcommand "ai-memory-hub ${nestedKey} ${sub2}" (allowed: ${[...allowedNested].sort().join(", ")})`);
        return;
      }
    }

    // Check flag contracts where defined
    const fullKey3 = sub2 ? `${topCmd} ${sub} ${sub2}` : "";
    const fullKey2 = sub ? `${topCmd} ${sub}` : "";
    const matchedFlagKey = cliContract.flagContracts.has(fullKey3)
      ? fullKey3
      : cliContract.flagContracts.has(fullKey2)
        ? fullKey2
        : "";
    if (matchedFlagKey) {
      const allowedFlags = cliContract.flagContracts.get(matchedFlagKey);
      for (const tok of cmdTokens.slice(matchedFlagKey.split(" ").length)) {
        const cleaned = cleanToken(tok);
        if (!cleaned.startsWith("--")) continue;
        const flagName = cleaned.split("=")[0];
        if (!allowedFlags.has(flagName)) {
          errors.push(`${relPath}:${lineNum}: unsupported/ignored flag "${flagName}" on "ai-memory-hub ${matchedFlagKey}" (supported: ${[...allowedFlags].sort().join(", ")})`);
        }
      }
    }

    // Check recipe references in CLI invocations
    if (topCmd === "recipe") {
      if ((sub === "show" || sub === "validate") && sub2 && !sub2.startsWith("-") && !isPlaceholder(sub2)) {
        stats.recipesChecked += 1;
        if (!recipes.has(sub2)) {
          errors.push(`${relPath}:${lineNum}: nonexistent recipe "${sub2}" (available: ${[...recipes].sort().join(", ")})`);
        }
      }
      for (let i = 0; i < cmdTokens.length - 1; i += 1) {
        if (cleanToken(cmdTokens[i]) === "--recipe") {
          const recipeName = cleanToken(cmdTokens[i + 1]);
          if (!isPlaceholder(recipeName)) {
            stats.recipesChecked += 1;
            if (!recipes.has(recipeName)) {
              errors.push(`${relPath}:${lineNum}: nonexistent recipe "${recipeName}" (available: ${[...recipes].sort().join(", ")})`);
            }
          }
        }
      }
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const lineNum = i + 1;

    if (line.includes("<!-- docs-contract:planned-design -->")) {
      inPlannedDesign = true;
      continue;
    }
    if (line.includes("<!-- /docs-contract:planned-design -->")) {
      inPlannedDesign = false;
      continue;
    }

    const fenceMatch = line.match(/^\s*```([a-zA-Z0-9_-]*)/);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceLang = fenceMatch[1].toLowerCase();
        pendingLine = "";
        pendingStartLine = 0;
      } else {
        if (pendingLine && !inPlannedDesign && SHELL_FENCE_LANGS.has(fenceLang)) {
          inspectJoinedShellLine(pendingLine, pendingStartLine);
        }
        inFence = false;
        fenceLang = "";
        pendingLine = "";
        pendingStartLine = 0;
      }
      continue;
    }

    if (inPlannedDesign) continue;

    if (inFence) {
      if (SHELL_FENCE_LANGS.has(fenceLang)) {
        const trimmedRight = line.trimEnd();
        if (trimmedRight.endsWith("\\") || trimmedRight.endsWith("^")) {
          if (!pendingLine) pendingStartLine = lineNum;
          pendingLine += `${trimmedRight.slice(0, -1)} `;
        } else {
          const full = pendingLine ? `${pendingLine}${line}` : line;
          const startNum = pendingLine ? pendingStartLine : lineNum;
          pendingLine = "";
          pendingStartLine = 0;
          inspectJoinedShellLine(full, startNum);
        }
      }
      // Also check recipe file names inside directory-tree examples (e.g., implement-and-review.json)
      for (const rm of line.matchAll(/recipes\/([a-z0-9-]+)\.json/g)) {
        stats.recipesChecked += 1;
        if (!recipes.has(rm[1])) {
          errors.push(`${relPath}:${lineNum}: nonexistent recipe file "recipes/${rm[1]}.json"`);
        }
      }
      continue;
    }

    // Outside fences: check HTTP route headings (e.g., ### GET /api/...) and backticked HTTP method + route refs
    const routeHeadingMatch = line.match(/^#{2,6}\s+(?:GET|POST|PUT|PATCH|DELETE)\s+(\/api\/[a-zA-Z0-9_/:.-]+)/);
    if (routeHeadingMatch) {
      const route = routeHeadingMatch[1];
      if (!route.includes("*") && !route.includes("<")) {
        stats.routesChecked += 1;
        if (!isKnownApiRoute(route, apiContract)) {
          errors.push(`${relPath}:${lineNum}: nonexistent HTTP API route heading "${route}"`);
        }
      }
    } else {
      for (const inlineRouteMatch of line.matchAll(/`(?:GET|POST|PUT|PATCH|DELETE)\s+(\/api\/[a-zA-Z0-9_/:.-]+)`/g)) {
        const route = inlineRouteMatch[1];
        if (route.includes("*") || route.includes("<")) continue;
        stats.routesChecked += 1;
        if (!isKnownApiRoute(route, apiContract)) {
          errors.push(`${relPath}:${lineNum}: nonexistent HTTP API route "${route}"`);
        }
      }
    }

    // Check explicit recipes/<name>.json mentions in prose
    for (const rm of line.matchAll(/recipes\/([a-z0-9-]+)\.json/g)) {
      stats.recipesChecked += 1;
      if (!recipes.has(rm[1])) {
        errors.push(`${relPath}:${lineNum}: nonexistent recipe file "recipes/${rm[1]}.json"`);
      }
    }
  }

  return errors;
}

function checkTemplates(repoRoot, stats) {
  const errors = [];
  const templatesDir = path.join(repoRoot, "templates");
  const sharedPath = path.join(templatesDir, "shared-skill-layer.md");
  if (!fs.existsSync(sharedPath)) {
    return ["templates/shared-skill-layer.md is missing"];
  }

  const sharedLayer = readText(sharedPath);
  if (!sharedLayer.includes("BOOTSTRAP.md")) {
    errors.push("templates/shared-skill-layer.md must require reading BOOTSTRAP.md at startup");
  }
  if (!sharedLayer.includes("ai-memory-hub record")) {
    errors.push("templates/shared-skill-layer.md must require CLI-based durable writes via `ai-memory-hub record`");
  }
  if (!/Never edit[^\n]*inbox\/events\.jsonl/.test(sharedLayer)) {
    errors.push("templates/shared-skill-layer.md must forbid direct edits to inbox/events.jsonl");
  }

  const directInboxWritePatterns = [
    { label: "direct append to inbox/events.jsonl", re: /(?:append|write)[^\n]*inbox\/events\.jsonl/i },
    { label: "shell redirect to inbox/events.jsonl", re: />>[^\n]*inbox\/events\.jsonl/i },
    { label: "Chinese direct append to inbox/events.jsonl", re: /追加到[^\n]*inbox\/events\.jsonl/i }
  ];

  const primaryMemoryReadPatterns = [
    { label: "MEMORY.md-first startup read", re: /^\s*(?:At the start of[^\n]*read|Read(?: the shared memory snapshot at)?|Use)\s+`?\{\{MEMORY_DIR\}\}\/MEMORY\.md`?/i },
    { label: "direct cat MEMORY.md", re: /\bcat\s+[^\n]*MEMORY\.md\b/i }
  ];

  const mdFiles = fs.readdirSync(templatesDir)
    .filter((file) => file.endsWith(".md") && file !== "shared-skill-layer.md")
    .sort();

  for (const file of mdFiles) {
    stats.templatesChecked += 1;
    const relPath = path.join("templates", file);
    const raw = readText(path.join(templatesDir, file));

    if (!raw.includes("{{SHARED_SKILL_LAYER}}")) {
      errors.push(`${relPath}: missing {{SHARED_SKILL_LAYER}} placeholder`);
    }

    const lines = raw.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const lineNum = i + 1;
      for (const rule of directInboxWritePatterns) {
        if (rule.re.test(line)) {
          errors.push(`${relPath}:${lineNum}: conflicting template rule (${rule.label})`);
        }
      }
      for (const rule of primaryMemoryReadPatterns) {
        if (rule.re.test(line)) {
          errors.push(`${relPath}:${lineNum}: conflicting template rule (${rule.label})`);
        }
      }
    }
  }

  return errors;
}

export function runDocsContractCheck({ repoRoot = DEFAULT_REPO_ROOT, docsFiles = DEFAULT_DOC_FILES } = {}) {
  const cliContract = loadCliContract(repoRoot);
  const apiContract = loadApiRoutes(repoRoot);
  const recipes = loadRecipes(repoRoot);
  const stats = {
    docsChecked: 0,
    commandsChecked: 0,
    routesChecked: 0,
    recipesChecked: 0,
    templatesChecked: 0
  };
  const errors = [];

  for (const relDoc of docsFiles) {
    const absDoc = path.join(repoRoot, relDoc);
    if (!fs.existsSync(absDoc)) continue;
    stats.docsChecked += 1;
    const content = readText(absDoc);
    errors.push(...checkDocument(relDoc, content, cliContract, apiContract, recipes, stats));
  }

  errors.push(...checkTemplates(repoRoot, stats));

  return {
    ok: errors.length === 0,
    errors,
    stats
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const result = runDocsContractCheck();
  if (!result.ok) {
    console.error(`Docs contract check failed with ${result.errors.length} violation(s):`);
    for (const err of result.errors) {
      console.error(`- ${err}`);
    }
    process.exitCode = 1;
  } else {
    const s = result.stats;
    console.log(
      `Docs contract check passed (${s.docsChecked} docs, ${s.commandsChecked} CLI commands, ${s.routesChecked} API routes, ${s.recipesChecked} recipe refs, ${s.templatesChecked} host templates).`
    );
  }
}
