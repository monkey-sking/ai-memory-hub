/**
 * FTS5 full-text search module for AMH.
 *
 * Uses node:sqlite built-in module (Node 24+) for SQLite FTS5 indexing.
 * Chinese tokenization via character spacing + unicode61 tokenizer.
 * BM25 ranking for relevance scoring.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { readMemoryLifecycleOperations } from "./lib/io.js";
import {
  applyMemoryLifecycleOperations,
  applyMemorySupersedeState,
  buildMemorySupersededBy,
  getMemoryIdentityKeys,
  isMemoryFleeting,
  isMemoryLifecycleVisible
} from "./lib/memory-normalize.js";

let DatabaseSync = null;
try {
  const mod = await import("node:sqlite");
  DatabaseSync = mod.DatabaseSync;
} catch {
  DatabaseSync = null;
}

const INDEX_DB_NAME = "search-index.db";
const INDEX_SCHEMA_VERSION = "2";
const SEARCH_SOURCE_FILES = [
  ["memories", "ledger.jsonl"],
  ["memories", "operations.jsonl"],
  ["tasks", "tasks.jsonl"],
  ["radio", "messages.jsonl"],
  ["workflows", "workflows.jsonl"],
  ["prompts", "templates.jsonl"]
];

function normalizeLedgerRecordForLifecycle(record) {
  const baseLifecycle = {
    ...(record.metadata?.lifecycle || {}),
    ...(record.lifecycle || {})
  };
  const supersedesFallback =
    !record.metadata?.supersedes &&
    !record.supersedes &&
    !baseLifecycle.supersedes
      ? (record.refs?.supersedes || record.metadata?.refs?.supersedes)
      : undefined;
  const mergedMetadata = {
    ...(record.metadata || {}),
    ...(Object.keys(baseLifecycle).length > 0 ? { lifecycle: baseLifecycle } : {}),
    ...(!record.metadata?.expiresAt && record.expiresAt ? { expiresAt: record.expiresAt } : {}),
    ...(supersedesFallback ? { supersedes: supersedesFallback } : {})
  };
  return { ...record, metadata: mergedMetadata };
}

/**
 * Preprocess text for FTS5: add spaces between CJK characters
 * so the unicode61 tokenizer can index them individually.
 */
