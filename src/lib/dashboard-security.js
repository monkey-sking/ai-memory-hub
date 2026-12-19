import crypto from "node:crypto";

const LOOPBACK_HOSTS = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "[::1]",
  "::ffff:127.0.0.1"
]);

const STATE_CHANGING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);
const WS_TOKEN_SUBPROTOCOL_PREFIX = "amh-token.";

function normalizeHostName(host) {
  return String(host || "").trim().toLowerCase();
}

function getAllowedHostNames(boundHost) {
  const normalized = normalizeHostName(boundHost);
  const allowed = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);
  if (normalized && !LOOPBACK_HOSTS.has(normalized) && normalized !== "0.0.0.0" && normalized !== "::") {
    allowed.add(normalized);
    if (normalized.includes(":") && !normalized.startsWith("[")) {
      allowed.add(`[${normalized}]`);
    }
  }
  return allowed;
}

export function generateDashboardSessionToken() {
  return crypto.randomBytes(32).toString("hex");
}

export function isValidSessionToken(provided, expected) {
  if (typeof provided !== "string" || typeof expected !== "string") {
    return false;
  }
  const actualToken = provided.trim();
  const expectedToken = expected.trim();
  if (!actualToken || !expectedToken) {
    return false;
  }
  const actualBuf = Buffer.from(actualToken, "utf8");
  const expectedBuf = Buffer.from(expectedToken, "utf8");
  if (actualBuf.length !== expectedBuf.length) {
    return false;
  }
  return crypto.timingSafeEqual(actualBuf, expectedBuf);
}

export function isAllowedHost(hostHeader, boundHost, boundPort) {
  if (typeof hostHeader !== "string" || Array.isArray(hostHeader)) {
    return false;
  }
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || /\s/.test(trimmed) || trimmed.includes("/") || trimmed.includes("@")) {
    return false;
  }
  const numericPort = Number(boundPort);
  if (!Number.isInteger(numericPort) || numericPort <= 0 || numericPort > 65535) {
    return false;
  }
  const portString = String(numericPort);
  const allowedNames = getAllowedHostNames(boundHost);

  for (const name of allowedNames) {
    if (name === "::1") {
      continue;
    }
    if (trimmed === `${name}:${portString}`) {
      return true;
    }
    if (numericPort === 80 && trimmed === name) {
      return true;
    }
  }
  return false;
}

export function isAllowedOrigin(originHeader, boundHost, boundPort) {
  if (typeof originHeader !== "string" || Array.isArray(originHeader)) {
    return false;
  }
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed.toLowerCase() === "null") {
    return false;
  }
  const numericPort = Number(boundPort);
  if (!Number.isInteger(numericPort) || numericPort <= 0 || numericPort > 65535) {
    return false;
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return false;
  }
  if (parsed.origin !== trimmed) {
    return false;
  }
  const effectivePort = parsed.port || (parsed.protocol === "https:" ? "443" : "80");
  if (effectivePort !== String(numericPort)) {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  const allowedNames = getAllowedHostNames(boundHost);
  return allowedNames.has(hostname);
}

export function isCrossSiteFetch(secFetchSiteHeader) {
  if (typeof secFetchSiteHeader !== "string") {
    return false;
  }
  return secFetchSiteHeader.trim().toLowerCase() === "cross-site";
}

export function isStateChangingMethod(method) {
  return STATE_CHANGING_METHODS.has(String(method || "").trim().toUpperCase());
}

export function isJsonContentType(contentTypeHeader) {
  if (typeof contentTypeHeader !== "string") {
    return false;
  }
  const mediaType = contentTypeHeader.split(";", 1)[0].trim().toLowerCase();
  return mediaType === "application/json";
}

export function extractWebSocketToken(req, url) {
  const queryToken = url?.searchParams?.get("token");
  if (queryToken) {
    return { token: queryToken, matchedProtocol: "" };
  }

  const headerToken = req?.headers?.["x-amh-token"];
  if (typeof headerToken === "string" && headerToken.trim()) {
    return { token: headerToken.trim(), matchedProtocol: "" };
  }

  const protocolHeader = req?.headers?.["sec-websocket-protocol"];
  if (typeof protocolHeader === "string" && protocolHeader.trim()) {
    const protocols = protocolHeader
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    for (const protocol of protocols) {
      if (protocol.startsWith(WS_TOKEN_SUBPROTOCOL_PREFIX)) {
        return {
          token: protocol.slice(WS_TOKEN_SUBPROTOCOL_PREFIX.length),
          matchedProtocol: protocol
        };
      }
    }
  }

  return { token: "", matchedProtocol: "" };
}

export function injectSessionTokenIntoHtml(html, sessionToken) {
  const source = String(html || "");
  if (!sessionToken) {
    return source;
  }
  const escaped = String(sessionToken)
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
  const metaTag = `<meta name="amh-session-token" content="${escaped}" />`;
  if (/<\/head>/i.test(source)) {
    return source.replace(/<\/head>/i, `    ${metaTag}\n  </head>`);
  }
  return `${metaTag}\n${source}`;
}
