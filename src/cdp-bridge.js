#!/usr/bin/env node
// CDP Bridge Server - WebSocket bridge for non-CLI tools

import { WebSocketServer } from 'ws';
import { appendFileSync, existsSync, mkdirSync, watch, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { execFileSync } from 'child_process';
import crypto from 'crypto';
import os from 'os';
import { fileURLToPath } from 'url';
import { ensureWritableDir } from "./lib/cli.js";

const CDP_PORT = process.env.AMH_CDP_PORT || 9222;
const DEFAULT_CDP_HOST = '127.0.0.1';
const MEMORY_DIR = process.env.AMH_MEMORY_DIR || join(os.homedir(), '.ai-memory');
const CLI_ENTRYPOINT = fileURLToPath(new URL('./index.js', import.meta.url));
const MAX_ARG_LENGTH = 4096;
const MAX_LIMIT_VALUE = 1000;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isLoopbackHostname(hostname) {
  return typeof hostname === 'string' && LOOPBACK_HOSTS.has(hostname.toLowerCase());
}

function parseHostHeaderHostname(hostHeader) {
  if (typeof hostHeader !== 'string') return null;
  const trimmed = hostHeader.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(`http://${trimmed}`);
    if (parsed.username || parsed.password || parsed.pathname !== '/' || parsed.search || parsed.hash) {
      return null;
    }
    return parsed.hostname.toLowerCase();
  } catch {
    return null;
  }
}

function isTrustedOrigin(originHeader) {
  if (typeof originHeader !== 'string') return false;
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return false;
    }
    if (parsed.username || parsed.password) {
      return false;
    }
    return isLoopbackHostname(parsed.hostname);
  } catch {
    return false;
  }
}

function timingSafeTokenEqual(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  if (!provided || !expected) return false;
  const providedBuf = Buffer.from(provided, 'utf8');
  const expectedBuf = Buffer.from(expected, 'utf8');
  if (providedBuf.length !== expectedBuf.length) return false;
  return crypto.timingSafeEqual(providedBuf, expectedBuf);
}

function extractRequestToken(req) {
  const authHeader = req?.headers?.authorization;
  if (typeof authHeader === 'string') {
    const match = authHeader.match(/^Bearer\s+(\S+)$/i);
    if (match) return match[1];
  }

  const tokenHeader = req?.headers?.['x-amh-token'];
  if (typeof tokenHeader === 'string' && tokenHeader.trim()) {
    return tokenHeader.trim();
  }

  if (typeof req?.url === 'string') {
    try {
      const parsed = new URL(req.url, 'http://127.0.0.1');
      const queryToken = parsed.searchParams.get('token');
      if (queryToken) return queryToken;
    } catch {
      return null;
    }
  }

  return null;
}

function requireParamsObject(params, optional = false) {
  if (params === undefined || params === null) {
    if (optional) return {};
    throw new ValidationError('params must be an object');
  }
  if (!isPlainObject(params)) {
    throw new ValidationError('params must be an object');
  }
  return params;
}

function validateRequiredString(value, fieldName, {
  disallowLeadingDash = false,
  disallowDoubleDash = false,
  maxLength = MAX_ARG_LENGTH
} = {}) {
  if (typeof value !== 'string') {
    throw new ValidationError(`${fieldName} must be a non-empty string`);
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new ValidationError(`${fieldName} must be a non-empty string`);
  }
  if (trimmed.length > maxLength) {
    throw new ValidationError(`${fieldName} exceeds maximum length of ${maxLength}`);
  }
  if (trimmed.includes('\0')) {
    throw new ValidationError(`${fieldName} contains invalid null byte`);
  }
  if (disallowLeadingDash && trimmed.startsWith('-')) {
    throw new ValidationError(`${fieldName} must not start with '-'`);
  }
  if (disallowDoubleDash && trimmed.startsWith('--')) {
    throw new ValidationError(`${fieldName} must not start with '--'`);
  }
  return trimmed;
}

function validateOptionalString(value, fieldName, options = {}) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  return validateRequiredString(value, fieldName, options);
}