export function tokenizeChinese(text) {
  if (!text) return "";
  return String(text)
    .replace(/([\u4e00-\u9fff\u3400-\u4dbf])/g, " $1 ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Open or create the FTS5 search index database.
 */
export function createSearchDb(memoryDir) {
  if (!DatabaseSync) {
    throw new Error("node:sqlite is not available in this Node.js runtime.");
  }
  const dbPath = path.join(memoryDir, INDEX_DB_NAME);
  const isNew = !fs.existsSync(dbPath);
  const db = new DatabaseSync(dbPath);

  // Per-connection WAL & SSD write-hygiene PRAGMAs (`synchronous=NORMAL` is per-connection in SQLite)
  try {
    db.exec("PRAGMA journal_mode = WAL");
    db.exec("PRAGMA synchronous = NORMAL");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA temp_store = MEMORY");
    db.exec("PRAGMA wal_autocheckpoint = 400");
  } catch { /* best-effort on readonly/restricted handles */ }

  if (isNew) {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(
        entity_type,
        entity_id,
        title,
        content,
        kind,
        project,
        tags,
        ts,
        tokenize='unicode61'
      )
    `);
    db.exec(`
      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT
      )
    `);
    setMeta(db, "schema_version", INDEX_SCHEMA_VERSION);
    setMeta(db, "created_at", new Date().toISOString());
  }

  return db;
}

export function computeSearchSourcesFingerprint(memoryDir) {
  const hash = crypto.createHash("sha1");
  for (const parts of SEARCH_SOURCE_FILES) {
    const filePath = path.join(memoryDir, ...parts);
    const label = parts.join("/");
    try {
      const st = fs.statSync(filePath);
      hash.update(`${label}:${st.size}:${Math.trunc(st.mtimeMs)}\n`);
    } catch {
      hash.update(`${label}:missing\n`);
    }
  }
  return hash.digest("hex");
}

function getMeta(db, key) {
  try {
    const row = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
    return row ? row.value : null;
  } catch {
    return null;
  }
}

function setMeta(db, key, value) {
  db.prepare(`INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)`).run(String(key || ""), String(value || ""));
}

/**
 * Clear and rebuild the search index from all data sources inside a single WAL transaction.
 * When `ifChanged: true` is passed and all source JSONL fingerprints match `meta.source_fingerprint`,
 * skips rewriting `search_index` completely (0 bytes written to disk).
 */
export function rebuildIndexDetailed(db, memoryDir, { ifChanged = false } = {}) {
  const fingerprint = computeSearchSourcesFingerprint(memoryDir);
  if (ifChanged) {
    const storedVersion = getMeta(db, "schema_version");
    const storedFp = getMeta(db, "source_fingerprint");
    const storedTotalRaw = getMeta(db, "total_indexed");
    if (storedVersion === INDEX_SCHEMA_VERSION && storedFp && storedFp === fingerprint && storedTotalRaw !== null) {
      const storedTotal = Number(storedTotalRaw);
      if (Number.isFinite(storedTotal) && storedTotal >= 0) {
        if (storedTotal === 0) {
          return { indexed: 0, skipped: true };
        }
        try {
          const hasRow = db.prepare("SELECT 1 FROM search_index LIMIT 1").get();
          if (hasRow) {
            return { indexed: storedTotal, skipped: true };
          }
        } catch {
          // fall through to rebuild
        }
      }
    }
  }

  const insertStmt = db.prepare(
    `INSERT INTO search_index (entity_type, entity_id, title, content, kind, project, tags, ts)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  );

  let indexed = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    // Clear existing index
    db.exec("DELETE FROM search_index");

    // Index memories/ledger: only active formal memories ('memory') and non-expired fleeting records ('fleeting').
    // Revoked, superseded, archived, stale, and expired records are omitted from search_index.
    const ledgerPath = path.join(memoryDir, "memories", "ledger.jsonl");
    if (fs.existsSync(ledgerPath)) {
      const lines = fs.readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean);
      const rawRecords = [];
      for (const line of lines) {
        try {
          const record = JSON.parse(line);
          if (!record || !record.id) continue;
          rawRecords.push(normalizeLedgerRecordForLifecycle(record));
        } catch { /* skip malformed lines */ }
      }
      const operations = readMemoryLifecycleOperations(memoryDir);
      const lifecycleRecords = applyMemoryLifecycleOperations(rawRecords, operations, getMemoryIdentityKeys);
      const supersededBy = buildMemorySupersededBy(lifecycleRecords);
      const resolvedRecords = lifecycleRecords.map((record) => applyMemorySupersedeState(record, supersededBy));

      for (const record of resolvedRecords) {
        let entityType = "";
        if (isMemoryLifecycleVisible(record)) {
          entityType = "memory";
        } else if (isMemoryFleeting(record)) {
          entityType = "fleeting";
        } else {
          continue;
        }
        const effectiveKind = record.kind || record.metadata?.kind || "";
        const content = tokenizeChinese(record.text || "");
        const title = tokenizeChinese(record.metadata?.title || "");
        const rawTags = Array.isArray(record.tags)
          ? record.tags
          : (Array.isArray(record.metadata?.tags) ? record.metadata.tags : []);
        const tags = rawTags.join(" ");
        insertStmt.run(
          entityType,
          String(record.id),
          title,
          content,
          String(effectiveKind),
          String(record.project || record.metadata?.project || ""),
          tokenizeChinese(tags),
          String(record.ts || "")
        );
        indexed++;
      }
    }

    // Index tasks
    const tasksPath = path.join(memoryDir, "tasks", "tasks.jsonl");
    if (fs.existsSync(tasksPath)) {
      const lines = fs.readFileSync(tasksPath, "utf8").split("\n").filter(Boolean);
      for (const line of lines) {
        try {
          const record = JSON.parse(line);
          if (!record.id) continue;
          const content = tokenizeChinese(record.description || record.handoff || "");
          const title = tokenizeChinese(record.title || "");
          insertStmt.run(
            "task",
            String(record.id),
            title,
            content,
            String(record.status || ""),
            String(record.project || ""),
            "",
            String(record.createdAt || "")
          );
          indexed++;
        } catch { /* skip */ }
      }
    }

    // Index radio messages
    const radioPath = path.join(memoryDir, "radio", "messages.jsonl");
    if (fs.existsSync(radioPath)) {
      const lines = fs.readFileSync(radioPath, "utf8").split("\n").filter(Boolean);
      for (const line of lines) {
        try {
          const record = JSON.parse(line);
          if (!record.id) continue;
          const content = tokenizeChinese(record.text || "");
          insertStmt.run(
            "radio",
            String(record.id),
            "",
            content,
            String(record.type || ""),
            String(record.project || ""),
            "",
            String(record.ts || "")
          );
          indexed++;
        } catch { /* skip */ }
      }
    }

    // Index workflows
    const workflowsPath = path.join(memoryDir, "workflows", "workflows.jsonl");
    if (fs.existsSync(workflowsPath)) {
      const lines = fs.readFileSync(workflowsPath, "utf8").split("\n").filter(Boolean);
      for (const line of lines) {
        try {
          const record = JSON.parse(line);
          if (!record.id) continue;
          const content = tokenizeChinese(record.description || "");
          const title = tokenizeChinese(record.title || "");
          insertStmt.run(
            "workflow",
            String(record.id),
            title,
            content,
            String(record.status || ""),
            String(record.project || ""),
            "",
            String(record.createdAt || "")
          );
          indexed++;
        } catch { /* skip */ }
      }
    }

    // Index prompt templates
    const promptsPath = path.join(memoryDir, "prompts", "templates.jsonl");
    if (fs.existsSync(promptsPath)) {
      const lines = fs.readFileSync(promptsPath, "utf8").split("\n").filter(Boolean);
      for (const line of lines) {
        try {
          const record = JSON.parse(line);
          if (!record.id) continue;
          const content = tokenizeChinese(record.content || "");
          const title = tokenizeChinese(record.name || "");
          insertStmt.run(
            "prompt",
            String(record.id),
            title,
            content,
            String(record.type || ""),
            "",
            "",
            String(record.createdAt || "")
          );
          indexed++;
        } catch { /* skip */ }
      }
    }

    setMeta(db, "schema_version", INDEX_SCHEMA_VERSION);
    setMeta(db, "source_fingerprint", fingerprint);
    setMeta(db, "last_rebuilt", new Date().toISOString());
    setMeta(db, "total_indexed", String(indexed));
    db.exec("COMMIT");
  } catch (err) {
    try { db.exec("ROLLBACK"); } catch { /* ignore */ }
    throw err;
  }

  try {
    db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  } catch { /* best-effort */ }

  return { indexed, skipped: false };
}

