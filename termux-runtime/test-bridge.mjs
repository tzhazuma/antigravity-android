#!/usr/bin/env node
/**
 * Self-contained integration test suite for termux-runtime (Zero external deps).
 * Uses ephemeral ports, isolated temp HOME/public dirs, and a mock `agy` binary.
 */

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createBridgeServer } from "./bridge-server.mjs";

const fsp = fs.promises;
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      const port = addr.port;
      srv.close(() => resolve(port));
    });
  });
}

function execFileAsync(bin, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: 10000, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/**
 * Minimal RFC 6455 WebSocket test client supporting fragmented sending and frame parsing.
 */
function connectWsClient(urlString, { origin } = {}) {
  const url = new URL(urlString);
  const port = Number(url.port || 80);
  const host = url.hostname;
  const key = crypto.randomBytes(16).toString("base64");

  return new Promise((resolve, reject) => {
    const socket = net.connect(port, host);
    let handshakeDone = false;
    let buffer = Buffer.alloc(0);
    const queue = [];
    const waiters = [];

    function pushMessage(msg) {
      if (waiters.length > 0) {
        const w = waiters.shift();
        w.resolve(msg);
      } else {
        queue.push(msg);
      }
    }

    function failWaiters(err) {
      while (waiters.length > 0) {
        waiters.shift().reject(err);
      }
    }

    function sendFrame(opcode, payloadBuf, fin = true) {
      const mask = crypto.randomBytes(4);
      const len = payloadBuf.length;
      const b0 = (fin ? 0x80 : 0x00) | opcode;
      let header;
      if (len < 126) {
        header = Buffer.allocUnsafe(2);
        header[0] = b0;
        header[1] = 0x80 | len;
      } else if (len < 65536) {
        header = Buffer.allocUnsafe(4);
        header[0] = b0;
        header[1] = 0x80 | 126;
        header.writeUInt16BE(len, 2);
      } else {
        header = Buffer.allocUnsafe(10);
        header[0] = b0;
        header[1] = 0x80 | 127;
        header.writeBigUInt64BE(BigInt(len), 2);
      }
      const maskedPayload = Buffer.allocUnsafe(len);
      for (let i = 0; i < len; i++) {
        maskedPayload[i] = payloadBuf[i] ^ mask[i & 3];
      }
      socket.write(Buffer.concat([header, mask, maskedPayload]));
    }

    function parseIncoming() {
      while (buffer.length >= 2) {
        const byte0 = buffer[0];
        const byte1 = buffer[1];
        const opcode = byte0 & 0x0f;
        let len = byte1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buffer.length < 4) return;
          len = buffer.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buffer.length < 10) return;
          len = Number(buffer.readBigUInt64BE(2));
          offset = 10;
        }
        if (buffer.length < offset + len) return;
        const payload = buffer.subarray(offset, offset + len);
        buffer = buffer.subarray(offset + len);

        if (opcode === 0x8) {
          socket.end();
          pushMessage({ _closed: true });
          return;
        }
        if (opcode === 0x9) {
          sendFrame(0xA, payload, true);
          continue;
        }
        if (opcode === 0xA) {
          pushMessage({ _pong: true, data: payload.toString("utf8") });
          continue;
        }
        if (opcode === 0x1) {
          pushMessage(payload.toString("utf8"));
        }
      }
    }

    socket.on("connect", () => {
      const headers = [
        `GET ${url.pathname}${url.search} HTTP/1.1`,
        `Host: ${url.host}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
      ];
      if (origin) headers.push(`Origin: ${origin}`);
      headers.push("\r\n");
      socket.write(headers.join("\r\n"));
    });

    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (!handshakeDone) {
        const sep = buffer.indexOf("\r\n\r\n");
        if (sep === -1) return;
        const headText = buffer.subarray(0, sep).toString("utf8");
        buffer = buffer.subarray(sep + 4);
        if (!headText.startsWith("HTTP/1.1 101")) {
          socket.destroy();
          reject(new Error(`WS handshake rejected: ${headText.split("\r\n")[0]}`));
          return;
        }
        handshakeDone = true;
        resolve({
          sendText(str) {
            sendFrame(0x1, Buffer.from(str, "utf8"), true);
          },
          sendFragmentedText(part1, part2) {
            sendFrame(0x1, Buffer.from(part1, "utf8"), false);
            sendFrame(0x0, Buffer.from(part2, "utf8"), true);
          },
          sendPing(data = "hi") {
            sendFrame(0x9, Buffer.from(data, "utf8"), true);
          },
          sendJson(obj) {
            sendFrame(0x1, Buffer.from(JSON.stringify(obj), "utf8"), true);
          },
          nextMessage(timeoutMs = 5000) {
            if (queue.length > 0) return Promise.resolve(queue.shift());
            return new Promise((res, rej) => {
              const timer = setTimeout(() => {
                const idx = waiters.indexOf(entry);
                if (idx >= 0) waiters.splice(idx, 1);
                rej(new Error("Timed out waiting for WS message"));
              }, timeoutMs);
              const entry = {
                resolve: (v) => {
                  clearTimeout(timer);
                  res(v);
                },
                reject: (e) => {
                  clearTimeout(timer);
                  rej(e);
                },
              };
              waiters.push(entry);
            });
          },
          close() {
            try {
              sendFrame(0x8, Buffer.alloc(0), true);
            } catch {
              // ignore
            }
            socket.end();
          },
        });
        if (buffer.length > 0) parseIncoming();
        return;
      }
      parseIncoming();
    });

    socket.on("error", (err) => {
      if (!handshakeDone) reject(err);
      else failWaiters(err);
    });
  });
}

async function runTests() {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), "agy-android-test-"));
  const homeDir = path.join(tempRoot, "home");
  const publicDir = path.join(tempRoot, "public");
  const gitRepoDir = path.join(homeDir, "projects", "sample-repo");
  const mockAgyPath = path.join(tempRoot, "mock-agy.mjs");

  let bridge = null;

  try {
    await fsp.mkdir(path.join(homeDir, ".gemini", "antigravity", "skills", "demo-skill"), {
      recursive: true,
    });
    await fsp.mkdir(path.join(homeDir, ".gemini", "antigravity", "rules"), { recursive: true });
    await fsp.mkdir(path.join(homeDir, ".gemini", "antigravity", "global_workflows"), {
      recursive: true,
    });
    await fsp.mkdir(path.join(homeDir, ".gemini", "antigravity", "plugins", "demo-plugin"), {
      recursive: true,
    });
    await fsp.mkdir(path.join(homeDir, ".gemini", "antigravity", "brain", "conv-123"), {
      recursive: true,
    });
    await fsp.mkdir(path.join(homeDir, ".gemini", "antigravity-cli"), { recursive: true });
    await fsp.mkdir(publicDir, { recursive: true });
    await fsp.mkdir(gitRepoDir, { recursive: true });

    // Seed isolated test files (including secret values that must NEVER leak)
    await fsp.writeFile(
      path.join(publicDir, "index.html"),
      "<!doctype html><html><body><h1>Studio Test</h1></body></html>",
      "utf8"
    );
    await fsp.writeFile(
      path.join(homeDir, "secret-outside-public.txt"),
      "SECRET_OUTSIDE_PUBLIC",
      "utf8"
    );
    await fsp.writeFile(
      path.join(homeDir, ".gemini", "antigravity", "antigravity-oauth-token"),
      "DO_NOT_EVER_RETURN_THIS_TOKEN",
      "utf8"
    );
    await fsp.writeFile(
      path.join(homeDir, ".gemini", "antigravity", "skills", "demo-skill", "SKILL.md"),
      "---\nname: demo-skill\ndescription: Demo Android skill\n---\nBody\n",
      "utf8"
    );
    await fsp.writeFile(
      path.join(homeDir, ".gemini", "antigravity", "rules", "style.md"),
      "# Style\nKeep it clean.\n",
      "utf8"
    );
    await fsp.writeFile(
      path.join(homeDir, ".gemini", "antigravity", "global_workflows", "deploy.md"),
      "---\ndescription: Deploy workflow\n---\nSteps\n",
      "utf8"
    );
    await fsp.writeFile(
      path.join(homeDir, ".gemini", "antigravity", "mcp_config.json"),
      JSON.stringify({
        mcpServers: {
          local_tools: {
            command: "/usr/bin/python3",
            args: ["-m", "demo"],
            env: { SUPER_SECRET_API_KEY: "DO_NOT_LEAK_MCP_ENV" },
          },
        },
      }),
      "utf8"
    );
    await fsp.writeFile(
      path.join(homeDir, ".gemini", "antigravity", "plugins", "demo-plugin", "plugin.json"),
      JSON.stringify({ name: "demo-plugin", version: "0.1.0" }),
      "utf8"
    );
    await fsp.writeFile(
      path.join(homeDir, ".gemini", "antigravity-cli", "settings.json"),
      JSON.stringify({ model: "gemini-2.5-pro", secretToken: "DO_NOT_LEAK_SETTING" }),
      "utf8"
    );

    // Initialize sample git repo
    await execFileAsync("git", ["init"], { cwd: gitRepoDir });
    await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: gitRepoDir });
    await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: gitRepoDir });
    await fsp.writeFile(path.join(gitRepoDir, "README.md"), "hello\n", "utf8");
    await execFileAsync("git", ["add", "README.md"], { cwd: gitRepoDir });
    await execFileAsync("git", ["commit", "-m", "init"], { cwd: gitRepoDir });
    await fsp.writeFile(path.join(gitRepoDir, "README.md"), "hello\nworld\n", "utf8");
    await fsp.writeFile(path.join(gitRepoDir, "untracked.txt"), "new line\n", "utf8");

    // Write mock `agy` executable simulating --version, --hub, and acp
    await fsp.writeFile(
      mockAgyPath,
      `#!${process.execPath}
import http from "node:http";
import crypto from "node:crypto";
import readline from "node:readline";

const args = process.argv.slice(2);
if (args[0] === "--version") {
  console.log("1.5.9-mock");
  process.exit(0);
}

if (args.includes("--hub")) {
  const portIdx = args.indexOf("--hub-port");
  const port = Number(args[portIdx + 1] || 4400);
  const srv = http.createServer((req, res) => {
    if (req.url === "/headers-echo") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ host: req.headers.host, origin: req.headers.origin || null }));
      return;
    }
    res.writeHead(200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": "frame-ancestors 'self' http://localhost:*",
    });
    res.end(
      '<!doctype html><html><head><script>window.__APP_CONFIG__ = {"productName":"antigravity","csrfToken":"csrf-1"};</script><script type="module" src="/main.js"></script></head><body>Mock Hub</body></html>'
    );
  });
  srv.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"];
    const accept = crypto.createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\\r\\nUpgrade: websocket\\r\\nConnection: Upgrade\\r\\nSec-WebSocket-Accept: " + accept + "\\r\\n\\r\\n"
    );
    const meta = JSON.stringify({ host: req.headers.host, origin: req.headers.origin || null });
    const buf = Buffer.from(meta, "utf8");
    const frame = Buffer.concat([Buffer.from([0x81, buf.length]), buf]);
    socket.write(frame);
    socket.on("data", (d) => {
      // Echo back first unmasked frame payload if short text
      if (d.length >= 6 && (d[0] & 0x0f) === 0x1) {
        const len = d[1] & 0x7f;
        const mask = d.subarray(2, 6);
        const out = Buffer.allocUnsafe(len);
        for (let i = 0; i < len; i++) out[i] = d[6 + i] ^ mask[i & 3];
        socket.write(Buffer.concat([Buffer.from([0x81, len]), out]));
      }
    });
  });
  srv.listen(port, "127.0.0.1", () => {
    console.log("  Open in your browser:  http://localhost:" + port + "/#t=mock_token_abc123");
  });
  process.on("SIGTERM", () => srv.close(() => process.exit(0)));
} else if (args[0] === "acp") {
  console.error("Open the following URL in your local browser to authenticate: https://accounts.google.com/o/oauth2/auth?client_id=mock");
  const rl = readline.createInterface({ input: process.stdin });
  let pendingPermId = null;
  rl.on("line", (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "Mock ACP" } } }));
    } else if (msg.method === "session/new") {
      console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-1" } }));
    } else if (msg.method === "session/prompt") {
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "Thinking..." } } } }));
      pendingPermId = msg.id;
      console.log(JSON.stringify({ jsonrpc: "2.0", id: 9001, method: "session/request_permission", params: { sessionId: "sess-1", options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }] } }));
    } else if (msg.id === 9001 && msg.result) {
      console.log(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "sess-1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Approved: " + msg.result.outcome } } } }));
      console.log(JSON.stringify({ jsonrpc: "2.0", id: pendingPermId, result: { stopReason: "end_turn" } }));
    }
  });
}
`,
      "utf8"
    );
    await fsp.chmod(mockAgyPath, 0o755);

    const bridgePort = await getFreePort();
    const proxyPort = await getFreePort();
    const hubPort = await getFreePort();
    const openedUrls = [];

    const fakeSdcard = path.join(tempRoot, "fake-sdcard");
    await fsp.mkdir(fakeSdcard, { recursive: true });

    bridge = await createBridgeServer({
      bridgePort,
      proxyPort,
      hubPort,
      homeDir,
      publicDir,
      agyBin: mockAgyPath,
      ptyHelperPath: path.join(__dirname, "pty_helper.py"),
      sdcardCandidates: [path.join(homeDir, "missing-storage"), fakeSdcard],
      openUrlHandler: async (url, browser) => {
        openedUrls.push({ url, browser });
        return { method: "mock", browser };
      },
    });

    const baseUrl = `http://127.0.0.1:${bridge.bridgePort}`;
    const proxyBaseUrl = `http://127.0.0.1:${bridge.proxyPort}`;

    // 1. Static files & traversal guard
    const staticRes = await fetch(`${baseUrl}/`);
    assert.equal(staticRes.status, 200);
    assert.match(await staticRes.text(), /Studio Test/);

    const travRes = await fetch(`${baseUrl}/../secret-outside-public.txt`);
    assert.ok(travRes.status === 403 || travRes.status === 404);

    // 2. CORS check
    const corsOk = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: `http://localhost:${bridge.proxyPort}` },
    });
    assert.equal(corsOk.headers.get("access-control-allow-origin"), `http://localhost:${bridge.proxyPort}`);

    const corsBad = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: "https://evil.example" },
    });
    assert.equal(corsBad.headers.get("access-control-allow-origin"), null);

    // 3. Health & State Overview (secret safety)
    const health = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.agyInstalled, true);
    assert.equal(health.agyVersion, "1.5.9-mock");
    assert.equal(health.auth.hasOauthToken, true);
    assert.equal(health.auth.loggedIn, true);
    assert.equal(health.paths.sdcard, fakeSdcard);
    assert.ok(!JSON.stringify(health).includes("DO_NOT_EVER_RETURN_THIS_TOKEN"));

    const overviewText = await (await fetch(`${baseUrl}/api/state/overview`)).text();
    assert.ok(!overviewText.includes("DO_NOT_EVER_RETURN_THIS_TOKEN"));
    assert.ok(!overviewText.includes("DO_NOT_LEAK_MCP_ENV"));
    assert.ok(!overviewText.includes("DO_NOT_LEAK_SETTING"));
    const overview = JSON.parse(overviewText);
    assert.equal(overview.skills[0].name, "demo-skill");
    assert.equal(overview.rules[0].name, "style.md");
    assert.equal(overview.workflows[0].name, "deploy");
    assert.equal(overview.mcpServers[0].name, "local_tools");
    assert.equal(overview.plugins[0].name, "demo-plugin");
    assert.equal(overview.settings.cli.model, "gemini-2.5-pro");
    assert.equal(overview.artifacts[0].id, "conv-123");

    // 4. Settings allowlist
    const badSet = await fetch(`${baseUrl}/api/settings`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ oauthToken: "evil" }),
    });
    assert.equal(badSet.status, 400);

    const goodSet = await (
      await fetch(`${baseUrl}/api/settings`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ theme: "onyx", enterToSendOnMobile: true }),
      })
    ).json();
    assert.equal(goodSet.ok, true);
    assert.equal(goodSet.settings.theme, "onyx");

    // 5. FS + Git APIs
    const roots = await (await fetch(`${baseUrl}/api/fs/roots`)).json();
    assert.ok(roots.roots.some((r) => r.path === fs.realpathSync(homeDir)));

    const mkDirRes = await (
      await fetch(`${baseUrl}/api/fs/mkdir`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ parent: homeDir, name: "created-dir" }),
      })
    ).json();
    assert.equal(mkDirRes.ok, true);
    assert.ok(fs.existsSync(path.join(homeDir, "created-dir")));

    const listRes = await (
      await fetch(`${baseUrl}/api/fs/list?path=${encodeURIComponent(gitRepoDir)}`)
    ).json();
    assert.ok(listRes.entries.some((e) => e.name === "README.md"));

    const readRes = await (
      await fetch(`${baseUrl}/api/fs/read?path=${encodeURIComponent(path.join(gitRepoDir, "README.md"))}`)
    ).json();
    assert.equal(readRes.isBinary, false);
    assert.match(readRes.content, /world/);

    const binPath = path.join(homeDir, "bin.dat");
    await fsp.writeFile(binPath, Buffer.from([0x01, 0x00, 0x02]));
    const binRead = await (
      await fetch(`${baseUrl}/api/fs/read?path=${encodeURIComponent(binPath)}`)
    ).json();
    assert.equal(binRead.isBinary, true);
    assert.equal(binRead.content, "");

    const gitStatus = await (
      await fetch(`${baseUrl}/api/git/status?cwd=${encodeURIComponent(gitRepoDir)}`)
    ).json();
    assert.equal(gitStatus.isRepo, true);
    assert.ok(gitStatus.files.some((f) => f.path === "README.md" && f.status === "modified"));
    assert.ok(gitStatus.files.some((f) => f.path === "untracked.txt" && f.status === "untracked"));

    const gitDiff = await (
      await fetch(`${baseUrl}/api/git/diff?cwd=${encodeURIComponent(gitRepoDir)}&file=README.md`)
    ).json();
    assert.match(gitDiff.diff, /\+world/);

    const untrackedDiff = await (
      await fetch(`${baseUrl}/api/git/diff?cwd=${encodeURIComponent(gitRepoDir)}&file=untracked.txt`)
    ).json();
    assert.match(untrackedDiff.diff, /\+new line/);

    // 6. Open URL endpoint
    const openBad = await fetch(`${baseUrl}/api/open-url`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url: "javascript:alert(1)" }),
    });
    assert.equal(openBad.status, 500);

    const openOk = await (
      await fetch(`${baseUrl}/api/open-url`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url: "https://accounts.google.com/test", browser: "chrome" }),
      })
    ).json();
    assert.equal(openOk.ok, true);
    assert.deepEqual(openedUrls[0], { url: "https://accounts.google.com/test", browser: "chrome" });

    // 7. Hub lifecycle + Reverse Proxy (:proxyPort -> :hubPort)
    const hubStart = await (await fetch(`${baseUrl}/api/hub/start`, { method: "POST" })).json();
    assert.equal(hubStart.running, true);
    assert.equal(hubStart.wsLaunchUrl, `http://localhost:${bridge.proxyPort}/?useWebSocket=true#t=mock_token_abc123`);

    const proxiedHtml = await (await fetch(`${proxyBaseUrl}/`)).text();
    assert.ok(proxiedHtml.includes('window.__APP_CONFIG__ = {"productName":"antigravity"'));
    const shimIdx = proxiedHtml.indexOf(`http://localhost:${bridge.bridgePort}/android-bridge-shim.js`);
    const mainIdx = proxiedHtml.indexOf('src="/main.js"');
    assert.ok(shimIdx !== -1 && mainIdx !== -1 && shimIdx < mainIdx, "shim must inject before /main.js");

    const hdrEcho = await (
      await fetch(`${proxyBaseUrl}/headers-echo`, {
        headers: { Origin: `http://localhost:${bridge.proxyPort}` },
      })
    ).json();
    assert.equal(hdrEcho.host, `localhost:${hubPort}`);
    assert.equal(hdrEcho.origin, `http://localhost:${hubPort}`);

    const hubWs = await connectWsClient(`ws://127.0.0.1:${bridge.proxyPort}/connect-websocket`, {
      origin: `http://localhost:${bridge.proxyPort}`,
    });
    const wsMeta = JSON.parse(await hubWs.nextMessage());
    assert.equal(wsMeta.host, `localhost:${hubPort}`);
    assert.equal(wsMeta.origin, `http://localhost:${hubPort}`);
    hubWs.sendText("ping-hub");
    assert.equal(await hubWs.nextMessage(), "ping-hub");
    hubWs.close();

    // Check log redaction of #t= token
    const logs = await (await fetch(`${baseUrl}/api/logs?source=hub`)).json();
    assert.ok(!JSON.stringify(logs).includes("mock_token_abc123"));
    assert.ok(JSON.stringify(logs).includes("#t=[REDACTED]"));

    const hubStop = await (await fetch(`${baseUrl}/api/hub/stop`, { method: "POST" })).json();
    assert.equal(hubStop.running, false);

    // 8. WebSocket Origin rejection check
    await assert.rejects(() =>
      connectWsClient(`ws://127.0.0.1:${bridge.bridgePort}/ws/acp`, {
        origin: "https://evil.example",
      })
    );

    // 9. /ws/acp + RFC 6455 fragmented frames + ping/pong
    const acpWs = await connectWsClient(`ws://127.0.0.1:${bridge.bridgePort}/ws/acp`);
    const readyEvt = JSON.parse(await acpWs.nextMessage());
    assert.equal(readyEvt.type, "acp_status");
    assert.equal(readyEvt.status, "ready");

    acpWs.sendPing("hb");
    const pong = await acpWs.nextMessage();
    assert.equal(pong._pong, true);
    assert.equal(pong.data, "hb");

    acpWs.sendJson({ type: "acp_init", cwd: homeDir, appDataDir: "antigravity" });
    const acpEvents = [];
    let sawStarted = false;
    let sawOauthLog = false;
    for (let i = 0; i < 6 && !(sawStarted && sawOauthLog); i++) {
      const m = JSON.parse(await acpWs.nextMessage());
      acpEvents.push(m);
      if (m.type === "acp_status" && m.status === "started") sawStarted = true;
      if (m.type === "acp_log" && m.oauthUrl?.includes("accounts.google.com")) sawOauthLog = true;
    }
    assert.ok(sawStarted && sawOauthLog, "ACP started and OAuth URL surfaced in acp_log");

    // Send fragmented WS message for initialize RPC
    const initPayload = JSON.stringify({
      type: "acp_rpc",
      id: 1,
      method: "initialize",
      params: { protocolVersion: 1 },
    });
    acpWs.sendFragmentedText(initPayload.slice(0, 20), initPayload.slice(20));

    let initResp = null;
    for (let i = 0; i < 5; i++) {
      const m = JSON.parse(await acpWs.nextMessage());
      if (m.type === "acp_response" && m.id === 1) {
        initResp = m;
        break;
      }
    }
    assert.equal(initResp?.result?.agentInfo?.name, "Mock ACP");

    acpWs.sendJson({ type: "acp_rpc", id: 2, method: "session/new", params: { cwd: homeDir } });
    const newSessResp = JSON.parse(await acpWs.nextMessage());
    assert.equal(newSessResp.result.sessionId, "sess-1");

    const midHealth = await (await fetch(`${baseUrl}/api/health`)).json();
    assert.equal(midHealth.acp.connected, true);
    assert.equal(midHealth.acp.sessionCount, 1);

    acpWs.sendJson({ type: "acp_rpc", id: 3, method: "session/prompt", params: { sessionId: "sess-1" } });
    let sawThought = false;
    let sawPermReq = false;
    let sawApprovedMsg = false;
    let sawPromptDone = false;
    for (let i = 0; i < 10 && !sawPromptDone; i++) {
      const m = JSON.parse(await acpWs.nextMessage());
      if (m.type === "acp_notification" && m.params?.update?.sessionUpdate === "agent_thought_chunk") {
        sawThought = true;
      } else if (m.type === "acp_request" && m.method === "session/request_permission") {
        sawPermReq = true;
        acpWs.sendJson({ type: "acp_response", id: m.id, result: { outcome: "allow" } });
      } else if (
        m.type === "acp_notification" &&
        m.params?.update?.sessionUpdate === "agent_message_chunk" &&
        m.params.update.content.text.includes("Approved: allow")
      ) {
        sawApprovedMsg = true;
      } else if (m.type === "acp_response" && m.id === 3) {
        sawPromptDone = true;
      }
    }
    assert.ok(sawThought && sawPermReq && sawApprovedMsg && sawPromptDone);
    acpWs.close();

    // 10. /ws/terminal + pty_helper.py
    const termWs = await connectWsClient(
      `ws://127.0.0.1:${bridge.bridgePort}/ws/terminal?cwd=${encodeURIComponent(homeDir)}&cols=80&rows=24`
    );
    termWs.sendJson({ type: "resize", cols: 100, rows: 30 });
    termWs.sendJson({ type: "input", data: "echo PTY_TEST_OK; exit\n" });

    let termOutput = "";
    let termExitCode = null;
    for (let i = 0; i < 40; i++) {
      const raw = await termWs.nextMessage(5000);
      if (raw._closed) break;
      const m = JSON.parse(raw);
      if (m.type === "output") termOutput += m.data;
      if (m.type === "exit") {
        termExitCode = m.code;
        break;
      }
    }
    assert.match(termOutput, /PTY_TEST_OK/);
    assert.equal(termExitCode, 0);
    termWs.close();

    // 11. install.sh idempotent dry-run check in isolated HOME
    const installHome = path.join(tempRoot, "install-home");
    await fsp.mkdir(installHome, { recursive: true });
    await execFileAsync(path.join(__dirname, "install.sh"), ["--skip-download", "--skip-pkg"], {
      env: { ...process.env, HOME: installHome },
    });
    // Run a second time to verify idempotency (no duplicate PATH markers)
    await execFileAsync(path.join(__dirname, "install.sh"), ["--skip-download", "--skip-pkg"], {
      env: { ...process.env, HOME: installHome },
    });
    const zshrc = await fsp.readFile(path.join(installHome, ".zshrc"), "utf8");
    assert.equal(zshrc.match(/# >>> antigravity-android >>>/g)?.length, 1);
    const props = await fsp.readFile(path.join(installHome, ".termux", "termux.properties"), "utf8");
    assert.match(props, /^allow-external-apps = true$/m);
    assert.ok(fs.existsSync(path.join(installHome, ".local", "bin", "xdg-open")));
    assert.ok(fs.existsSync(path.join(installHome, ".local", "bin", "agy-android")));

    // Verify agy-android CLI help from installed link
    const cliHelp = await execFileAsync(path.join(installHome, ".local", "bin", "agy-android"), ["help"], {
      env: { ...process.env, HOME: installHome },
    });
    assert.match(cliHelp.stdout, /ensure-running/);

    // Verify proot-antigravity.sh honors DISTRO env and auto-detects installed ubuntu container
    const fakeProotDir = path.join(tempRoot, "proot-distro");
    await fsp.mkdir(path.join(fakeProotDir, "containers", "ubuntu"), { recursive: true });
    const prootAuto = await execFileAsync(path.join(__dirname, "proot-antigravity.sh"), ["status"], {
      env: { ...process.env, PROOT_DISTRO_DIR: fakeProotDir },
    });
    assert.match(prootAuto.stdout, /^Distro:\s+ubuntu$/m);

    const prootEnv = await execFileAsync(path.join(__dirname, "proot-antigravity.sh"), ["status"], {
      env: { ...process.env, DISTRO: "ubuntu", PROOT_DISTRO_DIR: fakeProotDir },
    });
    assert.match(prootEnv.stdout, /^Distro:\s+ubuntu$/m);

    console.log("ALL TESTS PASSED (static, CORS, FS, Git, State, Settings, Hub Proxy/WS, ACP WS, PTY Terminal, install.sh idempotency, agy-android CLI)");
  } finally {
    if (bridge) {
      await bridge.close();
    }
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
}

await runTests();
