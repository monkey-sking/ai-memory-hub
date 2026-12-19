// Entity event-store engine (v2.6).
//
// This is the event-sourced storage core that underpins tasks, workflows and
// projects. It was previously inlined inside the 18k-line index.js monolith
// alongside the command logic that calls it.
//
// Design note: the engine is fully parameterised by a `definition` object that
// carries the entity-specific `normalize` / `isValid` predicates. That keeps
// this module free of any knowledge of normalizeTask / normalizeWorkflow /
// normalizeProject (those stay in index.js and are injected via the
// definition), so extracting the engine does not drag the whole data layer
// along with it.
//
// Dependency direction (no cycles):
//   entity-store -> io (pure JSONL IO)
//                -> cli (createId / ensureDir / isPlainObject)
//                -> atomic-write (writeFileAtomic)
//                -> event-writer (appendJsonl)
//                -> sqlite-dualwrite (mirror* SQLite mirror calls)
// None of those modules import entity-store or index.js.
import fs from "node:fs";
import path from "node:path";
import { createId, ensureDir, isPlainObject } from "./cli.js";
import { writeFileAtomic } from "../atomic-write.js";
import { appendJsonl } from "../event-writer.js";
import { readEvents } from "./io.js";
import { mirrorSync, mirrorUpsert, mirrorDelete } from "../sqlite-dualwrite.js";

const PROJECTION_META_VERSION = 1;
const PROJECTION_META_FILENAME = ".projection.meta.json";

function statFileSafe(file) {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
}

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function isEntityEvent(event, definition) {
  return Boolean(event) && (event.entity === definition.entity || String(event.type || "").startsWith(`${definition.entity}.`));
}

function readProjectionRecords(projectionFile, definition) {
  return readEvents(projectionFile)
    .map(definition.normalize)
    .filter(definition.isValid);
}

export function getEntityProjectionFile(memoryDir, definition) {
  return path.join(memoryDir, definition.dirName, definition.projectionName);
}

export function getEntityProjectionMetaFile(memoryDir, definition) {
  return path.join(memoryDir, definition.dirName, PROJECTION_META_FILENAME);
}

export function getEntityEventsFile(memoryDir, definition) {
  return path.join(memoryDir, definition.dirName, "events.jsonl");
}

export function readEntityEvents(memoryDir, definition) {
  return readEvents(getEntityEventsFile(memoryDir, definition))
    .filter((event) => isEntityEvent(event, definition));
}