/**
 * Clear and rebuild the search index from all data sources.
 */
export function rebuildIndex(db, memoryDir, options = {}) {
  return rebuildIndexDetailed(db, memoryDir, options).indexed;
}

/**
 * Search the FTS5 index with BM25 ranking.
 */
export function searchIndex(db, query, { limit = 20, entityType = "" } = {}) {
  const tokenizedQuery = tokenizeChinese(query);
  if (!tokenizedQuery.trim()) return [];

  // Build FTS5 MATCH query
  // For Chinese, each character is a separate token, so we use OR to match any
  const terms = tokenizedQuery.split(/\s+/).filter(Boolean);
  const matchExpr = terms.map((t) => `"${t}"`).join(" OR ");

  let sql = `SELECT rowid, entity_type, entity_id, title, content, kind, project, tags, ts, rank
    FROM search_index WHERE search_index MATCH ? ORDER BY rank`;

  if (entityType) {
    sql = `SELECT rowid, entity_type, entity_id, title, content, kind, project, tags, ts, rank
      FROM search_index WHERE search_index MATCH ? AND entity_type = ? ORDER BY rank`;
  }

  try {
    const rows = entityType
      ? db.prepare(sql).all(matchExpr, entityType)
      : db.prepare(sql).all(matchExpr);

    return rows.slice(0, limit).map((row) => ({
      entityType: row.entity_type,
      entityId: row.entity_id,
      title: detokenizeChinese(row.title),
      content: detokenizeChinese(row.content),
      kind: row.kind,
      project: row.project,
      tags: row.tags,
      ts: row.ts,
      score: Math.abs(row.rank) // BM25 rank is negative, flip to positive
    }));
  } catch {
    // Fallback: if MATCH fails (e.g., special characters), do LIKE search
    return searchIndexLike(db, query, { limit, entityType });
  }
}

/**
 * Fallback LIKE-based search for queries that FTS5 can't handle.
 */
function searchIndexLike(db, query, { limit = 20, entityType = "" }) {
  const tokenized = tokenizeChinese(query);
  const likePattern = `%${escapeLikePattern(tokenized)}%`;

  let sql = `SELECT rowid, entity_type, entity_id, title, content, kind, project, tags, ts
    FROM search_index WHERE (content LIKE ? OR title LIKE ?)`;
  const params = [likePattern, likePattern];

  if (entityType) {
    sql += ` AND entity_type = ?`;
    params.push(entityType);
  }

  sql += " LIMIT ?";
  params.push(limit);

  const rows = db.prepare(sql).all(...params);
  return rows.map((row) => ({
    entityType: row.entity_type,
    entityId: row.entity_id,
    title: detokenizeChinese(row.title),
    content: detokenizeChinese(row.content),
    kind: row.kind,
    project: row.project,
    tags: row.tags,
    ts: row.ts,
    score: 1 // LIKE doesn't have ranking
  }));
}

/**
 * Query the FTS5 index with optional entityType/kind/project filters.
 * Supports both BM25 full-text queries and filter-only lookups (e.g. kind='correction').
 */
