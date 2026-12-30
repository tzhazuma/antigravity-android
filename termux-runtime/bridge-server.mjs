#!/usr/bin/env node
/**
 * Antigravity Android Bridge Server (Zero external dependencies, Node >= 22 ESM)
 *
 * - :4410 (127.0.0.1): Studio static UI + REST API + /ws/acp + /ws/terminal
 * - :4411 (127.0.0.1): Reverse proxy -> agy --hub (127.0.0.1:4400) with
 *                      Host/Origin rewrite, WebSocket pass-through, and
 *                      android-bridge-shim.js <head> injection.
 */

import http from "node:http";
import net from "node:net";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import os from "node:os";

const fsp = fs.promises;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BRIDGE_VERSION = "1.0.0";
const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_JSON_BODY_BYTES = 2 * 1024 * 1024;
const MAX_HTML_PROXY_BYTES = 8 * 1024 * 1024;

const ALLOWED_SETTINGS_KEYS = new Set([
  "model",
  "effort",
  "mode",
  "approvalMode",
  "permissionMode",
  "permissionPreset",
  "theme",
  "modelProvider",
  "disableTelemetry",
  "telemetry",
  "sandbox",
  "includeDefaultCustomizations",
  "defaultCwd",
  "appDataDir",
  "preferredBrowser",
  "enterToSendOnMobile",
  "keepAwake",
  "fontSize",
]);

const MIME_TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".map": "application/json; charset=utf-8",
};

function redactSensitiveText(text) {
  if (typeof text !== "string" || !text) return "";
  return text
    .replace(/#t=[A-Za-z0-9._-]+/g, "#t=[REDACTED]")
    .replace(
      /([?&](?:access_token|refresh_token|id_token|code|client_secret|state)=)[^&\s"']+/gi,
      "$1[REDACTED]"
    )
    .replace(
      /("(?:sessionToken|bootstrapToken|csrfToken|access_token|refresh_token|apiKey)"\s*:\s*")[^"]+"/gi,
      '$1[REDACTED]"'
    );
}

function createLogger(maxEntries = 400) {
  const entries = [];
  function push(source, level, message) {
    const clean = redactSensitiveText(String(message ?? "").trimEnd());
    if (!clean) return;
    const entry = {
      ts: new Date().toISOString(),
      source,
      level,
      message: clean,
    };
    entries.push(entry);
    if (entries.length > maxEntries) {
      entries.splice(0, entries.length - maxEntries);
    }
  }
  function get({ source, lines = 200 } = {}) {
    const limit = Math.max(1, Math.min(1000, Number(lines) || 200));
    const filtered = source ? entries.filter((e) => e.source === source) : entries;
    return filtered.slice(-limit);
  }
  return { push, get };
}

function isExecutableFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return false;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExecutable(candidates, fallbackName = null) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (path.isAbsolute(candidate)) {
      if (isExecutableFile(candidate)) return candidate;
      continue;
    }
    const pathEntries = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
    for (const dir of pathEntries) {
      const full = path.join(dir, candidate);
      if (isExecutableFile(full)) return full;
    }
  }
  return fallbackName;
}

function buildRuntimeEnv(config, extra = {}) {
  const pathParts = [
    path.join(config.homeDir, ".local", "bin"),
    "/data/data/com.termux/files/home/.local/bin",
    "/data/data/com.termux/files/usr/bin",
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...(process.env.PATH || "").split(path.delimiter).filter(Boolean),
  ];
  const dedupedPath = [...new Set(pathParts)].join(path.delimiter);
  const env = {
    ...process.env,
    HOME: config.homeDir,
    PATH: dedupedPath,
    GOMEMLIMIT: process.env.GOMEMLIMIT || "1536MiB",
    NODE_OPTIONS: process.env.NODE_OPTIONS || "--dns-result-order=ipv4first",
    AGY_CLI_DISABLE_AUTO_UPDATE: process.env.AGY_CLI_DISABLE_AUTO_UPDATE || "true",
    ...extra,
  };
  if (fs.existsSync("/data/data/com.termux/files/usr/lib")) {
    env.PREFIX = process.env.PREFIX || "/data/data/com.termux/files/usr";
    if (!env.LD_LIBRARY_PATH) {
      env.LD_LIBRARY_PATH = "/data/data/com.termux/files/usr/lib";
    }
  }
  return env;
}

function resolveConfig(options = {}) {
  const homeDir = path.resolve(options.homeDir || process.env.AGY_HOME_DIR || os.homedir());
  const publicDir = path.resolve(
    options.publicDir || process.env.AGY_PUBLIC_DIR || path.join(__dirname, "public")
  );
  const ptyHelperPath = path.resolve(
    options.ptyHelperPath || process.env.AGY_PTY_HELPER || path.join(__dirname, "pty_helper.py")
  );

  const agyBin =
    options.agyBin ||
    process.env.AGY_BIN ||
    resolveExecutable([
      path.join(homeDir, ".local", "bin", "agy"),
      "/data/data/com.termux/files/home/.local/bin/agy",
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
      "agy",
    ]);

  const pythonBin =
    options.pythonBin ||
    process.env.AGY_PYTHON_BIN ||
    resolveExecutable(
      [
        "/data/data/com.termux/files/usr/bin/python3",
        "/opt/homebrew/bin/python3",
        "/usr/local/bin/python3",
        "/usr/bin/python3",
        "python3",
      ],
      "python3"
    );

  const bridgePort = Number(options.bridgePort ?? process.env.AGY_BRIDGE_PORT ?? 4410);
  const proxyPort = Number(options.proxyPort ?? process.env.AGY_PROXY_PORT ?? 4411);
  const hubPort = Number(options.hubPort ?? process.env.AGY_HUB_PORT ?? 4400);

  return {
    host: "127.0.0.1",
    bridgePort: Number.isFinite(bridgePort) ? bridgePort : 4410,
    proxyPort: Number.isFinite(proxyPort) ? proxyPort : 4411,
    hubPort: Number.isFinite(hubPort) ? hubPort : 4400,
    homeDir,
    publicDir,
    ptyHelperPath,
    agyBin,
    pythonBin,
    appDataDir: options.appDataDir || process.env.AGY_APP_DATA_DIR || "antigravity",
    autoStartHub: Boolean(options.autoStartHub ?? process.env.AGY_AUTO_START_HUB === "1"),
    disableTelemetry:
      options.disableTelemetry !== undefined
        ? Boolean(options.disableTelemetry)
        : process.env.AGY_DISABLE_TELEMETRY !== "0",
    openUrlHandler: options.openUrlHandler || null,
    sdcardCandidates: options.sdcardCandidates || null,
  };
}

function isReadableDirectory(dirPath) {
  try {
    const st = fs.statSync(dirPath);
    if (!st.isDirectory()) return false;
    fs.accessSync(dirPath, fs.constants.R_OK | fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveSdcardPath(config) {
  const candidates = config.sdcardCandidates || [
    path.join(config.homeDir, "storage", "shared"),
    "/sdcard",
    "/storage/emulated/0",
  ];
  return candidates.find((p) => isReadableDirectory(p)) || null;
}

function expandUserPath(rawPath, homeDir) {
  if (!rawPath || typeof rawPath !== "string") return homeDir;
  if (rawPath.includes("\0")) {
    throw new Error("Invalid path containing null byte");
  }
  if (rawPath === "~") return homeDir;
  if (rawPath.startsWith("~/")) return path.join(homeDir, rawPath.slice(2));
  return path.resolve(rawPath);
}

function isAllowedOrigin(origin, config, actualBridgePort, actualProxyPort) {
  if (!origin || origin === "null") return true;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return false;
    }
    const isLoopbackHost =
      parsed.hostname === "localhost" ||
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]";
    if (!isLoopbackHost) return false;
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
    return port === actualBridgePort || port === actualProxyPort || port === config.hubPort;
  } catch {
    return false;
  }
}

function setCorsHeaders(req, res, config, actualBridgePort, actualProxyPort) {
  const origin = req.headers.origin;
  if (origin && isAllowedOrigin(origin, config, actualBridgePort, actualProxyPort)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Vary", "Origin");
  } else if (!origin) {
    res.setHeader("Access-Control-Allow-Origin", `http://localhost:${actualBridgePort}`);
  }
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
}

function sendJson(res, statusCode, payload) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
  });
  res.end(body);
}

async function readJsonBody(req) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > MAX_JSON_BODY_BYTES) {
      throw new Error("Request body too large");
    }
    chunks.push(chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) return {};
  return JSON.parse(raw);
}

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      bin,
      args,
      { maxBuffer: 4 * 1024 * 1024, timeout: 10000, ...opts },
      (err, stdout, stderr) => {
        if (err) {
          err.stdout = stdout;
          err.stderr = stderr;
          reject(err);
          return;
        }
        resolve({ stdout, stderr });
      }
    );
  });
}

function isPortOpen(host, port, timeoutMs = 450) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ host, port });
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

function fileExistsNonEmpty(filePath) {
  try {
    const st = fs.statSync(filePath);
    return st.isFile() && st.size > 0;
  } catch {
    return false;
  }
}