export function readEntityProjectionMeta(memoryDir, definition) {
  const metaFile = getEntityProjectionMetaFile(memoryDir, definition);
  try {
    if (!fs.existsSync(metaFile)) {
      return null;
    }
    const parsed = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    if (
      !isPlainObject(parsed)
      || parsed.version !== PROJECTION_META_VERSION
      || parsed.entity !== definition.entity
      || !isPlainObject(parsed.events)
      || !isPlainObject(parsed.projection)
      || !isFiniteNumber(parsed.events.size)
      || !isFiniteNumber(parsed.events.mtimeMs)
      || !isFiniteNumber(parsed.events.ino)
      || !isFiniteNumber(parsed.projection.size)
      || !isFiniteNumber(parsed.projection.mtimeMs)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

function writeEntityProjectionMeta(memoryDir, definition, eventsStat, projectionStat) {
  if (!eventsStat || !projectionStat) {
    return false;
  }
  const metaFile = getEntityProjectionMetaFile(memoryDir, definition);
  const meta = {
    version: PROJECTION_META_VERSION,
    entity: definition.entity,
    events: {
      size: eventsStat.size,
      mtimeMs: eventsStat.mtimeMs,
      ino: eventsStat.ino
    },
    projection: {
      size: projectionStat.size,
      mtimeMs: projectionStat.mtimeMs
    }
  };
  try {
    ensureDir(path.dirname(metaFile));
    writeFileAtomic(metaFile, `${JSON.stringify(meta)}\n`, "utf8");
    return true;
  } catch {
    // Ignore checkpoint write errors on read-only paths so reads still succeed.
    return false;
  }
}

export function refreshEntityProjectionCheckpoint(memoryDir, definition, options = {}) {
  const eventsStat = options.eventsStat || statFileSafe(getEntityEventsFile(memoryDir, definition));
  const projectionStat = options.projectionStat || statFileSafe(getEntityProjectionFile(memoryDir, definition));
  return writeEntityProjectionMeta(memoryDir, definition, eventsStat, projectionStat);
}

function readTailEntityEvents(eventsFile, offset, endOffset, definition) {
  const delta = endOffset - offset;
  if (delta <= 0) {
    return [];
  }
  const checkBoundary = offset > 0;
  const readStart = checkBoundary ? offset - 1 : offset;
  const readLen = checkBoundary ? delta + 1 : delta;
  const buffer = Buffer.allocUnsafe(readLen);
  let fd;
  try {
    fd = fs.openSync(eventsFile, "r");
    let totalRead = 0;
    while (totalRead < readLen) {
      const bytesRead = fs.readSync(fd, buffer, totalRead, readLen - totalRead, readStart + totalRead);
      if (bytesRead === 0) {
        // File shrank concurrently; fall back to full replay.
        return null;
      }
      totalRead += bytesRead;
    }
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }

  if (checkBoundary && buffer[0] !== 0x0a) {
    // Previous end-of-file was not a newline boundary; fall back to full replay.
    return null;
  }

  const tailText = buffer.subarray(checkBoundary ? 1 : 0).toString("utf8");
  const lines = tailText.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  const events = [];
  for (const line of lines) {
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      // Malformed or partial tail line; fall back to full replay.
      return null;
    }
    if (isEntityEvent(parsed, definition)) {
      events.push(parsed);
    }
  }
  return events;
}

export function bootstrapEntityEventsFromProjection(memoryDir, definition) {
  const eventsFile = getEntityEventsFile(memoryDir, definition);
  const eventsStat = statFileSafe(eventsFile);
  if (eventsStat && eventsStat.size > 0) {
    return;
  }
  const records = readProjectionRecords(getEntityProjectionFile(memoryDir, definition), definition);
  if (records.length === 0) {
    return;
  }
  appendEntityEvents(memoryDir, definition, records, {
    action: "upsert",
    source: "migration",
    reason: `${definition.projectionName}:import`
  });
  materializeEntityProjection(memoryDir, definition);
}

export function writeEntityRecords(memoryDir, definition, records, options = {}) {
  const normalized = records
    .map(definition.normalize)
    .filter(definition.isValid);
  const current = new Map(replayEntityEvents(readEntityEvents(memoryDir, definition), definition).map((record) => [record.id, record]));
  const upserts = normalized.filter((record) => {
    const existing = current.get(record.id);
    if (!existing) {
      return true;
    }
    if (!isEntityRecordNewerOrSame(record, existing)) {
      return false;
    }
    return JSON.stringify(record) !== JSON.stringify(existing);
  });
  if (upserts.length > 0) {
    appendEntityEvents(memoryDir, definition, upserts, {
      action: "upsert",
      source: options.source || "ai-memory-hub",
      reason: options.reason || `${definition.entity}:write`
    });
  }
  materializeEntityProjection(memoryDir, definition);
  mirrorSync(memoryDir, definition.entity, normalized);
}

export function appendEntityRecord(memoryDir, definition, record, options = {}) {
  const normalized = definition.normalize(record);
  if (!definition.isValid(normalized)) {
    throw new Error(`Invalid ${definition.entity} record: ${normalized.id || "missing id"}`);
  }
  appendEntityEvents(memoryDir, definition, [normalized], {
    action: "upsert",
    source: options.source || "ai-memory-hub",
    reason: options.reason || `${definition.entity}:upsert`
  });
  materializeEntityProjection(memoryDir, definition);
  mirrorUpsert(memoryDir, definition.entity, [normalized]);
  return normalized;
}

export function deleteEntityRecord(memoryDir, definition, id, options = {}) {
  const entityId = String(id || "").trim();
  if (!entityId) {
    throw new Error(`Invalid ${definition.entity} id`);
  }
  appendEntityEvents(memoryDir, definition, [{ id: entityId }], {
    action: "delete",
    source: options.source || "ai-memory-hub",
    reason: options.reason || `${definition.entity}:delete`
  });
  materializeEntityProjection(memoryDir, definition);
  mirrorDelete(memoryDir, definition.entity, entityId);
}

export function appendEntityEvents(memoryDir, definition, records, { action = "upsert", source = "ai-memory-hub", reason = "" } = {}) {
  const file = getEntityEventsFile(memoryDir, definition);
  for (const record of records) {
    appendJsonl(file, createEntityEvent(definition, action, record, { source, reason }));
  }
}

export function createEntityEvent(definition, action, record, { source = "ai-memory-hub", reason = "" } = {}) {
  const ts = new Date().toISOString();
  const entityId = record.id || record.entityId || "";
  return {
    id: createId(`${definition.entity}:${action}:${entityId}:${JSON.stringify(record)}:${ts}`),
    schemaVersion: 1,
    ts,
    source,
    entity: definition.entity,
    action,
    type: `${definition.entity}.${action}`,
    entityId,
    reason,
    record: action === "delete" ? undefined : record
  };
}

function applyEntityEvents(baseRecords, events, definition) {
  const byId = new Map();
  for (const record of baseRecords) {
    if (record && record.id) {
      byId.set(record.id, record);
    }
  }
  for (const event of events) {
    const action = String(event.action || String(event.type || "").split(".").pop() || "").toLowerCase();
    const record = event.record || event[definition.entity] || event.payload;
    const entityId = String(event.entityId || record?.id || "").trim();
    if (!entityId) {
      continue;
    }
    if (["delete", "remove", "tombstone"].includes(action)) {
      byId.delete(entityId);
      continue;
    }
    if (!["upsert", "create", "update", "snapshot"].includes(action) || !isPlainObject(record)) {
      continue;
    }
    const normalized = definition.normalize(record);
    if (definition.isValid(normalized)) {
      byId.set(normalized.id, normalized);
    }
  }
  return [...byId.values()];
}

export function replayEntityEvents(events, definition) {
  return applyEntityEvents([], events, definition);
}

function writeProjectionAndCheckpoint(memoryDir, definition, records, { eventsStat = null, ignoreErrors = false } = {}) {
  const file = getEntityProjectionFile(memoryDir, definition);
  const nextContent = records.map((record) => JSON.stringify(record)).join("\n") + (records.length ? "\n" : "");
  let unchanged = false;
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8") === nextContent) {
      unchanged = true;
    }
  } catch { /* fall through to write */ }

  if (!unchanged) {
    try {
      ensureDir(path.dirname(file));
      writeFileAtomic(file, nextContent, "utf8");
    } catch (error) {
      if (!ignoreErrors) {
        throw error;
      }
      return;
    }
  }

  refreshEntityProjectionCheckpoint(memoryDir, definition, {
    eventsStat: eventsStat || statFileSafe(getEntityEventsFile(memoryDir, definition)),
    projectionStat: statFileSafe(file)
  });
}