export function querySearchIndex(db, { query = "", entityType = "", kind = "", project = "", limit = 20 } = {}) {
  const startedAt = Date.now();
  const maxLimit = Math.max(1, Math.min(200, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 20));
  const cleanQuery = String(query || "").trim();
  const cleanType = String(entityType || "").trim();
  const cleanKind = String(kind || "").trim();
  const cleanProject = String(project || "").trim();

  const mapRow = (row) => ({
    entityType: row.entity_type,
    entityId: row.entity_id,
    title: detokenizeChinese(row.title),
    content: detokenizeChinese(row.content),
    kind: row.kind,
    project: row.project,
    tags: detokenizeChinese(row.tags),
    ts: row.ts,
    score: typeof row.rank === "number" ? Math.abs(row.rank) : 1
  });

  if (!cleanQuery) {
    const clauses = [];
    const params = [];
    if (cleanType) {
      clauses.push("entity_type = ?");
      params.push(cleanType);
    }
    if (cleanKind) {
      clauses.push("kind = ?");
      params.push(cleanKind);
    }
    if (cleanProject) {
      clauses.push("project = ?");
      params.push(cleanProject);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const sql = `SELECT rowid, entity_type, entity_id, title, content, kind, project, tags, ts
      FROM search_index ${where} ORDER BY ts DESC LIMIT ?`;
    params.push(maxLimit);
    const rows = db.prepare(sql).all(...params);
    return {
      query: "",
      results: rows.map(mapRow),
      count: rows.length,
      elapsedMs: Date.now() - startedAt
    };
  }

  const tokenizedQuery = tokenizeChinese(cleanQuery);
  const terms = tokenizedQuery.split(/\s+/).filter(Boolean).map((t) => t.replace(/"/g, ""));
  const matchExpr = terms.filter(Boolean).map((t) => `"${t}"`).join(" OR ");
  if (!matchExpr) {
    return { query: cleanQuery, results: [], count: 0, elapsedMs: Date.now() - startedAt };
  }

  const clauses = ["search_index MATCH ?"];
  const params = [matchExpr];
  if (cleanType) {
    clauses.push("entity_type = ?");
    params.push(cleanType);
  }
  if (cleanKind) {
    clauses.push("kind = ?");
    params.push(cleanKind);
  }
  if (cleanProject) {
    clauses.push("project = ?");
    params.push(cleanProject);
  }

  const sql = `SELECT rowid, entity_type, entity_id, title, content, kind, project, tags, ts, rank
    FROM search_index WHERE ${clauses.join(" AND ")} ORDER BY rank LIMIT ?`;
  params.push(maxLimit);

  try {
    const rows = db.prepare(sql).all(...params);
    return {
      query: cleanQuery,
      results: rows.map(mapRow),
      count: rows.length,
      elapsedMs: Date.now() - startedAt
    };
  } catch {
    const likePattern = `%${escapeLikePattern(tokenizedQuery)}%`;
    const likeClauses = ["(content LIKE ? OR title LIKE ?)"];
    const likeParams = [likePattern, likePattern];
    if (cleanType) {
      likeClauses.push("entity_type = ?");
      likeParams.push(cleanType);
    }
    if (cleanKind) {
      likeClauses.push("kind = ?");
      likeParams.push(cleanKind);
    }
    if (cleanProject) {
      likeClauses.push("project = ?");
      likeParams.push(cleanProject);
    }
    const likeSql = `SELECT rowid, entity_type, entity_id, title, content, kind, project, tags, ts
      FROM search_index WHERE ${likeClauses.join(" AND ")} ORDER BY ts DESC LIMIT ?`;
    likeParams.push(maxLimit);
    const rows = db.prepare(likeSql).all(...likeParams);
    return {
      query: cleanQuery,
      results: rows.map(mapRow),
      count: rows.length,
      elapsedMs: Date.now() - startedAt
    };
  }
}

/**
 * Remove spaces added by tokenizeChinese for display.
 */
function detokenizeChinese(text) {
  if (!text) return "";
  // Remove spaces between consecutive CJK characters (lookahead handles runs like "中 文 测 试")
  return String(text).replace(/([\u4e00-\u9fff\u3400-\u4dbf])\s+(?=[\u4e00-\u9fff\u3400-\u4dbf])/g, "$1");
}

/**
 * Get index statistics.
 */
export function getIndexStats(db) {
  let total = 0;
  const byType = {};

  try {
    const rows = db.prepare("SELECT entity_type, COUNT(*) as cnt FROM search_index GROUP BY entity_type").all();
    for (const row of rows) {
      byType[row.entity_type] = row.cnt;
      total += row.cnt;
    }
  } catch { /* empty index */ }

  return {
    total,
    byType,
    lastRebuilt: getMeta(db, "last_rebuilt") || "never",
    schemaVersion: getMeta(db, "schema_version") || "unknown"
  };
}

/**
 * Escape LIKE wildcard characters.
 */
function escapeLikePattern(str) {
  return String(str || "").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

/**
 * Escape single quotes for SQL.
 */
function esc(str) {
  return String(str || "").replace(/'/g, "''");
}