function validateOptionalBoundedInteger(value, fieldName, { min = 1, max = MAX_LIMIT_VALUE } = {}) {
  if (value === undefined || value === null || value === '') {
    return null;
  }
  let parsed;
  if (typeof value === 'number') {
    parsed = value;
  } else if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    parsed = Number(value.trim());
  } else {
    throw new ValidationError(`${fieldName} must be an integer between ${min} and ${max}`);
  }
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new ValidationError(`${fieldName} must be an integer between ${min} and ${max}`);
  }
  return parsed;
}

function validateOptionalBoolean(value, fieldName) {
  if (value === undefined || value === null) {
    return false;
  }
  if (typeof value !== 'boolean') {
    throw new ValidationError(`${fieldName} must be a boolean`);
  }
  return value;
}

class CDPBridge {
  constructor(port = CDP_PORT, memoryDir = MEMORY_DIR, options = {}) {
    this.port = port;
    this.memoryDir = memoryDir;
    const configuredHost = typeof options.host === 'string' && options.host.trim()
      ? options.host.trim()
      : (typeof process.env.AMH_CDP_HOST === 'string' && process.env.AMH_CDP_HOST.trim()
        ? process.env.AMH_CDP_HOST.trim()
        : DEFAULT_CDP_HOST);
    this.host = configuredHost;

    const configuredToken = typeof options.token === 'string' && options.token.trim()
      ? options.token.trim()
      : (typeof process.env.AMH_CDP_TOKEN === 'string' && process.env.AMH_CDP_TOKEN.trim()
        ? process.env.AMH_CDP_TOKEN.trim()
        : '');
    this.generatedToken = !configuredToken;
    this.authToken = configuredToken || crypto.randomBytes(32).toString('hex');
    this.execFileSync = typeof options.execFileSync === 'function' ? options.execFileSync : execFileSync;

    this.clients = new Map();
    this.messageId = 0;
    this.pendingRequests = new Map();
    this.fileWatchers = [];
    this.fileChangeTimers = new Map();
    this.fileEventSequence = 0;
  }

  isTrustedHost(hostHeader) {
    const hostname = parseHostHeaderHostname(hostHeader);
    if (!hostname) return false;
    if (isLoopbackHostname(hostname)) return true;
    if (this.host && this.host !== '0.0.0.0' && this.host !== '::') {
      return hostname === this.host.toLowerCase();
    }
    return false;
  }

  verifyClientRequest(req) {
    if (!this.isTrustedHost(req?.headers?.host)) {
      return { ok: false, code: 403, message: 'Forbidden: untrusted Host header' };
    }

    const origin = req?.headers?.origin;
    if (origin !== undefined && !isTrustedOrigin(origin)) {
      return { ok: false, code: 403, message: 'Forbidden: untrusted Origin header' };
    }

    const token = extractRequestToken(req);
    if (!timingSafeTokenEqual(token, this.authToken)) {
      return { ok: false, code: 401, message: 'Unauthorized: invalid or missing authentication token' };
    }

    return { ok: true };
  }

  start() {
    // Fail clearly (instead of opaquely on first write) if the shared memory
    // store is missing or not writable by this process.
    try {
      ensureWritableDir(this.memoryDir);
    } catch (err) {
      console.error(`[CDP Bridge] ${err.message}`);
    }

    this.wss = new WebSocketServer({
      host: this.host,
      port: this.port,
      verifyClient: (info, done) => {
        const result = this.verifyClientRequest(info.req);
        if (result.ok) {
          done(true);
        } else {
          done(false, result.code, result.message);
        }
      }
    });

    this.wss.on('connection', (ws, req) => {
      const clientId = this.generateClientId();
      console.log(`[CDP Bridge] Client connected: ${clientId}`);

      this.clients.set(clientId, {
        ws,
        id: clientId,
        tool: null,
        connectedAt: new Date().toISOString()
      });

      ws.on('message', (data) => {
        this.handleMessage(clientId, data);
      });

      ws.on('close', () => {
        console.log(`[CDP Bridge] Client disconnected: ${clientId}`);
        this.clients.delete(clientId);
      });

      ws.on('error', (error) => {
        console.error(`[CDP Bridge] Client error:`, error);
      });
    });

    this.startFileWatchers();
    const address = this.wss.address();
    const listenHost = typeof address === 'object' && address ? address.address : this.host;
    const listenPort = typeof address === 'object' && address ? address.port : this.port;
    console.log(`[CDP Bridge] Listening on ws://${listenHost}:${listenPort}`);
    if (this.generatedToken) {
      console.log('[CDP Bridge] Using ephemeral session token (set AMH_CDP_TOKEN to configure a persistent token)');
    }
  }