export function materializeEntityProjection(memoryDir, definition) {
  const eventsStat = statFileSafe(getEntityEventsFile(memoryDir, definition));
  const records = replayEntityEvents(readEntityEvents(memoryDir, definition), definition);
  writeProjectionAndCheckpoint(memoryDir, definition, records, { eventsStat, ignoreErrors: false });
  return records;
}

export function readEntityProjectionOrReplay(memoryDir, definition) {
  bootstrapEntityEventsFromProjection(memoryDir, definition);
  const eventsFile = getEntityEventsFile(memoryDir, definition);
  const projectionFile = getEntityProjectionFile(memoryDir, definition);
  const eventsStat = statFileSafe(eventsFile);
  if (!eventsStat || eventsStat.size === 0) {
    return readProjectionRecords(projectionFile, definition);
  }

  const projectionStat = statFileSafe(projectionFile);
  const meta = readEntityProjectionMeta(memoryDir, definition);
  const projectionMatches = Boolean(
    projectionStat
    && meta
    && projectionStat.size === meta.projection.size
    && projectionStat.mtimeMs === meta.projection.mtimeMs
  );

  // Fast path: both events.jsonl and projection match the checkpoint.
  if (
    projectionMatches
    && eventsStat.size === meta.events.size
    && eventsStat.mtimeMs === meta.events.mtimeMs
    && eventsStat.ino === meta.events.ino
  ) {
    return readProjectionRecords(projectionFile, definition);
  }

  // Incremental tail path: events.jsonl grew in-place (same inode) and projection is intact.
  if (
    projectionMatches
    && eventsStat.ino === meta.events.ino
    && eventsStat.size > meta.events.size
  ) {
    const tailEvents = readTailEntityEvents(eventsFile, meta.events.size, eventsStat.size, definition);
    if (tailEvents !== null) {
      const baseRecords = readProjectionRecords(projectionFile, definition);
      if (tailEvents.length === 0) {
        refreshEntityProjectionCheckpoint(memoryDir, definition, { eventsStat, projectionStat });
        return baseRecords;
      }
      const nextRecords = applyEntityEvents(baseRecords, tailEvents, definition);
      writeProjectionAndCheckpoint(memoryDir, definition, nextRecords, { eventsStat, ignoreErrors: true });
      return nextRecords;
    }
  }

  // Fallback full replay: heal both projection and checkpoint.
  const freshEventsStat = statFileSafe(eventsFile);
  const events = readEntityEvents(memoryDir, definition);
  if (events.length === 0) {
    return readProjectionRecords(projectionFile, definition);
  }
  const records = replayEntityEvents(events, definition);
  writeProjectionAndCheckpoint(memoryDir, definition, records, { eventsStat: freshEventsStat, ignoreErrors: true });
  return records;
}

export function isEntityRecordNewerOrSame(record, existing) {
  const recordTime = Date.parse(record.updatedAt || record.createdAt || "");
  const existingTime = Date.parse(existing.updatedAt || existing.createdAt || "");
  if (Number.isNaN(recordTime) || Number.isNaN(existingTime)) {
    return true;
  }
  return recordTime >= existingTime;
}
