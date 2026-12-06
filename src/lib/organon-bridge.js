/**
 * Optional zero-hard-dependency bridge from AMH (State & Coordination Plane)
 * to Organon (Read & Attention Plane).
 *
 * When Organon (`orgn`) is not installed, every helper degrades gracefully
 * without failing AMH dispatch or dashboard endpoints.
 */

import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";

const DEFAULT_ORGANON_UI_URL = "http://127.0.0.1:8765";
const ROLE_MAP = {
  planner: "auditor",
  executor: "builder",
  builder: "builder",
  reviewer: "verifier",
  verifier: "verifier",
  observer: "investigator",
  investigator: "investigator",
  auditor: "auditor"
};

let cachedBinaryProbe = null;

export function getOrganonUiUrl(env = process.env) {
  const raw = String(env.AMH_ORGANON_URL || DEFAULT_ORGANON_UI_URL).trim().replace(/\/+$/, "");
  return raw || DEFAULT_ORGANON_UI_URL;
}

export function isOrganonBridgeEnabled(env = process.env) {
  const raw = String(env.AMH_ORGANON_ENABLED ?? "1").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(raw);
}

export function mapAmhRoleToOrganonRole(role = "") {
  const key = String(role || "").trim().toLowerCase();
  if (!key) return "";
  return ROLE_MAP[key] || key;
}

export function resolveOrganonBinary({ env = process.env, home = os.homedir(), refresh = false } = {}) {
  if (!refresh && cachedBinaryProbe && cachedBinaryProbe.home === home && cachedBinaryProbe.pathEnv === (env.PATH || "")) {
    return cachedBinaryProbe.binary;
  }

  const names = process.platform === "win32" ? ["orgn.exe", "orgn.cmd", "organon.exe"] : ["orgn", "organon"];
  const pathDirs = String(env.PATH || "").split(path.delimiter).filter(Boolean);
  const extraDirs = process.platform === "win32"
    ? [path.join(home, ".local", "bin")]
    : [
        path.join(home, ".local", "bin"),
        path.join(home, "bin"),
        "/opt/homebrew/bin",
        "/usr/local/bin"
      ];

  let found = null;
  for (const dir of [...pathDirs, ...extraDirs]) {
    for (const name of names) {
      const candidate = path.join(dir, name);
      try {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) {
          if (process.platform === "win32" || (stat.mode & 0o111) !== 0) {
            found = candidate;
            break;
          }
        }
      } catch {
        // ignore
      }
    }
    if (found) break;
  }

  cachedBinaryProbe = { home, pathEnv: env.PATH || "", binary: found };
  return found;
}

export function resetOrganonBridgeCache() {
  cachedBinaryProbe = null;
}

function resolveOrganonPython(binaryPath) {
  if (binaryPath && process.platform !== "win32") {
    try {
      const firstLine = fs.readFileSync(binaryPath, "utf8").split("\n", 1)[0] || "";
      if (firstLine.startsWith("#!")) {
        const interp = firstLine.slice(2).trim();
        if (interp && !interp.includes("env ") && fs.existsSync(interp)) {
          return interp;
        }
      }
    } catch {
      // fall through
    }
  }
  return process.platform === "win32" ? "python" : "python3";
}