async function readJsonSafe(filePath) {
  try {
    const text = await fsp.readFile(filePath, "utf8");
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function writeJsonAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  await fsp.mkdir(dir, { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  const content = JSON.stringify(data, null, 2) + "\n";
  await fsp.writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
  await fsp.rename(tmpPath, filePath);
}

function sanitizeObjectForClient(obj) {
  if (Array.isArray(obj)) {
    return obj.map((item) => sanitizeObjectForClient(item));
  }
  if (!obj || typeof obj !== "object") {
    return obj;
  }
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (/(token|secret|password|credential|private_?key|api_?key|cookie|auth_?header)/i.test(k)) {
      continue;
    }
    out[k] = sanitizeObjectForClient(v);
  }
  return out;
}

function extractOauthUrl(line) {
  const direct = line.match(/https:\/\/(?:accounts\.google\.com|oauth2\.googleapis\.com|auth\.cloud\.google)\/[^\s"'<>]+/i);
  if (direct) return direct[0];
  if (/(?:open|visit|authenticate|login|sign\s*in|browser|url)/i.test(line)) {
    const anyHttp = line.match(/https?:\/\/[^\s"'<>]+/i);
    if (anyHttp && !/^https?:\/\/(?:localhost|127\.0\.0\.1)/i.test(anyHttp[0])) {
      return anyHttp[0];
    }
  }
  return null;
}

function parseMarkdownFrontmatter(text) {
  if (!text.startsWith("---")) return {};
  const endIdx = text.indexOf("\n---", 3);
  if (endIdx === -1) return {};
  const block = text.slice(3, endIdx);
  const meta = {};
  for (const line of block.split(/\r?\n/)) {
    const match = line.match(/^([A-Za-z0-9_-]+)\s*:\s*(.+)$/);
    if (match) {
      meta[match[1]] = match[2].replace(/^['"]|['"]$/g, "").trim();
    }
  }
  return meta;
}

/**
 * Minimal RFC 6455 WebSocket server connection over an upgraded net.Socket.
 */
function acceptWebSocket(req, socket, head) {
  const wsKey = req.headers["sec-websocket-key"];
  if (typeof wsKey !== "string" || !wsKey) {
    socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
    socket.destroy();
    return null;
  }

  const acceptDigest = crypto
    .createHash("sha1")
    .update(wsKey + WS_MAGIC_GUID)
    .digest("base64");

  socket.write(
    [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${acceptDigest}`,
      "\r\n",
    ].join("\r\n")
  );

  let buffer = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
  let fragmentOpcode = null;
  let fragments = [];
  let fragmentBytes = 0;
  let closed = false;

  const handlers = {
    message: [],
    close: [],
    error: [],
  };

  function emit(event, ...args) {
    for (const fn of handlers[event]) {
      try {
        fn(...args);
      } catch {
        // Keep connection loop isolated from listener errors.
      }
    }
  }

  function encodeFrame(opcode, payloadBuf) {
    const len = payloadBuf.length;
    let header;
    if (len < 126) {
      header = Buffer.allocUnsafe(2);
      header[0] = 0x80 | opcode;
      header[1] = len;
    } else if (len < 65536) {
      header = Buffer.allocUnsafe(4);
      header[0] = 0x80 | opcode;
      header[1] = 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.allocUnsafe(10);
      header[0] = 0x80 | opcode;
      header[1] = 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    return Buffer.concat([header, payloadBuf]);
  }

  function sendRaw(opcode, payload = Buffer.alloc(0)) {
    if (closed || socket.destroyed || !socket.writable) return false;
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
    try {
      socket.write(encodeFrame(opcode, buf));
      return true;
    } catch {
      return false;
    }
  }

  function sendText(text) {
    return sendRaw(0x1, Buffer.from(String(text), "utf8"));
  }

  function sendJson(obj) {
    return sendText(JSON.stringify(obj));
  }

  function close(code = 1000, reason = "") {
    if (closed) return;
    closed = true;
    clearInterval(keepaliveTimer);
    if (!socket.destroyed && socket.writable) {
      const reasonBuf = Buffer.from(reason, "utf8").subarray(0, 123);
      const body = Buffer.allocUnsafe(2 + reasonBuf.length);
      body.writeUInt16BE(code, 0);
      reasonBuf.copy(body, 2);
      try {
        socket.write(encodeFrame(0x8, body));
      } catch {
        // Ignore write error during close.
      }
      socket.end();
    }
    emit("close", code, reason);
  }

  const keepaliveTimer = setInterval(() => {
    if (!closed && !socket.destroyed) {
      sendRaw(0x9, Buffer.alloc(0));
    }
  }, 25000);
  keepaliveTimer.unref?.();

  function parseFrames() {
    while (!closed && buffer.length >= 2) {
      const byte0 = buffer[0];
      const byte1 = buffer[1];
      const fin = (byte0 & 0x80) !== 0;
      const opcode = byte0 & 0x0f;
      const masked = (byte1 & 0x80) !== 0;
      let payloadLen = byte1 & 0x7f;
      let offset = 2;

      if (payloadLen === 126) {
        if (buffer.length < 4) return;
        payloadLen = buffer.readUInt16BE(2);
        offset = 4;
      } else if (payloadLen === 127) {
        if (buffer.length < 10) return;
        const bigLen = buffer.readBigUInt64BE(2);
        if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
          close(1009, "Frame too large");
          return;
        }
        payloadLen = Number(bigLen);
        offset = 10;
      }

      if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
        close(1009, "Frame too large");
        return;
      }

      let maskKey = null;
      if (masked) {
        if (buffer.length < offset + 4) return;
        maskKey = buffer.subarray(offset, offset + 4);
        offset += 4;
      }

      if (buffer.length < offset + payloadLen) return;

      let payload = buffer.subarray(offset, offset + payloadLen);
      buffer = buffer.subarray(offset + payloadLen);

      if (masked && maskKey) {
        const unmasked = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i++) {
          unmasked[i] = payload[i] ^ maskKey[i & 3];
        }
        payload = unmasked;
      } else {
        payload = Buffer.from(payload);
      }

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString("utf8") : "";
        close(code, reason);
        return;
      }

      if (opcode === 0x9) {
        sendRaw(0xA, payload);
        continue;
      }

      if (opcode === 0xA) {
        continue;
      }

      if (opcode === 0x1 || opcode === 0x2) {
        if (fin) {
          emit("message", opcode === 0x1 ? payload.toString("utf8") : payload, opcode === 0x2);
        } else {
          fragmentOpcode = opcode;
          fragments = [payload];
          fragmentBytes = payload.length;
        }
        continue;
      }

      if (opcode === 0x0) {
        if (fragmentOpcode === null) {
          close(1002, "Unexpected continuation frame");
          return;
        }
        fragmentBytes += payload.length;
        if (fragmentBytes > MAX_WS_PAYLOAD_BYTES) {
          close(1009, "Fragmented message too large");
          return;
        }
        fragments.push(payload);
        if (fin) {
          const full = Buffer.concat(fragments);
          const isBin = fragmentOpcode === 0x2;
          fragmentOpcode = null;
          fragments = [];
          fragmentBytes = 0;
          emit("message", isBin ? full : full.toString("utf8"), isBin);
        }
        continue;
      }

      close(1002, "Unsupported opcode");
      return;
    }
  }

  socket.on("data", (chunk) => {
    if (closed) return;
    buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);
    parseFrames();
  });

  socket.on("error", (err) => {
    emit("error", err);
    if (!closed) {
      closed = true;
      clearInterval(keepaliveTimer);
      emit("close", 1006, err.message);
    }
  });

  socket.on("close", () => {
    if (!closed) {
      closed = true;
      clearInterval(keepaliveTimer);
      emit("close", 1006, "Socket closed");
    }
  });

  if (buffer.length > 0) {
    parseFrames();
  }

  return {
    sendText,
    sendJson,
    close,
    ping: () => sendRaw(0x9, Buffer.alloc(0)),
    on(event, fn) {
      if (handlers[event]) handlers[event].push(fn);
    },
    get isClosed() {
      return closed;
    },
  };
}

function createHubManager(config, logger) {
  const state = {
    proc: null,
    pid: null,
    running: false,
    starting: false,
    external: false,
    token: null,
    startedAt: null,
    lastError: null,
  };
  let startPromise = null;
  let actualProxyPort = config.proxyPort;

  function setActualProxyPort(port) {
    if (port) actualProxyPort = port;
  }

  function getInfo() {
    const running = state.running;
    const tokenSuffix = state.token ? `#t=${state.token}` : "";
    const proxyBase = `http://localhost:${actualProxyPort}`;
    const directBase = `http://localhost:${config.hubPort}`;
    return {
      running,
      starting: state.starting,
      external: state.external,
      port: config.hubPort,
      proxyPort: actualProxyPort,
      pid: state.pid,
      hasToken: Boolean(state.token),
      token: state.token,
      launchUrl: running ? `${proxyBase}/${tokenSuffix}` : null,
      wsLaunchUrl: running ? `${proxyBase}/?useWebSocket=true${tokenSuffix}` : null,
      directLaunchUrl: running ? `${directBase}/${tokenSuffix}` : null,
      directWsLaunchUrl: running ? `${directBase}/?useWebSocket=true${tokenSuffix}` : null,
      startedAt: state.startedAt,
      lastError: state.lastError,
    };
  }

  async function refreshExternalStatus() {
    if (state.proc && !state.proc.killed && state.proc.exitCode === null) {
      return state.running;
    }
    const open = await isPortOpen(config.host, config.hubPort, 300);
    if (open) {
      state.running = true;
      state.external = true;
    } else if (!state.starting) {
      state.running = false;
      state.external = false;
      state.pid = null;
    }
    return state.running;
  }

  function parseHubLine(line) {
    logger.push("hub", "info", line);
    const match = line.match(/https?:\/\/(?:localhost|127\.0\.0\.1):\d+\/?(?:\?[^\s#]*)?#t=([A-Za-z0-9._-]+)/);
    if (match) {
      state.token = match[1];
    }
  }

  async function start() {
    if (startPromise) return startPromise;

    startPromise = (async () => {
      if (state.proc && state.proc.exitCode === null && (await isPortOpen(config.host, config.hubPort, 300))) {
        state.running = true;
        return getInfo();
      }

      if (await isPortOpen(config.host, config.hubPort, 300)) {
        state.running = true;
        state.external = true;
        return getInfo();
      }

      if (!config.agyBin) {
        state.lastError = "agy binary not found";
        throw new Error(state.lastError);
      }

      state.starting = true;
      state.lastError = null;
      state.external = false;
      state.token = null;

      const args = [
        "--hub",
        "--hub-port",
        String(config.hubPort),
        `--app_data_dir=${config.appDataDir}`,
      ];
      const env = buildRuntimeEnv(config, { AGY_ENABLE_HUB: "1" });
      logger.push("hub", "info", `Spawning ${config.agyBin} ${args.join(" ")}`);

      const proc = spawn(config.agyBin, args, {
        cwd: config.homeDir,
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });

      state.proc = proc;
      state.pid = proc.pid ?? null;
      state.startedAt = new Date().toISOString();

      let outBuf = "";
      let errBuf = "";

      const handleChunk = (bufName, chunk) => {
        const text = chunk.toString("utf8");
        if (bufName === "out") {
          outBuf += text;
          const lines = outBuf.split(/\r?\n/);
          outBuf = lines.pop() ?? "";
          for (const line of lines) parseHubLine(line);
        } else {
          errBuf += text;
          const lines = errBuf.split(/\r?\n/);
          errBuf = lines.pop() ?? "";
          for (const line of lines) parseHubLine(line);
        }
      };

      proc.stdout?.on("data", (c) => handleChunk("out", c));
      proc.stderr?.on("data", (c) => handleChunk("err", c));

      let exited = false;
      let exitInfo = "";
      proc.once("exit", (code, signal) => {
        exited = true;
        exitInfo = `code=${code} signal=${signal}`;
        logger.push("hub", "info", `agy --hub exited (${exitInfo})`);
        if (state.proc === proc) {
          state.proc = null;
          state.pid = null;
          state.running = false;
          state.starting = false;
        }
      });

      proc.once("error", (err) => {
        exited = true;
        state.lastError = err.message;
        logger.push("hub", "error", `Failed to spawn agy --hub: ${err.message}`);
      });

      const deadline = Date.now() + 15000;
      let portUp = false;
      while (Date.now() < deadline && !exited) {
        if (!portUp) {
          portUp = await isPortOpen(config.host, config.hubPort, 250);
        }
        if (portUp && state.token) break;
        await new Promise((r) => setTimeout(r, 150));
      }

      state.starting = false;
      if (exited) {
        state.running = false;
        state.lastError = state.lastError || `agy --hub exited prematurely (${exitInfo})`;
        throw new Error(state.lastError);
      }

      if (!portUp) {
        portUp = await isPortOpen(config.host, config.hubPort, 300);
      }
      state.running = portUp;
      if (!portUp) {
        state.lastError = `Timed out waiting for agy --hub on port ${config.hubPort}`;
        throw new Error(state.lastError);
      }

      return getInfo();
    })();

    try {
      return await startPromise;
    } finally {
      startPromise = null;
    }
  }

  async function stop() {
    const proc = state.proc;
    if (!proc || proc.exitCode !== null) {
      state.proc = null;
      state.pid = null;
      state.running = false;
      state.starting = false;
      state.token = null;
      return getInfo();
    }

    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      proc.once("exit", finish);
      try {
        proc.kill("SIGTERM");
      } catch {
        finish();
        return;
      }
      const killer = setTimeout(() => {
        try {
          proc.kill("SIGKILL");
        } catch {
          // ignore
        }
        finish();
      }, 4000);
      killer.unref?.();
    });

    state.proc = null;
    state.pid = null;
    state.running = false;
    state.starting = false;
    state.token = null;
    return getInfo();
  }

  async function restart() {
    await stop();
    return await start();
  }

  return {
    start,
    stop,
    restart,
    getInfo,
    refreshExternalStatus,
    setActualProxyPort,
  };
}

function injectShimIntoHtml(html, bridgePort) {
  const shimTag = `<script src="http://localhost:${bridgePort}/android-bridge-shim.js"></script>`;
  if (html.includes("/android-bridge-shim.js")) return html;

  const mainScriptRe = /<script\b[^>]*\bsrc=["']\/?main\.js(?:\?[^"']*)?["'][^>]*>/i;
  const mainMatch = html.match(mainScriptRe);
  if (mainMatch && mainMatch.index !== undefined) {
    return (
      html.slice(0, mainMatch.index) +
      shimTag +
      "\n    " +
      html.slice(mainMatch.index)
    );
  }

  const headCloseIdx = html.search(/<\/head>/i);
  if (headCloseIdx !== -1) {
    return html.slice(0, headCloseIdx) + "    " + shimTag + "\n  " + html.slice(headCloseIdx);
  }

  return shimTag + "\n" + html;
}

function relaxCspForShim(cspValue, bridgePort) {
  if (!cspValue || typeof cspValue !== "string") return cspValue;
  const origin = `http://localhost:${bridgePort}`;
  let updated = cspValue;
  if (/script-src\b/i.test(updated) && !updated.includes(origin)) {
    updated = updated.replace(/script-src\b/i, `script-src ${origin}`);
  }
  if (/connect-src\b/i.test(updated) && !updated.includes(origin)) {
    updated = updated.replace(/connect-src\b/i, `connect-src ${origin} ws://localhost:${bridgePort}`);
  }
  return updated;
}

function createHubProxyServer(config, hubManager, logger, getActualBridgePort) {
  const server = http.createServer(async (req, res) => {
    const up = await hubManager.refreshExternalStatus();
    if (!up) {
      try {
        await hubManager.start();
      } catch (err) {
        const msg = err?.message || "Hub server unavailable";
        const body = `<!doctype html><html><body style="background:#101010;color:#ccc;font-family:sans-serif;padding:24px;"><h2>Antigravity Hub Unavailable</h2><p>${msg.replace(/[<>&]/g, "")}</p></body></html>`;
        res.writeHead(503, { "Content-Type": "text/html; charset=utf-8" });
        res.end(body);
        return;
      }
    }

    const reqUrl = req.url || "/";
    const reqPath = reqUrl.split("?")[0];
    const accept = String(req.headers.accept || "");
    const maybeHtml =
      accept.includes("text/html") ||
      reqPath === "/" ||
      reqPath.endsWith(".html") ||
      !path.extname(reqPath);

    const outHeaders = { ...req.headers };
    delete outHeaders["proxy-connection"];
    outHeaders.host = `localhost:${config.hubPort}`;
    if (outHeaders.origin) {
      outHeaders.origin = `http://localhost:${config.hubPort}`;
    }
    if (outHeaders.referer) {
      outHeaders.referer = outHeaders.referer
        .replace(/127\.0\.0\.1/g, "localhost")
        .replace(new RegExp(`localhost:${server.address()?.port || config.proxyPort}`, "g"), `localhost:${config.hubPort}`);
    }
    if (maybeHtml) {
      outHeaders["accept-encoding"] = "identity";
    }

    const proxyReq = http.request(
      {
        hostname: config.host,
        port: config.hubPort,
        path: reqUrl,
        method: req.method,
        headers: outHeaders,
      },
      (upRes) => {
        const contentType = String(upRes.headers["content-type"] || "");
        const resHeaders = { ...upRes.headers };
        if (typeof resHeaders.location === "string") {
          const proxyPort = server.address()?.port || config.proxyPort;
          resHeaders.location = resHeaders.location.replace(
            new RegExp(`http://(?:localhost|127\\.0\\.0\\.1):${config.hubPort}`, "g"),
            `http://localhost:${proxyPort}`
          );
        }

        const isHtml = contentType.toLowerCase().includes("text/html");
        if (!isHtml) {
          res.writeHead(upRes.statusCode || 200, resHeaders);
          upRes.pipe(res);
          return;
        }

        const chunks = [];
        let totalBytes = 0;
        let overflowed = false;
        upRes.on("data", (chunk) => {
          totalBytes += chunk.length;
          if (totalBytes > MAX_HTML_PROXY_BYTES) {
            overflowed = true;
            upRes.destroy();
            if (!res.headersSent) {
              res.writeHead(502, { "Content-Type": "text/plain" });
              res.end("Upstream HTML response too large");
            }
            return;
          }
          chunks.push(chunk);
        });
        upRes.on("end", () => {
          if (overflowed || res.writableEnded) return;
          const html = Buffer.concat(chunks).toString("utf8");
          const modified = injectShimIntoHtml(html, getActualBridgePort());
          const bodyBuf = Buffer.from(modified, "utf8");
          delete resHeaders["content-length"];
          delete resHeaders["content-encoding"];
          delete resHeaders["transfer-encoding"];
          if (typeof resHeaders["content-security-policy"] === "string") {
            resHeaders["content-security-policy"] = relaxCspForShim(
              resHeaders["content-security-policy"],
              getActualBridgePort()
            );
          }
          resHeaders["content-length"] = String(bodyBuf.length);
          res.writeHead(upRes.statusCode || 200, resHeaders);
          res.end(bodyBuf);
        });
      }
    );

    proxyReq.on("error", (err) => {
      logger.push("hub", "warn", `Proxy request error: ${err.message}`);
      if (!res.headersSent) {
        res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
      }
      res.end("Hub upstream error");
    });

    req.pipe(proxyReq);
  });

  server.on("upgrade", async (req, clientSocket, head) => {
    const up = await hubManager.refreshExternalStatus();
    if (!up) {
      try {
        await hubManager.start();
      } catch {
        clientSocket.write("HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n");
        clientSocket.destroy();
        return;
      }
    }

    const upstream = net.connect(config.hubPort, config.host, () => {
      const rawLines = [`${req.method || "GET"} ${req.url || "/"} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const key = req.rawHeaders[i];
        let val = req.rawHeaders[i + 1];
        const lower = key.toLowerCase();
        if (lower === "host") val = `localhost:${config.hubPort}`;
        else if (lower === "origin") val = `http://localhost:${config.hubPort}`;
        rawLines.push(`${key}: ${val}`);
      }
      if (!req.headers.host) rawLines.push(`Host: localhost:${config.hubPort}`);
      rawLines.push("\r\n");
      upstream.write(rawLines.join("\r\n"));
      if (head && head.length > 0) upstream.write(head);
      clientSocket.pipe(upstream);
      upstream.pipe(clientSocket);
    });

    const cleanup = () => {
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };
    upstream.on("error", cleanup);
    clientSocket.on("error", cleanup);
    upstream.on("close", cleanup);
    clientSocket.on("close", cleanup);
  });

  return server;
}

async function collectStateOverview(config) {
  const geminiRoot = path.join(config.homeDir, ".gemini");
  const appDir = path.join(geminiRoot, config.appDataDir);
  const cliDir = path.join(geminiRoot, "antigravity-cli");
  const hubDir = path.join(geminiRoot, "antigravity");
  const cfgDir = path.join(geminiRoot, "config");

  const hasAppOauthToken = fileExistsNonEmpty(path.join(appDir, "antigravity-oauth-token"));
  const hasHubOauthToken = fileExistsNonEmpty(path.join(hubDir, "antigravity-oauth-token"));
  const hasCliOauthToken = fileExistsNonEmpty(path.join(cliDir, "antigravity-oauth-token"));
  const hasOauthToken = hasAppOauthToken || hasHubOauthToken || hasCliOauthToken;

  const skills = [];
  const skillRoots = [
    { scope: "antigravity", dir: path.join(hubDir, "skills") },
    { scope: "antigravity-cli", dir: path.join(cliDir, "skills") },
    { scope: "config", dir: path.join(cfgDir, "skills") },
    { scope: "gemini", dir: path.join(geminiRoot, "skills") },
  ];
  const seenSkillPaths = new Set();
  for (const root of skillRoots) {
    try {
      const entries = await fsp.readdir(root.dir, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const skillMd = path.join(root.dir, entry.name, "SKILL.md");
        if (seenSkillPaths.has(skillMd)) continue;
        try {
          const text = await fsp.readFile(skillMd, "utf8");
          const meta = parseMarkdownFrontmatter(text);
          seenSkillPaths.add(skillMd);
          skills.push({
            name: meta.name || entry.name,
            description: meta.description || "",
            scope: root.scope,
            path: skillMd,
          });
        } catch {
          // Ignore directories without readable SKILL.md
        }
      }
    } catch {
      // Directory absent
    }
  }

  const rules = [];
  const ruleFiles = [
    { scope: "global", path: path.join(geminiRoot, "GEMINI.md") },
    { scope: "global", path: path.join(geminiRoot, "AGENTS.md") },
  ];
  for (const candidate of ruleFiles) {
    try {
      const st = await fsp.stat(candidate.path);
      if (st.isFile()) {
        rules.push({
          name: path.basename(candidate.path),
          scope: candidate.scope,
          path: candidate.path,
          size: st.size,
        });
      }
    } catch {
      // ignore
    }
  }
  const ruleDirs = [
    { scope: "antigravity", dir: path.join(hubDir, "rules") },
    { scope: "antigravity-cli", dir: path.join(cliDir, "rules") },
    { scope: "config", dir: path.join(cfgDir, "rules") },
  ];
  for (const rd of ruleDirs) {
    try {
      const files = await fsp.readdir(rd.dir, { withFileTypes: true });
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith(".md")) continue;
        const full = path.join(rd.dir, f.name);
        const st = await fsp.stat(full);
        rules.push({ name: f.name, scope: rd.scope, path: full, size: st.size });
      }
    } catch {
      // ignore
    }
  }

  const workflows = [];
  const workflowDirs = [
    { scope: "antigravity", dir: path.join(hubDir, "global_workflows") },
    { scope: "antigravity", dir: path.join(hubDir, "workflows") },
    { scope: "antigravity-cli", dir: path.join(cliDir, "workflows") },
    { scope: "config", dir: path.join(cfgDir, "workflows") },
  ];
  for (const wd of workflowDirs) {
    try {
      const files = await fsp.readdir(wd.dir, { withFileTypes: true });
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith(".md")) continue;
        const full = path.join(wd.dir, f.name);
        const text = await fsp.readFile(full, "utf8");
        const meta = parseMarkdownFrontmatter(text);
        workflows.push({
          name: f.name.replace(/\.md$/, ""),
          description: meta.description || "",
          scope: wd.scope,
          path: full,
        });
      }
    } catch {
      // ignore
    }
  }

  const mcpServers = [];
  for (const [scope, cfgPath] of [
    ["antigravity", path.join(hubDir, "mcp_config.json")],
    ["antigravity-cli", path.join(cliDir, "mcp_config.json")],
  ]) {
    const parsed = await readJsonSafe(cfgPath);
    const map = parsed?.mcpServers;
    if (map && typeof map === "object") {
      for (const [name, srv] of Object.entries(map)) {
        if (!srv || typeof srv !== "object") continue;
        mcpServers.push({
          name,
          scope,
          disabled: Boolean(srv.disabled),
          transport: srv.serverUrl || srv.url ? "http" : "stdio",
          command: typeof srv.command === "string" ? path.basename(srv.command) : null,
          hasEnv: Boolean(srv.env && Object.keys(srv.env).length > 0),
        });
      }
    }
  }

  const plugins = [];
  for (const [scope, baseDir] of [
    ["antigravity", hubDir],
    ["antigravity-cli", cliDir],
  ]) {
    const installedJson = await readJsonSafe(path.join(baseDir, "plugins", "installed_plugins.json"));
    if (installedJson && typeof installedJson === "object") {
      const list = Array.isArray(installedJson)
        ? installedJson
        : Array.isArray(installedJson.plugins)
          ? installedJson.plugins
          : Object.values(installedJson);
      for (const item of list) {
        if (!item || typeof item !== "object") continue;
        plugins.push(
          sanitizeObjectForClient({
            name: item.name || item.id || "unknown",
            version: item.version || null,
            enabled: item.enabled !== false,
            scope,
          })
        );
      }
    }
    try {
      const pluginDirs = await fsp.readdir(path.join(baseDir, "plugins"), { withFileTypes: true });
      for (const entry of pluginDirs) {
        if (!entry.isDirectory()) continue;
        if (plugins.some((p) => p.name === entry.name && p.scope === scope)) continue;
        const manifest = await readJsonSafe(path.join(baseDir, "plugins", entry.name, "plugin.json"));
        plugins.push({
          name: manifest?.name || entry.name,
          version: manifest?.version || null,
          enabled: true,
          scope,
        });
      }
    } catch {
      // ignore
    }
  }

  const cliSettings = sanitizeObjectForClient((await readJsonSafe(path.join(cliDir, "settings.json"))) || {});
  const appSettings = sanitizeObjectForClient((await readJsonSafe(path.join(hubDir, "settings.json"))) || {});

  const artifacts = [];
  try {
    const brainDirs = await fsp.readdir(path.join(hubDir, "brain"), { withFileTypes: true });
    for (const entry of brainDirs) {
      if (!entry.isDirectory()) continue;
      const full = path.join(hubDir, "brain", entry.name);
      const st = await fsp.stat(full);
      artifacts.push({ id: entry.name, mtimeMs: st.mtimeMs });
    }
    artifacts.sort((a, b) => b.mtimeMs - a.mtimeMs);
  } catch {
    // ignore
  }

  const hasApiKeyEnv = Boolean(process.env.GEMINI_API_KEY);
  return {
    ok: true,
    auth: {
      loggedIn: hasOauthToken || hasApiKeyEnv,
      hasOauthToken,
      hasHubOauthToken,
      hasCliOauthToken,
      hasApiKeyEnv,
    },
    skills,
    rules,
    workflows,
    mcpServers,
    plugins,
    settings: {
      cli: cliSettings,
      app: appSettings,
    },
    artifacts: artifacts.slice(0, 50),
  };
}

function parseGitStatusPorcelain(output) {
  const lines = output.split(/\r?\n/).filter(Boolean);
  let branch = null;
  let ahead = 0;
  let behind = 0;
  const files = [];

  for (const line of lines) {
    if (line.startsWith("## ")) {
      const raw = line.slice(3).trim();
      const aheadMatch = raw.match(/ahead (\d+)/);
      const behindMatch = raw.match(/behind (\d+)/);
      if (aheadMatch) ahead = Number(aheadMatch[1]);
      if (behindMatch) behind = Number(behindMatch[1]);
      const branchPart = raw.split("...")[0].replace(/^No commits yet on /, "");
      branch = branchPart || null;
      continue;
    }

    if (line.length < 4) continue;
    const indexStatus = line[0];
    const workTreeStatus = line[1];
    let filePath = line.slice(3);
    let origPath = null;
    if (filePath.includes(" -> ")) {
      const parts = filePath.split(" -> ");
      origPath = parts[0];
      filePath = parts[1];
    }

    let status = "modified";
    if (indexStatus === "?" && workTreeStatus === "?") status = "untracked";
    else if (indexStatus === "A" || workTreeStatus === "A") status = "added";
    else if (indexStatus === "D" || workTreeStatus === "D") status = "deleted";
    else if (indexStatus === "R" || workTreeStatus === "R") status = "renamed";
    else if (indexStatus === "U" || workTreeStatus === "U") status = "conflicted";

    files.push({
      path: filePath,
      origPath,
      status,
      indexStatus,
      workTreeStatus,
      staged: indexStatus !== " " && indexStatus !== "?",
    });
  }

  return { branch, ahead, behind, files };
}

function handleAcpSocket(ws, reqUrl, config, logger, acpTracker) {
  const query = reqUrl.searchParams;
  let acpProc = null;
  let activeSessions = new Set();
  const pendingRpcMethods = new Map();
  let clientHandlesFs = false;

  const defaultCwd = (() => {
    const qCwd = query.get("cwd");
    try {
      const resolved = expandUserPath(qCwd || config.homeDir, config.homeDir);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) return resolved;
    } catch {
      // fall back below
    }
    return config.homeDir;
  })();

  let currentAppDataDir = query.get("appDataDir") || config.appDataDir;
  let currentCwd = defaultCwd;

  function stopChild() {
    if (!acpProc) return;
    const proc = acpProc;
    acpProc = null;
    acpTracker.procs.delete(proc);
    for (const sid of activeSessions) acpTracker.sessions.delete(sid);
    activeSessions.clear();
    if (proc.exitCode === null) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      const killer = setTimeout(() => {
        try {
          if (proc.exitCode === null) proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 2500);
      killer.unref?.();
    }
  }

  async function handleLocalFsRequest(msg) {
    const id = msg.id;
    const params = msg.params || {};
    const respond = (payload) => {
      if (acpProc && acpProc.stdin.writable) {
        acpProc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, ...payload }) + "\n");
      }
    };

    try {
      if (msg.method === "fs/read_text_file") {
        const target = expandUserPath(params.path, config.homeDir);
        let content = await fsp.readFile(target, "utf8");
        if (typeof params.line === "number" || typeof params.limit === "number") {
          const allLines = content.split(/\r?\n/);
          const start = Math.max(0, (params.line || 1) - 1);
          const count = params.limit ? Math.max(0, params.limit) : allLines.length;
          content = allLines.slice(start, start + count).join("\n");
        }
        respond({ result: { content } });
        return;
      }

      if (msg.method === "fs/write_text_file") {
        const target = expandUserPath(params.path, config.homeDir);
        await fsp.mkdir(path.dirname(target), { recursive: true });
        await fsp.writeFile(target, String(params.content ?? ""), "utf8");
        respond({ result: {} });
        return;
      }
    } catch (err) {
      respond({ error: { code: -32000, message: err.message } });
    }
  }

  function spawnAcp(initOpts = {}) {
    if (acpProc && acpProc.exitCode === null && !initOpts.force) {
      ws.sendJson({
        type: "acp_status",
        status: "running",
        pid: acpProc.pid,
        appDataDir: currentAppDataDir,
        cwd: currentCwd,
      });
      return;
    }

    stopChild();

    if (!config.agyBin) {
      ws.sendJson({ type: "acp_status", status: "error", message: "agy binary not found" });
      return;
    }

    if (typeof initOpts.appDataDir === "string" && initOpts.appDataDir.trim()) {
      currentAppDataDir = initOpts.appDataDir.trim();
    }
    if (typeof initOpts.cwd === "string" && initOpts.cwd.trim()) {
      try {
        const resolved = expandUserPath(initOpts.cwd, config.homeDir);
        if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) {
          currentCwd = resolved;
        }
      } catch {
        // keep currentCwd
      }
    }
    if (typeof initOpts.clientHandlesFs === "boolean") {
      clientHandlesFs = initOpts.clientHandlesFs;
    }

    const args = ["acp", "--app-data-dir", currentAppDataDir];
    if (config.disableTelemetry && initOpts.disableTelemetry !== false) {
      args.push("--disable-telemetry");
    }
    if (initOpts.sandbox === true) {
      args.push("--sandbox");
    }
    if (Array.isArray(initOpts.extraArgs)) {
      for (const a of initOpts.extraArgs) {
        if (typeof a === "string" && a.startsWith("--")) args.push(a);
      }
    }

    logger.push("acp", "info", `Spawning ${config.agyBin} ${args.join(" ")} (cwd=${currentCwd})`);
    const proc = spawn(config.agyBin, args, {
      cwd: currentCwd,
      env: buildRuntimeEnv(config),
      stdio: ["pipe", "pipe", "pipe"],
    });

    acpProc = proc;
    acpTracker.procs.add(proc);

    ws.sendJson({
      type: "acp_status",
      status: "started",
      pid: proc.pid ?? null,
      appDataDir: currentAppDataDir,
      cwd: currentCwd,
    });

    let stdoutBuf = "";
    let stderrBuf = "";

    proc.stdout.on("data", (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const lines = stdoutBuf.split(/\r?\n/);
      stdoutBuf = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          const oauthUrl = extractOauthUrl(line);
          logger.push("acp", "info", line);
          ws.sendJson({
            type: "acp_log",
            stream: "stdout",
            text: redactSensitiveText(line),
            ...(oauthUrl ? { oauthUrl } : {}),
          });
          if (oauthUrl) {
            ws.sendJson({ type: "acp_status", status: "oauth_url", url: oauthUrl });
          }
          continue;
        }

        const hasId = msg.id !== undefined && msg.id !== null;
        const isResponse = hasId && ("result" in msg || "error" in msg);
        const isRequest = hasId && typeof msg.method === "string" && !isResponse;

        if (isResponse) {
          const reqMeta = pendingRpcMethods.get(msg.id);
          pendingRpcMethods.delete(msg.id);
          if (reqMeta && !msg.error && msg.result) {
            if (
              (reqMeta.method === "session/new" ||
                reqMeta.method === "session/load" ||
                reqMeta.method === "session/resume") &&
              typeof msg.result.sessionId === "string"
            ) {
              activeSessions.add(msg.result.sessionId);
              acpTracker.sessions.add(msg.result.sessionId);
            } else if (reqMeta.method === "session/close" && reqMeta.params?.sessionId) {
              activeSessions.delete(reqMeta.params.sessionId);
              acpTracker.sessions.delete(reqMeta.params.sessionId);
            }
          }
          ws.sendJson({
            type: "acp_response",
            id: msg.id,
            result: msg.result,
            error: msg.error,
          });
        } else if (isRequest) {
          if (
            (msg.method === "fs/read_text_file" || msg.method === "fs/write_text_file") &&
            !clientHandlesFs
          ) {
            void handleLocalFsRequest(msg);
          } else {
            ws.sendJson({
              type: "acp_request",
              id: msg.id,
              method: msg.method,
              params: msg.params,
            });
          }
        } else if (typeof msg.method === "string") {
          ws.sendJson({
            type: "acp_notification",
            method: msg.method,
            params: msg.params,
          });
        }
      }
    });

    proc.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
      const lines = stderrBuf.split(/\r?\n/);
      stderrBuf = lines.pop() ?? "";
      for (const rawLine of lines) {
        const line = rawLine.trimEnd();
        if (!line) continue;
        logger.push("acp", "stderr", line);
        const oauthUrl = extractOauthUrl(line);
        ws.sendJson({
          type: "acp_log",
          stream: "stderr",
          text: redactSensitiveText(line),
          ...(oauthUrl ? { oauthUrl } : {}),
        });
        if (oauthUrl) {
          ws.sendJson({ type: "acp_status", status: "oauth_url", url: oauthUrl });
        }
      }
    });

    proc.on("exit", (code, signal) => {
      acpTracker.procs.delete(proc);
      for (const sid of activeSessions) acpTracker.sessions.delete(sid);
      activeSessions.clear();
      if (acpProc === proc) acpProc = null;
      logger.push("acp", "info", `agy acp exited code=${code} signal=${signal}`);
      ws.sendJson({ type: "acp_status", status: "exited", code, signal });
    });

    proc.on("error", (err) => {
      logger.push("acp", "error", `agy acp spawn error: ${err.message}`);
      ws.sendJson({ type: "acp_status", status: "error", message: err.message });
    });
  }

  ws.on("message", (raw) => {
    if (typeof raw !== "string") return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      ws.sendJson({ type: "acp_log", stream: "bridge", text: "Invalid JSON sent to /ws/acp" });
      return;
    }

    if (msg.type === "acp_init") {
      spawnAcp(msg);
      return;
    }

    if (msg.type === "acp_stop") {
      stopChild();
      return;
    }

    if (msg.type === "acp_rpc") {
      if (!acpProc || acpProc.exitCode !== null) {
        spawnAcp({});
      }
      if (!acpProc || !acpProc.stdin.writable) {
        ws.sendJson({
          type: "acp_response",
          id: msg.id,
          error: { code: -32000, message: "ACP process is not running" },
        });
        return;
      }
      if (msg.method === "initialize" && msg.params?.clientCapabilities?.fs) {
        clientHandlesFs = true;
      }
      if (msg.id !== undefined && msg.id !== null) {
        pendingRpcMethods.set(msg.id, { method: msg.method, params: msg.params });
      }
      const rpc = {
        jsonrpc: "2.0",
        id: msg.id,
        method: msg.method,
        ...(msg.params !== undefined ? { params: msg.params } : {}),
      };
      acpProc.stdin.write(JSON.stringify(rpc) + "\n");
      return;
    }

    if (msg.type === "acp_response") {
      if (!acpProc || !acpProc.stdin.writable) return;
      const rpcResp = {
        jsonrpc: "2.0",
        id: msg.id,
        ...(msg.error !== undefined ? { error: msg.error } : { result: msg.result ?? {} }),
      };
      acpProc.stdin.write(JSON.stringify(rpcResp) + "\n");
    }
  });

  ws.on("close", () => {
    stopChild();
  });

  const autoInit = query.get("autoInit");
  if (autoInit === "1" || autoInit === "true") {
    spawnAcp({});
  } else {
    ws.sendJson({
      type: "acp_status",
      status: "ready",
      appDataDir: currentAppDataDir,
      cwd: currentCwd,
    });
  }
}

