// Incremental Offline Memory Dreaming Engine (`ai-memory-hub dream`).
//
// Inspired by Anthropic's "The components of agent memory":
//   - Bounded incremental selection (startup + Top-N core + recent working) — never
//     scans/rewrites the full 8,000+ record ledger or mutates `ledger.jsonl`.
//   - Recent `kind=turn` captured transcripts serve as ground-truth evidence.
//   - Stage 1: zero-cost deterministic checks (`stale-path`, `outdated-declaration`,
//     `duplicate-or-conflict`, `bootstrap-bloat`, transcript grounding).
//   - Stage 2: optional `--llm` semantic verification via local OpenAI-compatible
//     gateway with graceful fallback.
//   - `--apply`: append-only lifecycle operations (`memories/operations.jsonl`) +
//     `rebuildMemoryOutputs`, leaving `memories/ledger.jsonl` untouched.
//
// Dependency direction: never imports `src/index.js`.

import fs from "node:fs";
import path from "node:path";
import { appendJsonl } from "../event-writer.js";
import { createId, ensureDir, userHome } from "./cli.js";
import {
  extractKeywords,
  normalizeDuplicateMemoryText,
  normalizeSearchText,
  sanitizeInlineText,
  summarizeText
} from "./format.js";
import { readEvents, readToolDeclarations } from "./io.js";
import { buildMemoryIndex } from "./memory-index.js";
import {
  getMemoryIdentityKeys,
  getMemoryRecordStableKey,
  isMemoryLifecycleVisible,
  isStartupMemoryRecord,
  normalizeList,
  normalizeMemoryKind,
  normalizeMemoryProject,
  normalizeSupersedeToken
} from "./memory-normalize.js";
import { extractCjkNgrams } from "./util.js";

export const DEFAULT_DREAM_LIMIT = 25;
export const DEFAULT_DREAM_RECENT_DAYS = 7;
export const DEFAULT_BOOTSTRAP_BLOAT_CHARS = 360;
export const DEFAULT_DREAM_GATEWAY_URL = "http://127.0.0.1:3425/v1/chat/completions";
export const DEFAULT_DREAM_MODEL = "opencode-zen-free/deepseek-v4.1-flash-free";
export const DEFAULT_DREAM_LLM_TIMEOUT_MS = 25000;

const STARTUP_RENDER_LIMIT = 8;
const MAX_RECENT_TURNS_LOADED = 250;

const GENERIC_TAGS = new Set([
  "workflow", "memory", "amh", "ai-memory-hub", "note", "project", "preference",
  "correction", "lesson", "reference", "startup", "bootstrap", "auto-capture",
  "opc", "global", "general", "shared", "rules", "rule", "safety"
]);

const GENERIC_STOP_TERMS = new Set([
  "the", "and", "for", "with", "when", "this", "that", "into", "from", "should",
  "memory", "local", "must", "never", "always", "use", "using", "only", "after",
  "before", "then", "also", "have", "been", "will", "not", "all", "are", "was",
  "can", "may", "but", "our", "your", "their", "about", "more", "most", "some",
  "user", "agent", "agents", "tool", "tools", "file", "files", "path", "project",
  "record", "records", "workflow", "rule", "rules", "default", "current", "update"
]);

const SUPERSEDE_CUE_PATTERN =
  /(?:\b(?:supersedes?|replaces?|replaced\s+by|deprecated\s+by|obsoletes?|correction\s+to)\b|更新并取代|取代旧|取代|替代旧|已作废|已废弃|废弃旧|覆盖旧|纠正旧|不再沿用)/i;

const GENERIC_IDENTIFIERS = new Set([
  "ai-memory", "ai-memory-hub", "memory-hub", "shared-memory", "auto-capture"
]);

const UPDATE_CUE_PATTERN =
  /(?:supersedes?|replaces?|更新为|更新并取代|改为|迁移至|迁移到|切换到|switched\s+to|migrated\s+to|upgraded\s+to|now\s+uses?|instead\s+of|取代|替代|不再使用|stopped\s+using)/i;

const DECLARATION_CUE_PATTERN =
  /(?:声明模型|declared?\s+models?|模型声明|已注册\s*agent|model\s+catalog|declared\s+capabilities|正式接入\s*AMH|能力声明|declare\s+--tool)/i;

const MODEL_ID_PATTERN =
  /\b(?:gemini|claude|gpt|deepseek|grok|qwen|kimi|minimax|glm|o1|o3|o4|llama|mistral)-[a-z0-9][a-z0-9._-]*/gi;

const KNOWN_TOOL_NAMES = [
  "antigravity", "gemini", "codex", "claude", "opencode", "codebuddy",
  "qclaw", "workbuddy", "marvis", "coze", "openclaw", "mimocode", "cursor", "vscode"
];

const POSITIVE_POLARITY_PATTERN =
  /(?:\b(?:always|must|enable|enabled|prefer|enforce|require|required)\b|必须|始终|开启|启用|默认使用|优先使用|直接执行)/i;