function httpRequestJson(targetUrl, { method = "GET", body = null, timeoutMs = 1500 } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch (err) {
      reject(err);
      return;
    }
    const payload = body == null ? null : Buffer.from(JSON.stringify(body), "utf8");
    const req = http.request(
      {
        protocol: parsed.protocol,
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        timeout: timeoutMs,
        headers: payload
          ? {
              "Content-Type": "application/json",
              "Content-Length": payload.length
            }
          : {}
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let data = null;
          try {
            data = text ? JSON.parse(text) : {};
          } catch {
            data = { raw: text };
          }
          if ((res.statusCode || 500) >= 400) {
            const err = new Error(data?.error || `HTTP ${res.statusCode}`);
            err.statusCode = res.statusCode;
            err.data = data;
            reject(err);
            return;
          }
          resolve(data);
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("Request timeout"));
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

export async function probeOrganonUi({ uiUrl = getOrganonUiUrl(), timeoutMs = 600 } = {}) {
  try {
    const data = await httpRequestJson(`${uiUrl}/api/workspaces`, { timeoutMs });
    return {
      running: true,
      url: uiUrl,
      currentRoot: data?.current_root || "",
      workspaces: Array.isArray(data?.workspaces) ? data.workspaces : []
    };
  } catch {
    return { running: false, url: uiUrl, currentRoot: "", workspaces: [] };
  }
}

export async function getOrganonStatus({ uiUrl = getOrganonUiUrl(), env = process.env, home = os.homedir() } = {}) {
  const enabled = isOrganonBridgeEnabled(env);
  const binary = resolveOrganonBinary({ env, home });
  const ui = enabled ? await probeOrganonUi({ uiUrl }) : { running: false, url: uiUrl, currentRoot: "", workspaces: [] };
  let version = "";
  if (binary) {
    const py = resolveOrganonPython(binary);
    const res = spawnSync(py, ["-c", "import organon; print(getattr(organon, '__version__', ''))"], {
      encoding: "utf8",
      timeout: 1200,
      windowsHide: true
    });
    if (res.status === 0) {
      version = String(res.stdout || "").trim();
    }
  }
  return {
    enabled,
    installed: Boolean(binary),
    binary: binary || "",
    version,
    uiRunning: ui.running,
    uiUrl: ui.url,
    workspaces: ui.workspaces
  };
}

export async function getOrganonSnapshot({ root = "", uiUrl = getOrganonUiUrl(), env = process.env, home = os.homedir() } = {}) {
  const status = await getOrganonStatus({ uiUrl, env, home });
  if (!status.enabled || !status.installed) {
    return { available: false, status, snapshot: null };
  }

  const targetRoot = root ? path.resolve(root) : "";
  if (status.uiRunning) {
    try {
      const qs = targetRoot ? `?root=${encodeURIComponent(targetRoot)}` : "";
      const snapshot = await httpRequestJson(`${uiUrl}/api/snapshot${qs}`, { timeoutMs: 3000 });
      return { available: true, source: "ui-http", status, snapshot };
    } catch {
      // fall through to one-shot python snapshot
    }
  }

  const py = resolveOrganonPython(status.binary);
  const script = [
    "import json, sys",
    "from organon.tree import OrganonTree",
    "from organon.ui_server import build_ui_snapshot",
    "root = sys.argv[1] or None",
    "tree = OrganonTree()",
    "snap = build_ui_snapshot(tree, root=root)",
    "print(json.dumps(snap, ensure_ascii=False))"
  ].join("; ");

  const proc = spawnSync(py, ["-c", script, targetRoot], {
    encoding: "utf8",
    timeout: 6000,
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true
  });
  if (proc.status !== 0) {
    return {
      available: false,
      status,
      snapshot: null,
      error: String(proc.stderr || proc.stdout || "Failed to load Organon snapshot").trim()
    };
  }
  try {
    const snapshot = JSON.parse(proc.stdout);
    return { available: true, source: "cli-snapshot", status, snapshot };
  } catch (err) {
    return {
      available: false,
      status,
      snapshot: null,
      error: `Invalid Organon snapshot JSON: ${err.message}`
    };
  }
}

export async function runOrganonAction(action, payload = {}, { uiUrl = getOrganonUiUrl(), env = process.env, home = os.homedir() } = {}) {
  const status = await getOrganonStatus({ uiUrl, env, home });
  if (!status.enabled || !status.installed) {
    throw new Error("Organon CLI (`orgn`) is not installed");
  }

  if (status.uiRunning && ["prune", "promote", "antibody"].includes(action)) {
    try {
      const data = await httpRequestJson(`${uiUrl}/api/${action}`, {
        method: "POST",
        body: payload,
        timeoutMs: 4000
      });
      return { ok: true, source: "ui-http", data };
    } catch {
      // fall through to CLI
    }
  }

  const args = [];
  if (action === "prune") {
    args.push("prune");
    if (payload.root) args.push("--root", String(payload.root));
    if (payload.min_weight != null) args.push("--min-weight", String(payload.min_weight));
    if (payload.prune_orphans !== false) args.push("--prune-orphans");
  } else if (action === "promote") {
    const src = String(payload.source_uri || "").trim();
    const dst = String(payload.target_uri || "").trim();
    if (!src || !dst) throw new Error("source_uri and target_uri are required");
    args.push("synapses", src, "--connect", dst, "--reason", String(payload.reason || "Promoted from AMH Dashboard"));
    if (payload.root) args.push("--root", String(payload.root));
  } else if (action === "antibody") {
    const src = String(payload.source_uri || "").trim();
    const dst = String(payload.target_uri || "").trim();
    if (!src || !dst) throw new Error("source_uri and target_uri are required");
    args.push("antibody", src, "--target", dst, "--hazard", String(payload.hazard || "Registered from AMH Dashboard"));
    if (payload.guard) args.push("--guard", String(payload.guard));
    if (payload.root) args.push("--root", String(payload.root));
  } else {
    throw new Error(`Unsupported Organon action: ${action}`);
  }

  const proc = spawnSync(status.binary, args, {
    encoding: "utf8",
    timeout: 5000,
    windowsHide: true
  });
  if (proc.status !== 0) {
    throw new Error(String(proc.stderr || proc.stdout || `orgn ${action} failed`).trim());
  }
  return {
    ok: true,
    source: "cli",
    stdout: String(proc.stdout || "").trim()
  };
}

export async function launchOrganonUi({ root = "", uiUrl = getOrganonUiUrl(), env = process.env, home = os.homedir() } = {}) {
  const status = await getOrganonStatus({ uiUrl, env, home });
  if (!status.enabled || !status.installed) {
    throw new Error("Organon CLI (`orgn`) is not installed");
  }
  if (status.uiRunning) {
    return { ok: true, alreadyRunning: true, url: uiUrl };
  }

  const parsed = new URL(uiUrl);
  const port = parsed.port || "8765";
  const args = ["ui", "--no-open", "--port", String(port)];
  if (root) args.push("--root", path.resolve(root));

  const child = spawn(status.binary, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();

  const deadline = Date.now() + 2800;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    const probe = await probeOrganonUi({ uiUrl, timeoutMs: 400 });
    if (probe.running) {
      return { ok: true, alreadyRunning: false, url: uiUrl };
    }
  }
  return { ok: false, alreadyRunning: false, url: uiUrl, error: "Organon UI did not become ready in time" };
}

/**
 * Synchronously fetch a bounded Organon role onboarding brief for AMH dispatch prompts.
 * Never throws; returns "" if Organon is disabled, absent, or times out.
 */
export function fetchOrganonRoleBrief(projectRoot, { role = "", timeoutMs = 1800, maxChars = 1800, env = process.env, home = os.homedir() } = {}) {
  if (!isOrganonBridgeEnabled(env)) return "";
  if (!projectRoot || !fs.existsSync(projectRoot)) return "";
  const binary = resolveOrganonBinary({ env, home });
  if (!binary) return "";

  const mappedRole = mapAmhRoleToOrganonRole(role);
  const args = mappedRole ? ["role", mappedRole, "--root", projectRoot] : ["role", "--root", projectRoot];
  try {
    const proc = spawnSync(binary, args, {
      encoding: "utf8",
      timeout: timeoutMs,
      maxBuffer: 512 * 1024,
      windowsHide: true
    });
    if (proc.status !== 0 || !proc.stdout) return "";
    const text = String(proc.stdout).trim();
    if (!text) return "";
    if (text.length <= maxChars) return text;
    return `${text.slice(0, maxChars).trimEnd()}\n... [truncated; run \`orgn role ${mappedRole || ""}\` for full brief]`;
  } catch {
    return "";
  }
}