function handleTerminalSocket(ws, reqUrl, config, logger) {
  const query = reqUrl.searchParams;
  let cwd = config.homeDir;
  if (query.get("cwd")) {
    try {
      const resolved = expandUserPath(query.get("cwd"), config.homeDir);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isDirectory()) cwd = resolved;
    } catch {
      // fall back to homeDir
    }
  }
  const cols = Math.max(10, Math.min(500, Number(query.get("cols")) || 80));
  const rows = Math.max(4, Math.min(200, Number(query.get("rows")) || 24));

  const proc = spawn(
    config.pythonBin,
    [config.ptyHelperPath, "--cwd", cwd, "--cols", String(cols), "--rows", String(rows)],
    {
      cwd,
      env: buildRuntimeEnv(config, { TERM: "xterm-256color", COLORTERM: "truecolor" }),
      stdio: ["pipe", "pipe", "pipe"],
    }
  );

  let outBuf = "";
  proc.stdout.on("data", (chunk) => {
    outBuf += chunk.toString("utf8");
    const lines = outBuf.split(/\r?\n/);
    outBuf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line);
        if (msg.type === "output") {
          ws.sendJson({ type: "output", data: msg.data });
        } else if (msg.type === "exit") {
          ws.sendJson({ type: "exit", code: msg.code ?? 0 });
        } else if (msg.type === "ready") {
          ws.sendJson({ type: "ready", pid: msg.pid, shell: msg.shell, cwd: msg.cwd });
        }
      } catch {
        // ignore non-JSON debug line
      }
    }
  });

  proc.stderr.on("data", (chunk) => {
    const text = chunk.toString("utf8").trim();
    if (text) logger.push("bridge", "stderr", `[terminal] ${text}`);
  });

  proc.on("exit", (code) => {
    if (!ws.isClosed) {
      ws.sendJson({ type: "exit", code: code ?? 0 });
    }
  });

  proc.on("error", (err) => {
    logger.push("bridge", "error", `Terminal spawn error: ${err.message}`);
    ws.sendJson({ type: "output", data: `\r\n[Terminal error: ${err.message}]\r\n` });
    ws.sendJson({ type: "exit", code: 127 });
  });

  ws.on("message", (raw) => {
    if (typeof raw !== "string" || !proc.stdin.writable) return;
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (msg.type === "input" && typeof msg.data === "string") {
      proc.stdin.write(JSON.stringify({ type: "input", data: msg.data }) + "\n");
    } else if (msg.type === "resize") {
      proc.stdin.write(
        JSON.stringify({ type: "resize", cols: Number(msg.cols) || 80, rows: Number(msg.rows) || 24 }) +
          "\n"
      );
    }
  });

  ws.on("close", () => {
    if (proc.exitCode === null) {
      try {
        if (proc.stdin.writable) proc.stdin.write('{"type":"close"}\n');
      } catch {
        // ignore
      }
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      const killer = setTimeout(() => {
        try {
          if (proc.exitCode === null) proc.kill("SIGKILL");
        } catch {
          // ignore
        }
      }, 1500);
      killer.unref?.();
    }
  });
}