  getWatchedFiles() {
    return [
      'radio/messages.jsonl',
      'tasks/events.jsonl',
      'inbox/events.jsonl'
    ];
  }

  getWatchedFileKind(relativePath) {
    if (relativePath === 'radio/messages.jsonl') return 'radio';
    if (relativePath === 'tasks/events.jsonl') return 'task';
    if (relativePath === 'inbox/events.jsonl') return 'memory';
    return null;
  }

  createFileChangeEvent(relativePath, eventType, ts = new Date().toISOString()) {
    return {
      type: 'amh.file-change',
      kind: this.getWatchedFileKind(relativePath),
      source: relativePath,
      eventType,
      sequence: ++this.fileEventSequence,
      ts
    };
  }

  startFileWatchers() {
    for (const relativePath of this.getWatchedFiles()) {
      const filePath = join(this.memoryDir, relativePath);
      try {
        mkdirSync(dirname(filePath), { recursive: true });
        if (!existsSync(filePath)) writeFileSync(filePath, '', 'utf8');
        const watcher = watch(filePath, { persistent: false }, (eventType) => {
          if (eventType !== 'change' && eventType !== 'rename') return;
          clearTimeout(this.fileChangeTimers.get(relativePath));
          const timer = setTimeout(() => {
            this.fileChangeTimers.delete(relativePath);
            this.broadcast(this.createFileChangeEvent(relativePath, eventType));
          }, 100);
          timer.unref?.();
          this.fileChangeTimers.set(relativePath, timer);
        });
        watcher.on('error', () => {});
        this.fileWatchers.push(watcher);
      } catch (error) {
        console.warn(`[CDP Bridge] Cannot watch ${relativePath}: ${error.message}`);
      }
    }
  }