const NEGATIVE_POLARITY_PATTERN =
  /(?:\b(?:never|do\s+not|don't|forbid|forbidden|disable|disabled|avoid|stop\s+using|prohibit)\b|禁止|不要|切勿|关闭|停用|禁用|不再|不得)/i;

const PLACEHOLDER_PATH_PATTERN = /[<>*?{}[\]$]|(\{\{|\}\})|\.\.\.|…/;
const FAKE_EXAMPLE_PATH_PATTERN =
  /(?:^|\/)(?:path\/to|your-[^/]*|example(?:s)?|placeholder|sample|xxx|foo\/bar)(?:\/|$)/i;

export function isAutoCapturedTurn(record) {
  const id = String(record?.id || "");
  const localEventId = String(record?.localEventId || "");
  const kind = normalizeMemoryKind(record?.kind || record?.metadata?.kind || "note");
  const tags = normalizeList(record?.tags?.length ? record.tags : record?.metadata?.tags);
  return (
    id.startsWith("capture:") ||
    localEventId.startsWith("capture:") ||
    kind === "turn" ||
    tags.includes("auto-capture")
  );
}

export function getDreamRecordId(record) {
  return String(record?.id || record?.localEventId || "").trim();
}

function recordTimestampMs(record) {
  const parsed = Date.parse(record?.ts || record?.indexedAt || record?.createdAt || "");
  return Number.isFinite(parsed) ? parsed : 0;
}

function escapeRegExp(value) {
  return String(value || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Extract concrete local filesystem paths from a memory record while skipping
 * URLs, globs, template placeholders (`<owner>`, `...`, `$VAR`), slash-separated
 * prose tokens (`direct/setapp`), and ephemeral `/tmp` paths.
 */
export function extractConcreteLocalPaths(text, options = {}) {
  const homeDir = path.resolve(options.homeDir || userHome());
  const source = String(text || "")
    .replace(/(?:https?|file|ssh|ftp):\/\/[^\s`'"()\[\]{}<>]+/gi, " ")
    .replace(/\bgit@[^\s`'"()\[\]{}<>]+/gi, " ");

  const pathBody =
    "(?:Application Support|Mobile Documents|Group Containers|Provisioning Profiles|[^\\s`'\"()\\[\\]{}<>,，。；;：:！？（）【】《》、｢｣「」『』“”‘’])+";
  const patterns = [
    new RegExp(`(?:^|[\\s\`'"(\\[（【：:,=])(~\\/${pathBody})`, "g"),
    new RegExp(
      `(?:^|[\\s\`'"(\\[（【：:,=])(\\/(?:Users|home|Library|Applications|opt|usr\\/local)\\/${pathBody})`,
      "g"
    ),
    new RegExp(`(?:^|[\\s\`'"(\\[（【：:,=])([A-Za-z]:\\\\[^\\s\`'"()\\[\\]{}<>,，。；;：:！？（）【】《》、｢｣「」『』“”‘’]+)`, "g")
  ];

  // If tests set HOME to a temp directory outside /Users or /home (e.g. /var/folders or /tmp),
  // recognize absolute paths inside that HOME as concrete local paths too.
  if (!/^\/(?:Users|home)\//.test(homeDir) && homeDir.startsWith("/")) {
    patterns.push(
      new RegExp(`(?:^|[\\s\`'"(\\[（【：:,=])(${escapeRegExp(homeDir)}\\/${pathBody})`, "g")
    );
  }

  const seen = new Set();
  const extracted = [];

  for (const pattern of patterns) {
    let match;
    while ((match = pattern.exec(source))) {
      let raw = String(match[1] || "").trim();
      raw = raw.replace(/[.,;:!?。，；：！？'")\]}`）】【《》、｢｣「」『』“”‘’]+$/g, "").replace(/\/+$/, "");
      if (!raw || raw === "~" || raw === "~/") continue;
      if (PLACEHOLDER_PATH_PATTERN.test(raw)) continue;
      if (FAKE_EXAMPLE_PATH_PATTERN.test(raw)) continue;

      const isHomeRelative = raw.startsWith("~/");
      const resolved = isHomeRelative ? path.join(homeDir, raw.slice(2)) : raw;

      // Skip ephemeral /tmp paths unless they explicitly live under a custom test homeDir.
      if (/^\/(?:tmp|var\/tmp)\//.test(resolved) && !resolved.startsWith(homeDir + path.sep)) {
        continue;
      }

      // Enforce path specificity so generic directories like `~/dev` or `/Users/<name>`
      // are skipped unless they refer to a deeper sub-path or concrete filename.
      const hasFileExtension = /\.[a-z0-9]{1,8}$/i.test(path.basename(resolved));
      if (isHomeRelative) {
        const relSegments = raw.slice(2).split("/").filter(Boolean);
        if (relSegments.length < 2 && !hasFileExtension) continue;
      } else if (/^\/(?:Users|home)\//.test(resolved)) {
        const segments = resolved.split("/").filter(Boolean);
        if (segments.length < 3 && !hasFileExtension) continue;
      } else if (/^[A-Za-z]:\\/.test(resolved)) {
        const segments = resolved.split("\\").filter(Boolean);
        if (segments.length < 3 && !hasFileExtension) continue;
      } else {
        const segments = resolved.split("/").filter(Boolean);
        if (segments.length < 2 && !hasFileExtension) continue;
      }

      const key = resolved.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      extracted.push({ raw, resolved });
    }
  }

  return extracted;
}

function heatScore(record) {
  return Number(record.importance || 0) + Number(record.accessHeat || 0);
}

function sortByDreamPriority(a, b) {
  return (
    heatScore(b) - heatScore(a) ||
    Number(b.importance || 0) - Number(a.importance || 0) ||
    Number(b.accessHeat || 0) - Number(a.accessHeat || 0) ||
    String(b.ts || "").localeCompare(String(a.ts || ""))
  );
}

/**
 * Bounded incremental selection:
 *   (a) all visible curated startup records (`BOOTSTRAP.md` candidates)
 *   (b) Top-N (`limit`, default 25) highest-importance/access-heat visible curated `core` records
 *   (c) recent visible curated `working` records from last `recentDays` (default 7), bounded to `limit`
 * Plus bounded recent `kind=turn` transcripts as ground-truth evidence.
 */
export function selectDreamCandidates(records = [], options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : DEFAULT_DREAM_LIMIT;
  const recentDays =
    Number.isInteger(options.recentDays) && options.recentDays > 0
      ? options.recentDays
      : DEFAULT_DREAM_RECENT_DAYS;
  const projectFilter = normalizeMemoryProject(options.project || "");
  const nowMs = options.now instanceof Date ? options.now.getTime() : Date.parse(options.now || "") || Date.now();
  const cutoffMs = nowMs - recentDays * 86400000;

  const visibleCurated = [];
  const turnPool = [];

  for (const record of records) {
    if (isAutoCapturedTurn(record)) {
      const tsMs = recordTimestampMs(record);
      if (tsMs >= cutoffMs) {
        const recProject = normalizeMemoryProject(record.project || record.metadata?.project || "");
        if (!projectFilter || !recProject || recProject === projectFilter) {
          turnPool.push(record);
        }
      }
      continue;
    }
    if (!isMemoryLifecycleVisible(record)) continue;
    const recProject = normalizeMemoryProject(record.project || record.metadata?.project || "");
    if (projectFilter && recProject !== projectFilter) continue;
    visibleCurated.push(record);
  }

  const startupRecords = visibleCurated
    .filter((record) => isStartupMemoryRecord(record))
    .sort(sortByDreamPriority);

  const bootstrapKeys = new Set(
    startupRecords.slice(0, STARTUP_RENDER_LIMIT).map((record) => getMemoryRecordStableKey(record))
  );

  const topCoreRecords = visibleCurated
    .filter((record) => record.layer === "core")
    .sort(sortByDreamPriority)
    .slice(0, limit);

  const recentWorkingRecords = visibleCurated
    .filter((record) => record.layer === "working" && recordTimestampMs(record) >= cutoffMs)
    .sort((a, b) => recordTimestampMs(b) - recordTimestampMs(a) || sortByDreamPriority(a, b))
    .slice(0, limit);

  const selectedMap = new Map();
  const addCandidate = (record, bucket) => {
    const key = getMemoryRecordStableKey(record) || getDreamRecordId(record);
    if (!key) return;
    if (!selectedMap.has(key)) {
      selectedMap.set(key, {
        record,
        recordId: getDreamRecordId(record),
        stableKey: key,
        buckets: [bucket],
        inBootstrap: bootstrapKeys.has(key)
      });
    } else {
      const entry = selectedMap.get(key);
      if (!entry.buckets.includes(bucket)) {
        entry.buckets.push(bucket);
      }
      if (bootstrapKeys.has(key)) {
        entry.inBootstrap = true;
      }
    }
  };

  for (const record of startupRecords) addCandidate(record, "startup");
  for (const record of topCoreRecords) addCandidate(record, "core");
  for (const record of recentWorkingRecords) addCandidate(record, "working");

  const recentTurns = turnPool
    .sort((a, b) => recordTimestampMs(b) - recordTimestampMs(a))
    .slice(0, MAX_RECENT_TURNS_LOADED);

  return {
    candidates: [...selectedMap.values()],
    comparisonPool: visibleCurated,
    recentTurns,
    selection: {
      totalLedgerRecords: records.length,
      visibleCuratedRecords: visibleCurated.length,
      candidatesSelected: selectedMap.size,
      buckets: {
        startup: startupRecords.length,
        inBootstrap: bootstrapKeys.size,
        core: topCoreRecords.length,
        recentWorking: recentWorkingRecords.length
      },
      turnsLoaded: recentTurns.length,
      limit,
      recentDays,
      project: projectFilter || null
    }
  };
}

function extractDomainTerms(record) {
  const text = String(record?.text || "");
  const project = normalizeMemoryProject(record?.project || record?.metadata?.project || "");
  const tags = normalizeList(record?.tags?.length ? record.tags : record?.metadata?.tags);
  const rawTerms = [
    ...extractKeywords(text),
    ...tags,
    ...(project ? [project] : [])
  ];
  const terms = new Set();
  for (const term of rawTerms) {
    if (!term || GENERIC_STOP_TERMS.has(term)) continue;
    if (/^[a-z0-9_.-]+$/.test(term) && term.length < 3) continue;
    if (term.length < 2) continue;
    terms.add(term);
  }
  return terms;
}

function extractDistinctiveIdentifiers(text) {
  const normalized = normalizeSearchText(text);
  const matches = normalized.match(/\b[a-z][a-z0-9]*(?:[-_.][a-z0-9]+)+\b/g) || [];
  return new Set(
    matches.filter(
      (token) =>
        token.length >= 5 &&
        !GENERIC_TAGS.has(token) &&
        !GENERIC_IDENTIFIERS.has(token) &&
        !/^\d/.test(token)
    )
  );
}

function extractSimilarityTokens(text) {
  const normalized = normalizeDuplicateMemoryText(text);
  const latin = (normalized.match(/[a-z0-9][a-z0-9_-]{1,}/g) || []).filter(
    (token) => !GENERIC_STOP_TERMS.has(token)
  );
  const cjk = extractCjkNgrams(normalized);
  return new Set([...latin, ...cjk]);
}

function computeTextSimilarity(textA, textB) {
  const normA = normalizeDuplicateMemoryText(textA);
  const normB = normalizeDuplicateMemoryText(textB);
  if (!normA || !normB) {
    return { exact: false, containment: false, jaccard: 0, overlap: 0, intersection: 0 };
  }
  if (normA === normB && normA.length >= 20) {
    return { exact: true, containment: true, jaccard: 1, overlap: 1, intersection: 10 };
  }
  const shorter = normA.length <= normB.length ? normA : normB;
  const longer = normA.length <= normB.length ? normB : normA;
  const containment = shorter.length >= 30 && longer.includes(shorter);

  const tokensA = extractSimilarityTokens(textA);
  const tokensB = extractSimilarityTokens(textB);
  if (tokensA.size === 0 || tokensB.size === 0) {
    return {
      exact: false,
      containment,
      jaccard: containment ? shorter.length / longer.length : 0,
      overlap: containment ? 1 : 0,
      intersection: 0
    };
  }
  let intersection = 0;
  for (const token of tokensA) {
    if (tokensB.has(token)) intersection += 1;
  }
  const union = tokensA.size + tokensB.size - intersection;
  const jaccard = union > 0 ? intersection / union : 0;
  const overlap = intersection / Math.min(tokensA.size, tokensB.size);
  return {
    exact: false,
    containment,
    jaccard: containment ? Math.max(jaccard, shorter.length / longer.length) : jaccard,
    overlap: containment ? 1 : overlap,
    intersection
  };
}

function extractMentionedTools(record) {
  const tools = new Set();
  const text = normalizeSearchText(record?.text || "");
  const source = normalizeSearchText(record?.source || "");
  const tags = normalizeList(record?.tags?.length ? record.tags : record?.metadata?.tags);

  for (const tool of KNOWN_TOOL_NAMES) {
    if (source === tool || tags.includes(tool) || new RegExp(`\\b${tool}\\b`, "i").test(text)) {
      tools.add(tool);
    }
  }
  return tools;
}

function extractMentionedModels(text) {
  const matches = String(text || "").match(MODEL_ID_PATTERN) || [];
  return [...new Set(matches.map((item) => item.toLowerCase()))];
}

function hasOpposingPolarity(textA, textB) {
  const aPos = POSITIVE_POLARITY_PATTERN.test(textA);
  const aNeg = NEGATIVE_POLARITY_PATTERN.test(textA);
  const bPos = POSITIVE_POLARITY_PATTERN.test(textB);
  const bNeg = NEGATIVE_POLARITY_PATTERN.test(textB);
  return (aPos && !aNeg && bNeg) || (aNeg && !aPos && bPos);
}

function matchTranscriptEvidence(record, recentTurns, preparedTurns) {
  if (!preparedTurns.length) return [];
  const candidateTerms = extractDomainTerms(record);
  const candidateProject = normalizeMemoryProject(record.project || record.metadata?.project || "");
  const candidateIdentifiers = extractDistinctiveIdentifiers(record.text);
  if (candidateTerms.size === 0) return [];

  const matches = [];
  for (const entry of preparedTurns) {
    const matchedTerms = [];
    let score = 0;
    for (const term of candidateTerms) {
      if (entry.terms.has(term)) {
        matchedTerms.push(term);
        score += candidateIdentifiers.has(term) || term.length >= 8 ? 3 : 1;
      }
    }
    if (candidateProject && entry.project && entry.project === candidateProject) {
      score += 2;
    }
    const hasDistinctiveMatch = matchedTerms.some(
      (term) => candidateIdentifiers.has(term) || term.length >= 8
    );
    if (matchedTerms.length >= 2 || (hasDistinctiveMatch && score >= 3)) {
      matches.push({
        id: entry.id,
        localEventId: entry.localEventId,
        ts: entry.ts,
        source: entry.source,
        score,
        matchedTerms: matchedTerms.slice(0, 5),
        excerpt: entry.excerpt
      });
    }
  }

  return matches
    .sort((a, b) => b.score - a.score || String(b.ts || "").localeCompare(String(a.ts || "")))
    .slice(0, 3);
}

function detectStalePaths(candidate, options) {
  const record = candidate.record;
  const isCoreOrStartup = record.layer === "core" || candidate.buckets.includes("startup");
  if (!isCoreOrStartup) return null;

  const paths = extractConcreteLocalPaths(record.text, options);
  if (paths.length === 0) return null;

  const pathExists = typeof options.pathExists === "function" ? options.pathExists : fs.existsSync;
  const missing = [];
  const existing = [];
  for (const item of paths) {
    if (pathExists(item.resolved)) {
      existing.push(item.raw);
    } else {
      missing.push(item.raw);
    }
  }
  if (missing.length === 0) return null;

  const kind = normalizeMemoryKind(record.kind || record.metadata?.kind || "note");
  const isPureStaleOperational =
    existing.length === 0 && !["preference", "correction"].includes(kind);

  return {
    type: "stale-path",
    recordId: candidate.recordId,
    source: record.source || "unknown",
    kind,
    project: record.project || "",
    layer: record.layer || "",
    buckets: candidate.buckets,
    confidence: isPureStaleOperational ? "high" : "medium",
    suggestedAction: isPureStaleOperational ? "archive" : "review",
    reason: `References missing local path(s): ${missing.slice(0, 3).join(", ")}`,
    details: {
      missingPaths: missing,
      existingPaths: existing
    },
    excerpt: summarizeText(sanitizeInlineText(record.text), 180)
  };
}

function detectOutdatedDeclaration(candidate, comparisonPool, declarations = []) {
  const record = candidate.record;
  const isCoreOrStartup = record.layer === "core" || candidate.buckets.includes("startup");
  if (!isCoreOrStartup) return null;

  const recId = candidate.recordId;
  const recStable = candidate.stableKey;
  const recTs = recordTimestampMs(record);
  const recKind = normalizeMemoryKind(record.kind || record.metadata?.kind || "note");
  const recProject = normalizeMemoryProject(record.project || record.metadata?.project || "");
  const recSource = normalizeSearchText(record.source || "");
  const recTags = normalizeList(record.tags?.length ? record.tags : record.metadata?.tags)
    .filter((tag) => !GENERIC_TAGS.has(tag));
  const recTerms = extractDomainTerms(record);
  const recIdentifiers = extractDistinctiveIdentifiers(record.text);
  const recTools = extractMentionedTools(record);
  const recModels = extractMentionedModels(record.text);
  const isDeclarationText =
    DECLARATION_CUE_PATTERN.test(record.text || "") ||
    recTags.some((tag) => ["declare", "declaration", "models", "capabilities"].includes(tag));

  // 1. Check against newer visible curated records (superseding cues, newer declaration, or newer correction)
  let bestSuperseder = null;
  let bestSubtype = "";
  let bestConfidence = "medium";
  let bestReason = "";
  let bestScore = 0;

  for (const other of comparisonPool) {
    const otherStable = getMemoryRecordStableKey(other) || getDreamRecordId(other);
    if (otherStable === recStable) continue;
    const otherTs = recordTimestampMs(other);
    if (otherTs <= recTs) continue;

    const otherKind = normalizeMemoryKind(other.kind || other.metadata?.kind || "note");
    const otherProject = normalizeMemoryProject(other.project || other.metadata?.project || "");
    const otherSource = normalizeSearchText(other.source || "");
    const otherTags = normalizeList(other.tags?.length ? other.tags : other.metadata?.tags)
      .filter((tag) => !GENERIC_TAGS.has(tag));
    const otherTerms = extractDomainTerms(other);
    const otherIdentifiers = extractDistinctiveIdentifiers(other.text);

    const sameProject = Boolean(recProject) && recProject === otherProject;
    const sameProjectKindSource =
      sameProject && recKind === otherKind && Boolean(recSource) && recSource === otherSource;

    const sharedTags = recTags.filter((tag) => otherTags.includes(tag));
    const sharedIdentifiers = [...recIdentifiers].filter((id) => otherIdentifiers.has(id));
    let sharedTerms = 0;
    for (const term of recTerms) {
      if (recProject && term === recProject) continue;
      if (otherTerms.has(term)) sharedTerms += 1;
    }
    const minTerms = Math.min(recTerms.size, otherTerms.size);
    const termOverlap = minTerms > 0 ? sharedTerms / minTerms : 0;

    // 1a. Newer declaration record for same tool (or same (project, kind, source) without conflicting tool names)
    const otherIsDeclaration =
      DECLARATION_CUE_PATTERN.test(other.text || "") ||
      otherTags.some((tag) => ["declare", "declaration", "models", "capabilities"].includes(tag));
    if (isDeclarationText && otherIsDeclaration) {
      const otherTools = extractMentionedTools(other);
      const sharedTools = [...recTools].filter((tool) => otherTools.has(tool));
      const disjointTools = recTools.size > 0 && otherTools.size > 0 && sharedTools.length === 0;
      if (!disjointTools && (sameProjectKindSource || sharedTools.length > 0)) {
        const score = 100 + (sameProjectKindSource ? 20 : 0) + sharedTools.length * 10 + otherTs / 1e15;
        if (score > bestScore) {
          bestScore = score;
          bestSuperseder = other;
          bestSubtype = "superseded-declaration";
          bestConfidence = "high";
          bestReason = `Superseded by newer tool/model declaration record ${getDreamRecordId(other)} (${String(other.ts || "").slice(0, 10)})`;
        }
        continue;
      }
    }

    // 1b. Newer explicit superseding cue targeting this record's domain/project/tags
    const otherHasSupersedeCue = SUPERSEDE_CUE_PATTERN.test(other.text || "");
    if (otherHasSupersedeCue) {
      const aligned =
        (sameProject && (sharedTags.length >= 1 || sharedIdentifiers.length >= 1 || (sharedTerms >= 3 && termOverlap >= 0.35))) ||
        (sharedIdentifiers.length >= 1 && (recKind === otherKind || otherKind === "correction")) ||
        (sharedTags.length >= 2 && sharedTerms >= 2 && termOverlap >= 0.25);

      if (aligned) {
        const score =
          90 + sharedIdentifiers.length * 15 + sharedTags.length * 10 + termOverlap * 20 + otherTs / 1e15;
        if (score > bestScore) {
          bestScore = score;
          bestSuperseder = other;
          bestSubtype = "superseded-by-newer-record";
          bestConfidence = "high";
          bestReason = `Explicitly superseded by newer ${otherKind} record ${getDreamRecordId(other)} (${String(other.ts || "").slice(0, 10)})`;
        }
        continue;
      }
    }

    // 1c. Newer correction on same project + overlapping tags, or same (project, kind, source) update cue
    // Without an explicit supersede phrase and high overall overlap, hold as review so partial refinements
    // do not hide unrelated facts stored in the older multi-topic record.
    if (
      otherKind === "correction" &&
      sameProject &&
      ((sharedTags.length >= 2 && sharedTerms >= 2 && termOverlap >= 0.25) ||
        (sharedTags.length >= 1 && sharedIdentifiers.length >= 1))
    ) {
      const strongOverlap = termOverlap >= 0.55;
      const score = 80 + sharedTags.length * 10 + termOverlap * 20 + otherTs / 1e15;
      if (score > bestScore) {
        bestScore = score;
        bestSuperseder = other;
        bestSubtype = strongOverlap ? "superseded-by-correction" : "possible-correction-overlap";
        bestConfidence = strongOverlap ? "high" : "medium";
        bestReason = strongOverlap
          ? `Superseded by newer correction ${getDreamRecordId(other)} on project=${recProject} (shared tags: ${sharedTags.join(",")})`
          : `Possible partial overlap with newer correction ${getDreamRecordId(other)} on project=${recProject} (shared tags: ${sharedTags.join(",")}) — review before superseding`;
      }
      continue;
    }

    if (
      sameProjectKindSource &&
      UPDATE_CUE_PATTERN.test(other.text || "") &&
      sharedTerms >= 3 &&
      termOverlap >= 0.35
    ) {
      const score = 70 + sharedTags.length * 10 + termOverlap * 20 + otherTs / 1e15;
      if (score > bestScore) {
        bestScore = score;
        bestSuperseder = other;
        bestSubtype = "superseded-same-scope-update";
        bestConfidence = "high";
        bestReason = `Superseded by newer ${recSource}/${recKind} update ${getDreamRecordId(other)} in project=${recProject}`;
      }
    }
  }

  if (bestSuperseder) {
    return {
      type: "outdated-declaration",
      subtype: bestSubtype,
      recordId: recId,
      supersededBy: getDreamRecordId(bestSuperseder),
      source: record.source || "unknown",
      kind: recKind,
      project: recProject,
      layer: record.layer || "",
      buckets: candidate.buckets,
      confidence: bestConfidence,
      suggestedAction: bestConfidence === "high" ? "supersede" : "review",
      reason: bestReason,
      details: {
        supersededByTs: bestSuperseder.ts || "",
        supersededByExcerpt: summarizeText(sanitizeInlineText(bestSuperseder.text), 140)
      },
      excerpt: summarizeText(sanitizeInlineText(record.text), 180)
    };
  }

  // 2. Check against live tool-declarations registry (when record declares legacy models/integration)
  if (isDeclarationText && Array.isArray(declarations) && declarations.length > 0) {
    for (const decl of declarations) {
      const toolName = normalizeSearchText(decl?.tool || "");
      if (!toolName) continue;
      const matchesTool =
        recTools.has(toolName) ||
        (toolName === "antigravity" && recTools.has("gemini")) ||
        (toolName === "gemini" && recTools.has("antigravity"));
      if (!matchesTool) continue;

      const declTs = Date.parse(decl.updatedAt || "") || 0;
      const declModels = (Array.isArray(decl.models) ? decl.models : []).map((m) => String(m).toLowerCase());
      const missingDeclaredModels =
        declModels.length > 0 && recModels.length > 0
          ? recModels.filter((model) => !declModels.some((dm) => dm.includes(model) || model.includes(dm)))
          : [];

      if ((declTs > recTs && recTs > 0) || missingDeclaredModels.length > 0) {
        const isOperational = !["preference", "correction"].includes(recKind);
        return {
          type: "outdated-declaration",
          subtype: "stale-tool-declaration",
          recordId: recId,
          source: record.source || "unknown",
          kind: recKind,
          project: recProject,
          layer: record.layer || "",
          buckets: candidate.buckets,
          confidence: isOperational ? "high" : "medium",
          suggestedAction: isOperational ? "archive" : "review",
          reason:
            missingDeclaredModels.length > 0
              ? `Tool declaration for ${toolName} drifted: record cites ${missingDeclaredModels.join(", ")} not in live declaration (${declModels.slice(0, 4).join(", ")})`
              : `Live tool declaration for ${toolName} was updated at ${decl.updatedAt}, newer than this memory (${String(record.ts || "").slice(0, 10)})`,
          details: {
            tool: toolName,
            declarationUpdatedAt: decl.updatedAt || "",
            declaredModels: declModels,
            recordModels: recModels
          },
          excerpt: summarizeText(sanitizeInlineText(record.text), 180)
        };
      }
    }
  }

  return null;
}

function detectDuplicateOrConflict(candidate, comparisonPool) {
  const record = candidate.record;
  const recId = candidate.recordId;
  const recStable = candidate.stableKey;
  const recTs = recordTimestampMs(record);
  const recImp = Number(record.importance || 0);
  const recKind = normalizeMemoryKind(record.kind || record.metadata?.kind || "note");
  const recProject = normalizeMemoryProject(record.project || record.metadata?.project || "");
  const isCoreOrStartup = record.layer === "core" || candidate.buckets.includes("startup");

  let bestDuplicate = null;
  let bestConflict = null;

  for (const other of comparisonPool) {
    const otherStable = getMemoryRecordStableKey(other) || getDreamRecordId(other);
    if (otherStable === recStable) continue;

    // Only flag the older (or lower-priority tie-broken) record so pairs don't cancel each other out.
    const otherTs = recordTimestampMs(other);
    const otherImp = Number(other.importance || 0);
    const otherId = getDreamRecordId(other);
    const otherIsNewerOrCanonical =
      otherTs > recTs ||
      (otherTs === recTs && otherImp > recImp) ||
      (otherTs === recTs && otherImp === recImp && otherId > recId);
    if (!otherIsNewerOrCanonical) continue;

    const otherProject = normalizeMemoryProject(other.project || other.metadata?.project || "");
    const otherKind = normalizeMemoryKind(other.kind || other.metadata?.kind || "note");

    // Scope comparisons to same project (or both unscoped with same kind)
    if (recProject !== otherProject) continue;
    if (!recProject && recKind !== otherKind) continue;

    // Two tool-integration declarations for completely different tools are siblings, not duplicates.
    if (DECLARATION_CUE_PATTERN.test(record.text || "") && DECLARATION_CUE_PATTERN.test(other.text || "")) {
      const recTools = extractMentionedTools(record);
      const otherTools = extractMentionedTools(other);
      const sharedTools = [...recTools].filter((tool) => otherTools.has(tool));
      if (recTools.size > 0 && otherTools.size > 0 && sharedTools.length === 0) {
        continue;
      }
    }

    const sim = computeTextSimilarity(record.text, other.text);
    const otherIsCoreOrStartup = other.layer === "core" || isStartupMemoryRecord(other);
    const opposing =
      recProject &&
      isCoreOrStartup &&
      otherIsCoreOrStartup &&
      sim.intersection >= 4 &&
      (sim.jaccard >= 0.3 || sim.overlap >= 0.45) &&
      hasOpposingPolarity(record.text || "", other.text || "");

    // Check opposing policy polarity BEFORE near-duplicate so "Always X" vs "Never X"
    // surfaces as a conflict for review instead of being misclassified as a duplicate.
    if (opposing) {
      if (!bestConflict || sim.jaccard > bestConflict.similarity) {
        bestConflict = {
          type: "duplicate-or-conflict",
          subtype: "potential-conflict",
          recordId: recId,
          supersededBy: otherId,
          source: record.source || "unknown",
          kind: recKind,
          project: recProject,
          layer: record.layer || "",
          buckets: candidate.buckets,
          confidence: "medium",
          suggestedAction: "review",
          similarity: Number(sim.jaccard.toFixed(3)),
          reason: `Potential policy conflict with newer active record ${otherId} in project=${recProject} (overlap=${sim.overlap.toFixed(2)})`,
          details: {
            similarity: Number(sim.jaccard.toFixed(3)),
            overlap: Number(sim.overlap.toFixed(3)),
            supersededByTs: other.ts || "",
            supersededByExcerpt: summarizeText(sanitizeInlineText(other.text), 140)
          },
          excerpt: summarizeText(sanitizeInlineText(record.text), 180)
        };
      }
      continue;
    }

    const isNearDuplicate =
      sim.exact ||
      sim.containment ||
      (sim.jaccard >= 0.72 && sim.intersection >= 5);

    if (isNearDuplicate) {
      const highConf = sim.exact || sim.containment || sim.jaccard >= 0.8;
      if (!bestDuplicate || sim.jaccard > bestDuplicate.similarity) {
        bestDuplicate = {
          type: "duplicate-or-conflict",
          subtype: "near-duplicate",
          recordId: recId,
          supersededBy: otherId,
          source: record.source || "unknown",
          kind: recKind,
          project: recProject,
          layer: record.layer || "",
          buckets: candidate.buckets,
          confidence: highConf ? "high" : "medium",
          suggestedAction: highConf ? "supersede" : "review",
          similarity: Number(sim.jaccard.toFixed(3)),
          reason: `Near-duplicate of newer record ${otherId} (similarity=${sim.jaccard.toFixed(2)})`,
          details: {
            exact: sim.exact,
            containment: sim.containment,
            similarity: Number(sim.jaccard.toFixed(3)),
            supersededByTs: other.ts || "",
            supersededByExcerpt: summarizeText(sanitizeInlineText(other.text), 140)
          },
          excerpt: summarizeText(sanitizeInlineText(record.text), 180)
        };
      }
      continue;
    }
  }

  return bestDuplicate || bestConflict;
}

function detectBootstrapBloat(candidate, options = {}) {
  if (!candidate.buckets.includes("startup")) return null;
  const threshold =
    Number.isInteger(options.bootstrapBloatChars) && options.bootstrapBloatChars > 0
      ? options.bootstrapBloatChars
      : DEFAULT_BOOTSTRAP_BLOAT_CHARS;
  const record = candidate.record;
  const cleanLength = sanitizeInlineText(record.text).length;
  if (cleanLength <= threshold) return null;

  return {
    type: "bootstrap-bloat",
    recordId: candidate.recordId,
    source: record.source || "unknown",
    kind: normalizeMemoryKind(record.kind || record.metadata?.kind || "note"),
    project: record.project || "",
    layer: record.layer || "",
    buckets: candidate.buckets,
    confidence: "medium",
    suggestedAction: "review",
    reason: `Startup-eligible memory is ${cleanLength} chars (> ${threshold}); trim to a concise pointer or move detail to on-demand search`,
    details: {
      charLength: cleanLength,
      threshold,
      inBootstrap: candidate.inBootstrap
    },
    excerpt: summarizeText(sanitizeInlineText(record.text), 180)
  };
}

export function runDeterministicDreamChecks({
  candidates = [],
  comparisonPool = [],
  recentTurns = [],
  declarations = [],
  options = {}
}) {
  const preparedTurns = recentTurns.map((turn) => ({
    id: getDreamRecordId(turn),
    localEventId: turn.localEventId || "",
    ts: turn.ts || "",
    source: turn.source || "unknown",
    project: normalizeMemoryProject(turn.project || turn.metadata?.project || ""),
    terms: extractDomainTerms(turn),
    excerpt: summarizeText(sanitizeInlineText(turn.text), 180)
  }));

  const findings = [];
  const evidenceByRecord = new Map();

  for (const candidate of candidates) {
    const evidenceTurns = matchTranscriptEvidence(candidate.record, recentTurns, preparedTurns);
    evidenceByRecord.set(candidate.recordId, evidenceTurns);

    const candidateFindings = [
      detectStalePaths(candidate, options),
      detectOutdatedDeclaration(candidate, comparisonPool, declarations),
      detectDuplicateOrConflict(candidate, comparisonPool),
      detectBootstrapBloat(candidate, options)
    ].filter(Boolean);

    for (const finding of candidateFindings) {
      findings.push({
        ...finding,
        evidenceTurns
      });
    }
  }

  return {
    findings,
    evidenceByRecord
  };
}

function stripJsonCodeFences(rawText) {
  const trimmed = String(rawText || "").trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  if (fenced) return fenced[1].trim();
  const arrayStart = trimmed.indexOf("[");
  const arrayEnd = trimmed.lastIndexOf("]");
  if (arrayStart !== -1 && arrayEnd > arrayStart) {
    return trimmed.slice(arrayStart, arrayEnd + 1);
  }
  return trimmed;
}

function parseLlmDreamDecisions(rawContent, validRecordIds, validKnownIds) {
  const cleaned = stripJsonCodeFences(rawContent);
  const parsed = JSON.parse(cleaned);
  const items = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.recommendations)
      ? parsed.recommendations
      : Array.isArray(parsed?.decisions)
        ? parsed.decisions
        : Array.isArray(parsed?.items)
          ? parsed.items
          : null;
  if (!items) {
    throw new Error("LLM response JSON is not an array of decision objects");
  }

  const validActions = new Set(["keep", "supersede", "archive", "review"]);
  const decisions = [];
  for (const item of items) {
    if (!item || typeof item !== "object") continue;
    const recordId = String(item.recordId || "").trim();
    const rawAction = String(item.action || "").trim().toLowerCase();
    const reason = sanitizeInlineText(item.reason || "");
    if (!recordId || !validRecordIds.has(recordId) || !validActions.has(rawAction)) {
      continue;
    }
    let action = rawAction;
    let supersededBy = item.supersededBy ? String(item.supersededBy).trim() : "";
    if (action === "supersede") {
      if (!supersededBy || supersededBy === recordId || !validKnownIds.has(supersededBy)) {
        action = "review";
        supersededBy = "";
      }
    }
    const evidenceTurnIds = Array.isArray(item.evidenceTurnIds)
      ? item.evidenceTurnIds.map((id) => String(id || "").trim()).filter(Boolean).slice(0, 5)
      : [];
    decisions.push({
      recordId,
      action,
      reason: reason || `LLM verdict: ${action}`,
      ...(supersededBy ? { supersededBy } : {}),
      ...(evidenceTurnIds.length ? { evidenceTurnIds } : {})
    });
  }
  return decisions;
}

export async function runLlmDreamPass({
  candidates = [],
  comparisonPool = [],
  findings = [],
  evidenceByRecord = new Map(),
  options = {}
}) {
  const gatewayUrl =
    options.gatewayUrl || process.env.AMH_DREAM_GATEWAY_URL || DEFAULT_DREAM_GATEWAY_URL;
  const model = options.model || process.env.AMH_DREAM_MODEL || DEFAULT_DREAM_MODEL;
  const timeoutMs =
    Number.isInteger(options.timeoutMs) && options.timeoutMs > 0
      ? options.timeoutMs
      : DEFAULT_DREAM_LLM_TIMEOUT_MS;
  const fetchImpl = typeof options.fetchImpl === "function" ? options.fetchImpl : fetch;

  if (candidates.length === 0) {
    return {
      llmStatus: "skipped",
      llmModel: model,
      llmGateway: gatewayUrl,
      llmDecisions: [],
      llmNote: "No candidates selected for LLM verification."
    };
  }

  const findingsByRecord = new Map();
  for (const finding of findings) {
    const list = findingsByRecord.get(finding.recordId) || [];
    list.push({
      type: finding.type,
      subtype: finding.subtype || "",
      suggestedAction: finding.suggestedAction,
      confidence: finding.confidence,
      supersededBy: finding.supersededBy || "",
      reason: finding.reason
    });
    findingsByRecord.set(finding.recordId, list);
  }

  const compactCandidates = candidates.map((candidate) => ({
    recordId: candidate.recordId,
    ts: candidate.record.ts || "",
    source: candidate.record.source || "unknown",
    kind: normalizeMemoryKind(candidate.record.kind || candidate.record.metadata?.kind || "note"),
    project: candidate.record.project || "",
    tags: (candidate.record.tags || []).slice(0, 8),
    layer: candidate.record.layer || "",
    buckets: candidate.buckets,
    text: summarizeText(sanitizeInlineText(candidate.record.text), 500),
    deterministicFindings: findingsByRecord.get(candidate.recordId) || [],
    evidenceTurns: (evidenceByRecord.get(candidate.recordId) || []).map((t) => ({
      turnId: t.id,
      ts: t.ts,
      source: t.source,
      excerpt: t.excerpt
    }))
  }));

  const systemPrompt = [
    "You are an offline memory consolidation auditor for AI Memory Hub (AMH).",
    "Review the bounded memory candidates, their deterministic Stage-1 findings, and matching recent conversation transcript snippets.",
    "Return ONLY a strict JSON array (no markdown fences, no commentary) where each object has:",
    '{ "recordId": string, "action": "keep"|"supersede"|"archive"|"review", "reason": string, "supersededBy"?: string, "evidenceTurnIds"?: string[] }',
    "Rules: Be conservative. Use 'supersede' only when a clear newer recordId exists in the provided records. Use 'archive' only for confirmed obsolete operational state. Use 'review' when human confirmation is appropriate. Use 'keep' for valid durable preferences/rules."
  ].join("\n");

  const userPrompt = JSON.stringify({ candidates: compactCandidates });

  const headers = { "Content-Type": "application/json" };
  const apiKey = options.apiKey || process.env.AMH_DREAM_API_KEY || process.env.OPENAI_API_KEY || "";
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  try {
    const response = await fetchImpl(gatewayUrl, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model,
        temperature: 0,
        messages: [
          { role: "system", content: systemPrompt },
          { role: "user", content: userPrompt }
        ]
      }),
      signal: AbortSignal.timeout(timeoutMs)
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText || ""}`.trim());
    }

    const body = await response.json();
    const content = body?.choices?.[0]?.message?.content;
    if (typeof content !== "string" || !content.trim()) {
      throw new Error("Empty message content from LLM gateway");
    }

    const validRecordIds = new Set(candidates.map((c) => c.recordId));
    const validKnownIds = new Set([
      ...validRecordIds,
      ...comparisonPool.map((r) => getDreamRecordId(r)).filter(Boolean)
    ]);
    const decisions = parseLlmDreamDecisions(content, validRecordIds, validKnownIds);
    return {
      llmStatus: "ok",
      llmModel: model,
      llmGateway: gatewayUrl,
      llmDecisions: decisions,
      llmNote: `Verified ${decisions.length} candidate(s) via ${model}.`
    };
  } catch (error) {
    return {
      llmStatus: "fallback",
      llmModel: model,
      llmGateway: gatewayUrl,
      llmDecisions: [],
      llmNote: `LLM pass unavailable (${error?.message || String(error)}); kept Stage 1 deterministic findings intact.`
    };
  }
}

const ACTION_PRIORITY = { supersede: 3, archive: 2, review: 1 };

export function buildDreamOperationPlan({
  findings = [],
  llmResult = null,
  existingOperations = []
}) {
  const existingTerminal = new Set();
  const existingReviewKeys = new Set();
  for (const op of existingOperations) {
    const targetToken = normalizeSupersedeToken(op?.target?.recordId);
    if (!targetToken) continue;
    if (["supersede", "archive", "revoke"].includes(op.action)) {
      existingTerminal.add(targetToken);
    } else if (op.action === "review") {
      existingReviewKeys.add(`${targetToken}:${sanitizeInlineText(op.reason || "").toLowerCase()}`);
    }
  }

  const byRecord = new Map();

  const consider = (op) => {
    const token = normalizeSupersedeToken(op.recordId);
    if (!token || existingTerminal.has(token)) return;
    if (op.action === "review") {
      const reviewKey = `${token}:${sanitizeInlineText(op.reason || "").toLowerCase()}`;
      if (existingReviewKeys.has(reviewKey)) return;
    }
    const current = byRecord.get(token);
    if (!current || ACTION_PRIORITY[op.action] > ACTION_PRIORITY[current.action]) {
      byRecord.set(token, op);
    }
  };

  for (const finding of findings) {
    const evidenceTurnIds = (finding.evidenceTurns || []).map((t) => t.id).filter(Boolean);
    if (
      finding.suggestedAction === "supersede" &&
      finding.confidence === "high" &&
      finding.supersededBy &&
      finding.supersededBy !== finding.recordId
    ) {
      consider({
        recordId: finding.recordId,
        action: "supersede",
        supersededBy: finding.supersededBy,
        findingType: finding.type,
        confidence: finding.confidence,
        reason: `dream(${finding.type}): ${finding.reason}`,
        evidenceTurnIds
      });
    } else if (finding.suggestedAction === "archive" && finding.confidence === "high") {
      consider({
        recordId: finding.recordId,
        action: "archive",
        findingType: finding.type,
        confidence: finding.confidence,
        reason: `dream(${finding.type}): ${finding.reason}`,
        evidenceTurnIds
      });
    } else {
      consider({
        recordId: finding.recordId,
        action: "review",
        ...(finding.supersededBy ? { supersededBy: finding.supersededBy } : {}),
        findingType: finding.type,
        confidence: finding.confidence,
        reason: `dream(${finding.type}): ${finding.reason}`,
        evidenceTurnIds
      });
    }
  }

  // LLM-only recommendations without deterministic high-confidence backing stay safe as `review`.
  if (llmResult?.llmStatus === "ok" && Array.isArray(llmResult.llmDecisions)) {
    for (const decision of llmResult.llmDecisions) {
      if (decision.action === "keep") continue;
      const token = normalizeSupersedeToken(decision.recordId);
      if (byRecord.has(token)) continue;
      consider({
        recordId: decision.recordId,
        action: "review",
        ...(decision.supersededBy ? { supersededBy: decision.supersededBy } : {}),
        findingType: `llm-${decision.action}`,
        confidence: "medium",
        reason: `dream(llm-${decision.action}): ${decision.reason}`,
        evidenceTurnIds: decision.evidenceTurnIds || []
      });
    }
  }

  return [...byRecord.values()];
}

export async function runDreamAnalysis({ ledger, config, options = {} }) {
  const index = buildMemoryIndex(ledger, config);
  const { candidates, comparisonPool, recentTurns, selection } = selectDreamCandidates(
    index.records,
    options
  );
  const declarations = readToolDeclarations(config.memoryDir);
  const { findings, evidenceByRecord } = runDeterministicDreamChecks({
    candidates,
    comparisonPool,
    recentTurns,
    declarations,
    options
  });

  const llmResult = options.llm
    ? await runLlmDreamPass({
        candidates,
        comparisonPool,
        findings,
        evidenceByRecord,
        options
      })
    : {
        llmStatus: "disabled",
        llmModel: null,
        llmGateway: null,
        llmDecisions: [],
        llmNote: "Pass --llm to enable optional Stage 2 semantic verification."
      };

  const operationsFile = path.join(config.memoryDir, "memories", "operations.jsonl");
  const existingOperations = readEvents(operationsFile);
  const plannedOperations = buildDreamOperationPlan({
    findings,
    llmResult,
    existingOperations
  });

  const countsByType = {};
  for (const finding of findings) {
    countsByType[finding.type] = (countsByType[finding.type] || 0) + 1;
  }

  return {
    ok: true,
    dryRun: !options.apply,
    apply: Boolean(options.apply),
    memoryDir: config.memoryDir,
    selection,
    summary: {
      findingsTotal: findings.length,
      countsByType,
      plannedOperations: plannedOperations.length,
      plannedByAction: {
        supersede: plannedOperations.filter((op) => op.action === "supersede").length,
        archive: plannedOperations.filter((op) => op.action === "archive").length,
        review: plannedOperations.filter((op) => op.action === "review").length
      }
    },
    llmStatus: llmResult.llmStatus,
    llmModel: llmResult.llmModel,
    llmGateway: llmResult.llmGateway,
    llmNote: llmResult.llmNote,
    llmDecisions: llmResult.llmDecisions,
    findings,
    plannedOperations
  };
}

export function applyDreamOperations({
  config,
  ledger,
  plannedOperations = [],
  now = new Date(),
  rebuildMemoryOutputs
}) {
  const operationsFile = path.join(config.memoryDir, "memories", "operations.jsonl");
  const existingOperations = readEvents(operationsFile);
  const existingTerminal = new Set();
  const existingReviewKeys = new Set();

  for (const op of existingOperations) {
    const token = normalizeSupersedeToken(op?.target?.recordId);
    if (!token) continue;
    if (["supersede", "archive", "revoke"].includes(op.action)) {
      existingTerminal.add(token);
    } else if (op.action === "review") {
      existingReviewKeys.add(`${token}:${sanitizeInlineText(op.reason || "").toLowerCase()}`);
    }
  }

  const applied = [];
  const ts = now.toISOString();

  for (const plan of plannedOperations) {
    const token = normalizeSupersedeToken(plan.recordId);
    if (!token || existingTerminal.has(token)) continue;
    if (plan.action === "review") {
      const reviewKey = `${token}:${sanitizeInlineText(plan.reason || "").toLowerCase()}`;
      if (existingReviewKeys.has(reviewKey)) continue;
    }

    let operation = null;
    if (plan.action === "supersede" && plan.supersededBy) {
      operation = {
        id: createId(`dream-supersede:${plan.recordId}:${plan.supersededBy}`),
        ts,
        source: "memory-dream",
        action: "supersede",
        target: { recordId: plan.recordId },
        reason: plan.reason,
        refs: {
          supersededBy: [plan.supersededBy],
          ...(plan.evidenceTurnIds?.length ? { evidenceTurns: plan.evidenceTurnIds } : {})
        }
      };
    } else if (plan.action === "archive") {
      operation = {
        id: createId(`dream-archive:${plan.recordId}:${plan.findingType || "stale"}`),
        ts,
        source: "memory-dream",
        action: "archive",
        target: { recordId: plan.recordId },
        reason: plan.reason,
        patch: { lifecycle: { state: "archived" } },
        refs: plan.evidenceTurnIds?.length ? { evidenceTurns: plan.evidenceTurnIds } : {}
      };
    } else if (plan.action === "review") {
      operation = {
        id: createId(`dream-review:${plan.recordId}:${plan.findingType || "review"}`),
        ts,
        source: "memory-dream",
        action: "review",
        target: { recordId: plan.recordId },
        reason: plan.reason,
        refs: {
          ...(plan.supersededBy ? { candidateSuperseder: [plan.supersededBy] } : {}),
          ...(plan.evidenceTurnIds?.length ? { evidenceTurns: plan.evidenceTurnIds } : {})
        }
      };
    }

    if (!operation) continue;
    ensureDir(path.dirname(operationsFile));
    appendJsonl(operationsFile, operation);
    applied.push(operation);
    if (operation.action === "supersede" || operation.action === "archive") {
      existingTerminal.add(token);
    } else if (operation.action === "review") {
      existingReviewKeys.add(`${token}:${sanitizeInlineText(operation.reason || "").toLowerCase()}`);
    }
  }

  let rebuilt = false;
  if (applied.length > 0 && typeof rebuildMemoryOutputs === "function") {
    rebuildMemoryOutputs(config, ledger);
    rebuilt = true;
  }

  return {
    appliedCount: applied.length,
    applied,
    rebuilt
  };
}

export function formatDreamReport(report) {
  const s = report.selection;
  const lines = [
    `AI Memory Hub Dream (${report.dryRun ? "dry-run" : "apply"})`,
    `Selected ${s.candidatesSelected} bounded candidate(s) from ${s.visibleCuratedRecords} visible curated / ${s.totalLedgerRecords} total records (startup=${s.buckets.startup}, core=${s.buckets.core}, working-${s.recentDays}d=${s.buckets.recentWorking}; turns loaded=${s.turnsLoaded}${s.project ? `; project=${s.project}` : ""}).`,
    `Stage 1 findings: ${report.summary.findingsTotal} | Planned operations: ${report.summary.plannedOperations} (supersede=${report.summary.plannedByAction.supersede}, archive=${report.summary.plannedByAction.archive}, review=${report.summary.plannedByAction.review}).`,
    `Stage 2 LLM: ${report.llmStatus}${report.llmNote ? ` — ${report.llmNote}` : ""}`
  ];

  if (report.findings.length === 0) {
    lines.push("No stale paths, outdated declarations, duplicates/conflicts, or bootstrap bloat detected in this slice.");
  } else {
    lines.push("");
    lines.push("Findings:");
    for (const finding of report.findings) {
      const target = finding.supersededBy ? ` -> ${finding.supersededBy}` : "";
      const turns = finding.evidenceTurns?.length ? ` [evidenceTurns=${finding.evidenceTurns.length}]` : "";
      lines.push(
        `- [${finding.type}/${finding.suggestedAction}/${finding.confidence}] ${finding.recordId}${target} (${finding.source}/${finding.kind}${finding.project ? ` project=${finding.project}` : ""})${turns}: ${finding.reason}`
      );
    }
  }

  if (report.apply) {
    lines.push("");
    lines.push(`Applied ${report.appliedCount || 0} operation(s) to memories/operations.jsonl (rebuilt=${Boolean(report.rebuilt)}).`);
  } else if (report.summary.plannedOperations > 0) {
    lines.push("");
    lines.push("Dry run (0 bytes modified). Re-run with --apply to append lifecycle operations and rebuild outputs.");
  }

  return lines.join("\n");
}