async function openExternalUrl(url, browser, config, logger) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("Invalid URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// URLs are supported");
  }

  if (config.openUrlHandler) {
    return await config.openUrlHandler(parsed.toString(), browser || "default");
  }

  const targetUrl = parsed.toString();
  const isTermux = fs.existsSync("/data/data/com.termux/files/usr/bin/termux-open-url");
  const env = buildRuntimeEnv(config);

  if (isTermux) {
    if (browser === "chrome") {
      try {
        await execFileAsync(
          "am",
          [
            "start",
            "--user",
            "0",
            "-a",
            "android.intent.action.VIEW",
            "-n",
            "com.android.chrome/com.google.android.apps.chrome.Main",
            "-d",
            targetUrl,
          ],
          { env }
        );
        return { method: "am-chrome", browser: "chrome" };
      } catch (err) {
        logger.push("bridge", "warn", `Chrome intent failed, falling back: ${err.message}`);
      }
    } else if (browser === "edge") {
      try {
        await execFileAsync(
          "am",
          [
            "start",
            "--user",
            "0",
            "-a",
            "android.intent.action.VIEW",
            "-p",
            "com.microsoft.emmx",
            "-d",
            targetUrl,
          ],
          { env }
        );
        return { method: "am-edge", browser: "edge" };
      } catch (err) {
        logger.push("bridge", "warn", `Edge intent failed, falling back: ${err.message}`);
      }
    }

    try {
      await execFileAsync("/data/data/com.termux/files/usr/bin/termux-open-url", [targetUrl], { env });
      return { method: "termux-open-url", browser: browser || "default" };
    } catch {
      await execFileAsync(
        "am",
        ["start", "--user", "0", "-a", "android.intent.action.VIEW", "-d", targetUrl],
        { env }
      );
      return { method: "am-default", browser: browser || "default" };
    }
  }

  if (process.platform === "darwin") {
    await execFileAsync("open", [targetUrl], { env });
    return { method: "open", browser: browser || "default" };
  }

  await execFileAsync("xdg-open", [targetUrl], { env });
  return { method: "xdg-open", browser: browser || "default" };
}