  generateClientId() {
    return `client_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  handleMessage(clientId, data) {
    try {
      const message = JSON.parse(data.toString());
      if (!isPlainObject(message)) {
        this.sendError(clientId, null, -32600, 'Invalid Request');
        return;
      }
      console.log(`[CDP Bridge] Message from ${clientId}:`, message.method || message.type);

      if (message.method) {
        this.handleCDPMethod(clientId, message);
      } else if (message.type) {
        this.handleAMHMessage(clientId, message);
      } else if (message.id && this.pendingRequests.has(message.id)) {
        this.handleResponse(message);
      } else {
        this.sendError(clientId, message.id, -32600, 'Invalid Request');
      }
    } catch (error) {
      console.error('[CDP Bridge] Parse error:', error);
      this.sendError(clientId, null, -32700, 'Parse error');
    }
  }

  handleCDPMethod(clientId, message) {
    const { method, params, id } = message;

    switch (method) {
      case 'AMH.register':
        this.handleRegister(clientId, params, id);
        break;
      case 'AMH.task.create':
        this.handleTaskCreate(clientId, params, id);
        break;
      case 'AMH.task.list':
        this.handleTaskList(clientId, params, id);
        break;
      case 'AMH.task.update':
        this.handleTaskUpdate(clientId, params, id);
        break;
      case 'AMH.memory.read':
        this.handleMemoryRead(clientId, params, id);
        break;
      case 'AMH.memory.write':
        this.handleMemoryWrite(clientId, params, id);
        break;
      case 'AMH.radio.send':
        this.handleRadioSend(clientId, params, id);
        break;
      case 'AMH.radio.list':
        this.handleRadioList(clientId, params, id);
        break;
      case 'AMH.dispatch':
        this.handleDispatch(clientId, params, id);
        break;
      default:
        this.sendError(clientId, id, -32601, `Method not found: ${method}`);
    }
  }

  handleAMHMessage(clientId, message) {
    const { type, ...data } = message;

    switch (type) {
      case 'radio.message':
        this.broadcastRadioMessage(clientId, data);
        break;
      case 'task.event':
        this.broadcastTaskEvent(clientId, data);
        break;
      case 'workflow.event':
        this.broadcastWorkflowEvent(clientId, data);
        break;
      default:
        console.warn(`[CDP Bridge] Unknown message type: ${type}`);
    }
  }

  getClientTool(clientId) {
    const rawTool = this.clients.get(clientId)?.tool;
    if (!rawTool) return 'unknown';
    return validateRequiredString(rawTool, 'client.tool', { disallowLeadingDash: true });
  }

  handleRegister(clientId, params, id) {
    let tool;
    let version;
    try {
      const safeParams = requireParamsObject(params);
      tool = validateRequiredString(safeParams.tool, 'tool', { disallowLeadingDash: true });
      version = validateOptionalString(safeParams.version, 'version');
    } catch (error) {
      this.sendError(clientId, id, -32602, error.message);
      return;
    }

    const client = this.clients.get(clientId);

    if (client) {
      client.tool = tool;
      client.version = version;
      console.log(`[CDP Bridge] Registered tool: ${tool} (${version || 'unknown'})`);
    }

    this.sendResponse(clientId, id, {
      registered: true,
      clientId,
      tool,
      memoryDir: this.memoryDir
    });
  }

  handleTaskCreate(clientId, params, id) {
    let args;
    try {
      const safeParams = requireParamsObject(params);
      const title = validateRequiredString(safeParams.title, 'title', { disallowLeadingDash: true });
      const project = validateOptionalString(safeParams.project, 'project', { disallowLeadingDash: true });
      const priority = validateOptionalString(safeParams.priority, 'priority', { disallowLeadingDash: true }) || 'normal';
      const from = this.getClientTool(clientId);

      args = ['task', 'add', title, '--from', from, '--priority', priority];
      if (project) {
        args.push('--project', project);
      }
    } catch (error) {
      this.sendError(clientId, id, -32602, error.message);
      return;
    }

    const result = this.execAMH(...args);

    if (result.success) {
      this.sendResponse(clientId, id, result.data);
    } else {
      this.sendError(clientId, id, -32603, 'Task creation failed', result.error);
    }
  }

  handleTaskList(clientId, params, id) {
    let args;
    try {
      const safeParams = requireParamsObject(params, true);
      const status = validateOptionalString(safeParams.status, 'status', { disallowLeadingDash: true });
      const project = validateOptionalString(safeParams.project, 'project', { disallowLeadingDash: true });

      args = ['task', 'list'];
      if (status) args.push('--status', status);
      if (project) args.push('--project', project);
    } catch (error) {
      this.sendError(clientId, id, -32602, error.message);
      return;
    }

    const result = this.execAMH(...args);

    if (result.success) {
      this.sendResponse(clientId, id, result.data);
    } else {
      this.sendError(clientId, id, -32603, 'Task list failed', result.error);
    }
  }

  handleTaskUpdate(clientId, params, id) {
    let args;
    try {
      const safeParams = requireParamsObject(params);
      const taskId = validateRequiredString(safeParams.taskId, 'taskId', { disallowLeadingDash: true });
      const status = validateOptionalString(safeParams.status, 'status', { disallowLeadingDash: true });
      const note = validateOptionalString(safeParams.note, 'note', { disallowLeadingDash: true });
      const by = this.getClientTool(clientId);

      args = ['task'];

      if (status === 'done') {
        args.push('done', '--id', taskId, '--by', by);
      } else if (status === 'claimed') {
        args.push('claim', '--id', taskId, '--by', by);
      } else if (note) {
        args.push('note', '--id', taskId, '--by', by, note);
      } else {
        throw new ValidationError("status ('done' or 'claimed') or note is required");
      }
    } catch (error) {
      this.sendError(clientId, id, -32602, error.message);
      return;
    }

    const result = this.execAMH(...args);

    if (result.success) {
      this.sendResponse(clientId, id, result.data);
    } else {
      this.sendError(clientId, id, -32603, 'Task update failed', result.error);
    }
  }

  handleMemoryRead(clientId, params, id) {
    let args;
    try {
      const safeParams = requireParamsObject(params, true);
      const query = validateOptionalString(safeParams.query, 'query', { disallowLeadingDash: true });
      const project = validateOptionalString(safeParams.project, 'project', { disallowLeadingDash: true });
      const limit = validateOptionalBoundedInteger(safeParams.limit, 'limit');

      args = ['search'];
      if (query) args.push(query);
      if (project) args.push('--project', project);
      if (limit !== null) args.push('--limit', String(limit));
    } catch (error) {
      this.sendError(clientId, id, -32602, error.message);
      return;
    }

    const result = this.execAMH(...args);

    if (result.success) {
      this.sendResponse(clientId, id, result.data);
    } else {
      this.sendError(clientId, id, -32603, 'Memory read failed', result.error);
    }
  }

  handleMemoryWrite(clientId, params, id) {
    let text;
    let kind;
    let metadata;
    let source;
    try {
      const safeParams = requireParamsObject(params);
      text = validateRequiredString(safeParams.text, 'text');
      kind = validateOptionalString(safeParams.kind, 'kind');
      if (safeParams.metadata !== undefined && safeParams.metadata !== null && !isPlainObject(safeParams.metadata)) {
        throw new ValidationError('metadata must be an object');
      }
      metadata = safeParams.metadata || {};
      source = this.getClientTool(clientId);
    } catch (error) {
      this.sendError(clientId, id, -32602, error.message);
      return;
    }

    const event = {
      source,
      text,
      metadata: { ...(kind ? { kind } : {}), ...metadata }
    };

    const inboxPath = join(this.memoryDir, 'inbox', 'events.jsonl');
    const line = JSON.stringify(event) + '\n';

    try {
      mkdirSync(dirname(inboxPath), { recursive: true });
      appendFileSync(inboxPath, line);
      const syncResult = this.execAMH('sync');
      if (!syncResult.success) {
        this.sendError(clientId, id, -32603, 'Memory write failed', syncResult.error);
        return;
      }
      this.sendResponse(clientId, id, { written: true });
    } catch (error) {
      this.sendError(clientId, id, -32603, 'Memory write failed', error.message);
    }
  }

  handleRadioSend(clientId, params, id) {
    let args;
    try {
      const safeParams = requireParamsObject(params);
      const to = validateRequiredString(safeParams.to, 'to', { disallowLeadingDash: true });
      const text = validateRequiredString(safeParams.text, 'text', { disallowDoubleDash: true });
      const type = validateOptionalString(safeParams.type, 'type', { disallowLeadingDash: true });
      const project = validateOptionalString(safeParams.project, 'project', { disallowLeadingDash: true });
      const from = this.getClientTool(clientId);

      args = ['radio', 'send',
        '--from', from,
        '--to', to,
        '--text', text
      ];

      if (type) args.push('--type', type);
      if (project) args.push('--project', project);
    } catch (error) {
      this.sendError(clientId, id, -32602, error.message);
      return;
    }

    const result = this.execAMH(...args);

    if (result.success) {
      this.sendResponse(clientId, id, result.data);
    } else {
      this.sendError(clientId, id, -32603, 'Radio send failed', result.error);
    }
  }

  handleRadioList(clientId, params, id) {
    let args;
    try {
      const safeParams = requireParamsObject(params, true);
      const limit = validateOptionalBoundedInteger(safeParams.limit, 'limit');
      const from = validateOptionalString(safeParams.from, 'from', { disallowLeadingDash: true });
      const to = validateOptionalString(safeParams.to, 'to', { disallowLeadingDash: true });
      const consumer = validateOptionalString(safeParams.consumer, 'consumer', { disallowLeadingDash: true });
      const ack = validateOptionalBoolean(safeParams.ack, 'ack');

      args = ['radio', 'list'];
      if (limit !== null) args.push('--limit', String(limit));
      if (from) args.push('--from', from);
      if (to) args.push('--to', to);
      if (consumer) args.push('--consumer', consumer);
      if (ack) args.push('--ack');
    } catch (error) {
      this.sendError(clientId, id, -32602, error.message);
      return;
    }

    const result = this.execAMH(...args);

    if (result.success) {
      this.sendResponse(clientId, id, result.data);
    } else {
      this.sendError(clientId, id, -32603, 'Radio list failed', result.error);
    }
  }

  handleDispatch(clientId, params, id) {
    let args;
    try {
      const safeParams = requireParamsObject(params);
      const to = validateRequiredString(safeParams.to, 'to', { disallowLeadingDash: true });
      const project = validateOptionalString(safeParams.project, 'project', { disallowLeadingDash: true });

      args = ['dispatch', '--to', to];
      if (project) args.push('--project', project);
    } catch (error) {
      this.sendError(clientId, id, -32602, error.message);
      return;
    }

    const result = this.execAMH(...args);

    if (result.success) {
      this.sendResponse(clientId, id, result.data);
    } else {
      this.sendError(clientId, id, -32603, 'Dispatch failed', result.error);
    }
  }

  execAMH(...args) {
    try {
      const safeArgs = args.map((arg, index) => {
        if (typeof arg !== 'string' || arg.includes('\0')) {
          throw new ValidationError(`CLI argument at index ${index} must be a valid string`);
        }
        return arg;
      });

      const output = this.execFileSync(process.execPath, [CLI_ENTRYPOINT, ...safeArgs], {
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
        shell: false,
        env: {
          ...process.env,
          AI_MEMORY_DIR: this.memoryDir,
          AMH_MEMORY_DIR: this.memoryDir
        }
      });

      let data;
      try {
        data = JSON.parse(output);
      } catch {
        data = output.trim();
      }

      return { success: true, data };
    } catch (error) {
      return { success: false, error: error.message, stderr: error.stderr?.toString() };
    }
  }

  sendResponse(clientId, requestId, result) {
    const client = this.clients.get(clientId);
    if (!client) return;

    const response = {
      jsonrpc: '2.0',
      id: requestId,
      result
    };

    client.ws.send(JSON.stringify(response));
  }

  sendError(clientId, requestId, code, message, data = null) {
    const client = this.clients.get(clientId);
    if (!client) return;

    const response = {
      jsonrpc: '2.0',
      id: requestId,
      error: {
        code,
        message,
        data
      }
    };

    client.ws.send(JSON.stringify(response));
  }

  broadcastRadioMessage(fromClientId, message) {
    const broadcast = {
      type: 'radio.message',
      ...message,
      ts: new Date().toISOString()
    };

    this.broadcast(broadcast, fromClientId);
  }

  broadcastTaskEvent(fromClientId, event) {
    const broadcast = {
      type: 'task.event',
      ...event,
      ts: new Date().toISOString()
    };

    this.broadcast(broadcast, fromClientId);
  }

  broadcastWorkflowEvent(fromClientId, event) {
    const broadcast = {
      type: 'workflow.event',
      ...event,
      ts: new Date().toISOString()
    };

    this.broadcast(broadcast, fromClientId);
  }

  broadcast(message, excludeClientId = null) {
    const payload = JSON.stringify(message);

    for (const [clientId, client] of this.clients) {
      if (clientId !== excludeClientId && client.ws.readyState === 1) {
        client.ws.send(payload);
      }
    }
  }

  stop() {
    for (const timer of this.fileChangeTimers.values()) clearTimeout(timer);
    this.fileChangeTimers.clear();
    for (const watcher of this.fileWatchers) watcher.close();
    this.fileWatchers = [];
    for (const client of this.clients.values()) {
      try {
        client.ws.terminate();
      } catch {}
    }
    this.clients.clear();
    this.wss?.close();
    console.log('[CDP Bridge] Server stopped');
  }
}

// Main
if (import.meta.url === `file://${process.argv[1]}`) {
  const bridge = new CDPBridge();
  bridge.start();

  process.on('SIGINT', () => {
    console.log('\n[CDP Bridge] Shutting down...');
    bridge.stop();
    process.exit(0);
  });
}

export default CDPBridge;