export async function createBridgeServer(options = {}) {
  const config = resolveConfig(options);
  const logger = createLogger();
  const hubManager = createHubManager(config, logger);
  const acpTracker = {
    procs: new Set(),
    sessions: new Set(),
  };

  let cachedAgyVersion = null;
  let cachedAgyVersionAt = 0;

  async function getAgyVersion() {
    if (!config.agyBin) return null;
    const now = Date.now();
    if (cachedAgyVersion && now - cachedAgyVersionAt < 30000) {
      return cachedAgyVersion;
    }
    try {
      const { stdout } = await execFileAsync(config.agyBin, ["--version"], {
        env: buildRuntimeEnv(config),
        timeout: 4000,
      });
      cachedAgyVersion = stdout.trim().split(/\r?\n/)[0] || null;
      cachedAgyVersionAt = now;
      return cachedAgyVersion;
    } catch {
      return null;
    }
  }

  let bridgeServer = null;
  let proxyServer = null;

  const getActualBridgePort = () => bridgeServer?.address()?.port || config.bridgePort;
  const getActualProxyPort = () => proxyServer?.address()?.port || config.proxyPort;

  proxyServer = createHubProxyServer(config, hubManager, logger, getActualBridgePort);

  bridgeServer = http.createServer(async (req, res) => {
    const actualBridgePort = getActualBridgePort();
    const actualProxyPort = getActualProxyPort();
    setCorsHeaders(req, res, config, actualBridgePort, actualProxyPort);

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const reqUrl = new URL(req.url || "/", `http://${config.host}:${actualBridgePort}`);
    const pathname = reqUrl.pathname;

    try {
      if (pathname === "/api/health" && req.method === "GET") {
        await hubManager.refreshExternalStatus();
        const agyVersion = await getAgyVersion();
        const geminiRoot = path.join(config.homeDir, ".gemini");
        const hasOauthToken =
          fileExistsNonEmpty(path.join(geminiRoot, config.appDataDir, "antigravity-oauth-token")) ||
          fileExistsNonEmpty(path.join(geminiRoot, "antigravity", "antigravity-oauth-token")) ||
          fileExistsNonEmpty(path.join(geminiRoot, "antigravity-cli", "antigravity-oauth-token"));
        const hasApiKeyEnv = Boolean(process.env.GEMINI_API_KEY);
        const sdcardPath = resolveSdcardPath(config);

        sendJson(res, 200, {
          ok: true,
          version: BRIDGE_VERSION,
          platform: process.platform,
          arch: process.arch,
          agyInstalled: Boolean(config.agyBin),
          agyPath: config.agyBin,
          agyVersion,
          hub: hubManager.getInfo(),
          acp: {
            connected: acpTracker.procs.size > 0,
            activeProcesses: acpTracker.procs.size,
            sessionCount: acpTracker.sessions.size,
          },
          auth: {
            loggedIn: hasOauthToken || hasApiKeyEnv,
            hasOauthToken,
            hasApiKeyEnv,
            appDataDir: config.appDataDir,
          },
          paths: {
            home: config.homeDir,
            sdcard: sdcardPath,
            publicDir: config.publicDir,
          },
        });
        return;
      }

      if (pathname === "/api/hub/info" && req.method === "GET") {
        await hubManager.refreshExternalStatus();
        sendJson(res, 200, { ok: true, ...hubManager.getInfo() });
        return;
      }

      if (pathname === "/api/hub/start" && req.method === "POST") {
        const info = await hubManager.start();
        sendJson(res, 200, { ok: true, ...info });
        return;
      }

      if (pathname === "/api/hub/stop" && req.method === "POST") {
        const info = await hubManager.stop();
        sendJson(res, 200, { ok: true, ...info });
        return;
      }

      if (pathname === "/api/hub/restart" && req.method === "POST") {
        const info = await hubManager.restart();
        sendJson(res, 200, { ok: true, ...info });
        return;
      }

      if (pathname === "/api/fs/roots" && req.method === "GET") {
        const sdcardFallback = resolveSdcardPath(config);
        const candidates = [
          { name: "Home", path: config.homeDir, kind: "home" },
          { name: "Antigravity Android", path: path.join(config.homeDir, "antigravity-android"), kind: "app" },
          { name: "Projects", path: path.join(config.homeDir, "projects"), kind: "workspace" },
          { name: "Workspace", path: path.join(config.homeDir, "workspace"), kind: "workspace" },
          { name: "SD Card", path: "/sdcard", kind: "sdcard" },
          { name: "Shared Storage", path: path.join(config.homeDir, "storage", "shared"), kind: "sdcard" },
          { name: "Internal Storage", path: "/storage/emulated/0", kind: "sdcard" },
          ...(sdcardFallback
            ? [
                { name: "Downloads", path: path.join(sdcardFallback, "Download"), kind: "sdcard" },
                { name: "Documents", path: path.join(sdcardFallback, "Documents"), kind: "sdcard" },
              ]
            : []),
        ];
        const roots = [];
        const seen = new Set();
        for (const item of candidates) {
          try {
            const st = await fsp.stat(item.path);
            if (!st.isDirectory()) continue;
            await fsp.access(item.path, fs.constants.R_OK | fs.constants.X_OK);
            let real = path.resolve(item.path);
            try {
              real = await fsp.realpath(item.path);
            } catch {
              // Keep resolved logical path (e.g. /sdcard when parent mount lacks realpath permissions)
            }
            const dedupeKey = `${st.dev}:${st.ino}:${real}`;
            if (seen.has(dedupeKey) || seen.has(real)) continue;
            seen.add(dedupeKey);
            seen.add(real);
            let writable = false;
            try {
              await fsp.access(item.path, fs.constants.W_OK);
              writable = true;
            } catch {
              writable = false;
            }
            const preferredPath = item.kind === "sdcard" ? item.path : real;
            roots.push({ name: item.name, path: preferredPath, realPath: real, kind: item.kind, writable });
          } catch {
            // Skip missing/inaccessible roots
          }
        }
        sendJson(res, 200, { ok: true, roots });
        return;
      }

      if (pathname === "/api/fs/list" && req.method === "GET") {
        const target = expandUserPath(reqUrl.searchParams.get("path") || config.homeDir, config.homeDir);
        const showHidden = reqUrl.searchParams.get("showHidden") === "true";
        const queryFilter = (reqUrl.searchParams.get("q") || "").toLowerCase();
        const st = await fsp.stat(target);
        if (!st.isDirectory()) {
          sendJson(res, 400, { ok: false, error: "Path is not a directory" });
          return;
        }
        const dirents = await fsp.readdir(target, { withFileTypes: true });
        const entries = [];
        for (const dirent of dirents) {
          if (!showHidden && dirent.name.startsWith(".")) continue;
          if (queryFilter && !dirent.name.toLowerCase().includes(queryFilter)) continue;
          const full = path.join(target, dirent.name);
          let entryStat = null;
          let isDirectory = dirent.isDirectory();
          const isSymlink = dirent.isSymbolicLink();
          try {
            entryStat = await fsp.stat(full);
            if (isSymlink) isDirectory = entryStat.isDirectory();
          } catch {
            // Broken symlink or unreadable entry
          }
          entries.push({
            name: dirent.name,
            path: full,
            isDirectory,
            isSymlink,
            size: entryStat?.size ?? 0,
            mtimeMs: entryStat?.mtimeMs ?? 0,
          });
        }
        entries.sort((a, b) => {
          if (a.isDirectory !== b.isDirectory) return a.isDirectory ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        const parent = path.dirname(target);
        sendJson(res, 200, {
          ok: true,
          path: target,
          parent: parent !== target ? parent : null,
          entries: entries.slice(0, 500),
        });
        return;
      }

      if (pathname === "/api/fs/mkdir" && req.method === "POST") {
        const body = await readJsonBody(req);
        const rawTarget =
          body.path ||
          (body.parent && body.name ? path.join(expandUserPath(body.parent, config.homeDir), String(body.name)) : null);
        if (!rawTarget) {
          sendJson(res, 400, { ok: false, error: "Missing path" });
          return;
        }
        const target = expandUserPath(rawTarget, config.homeDir);
        await fsp.mkdir(target, { recursive: true });
        sendJson(res, 200, { ok: true, path: target });
        return;
      }

      if (pathname === "/api/fs/read" && req.method === "GET") {
        const rawPath = reqUrl.searchParams.get("path");
        if (!rawPath) {
          sendJson(res, 400, { ok: false, error: "Missing path parameter" });
          return;
        }
        const target = expandUserPath(rawPath, config.homeDir);
        const maxBytes = Math.max(1024, Math.min(1024 * 1024, Number(reqUrl.searchParams.get("maxBytes")) || 262144));
        const st = await fsp.stat(target);
        if (!st.isFile()) {
          sendJson(res, 400, { ok: false, error: "Path is not a file" });
          return;
        }
        const fh = await fsp.open(target, "r");
        try {
          const readLen = Math.min(st.size, maxBytes);
          const buf = Buffer.allocUnsafe(readLen);
          const { bytesRead } = await fh.read(buf, 0, readLen, 0);
          const slice = buf.subarray(0, bytesRead);
          const isBinary = slice.includes(0);
          sendJson(res, 200, {
            ok: true,
            path: target,
            size: st.size,
            truncated: st.size > maxBytes,
            isBinary,
            content: isBinary ? "" : slice.toString("utf8"),
          });
        } finally {
          await fh.close();
        }
        return;
      }

      if (pathname === "/api/git/status" && req.method === "GET") {
        const cwd = expandUserPath(reqUrl.searchParams.get("cwd") || config.homeDir, config.homeDir);
        try {
          const { stdout } = await execFileAsync("git", ["status", "--porcelain=v1", "-b"], {
            cwd,
            env: buildRuntimeEnv(config),
          });
          const parsed = parseGitStatusPorcelain(stdout);
          sendJson(res, 200, { ok: true, isRepo: true, cwd, ...parsed });
        } catch (err) {
          const stderr = String(err?.stderr || err?.message || "");
          if (stderr.includes("not a git repository")) {
            sendJson(res, 200, { ok: true, isRepo: false, cwd, branch: null, ahead: 0, behind: 0, files: [] });
          } else {
            sendJson(res, 400, { ok: false, error: stderr.trim() || "git status failed" });
          }
        }
        return;
      }

      if (pathname === "/api/git/diff" && req.method === "GET") {
        const cwd = expandUserPath(reqUrl.searchParams.get("cwd") || config.homeDir, config.homeDir);
        const file = reqUrl.searchParams.get("file");
        try {
          const args = file ? ["diff", "--", file] : ["diff"];
          const { stdout: unstaged } = await execFileAsync("git", args, {
            cwd,
            env: buildRuntimeEnv(config),
          });
          if (unstaged) {
            sendJson(res, 200, { ok: true, file: file || null, staged: false, diff: unstaged });
            return;
          }
          const stagedArgs = file ? ["diff", "--cached", "--", file] : ["diff", "--cached"];
          const { stdout: staged } = await execFileAsync("git", stagedArgs, {
            cwd,
            env: buildRuntimeEnv(config),
          });
          if (staged) {
            sendJson(res, 200, { ok: true, file: file || null, staged: true, diff: staged });
            return;
          }
          if (file) {
            const { stdout: stOut } = await execFileAsync(
              "git",
              ["status", "--porcelain=v1", "--", file],
              { cwd, env: buildRuntimeEnv(config) }
            );
            if (stOut.startsWith("?? ")) {
              const absFile = path.resolve(cwd, file);
              if (absFile.startsWith(path.resolve(cwd) + path.sep)) {
                try {
                  const buf = await fsp.readFile(absFile);
                  if (!buf.includes(0) && buf.length <= 65536) {
                    const lines = buf.toString("utf8").split(/\r?\n/);
                    const body = lines.map((l) => `+${l}`).join("\n");
                    const diff = `--- /dev/null\n+++ b/${file}\n@@ -0,0 +1,${lines.length} @@\n${body}\n`;
                    sendJson(res, 200, { ok: true, file, staged: false, untracked: true, diff });
                    return;
                  }
                } catch {
                  // Ignore unreadable untracked file
                }
              }
            }
          }
          sendJson(res, 200, { ok: true, file: file || null, staged: false, diff: "" });
        } catch (err) {
          sendJson(res, 400, { ok: false, error: String(err?.stderr || err?.message || "git diff failed").trim() });
        }
        return;
      }

      if (pathname === "/api/state/overview" && req.method === "GET") {
        const overview = await collectStateOverview(config);
        sendJson(res, 200, overview);
        return;
      }

      if (pathname === "/api/settings" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (!body || typeof body !== "object" || Array.isArray(body)) {
          sendJson(res, 400, { ok: false, error: "Expected JSON object" });
          return;
        }
        const updates = {};
        const rejectedKeys = [];
        for (const [k, v] of Object.entries(body)) {
          if (ALLOWED_SETTINGS_KEYS.has(k)) {
            updates[k] = v;
          } else {
            rejectedKeys.push(k);
          }
        }
        if (Object.keys(updates).length === 0 && rejectedKeys.length > 0) {
          sendJson(res, 400, {
            ok: false,
            error: `Disallowed settings keys: ${rejectedKeys.join(", ")}`,
            rejectedKeys,
          });
          return;
        }
        const settingsPath = path.join(config.homeDir, ".gemini", "antigravity-cli", "settings.json");
        const existing = (await readJsonSafe(settingsPath)) || {};
        const merged = { ...existing, ...updates };
        await writeJsonAtomic(settingsPath, merged);
        sendJson(res, 200, {
          ok: true,
          settings: sanitizeObjectForClient(merged),
          rejectedKeys,
        });
        return;
      }

      if (pathname === "/api/logs" && req.method === "GET") {
        const source = reqUrl.searchParams.get("source") || undefined;
        const lines = Number(reqUrl.searchParams.get("lines") || 200);
        sendJson(res, 200, { ok: true, logs: logger.get({ source, lines }) });
        return;
      }

      if (pathname === "/api/open-url" && req.method === "POST") {
        const body = await readJsonBody(req);
        if (!body?.url || typeof body.url !== "string") {
          sendJson(res, 400, { ok: false, error: "Missing url" });
          return;
        }
        const result = await openExternalUrl(body.url, body.browser, config, logger);
        sendJson(res, 200, { ok: true, ...result });
        return;
      }

      if (pathname.startsWith("/api/")) {
        sendJson(res, 404, { ok: false, error: "Not found" });
        return;
      }

      // Static file server from ./public/
      if (req.method !== "GET" && req.method !== "HEAD") {
        sendJson(res, 405, { ok: false, error: "Method not allowed" });
        return;
      }

      let relPath = decodeURIComponent(pathname);
      if (relPath === "/") relPath = "/index.html";
      const normalizedRel = path.posix.normalize(relPath).replace(/^(\.\.[/\\])+/, "");
      const candidatePath = path.resolve(config.publicDir, "." + normalizedRel);
      const publicRoot = path.resolve(config.publicDir);
      if (candidatePath !== publicRoot && !candidatePath.startsWith(publicRoot + path.sep)) {
        res.writeHead(403, { "Content-Type": "text/plain" });
        res.end("Forbidden");
        return;
      }

      let fileToServe = candidatePath;
      let st = null;
      try {
        st = await fsp.stat(fileToServe);
        if (st.isDirectory()) {
          fileToServe = path.join(fileToServe, "index.html");
          st = await fsp.stat(fileToServe);
        }
      } catch {
        st = null;
      }

      if (!st || !st.isFile()) {
        res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("Not Found");
        return;
      }

      const ext = path.extname(fileToServe).toLowerCase();
      const mimeType = MIME_TYPES[ext] || "application/octet-stream";
      const data = await fsp.readFile(fileToServe);
      res.writeHead(200, {
        "Content-Type": mimeType,
        "Content-Length": String(data.length),
        "Cache-Control": "no-cache",
      });
      if (req.method === "HEAD") {
        res.end();
      } else {
        res.end(data);
      }
    } catch (err) {
      logger.push("bridge", "error", `${req.method} ${pathname}: ${err.message}`);
      if (!res.headersSent) {
        sendJson(res, 500, { ok: false, error: err.message || "Internal server error" });
      }
    }
  });

  bridgeServer.on("upgrade", (req, socket, head) => {
    const actualBridgePort = getActualBridgePort();
    const actualProxyPort = getActualProxyPort();
    const origin = req.headers.origin;
    if (origin && !isAllowedOrigin(origin, config, actualBridgePort, actualProxyPort)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }

    const reqUrl = new URL(req.url || "/", `http://${config.host}:${actualBridgePort}`);
    if (reqUrl.pathname === "/ws/acp") {
      const ws = acceptWebSocket(req, socket, head);
      if (ws) handleAcpSocket(ws, reqUrl, config, logger, acpTracker);
      return;
    }

    if (reqUrl.pathname === "/ws/terminal") {
      const ws = acceptWebSocket(req, socket, head);
      if (ws) handleTerminalSocket(ws, reqUrl, config, logger);
      return;
    }

    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    socket.destroy();
  });

  await Promise.all([
    new Promise((resolve, reject) => {
      bridgeServer.once("error", reject);
      bridgeServer.listen(config.bridgePort, config.host, resolve);
    }),
    new Promise((resolve, reject) => {
      proxyServer.once("error", reject);
      proxyServer.listen(config.proxyPort, config.host, resolve);
    }),
  ]);

  hubManager.setActualProxyPort(getActualProxyPort());
  logger.push(
    "bridge",
    "info",
    `Bridge listening on http://${config.host}:${getActualBridgePort()} (Hub proxy :${getActualProxyPort()} -> :${config.hubPort})`
  );

  if (config.autoStartHub) {
    hubManager.start().catch((err) => {
      logger.push("hub", "error", `Auto-start hub failed: ${err.message}`);
    });
  }

  async function close() {
    await hubManager.stop();
    for (const proc of [...acpTracker.procs]) {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
    await Promise.all([
      new Promise((resolve) => bridgeServer.close(() => resolve())),
      new Promise((resolve) => proxyServer.close(() => resolve())),
    ]);
  }

  return {
    config,
    bridgeServer,
    proxyServer,
    hubManager,
    get bridgePort() {
      return getActualBridgePort();
    },
    get proxyPort() {
      return getActualProxyPort();
    },
    close,
  };
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(__filename);
  } catch {
    return import.meta.url === pathToFileURL(process.argv[1]).href;
  }
}

if (isMainEntry()) {
  const instance = await createBridgeServer();
  console.log(
    `Antigravity Android Bridge v${BRIDGE_VERSION} ready on http://127.0.0.1:${instance.bridgePort} (proxy :${instance.proxyPort})`
  );

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await instance.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
