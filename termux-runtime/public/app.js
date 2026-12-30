/* Antigravity 2.0 Studio Web UI */
(function () {
  "use strict";

  const API_BASE =
    window.location.protocol === "file:" ? "http://localhost:4410" : "";
  const WS_BASE =
    window.location.protocol === "file:"
      ? "ws://localhost:4410"
      : `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}`;

  const STORAGE_KEYS = {
    theme: "agy_studio_theme",
    fontSize: "agy_studio_font_size",
    enterToSend: "agy_studio_enter_to_send",
    autoCollapseThoughts: "agy_studio_auto_collapse_thoughts",
    cwd: "agy_studio_cwd",
    recentWorkspaces: "agy_studio_recent_workspaces",
    preferredBrowser: "agy_preferred_browser",
    authDismissed: "agy_studio_auth_dismissed",
  };

  const LOCAL_COMMANDS = [
    { name: "new", description: "Start a new conversation", local: true },
    { name: "workspace", description: "Choose workspace folder", local: true },
    { name: "terminal", description: "Open interactive terminal", local: true },
    { name: "files", description: "Browse workspace files", local: true },
    { name: "git", description: "Inspect git changes & diffs", local: true },
    { name: "hub", description: "Switch to Official Antigravity Hub", local: true },
    { name: "clear", description: "Clear visible timeline", local: true },
  ];

  // Safe storage helpers
  function loadPref(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : v;
    } catch {
      return fallback;
    }
  }

  function savePref(key, value) {
    try {
      localStorage.setItem(key, String(value));
    } catch {}
  }

  function loadJsonPref(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v ? JSON.parse(v) : fallback;
    } catch {
      return fallback;
    }
  }

  // Application State
  const state = {
    theme: loadPref(STORAGE_KEYS.theme, "dark"),
    fontSize: Number(loadPref(STORAGE_KEYS.fontSize, "14")) || 14,
    enterToSend: loadPref(STORAGE_KEYS.enterToSend, "false") === "true",
    autoCollapseThoughts: loadPref(STORAGE_KEYS.autoCollapseThoughts, "true") !== "false",
    cwd: loadPref(STORAGE_KEYS.cwd, ""),
    recentWorkspaces: loadJsonPref(STORAGE_KEYS.recentWorkspaces, []),
    appDataDir: "antigravity",
    health: null,
    overview: null,
    sessions: [],
    activeSessionId: null,
    sessionTitle: "New Conversation",
    modes: { currentModeId: "", availableModes: [] },
    models: { currentModelId: "", availableModels: [] },
    configOptions: [],
    serverCommands: [],
    attachments: [], // { name, mimeType, data }
    isStreaming: false,
    authDismissed: loadPref(STORAGE_KEYS.authDismissed, "false") === "true",
    authConfirmed: false,
    oauthPending: false,
    lastAuthUrl: "",
    acpWs: null,
    acpConnected: false,
    acpInitialized: false,
    acpInitResult: null,
    acpReconnectDelay: 1500,
    rpcSeq: 1,
    pendingRpcs: new Map(),
    activeTurn: null,
    toolCards: new Map(), // toolCallId -> { data, el }
    codeStore: new Map(), // codeId -> raw string
    codeSeq: 1,
    acpLogs: [],
    filesCurrentPath: "",
    filesParentPath: "",
    previewFilePath: "",
    previewFileContent: "",
    folderModalPath: "",
    folderModalParent: "",
    termWs: null,
    termConnected: false,
    termLines: [""],
    termAnsiState: { fg: "", bold: false, dim: false },
    fsCache: new Map(),
    activePopup: null, // "slash" | "mention" | null
    popupItems: [],
    popupIndex: 0,
    mentionTriggerPos: -1,
    renderScheduled: false,
  };

  // DOM Lookup
  const $ = (id) => document.getElementById(id);

  // Escape & Safe Rendering Utilities
  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function sanitizeUrl(raw) {
    const trimmed = String(raw || "").trim();
    if (!trimmed) return null;
    if (trimmed.startsWith("#") || trimmed.startsWith("/")) return trimmed;
    try {
      const u = new URL(trimmed, window.location.origin);
      if (["http:", "https:", "mailto:", "file:"].includes(u.protocol)) {
        return trimmed;
      }
      return null;
    } catch {
      return null;
    }
  }

  function isExternalNonLocalUrl(rawUrl) {
    try {
      const u = new URL(rawUrl, window.location.href);
      if (u.protocol !== "http:" && u.protocol !== "https:") return false;
      return !["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    } catch {
      return false;
    }
  }

  function showToast(message, kind = "info") {
    const container = $("toast-container");
    if (!container) return;
    const el = document.createElement("div");
    el.className = `toast ${kind}`;
    el.textContent = message;
    container.appendChild(el);
    setTimeout(() => {
      el.remove();
    }, 3200);
  }

  async function copyText(text) {
    const str = String(text ?? "");
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(str);
        showToast("Copied to clipboard", "success");
        return;
      }
    } catch {}
    if (window.AntigravityAndroid && typeof window.AntigravityAndroid.copyToClipboard === "function") {
      window.AntigravityAndroid.copyToClipboard(str);
      showToast("Copied to clipboard", "success");
      return;
    }
    try {
      const ta = document.createElement("textarea");
      ta.value = str;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      showToast("Copied to clipboard", "success");
    } catch {
      showToast("Copy failed", "error");
    }
  }

  async function openExternalUrl(url) {
    const browser = loadPref(STORAGE_KEYS.preferredBrowser, "default");
    if (window.AntigravityAndroid && typeof window.AntigravityAndroid.openAuthUrl === "function") {
      const apkPref = browser === "default" || browser === "auto" ? "" : browser;
      window.AntigravityAndroid.openAuthUrl(url, apkPref);
      return;
    }
    try {
      const res = await fetch(`${API_BASE}/api/open-url`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ url, browser }),
      });
      if (res.ok) return;
    } catch {}
    window.open(url, "_blank", "noopener,noreferrer");
  }

  function basename(p) {
    if (!p) return "Workspace";
    const clean = p.replace(/\/+$/, "");
    if (!clean) return "/";
    const idx = clean.lastIndexOf("/");
    return idx >= 0 ? clean.slice(idx + 1) || "/" : clean;
  }

  function joinPath(base, name) {
    if (!base) return name;
    return `${base.replace(/\/+$/, "")}/${name.replace(/^\/+/, "")}`;
  }

  // Safe Markdown Renderer (escapes ALL HTML before formatting)
  function renderInlineMarkdown(escapedLine) {
    const codeTokens = [];
    let out = escapedLine.replace(/`([^`\n]+)`/g, (_m, code) => {
      const idx = codeTokens.length;
      codeTokens.push(`<code class="inline-code">${code}</code>`);
      return `\u0000CODE${idx}\u0000`;
    });

    // Links [text](url)
    out = out.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_m, label, rawHref) => {
      const unescapedHref = rawHref
        .replace(/&amp;/g, "&")
        .replace(/&#39;/g, "'")
        .replace(/&quot;/g, '"');
      const safe = sanitizeUrl(unescapedHref);
      if (!safe) return label;
      return `<a href="${escapeHtml(safe)}" target="_blank" rel="noopener noreferrer">${label}</a>`;
    });

    out = out.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    out = out.replace(/~~([^~]+)~~/g, "<del>$1</del>");
    out = out.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");

    out = out.replace(/\u0000CODE(\d+)\u0000/g, (_m, i) => codeTokens[Number(i)] || "");
    return out;
  }

  function renderMarkdown(rawText) {
    const text = String(rawText || "");
    if (!text) return "";

    // Split fenced code blocks first so their contents stay intact
    const segments = [];
    const fenceRe = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
    let lastIdx = 0;
    let match;
    while ((match = fenceRe.exec(text)) !== null) {
      if (match.index > lastIdx) {
        segments.push({ type: "md", text: text.slice(lastIdx, match.index) });
      }
      segments.push({ type: "code", lang: match[1] || "text", code: match[2] });
      lastIdx = match.index + match[0].length;
    }
    if (lastIdx < text.length) {
      const tail = text.slice(lastIdx);
      // Handle unclosed streaming fence gracefully
      const openFence = tail.match(/^```([a-zA-Z0-9_+-]*)\n([\s\S]*)$/);
      if (openFence) {
        segments.push({ type: "code", lang: openFence[1] || "text", code: openFence[2] });
      } else {
        segments.push({ type: "md", text: tail });
      }
    }

    return segments
      .map((seg) => {
        if (seg.type === "code") {
          const id = `code-${state.codeSeq++}`;
          state.codeStore.set(id, seg.code);
          return `<div class="code-block">
            <div class="code-header">
              <span class="code-lang">${escapeHtml(seg.lang)}</span>
              <button type="button" class="btn-copy-code" data-code-id="${escapeHtml(id)}">Copy</button>
            </div>
            <pre><code>${escapeHtml(seg.code)}</code></pre>
          </div>`;
        }

        const lines = escapeHtml(seg.text).split("\n");
        const html = [];
        let listType = null;
        let inQuote = false;
        let paraBuf = [];
        let tableRows = [];

        function flushPara() {
          if (paraBuf.length > 0) {
            html.push(`<p>${renderInlineMarkdown(paraBuf.join("<br>"))}</p>`);
            paraBuf = [];
          }
        }
        function closeList() {
          if (listType) {
            html.push(`</${listType}>`);
            listType = null;
          }
        }
        function closeQuote() {
          if (inQuote) {
            html.push("</blockquote>");
            inQuote = false;
          }
        }
        function flushTable() {
          if (tableRows.length === 0) return;
          const isSep = (row) => /^\|?(\s*:?-+:?\s*\|)+\s*:?-+:?\s*\|?$/.test(row.trim());
          const parseRow = (row) =>
            row
              .trim()
              .replace(/^\|/, "")
              .replace(/\|$/, "")
              .split("|")
              .map((c) => renderInlineMarkdown(c.trim()));

          if (tableRows.length >= 2 && isSep(tableRows[1])) {
            const headers = parseRow(tableRows[0]);
            const body = tableRows.slice(2).map(parseRow);
            html.push(
              `<table><thead><tr>${headers
                .map((h) => `<th>${h}</th>`)
                .join("")}</tr></thead><tbody>${body
                .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
                .join("")}</tbody></table>`
            );
          } else {
            for (const r of tableRows) {
              paraBuf.push(r);
            }
            flushPara();
          }
          tableRows = [];
        }

        for (const line of lines) {
          const trimmed = line.trim();
          if (trimmed.startsWith("|") && trimmed.includes("|", 1)) {
            flushPara();
            closeList();
            closeQuote();
            tableRows.push(line);
            continue;
          }
          flushTable();

          if (!trimmed) {
            flushPara();
            closeList();
            closeQuote();
            continue;
          }

          if (/^---+$/.test(trimmed) || /^\*\*\*+$/.test(trimmed)) {
            flushPara();
            closeList();
            closeQuote();
            html.push("<hr>");
            continue;
          }

          const heading = line.match(/^(#{1,4})\s+(.+)$/);
          if (heading) {
            flushPara();
            closeList();
            closeQuote();
            const lvl = heading[1].length;
            html.push(`<h${lvl}>${renderInlineMarkdown(heading[2])}</h${lvl}>`);
            continue;
          }

          if (line.startsWith("&gt; ")) {
            flushPara();
            closeList();
            if (!inQuote) {
              html.push("<blockquote>");
              inQuote = true;
            }
            html.push(`<p>${renderInlineMarkdown(line.slice(5))}</p>`);
            continue;
          }
          closeQuote();

          const ul = line.match(/^\s*[-*]\s+(.+)$/);
          if (ul) {
            flushPara();
            if (listType !== "ul") {
              closeList();
              listType = "ul";
              html.push("<ul>");
            }
            html.push(`<li>${renderInlineMarkdown(ul[1])}</li>`);
            continue;
          }

          const ol = line.match(/^\s*\d+\.\s+(.+)$/);
          if (ol) {
            flushPara();
            if (listType !== "ol") {
              closeList();
              listType = "ol";
              html.push("<ol>");
            }
            html.push(`<li>${renderInlineMarkdown(ol[1])}</li>`);
            continue;
          }

          closeList();
          paraBuf.push(line);
        }

        flushTable();
        flushPara();
        closeList();
        closeQuote();
        return html.join("");
      })
      .join("");
  }

  // Diff Formatter
  function buildSimpleLineDiff(oldText, newText) {
    const oldLines = String(oldText ?? "").split("\n");
    const newLines = String(newText ?? "").split("\n");
    const lines = [];
    const maxCompare = 200;
    if (oldLines.length <= maxCompare && newLines.length <= maxCompare) {
      let i = 0;
      let j = 0;
      while (i < oldLines.length && j < newLines.length && oldLines[i] === newLines[j]) {
        i++;
        j++;
      }
      let oi = oldLines.length - 1;
      let nj = newLines.length - 1;
      while (oi >= i && nj >= j && oldLines[oi] === newLines[nj]) {
        oi--;
        nj--;
      }
      const ctxStart = Math.max(0, i - 2);
      for (let k = ctxStart; k < i; k++) lines.push(` ${oldLines[k]}`);
      for (let k = i; k <= oi; k++) lines.push(`-${oldLines[k]}`);
      for (let k = j; k <= nj; k++) lines.push(`+${newLines[k]}`);
      const ctxEnd = Math.min(oldLines.length - 1, oi + 2);
      for (let k = oi + 1; k <= ctxEnd; k++) lines.push(` ${oldLines[k]}`);
      return lines.join("\n");
    }
    return [
      ...oldLines.slice(0, 60).map((l) => `-${l}`),
      ...newLines.slice(0, 60).map((l) => `+${l}`),
    ].join("\n");
  }

  function renderColoredDiffHtml(diffText) {
    return String(diffText || "")
      .split("\n")
      .map((line) => {
        let cls = "";
        if (line.startsWith("+++") || line.startsWith("---")) cls = "hunk";
        else if (line.startsWith("+")) cls = "add";
        else if (line.startsWith("-")) cls = "del";
        else if (line.startsWith("@@") || line.startsWith("diff ")) cls = "hunk";
        return `<span class="diff-line ${cls}">${escapeHtml(line)}</span>`;
      })
      .join("");
  }

  // Theme & Appearance
  function applyTheme(theme) {
    const valid = ["dark", "light", "onyx"].includes(theme) ? theme : "dark";
    state.theme = valid;
    document.documentElement.setAttribute("data-theme", valid);
    savePref(STORAGE_KEYS.theme, valid);
    const metaTheme = $("meta-theme-color");
    if (metaTheme) {
      metaTheme.content = valid === "light" ? "#F2F2F2" : valid === "onyx" ? "#070708" : "#101010";
    }
    document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.themeChoice === valid);
    });
  }

  function applyFontSize(px) {
    const size = [12, 14, 16].includes(Number(px)) ? Number(px) : 14;
    state.fontSize = size;
    document.documentElement.style.setProperty("--base-font-size", `${size}px`);
    savePref(STORAGE_KEYS.fontSize, size);
    document.querySelectorAll("[data-fontsize]").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.dataset.fontsize) === size);
    });
  }

  function syncEnterToSendUI() {
    const chk = $("toggle-enter-send");
    if (chk) chk.checked = state.enterToSend;
    const pill = $("btn-enter-mode-pill");
    if (pill) {
      pill.textContent = state.enterToSend ? "Enter: Send" : "Enter: Newline";
      pill.classList.toggle("active", state.enterToSend);
    }
  }

  // Responsive Sidebars
  function isMobileViewport() {
    return window.innerWidth <= 768;
  }

  function syncBackdrop() {
    const mobile = isMobileViewport();
    const leftOpen = $("left-sidebar").classList.contains("mobile-open");
    const rightOpen = $("aux-drawer").classList.contains("mobile-open");
    $("mobile-backdrop").classList.toggle("hidden", !mobile || (!leftOpen && !rightOpen));
  }

  function openLeftSidebar() {
    if (isMobileViewport()) {
      $("aux-drawer").classList.remove("mobile-open");
      $("left-sidebar").classList.add("mobile-open");
      syncBackdrop();
    } else {
      $("left-sidebar").classList.remove("collapsed");
    }
  }

  function closeLeftSidebar() {
    if (isMobileViewport()) {
      $("left-sidebar").classList.remove("mobile-open");
      syncBackdrop();
    } else {
      $("left-sidebar").classList.add("collapsed");
    }
  }

  function toggleLeftSidebar() {
    if (isMobileViewport()) {
      if ($("left-sidebar").classList.contains("mobile-open")) closeLeftSidebar();
      else openLeftSidebar();
    } else {
      $("left-sidebar").classList.toggle("collapsed");
    }
  }

  function openAuxDrawer(tabName) {
    if (isMobileViewport()) {
      $("left-sidebar").classList.remove("mobile-open");
      $("aux-drawer").classList.add("mobile-open");
      syncBackdrop();
    } else {
      $("aux-drawer").classList.remove("collapsed");
    }
    if (tabName) switchAuxTab(tabName);
  }

  function closeAuxDrawer() {
    if (isMobileViewport()) {
      $("aux-drawer").classList.remove("mobile-open");
      syncBackdrop();
    } else {
      $("aux-drawer").classList.add("collapsed");
    }
  }

  function toggleAuxDrawer() {
    if (isMobileViewport()) {
      if ($("aux-drawer").classList.contains("mobile-open")) closeAuxDrawer();
      else openAuxDrawer();
    } else {
      const willOpen = $("aux-drawer").classList.contains("collapsed");
      $("aux-drawer").classList.toggle("collapsed");
      if (willOpen) {
        const activeTab = document.querySelector(".aux-tab.active")?.dataset.aux || "changes";
        onAuxTabShown(activeTab);
      }
    }
  }

  function switchSidebarNav(navName) {
    document.querySelectorAll(".nav-tab").forEach((t) => {
      const active = t.dataset.nav === navName;
      t.classList.toggle("active", active);
      t.setAttribute("aria-selected", active ? "true" : "false");
    });
    document.querySelectorAll(".nav-pane").forEach((p) => {
      p.classList.toggle("active", p.id === `nav-pane-${navName}`);
    });
    if (navName === "workspaces") loadRoots();
    if (navName === "customizations") loadCustomizations();
    if (navName === "settings") refreshHealth();
  }

  function switchAuxTab(tabName) {
    document.querySelectorAll(".aux-tab").forEach((t) => {
      const active = t.dataset.aux === tabName;
      t.classList.toggle("active", active);
      t.setAttribute("aria-selected", active ? "true" : "false");
    });
    document.querySelectorAll(".aux-pane").forEach((p) => {
      p.classList.toggle("active", p.id === `aux-pane-${tabName}`);
    });
    onAuxTabShown(tabName);
  }

  function onAuxTabShown(tabName) {
    if (tabName === "changes") refreshGitStatus();
    else if (tabName === "files") loadFilesExplorer(state.filesCurrentPath || state.cwd);
    else if (tabName === "terminal") ensureTerminalConnected();
    else if (tabName === "logs") {
      refreshHealth();
      refreshLogs();
    }
  }

  // REST API Helpers
  async function apiFetch(path, opts = {}) {
    const res = await fetch(`${API_BASE}${path}`, opts);
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try {
        const body = await res.json();
        if (body && (body.error || body.message)) msg = body.error || body.message;
      } catch {}
      throw new Error(msg);
    }
    const ct = res.headers.get("content-type") || "";
    if (ct.includes("application/json")) return res.json();
    return res.text();
  }

  async function refreshHealth() {
    try {
      const h = await apiFetch("/api/health");
      state.health = h;
      if (!state.cwd) {
        const defaultCwd = h.paths?.home || "";
        if (defaultCwd) setWorkspaceCwd(defaultCwd, false);
      }
      renderHealthUI(h);
      return h;
    } catch (err) {
      updateEnginePill("error", "Bridge Offline");
      const card = $("engine-health-card");
      if (card) {
        card.innerHTML = `<div class="empty-hint">Bridge unreachable: ${escapeHtml(err.message)}</div>`;
      }
      return null;
    }
  }

  function updateEnginePill(statusClass, text) {
    const pill = $("sidebar-engine-pill");
    if (!pill) return;
    pill.className = `engine-pill ${statusClass}`;
    pill.textContent = text;
  }

  function isAuthKnownLoggedIn() {
    const a = state.health?.auth;
    return Boolean(
      state.authConfirmed ||
        a?.loggedIn ||
        a?.hasOauthToken ||
        a?.hasApiKey ||
        a?.hasApiKeyEnv
    );
  }

  function renderHealthUI(h) {
    if (!h) return;
    const acpOk = state.acpConnected || h.acp?.connected;
    updateEnginePill(acpOk ? "online" : "offline", acpOk ? `agy ${h.agyVersion || ""}`.trim() : "ACP Connecting");

    const authLoggedIn = isAuthKnownLoggedIn();
    const authEl = $("settings-auth-status");
    if (authEl) {
      authEl.innerHTML = `
        <div><strong>Status:</strong> ${authLoggedIn ? '<span style="color:var(--success)">Authenticated</span>' : '<span style="color:var(--warning)">Sign-in needed</span>'}</div>
        <div><strong>Data Dir:</strong> <span class="mono">${escapeHtml(h.auth?.appDataDir || "antigravity")}</span></div>
      `;
    }

    const hubEl = $("settings-hub-status");
    if (hubEl) {
      const hub = h.hub || {};
      hubEl.innerHTML = `
        <div><strong>Hub:</strong> ${hub.running ? `<span style="color:var(--success)">Running (PID ${escapeHtml(hub.pid || "-")})</span>` : "Stopped"}</div>
        <div><strong>Proxy Port:</strong> <span class="mono">${escapeHtml(hub.proxyPort || 4411)}</span> &rarr; <span class="mono">${escapeHtml(hub.port || 4400)}</span></div>
      `;
    }

    const healthCard = $("engine-health-card");
    if (healthCard) {
      const hub = h.hub || {};
      healthCard.innerHTML = `
        <div class="kv-row"><span class="kv-key">Bridge</span><span class="kv-val">${escapeHtml(h.version || "1.0")}</span></div>
        <div class="kv-row"><span class="kv-key">agy CLI</span><span class="kv-val">${h.agyInstalled ? escapeHtml(h.agyVersion || "installed") : "missing"}</span></div>
        <div class="kv-row"><span class="kv-key">ACP WS</span><span class="kv-val">${state.acpConnected ? "connected" : "disconnected"}</span></div>
        <div class="kv-row"><span class="kv-key">Hub</span><span class="kv-val">${hub.running ? `:${hub.proxyPort || 4411} (pid ${hub.pid || "-"})` : "stopped"}</span></div>
        <div class="kv-row"><span class="kv-key">Auth</span><span class="kv-val">${authLoggedIn ? "authenticated" : "unauthenticated"}</span></div>
        <div class="kv-row"><span class="kv-key">Home</span><span class="kv-val">${escapeHtml(h.paths?.home || "-")}</span></div>
      `;
    }

    updateAuthCardVisibility(authLoggedIn);
  }

  function updateAuthCardVisibility(authLoggedIn) {
    const card = $("auth-card");
    if (!card) return;
    const hasMessages = $("messages-container").children.length > 0;
    const shouldShow = !authLoggedIn && !state.authDismissed && !hasMessages;
    card.classList.toggle("hidden", !shouldShow);
    const empty = $("empty-state");
    if (empty) {
      empty.classList.toggle("hidden", shouldShow || hasMessages);
    }
  }

  // Official Hub Switching
  async function switchToOfficialHub() {
    if (window.AntigravityAndroid && typeof window.AntigravityAndroid.setUiMode === "function") {
      window.AntigravityAndroid.setUiMode("hub");
      return;
    }
    try {
      let info = await apiFetch("/api/hub/info").catch(() => null);
      if (!info || !info.running) {
        showToast("Starting Official Antigravity Hub...", "info");
        info = await apiFetch("/api/hub/start", { method: "POST" });
      }
      const targetUrl =
        info.wsLaunchUrl ||
        info.proxyLaunchUrl ||
        info.launchUrl ||
        `http://localhost:${info.proxyPort || 4411}/?useWebSocket=true`;
      window.location.href = targetUrl;
    } catch (err) {
      showToast(`Failed to open Hub: ${err.message}`, "error");
    }
  }

  // Workspace Management & Folder Picker
  function setWorkspaceCwd(newCwd, reconnectSession = true) {
    if (!newCwd) return;
    state.cwd = newCwd;
    state.filesCurrentPath = newCwd;
    savePref(STORAGE_KEYS.cwd, newCwd);
    state.fsCache.clear();

    const list = [newCwd, ...state.recentWorkspaces.filter((p) => p !== newCwd)].slice(0, 8);
    state.recentWorkspaces = list;
    savePref(STORAGE_KEYS.recentWorkspaces, JSON.stringify(list));

    $("workspace-chip-label").textContent = basename(newCwd);
    $("sidebar-active-cwd").textContent = newCwd;
    $("empty-cwd-hint").textContent = `Workspace: ${newCwd}`;
    renderRecentWorkspaces();

    if (!$("aux-drawer").classList.contains("collapsed") || $("aux-drawer").classList.contains("mobile-open")) {
      const activeAux = document.querySelector(".aux-tab.active")?.dataset.aux;
      if (activeAux === "changes") refreshGitStatus();
      if (activeAux === "files") loadFilesExplorer(newCwd);
    }

    if (reconnectSession && state.acpConnected && state.acpInitialized) {
      startNewConversation();
    }
  }

  function renderRecentWorkspaces() {
    const el = $("recent-workspaces-list");
    if (!el) return;
    if (state.recentWorkspaces.length === 0) {
      el.innerHTML = '<div class="empty-hint">No recent workspaces</div>';
      return;
    }
    el.innerHTML = "";
    for (const p of state.recentWorkspaces) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `list-row ${p === state.cwd ? "active" : ""}`;
      btn.innerHTML = `<div class="list-row-main">
        <div class="list-row-title">${escapeHtml(basename(p))}</div>
        <div class="list-row-sub mono">${escapeHtml(p)}</div>
      </div>`;
      btn.addEventListener("click", () => {
        setWorkspaceCwd(p, true);
        if (isMobileViewport()) closeLeftSidebar();
      });
      el.appendChild(btn);
    }
  }

  async function loadRoots() {
    const el = $("roots-list");
    if (!el) return;
    try {
      const data = await apiFetch("/api/fs/roots");
      const roots = Array.isArray(data) ? data : data.roots || [];
      el.innerHTML = "";
      for (const r of roots) {
        const path = typeof r === "string" ? r : r.path;
        const label = typeof r === "string" ? basename(r) : r.label || r.name || basename(path);
        if (!path) continue;
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = `list-row ${path === state.cwd ? "active" : ""}`;
        btn.innerHTML = `<div class="list-row-main">
          <div class="list-row-title">${escapeHtml(label)}</div>
          <div class="list-row-sub mono">${escapeHtml(path)}</div>
        </div>`;
        btn.addEventListener("click", () => openFolderPickerModal(path));
        el.appendChild(btn);
      }
      renderRecentWorkspaces();
    } catch (err) {
      el.innerHTML = `<div class="empty-hint">${escapeHtml(err.message)}</div>`;
    }
  }

  async function openFolderPickerModal(initialPath) {
    $("folder-modal").classList.remove("hidden");
    const rootsBox = $("folder-modal-roots");
    rootsBox.innerHTML = "";
    try {
      const data = await apiFetch("/api/fs/roots");
      const roots = Array.isArray(data) ? data : data.roots || [];
      for (const r of roots) {
        const path = typeof r === "string" ? r : r.path;
        const label = typeof r === "string" ? basename(r) : r.label || r.name || basename(path);
        if (!path) continue;
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "root-chip";
        chip.textContent = label;
        chip.addEventListener("click", () => loadFolderModalDir(path));
        rootsBox.appendChild(chip);
      }
    } catch {}
    await loadFolderModalDir(initialPath || state.cwd || "");
  }

  async function loadFolderModalDir(targetPath) {
    const listEl = $("folder-modal-list");
    listEl.innerHTML = '<div class="empty-hint">Loading folders...</div>';
    try {
      const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : "";
      const data = await apiFetch(`/api/fs/list${qs}`);
      state.folderModalPath = data.path || targetPath || "";
      state.folderModalParent = data.parent || "";
      $("folder-modal-path-input").value = state.folderModalPath;

      const entries = Array.isArray(data.entries) ? data.entries : data.items || [];
      const dirs = entries.filter((e) => e && (e.isDirectory || e.isDir || e.type === "directory" || e.type === "dir"));
      listEl.innerHTML = "";
      if (dirs.length === 0) {
        listEl.innerHTML = '<div class="empty-hint">No subdirectories</div>';
        return;
      }
      for (const d of dirs) {
        const fullPath = d.path || joinPath(state.folderModalPath, d.name);
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "list-row";
        btn.innerHTML = `<div class="list-row-main"><div class="list-row-title">&#128193; ${escapeHtml(d.name || fullPath)}</div></div>`;
        btn.addEventListener("click", () => loadFolderModalDir(fullPath));
        listEl.appendChild(btn);
      }
    } catch (err) {
      listEl.innerHTML = `<div class="empty-hint">${escapeHtml(err.message)}</div>`;
    }
  }

  // Customizations (/api/state/overview)
  async function loadCustomizations() {
    const box = $("customizations-list");
    if (!box) return;
    box.innerHTML = '<div class="empty-hint">Loading customizations...</div>';
    try {
      const ov = await apiFetch("/api/state/overview");
      state.overview = ov;
      const sections = [
        { title: "Skills", items: ov.skills || [] },
        { title: "Rules", items: ov.rules || [] },
        { title: "Workflows", items: ov.workflows || [] },
        { title: "MCP Servers", items: ov.mcpServers || ov.mcp || [] },
        { title: "Plugins", items: ov.plugins || [] },
      ];
      box.innerHTML = "";
      for (const sec of sections) {
        const arr = Array.isArray(sec.items) ? sec.items : Object.entries(sec.items || {}).map(([name, val]) => ({ name, ...(typeof val === "object" ? val : { value: val }) }));
        const grp = document.createElement("div");
        grp.className = "custom-group";
        grp.innerHTML = `<div class="custom-group-header"><span>${escapeHtml(sec.title)}</span><span class="count-badge">${arr.length}</span></div>`;
        const itemsWrap = document.createElement("div");
        itemsWrap.className = "custom-group-items";
        if (arr.length === 0) {
          itemsWrap.innerHTML = '<div class="empty-hint">None configured</div>';
        } else {
          for (const item of arr) {
            const label = typeof item === "string" ? item : item.name || item.id || item.path || "item";
            const sub = typeof item === "object" ? item.scope || item.source || item.description || "" : "";
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "custom-item";
            btn.innerHTML = `<div class="list-row-main">
              <div class="list-row-title">${escapeHtml(label)}</div>
              ${sub ? `<div class="list-row-sub">${escapeHtml(sub)}</div>` : ""}
            </div>`;
            btn.addEventListener("click", () => inspectCustomizationItem(sec.title, label, item));
            itemsWrap.appendChild(btn);
          }
        }
        grp.appendChild(itemsWrap);
        box.appendChild(grp);
      }
    } catch (err) {
      box.innerHTML = `<div class="empty-hint">${escapeHtml(err.message)}</div>`;
    }
  }

  async function inspectCustomizationItem(section, title, item) {
    $("detail-modal-title").textContent = `${section}: ${title}`;
    $("detail-modal-body").textContent = typeof item === "string" ? item : JSON.stringify(item, null, 2);
    $("detail-modal").classList.remove("hidden");
    const path = typeof item === "object" && item.path ? item.path : "";
    if (path) {
      try {
        const res = await apiFetch(`/api/fs/read?path=${encodeURIComponent(path)}`);
        const text = typeof res === "string" ? res : res.content ?? "";
        if (text) $("detail-modal-body").textContent = `${path}\n\n${text}`;
      } catch {}
    }
  }

  // Aux: Git Status & Diff
  async function refreshGitStatus() {
    const list = $("git-files-list");
    const branchEl = $("git-branch-label");
    if (!state.cwd) return;
    list.innerHTML = '<div class="empty-hint">Checking git status...</div>';
    try {
      const qs = `?cwd=${encodeURIComponent(state.cwd)}`;
      const data = await apiFetch(`/api/git/status${qs}`);
      if (data.isRepo === false) {
        branchEl.textContent = "Not a git repo";
        list.innerHTML = '<div class="empty-hint">Current workspace is not a Git repository</div>';
        setAuxBadge(0);
        return;
      }
      branchEl.textContent = data.branch ? `git: ${data.branch}` : "Git";
      const files = Array.isArray(data.files) ? data.files : Array.isArray(data.changes) ? data.changes : [];
      setAuxBadge(files.length);
      list.innerHTML = "";
      if (files.length === 0) {
        list.innerHTML = '<div class="empty-hint">Working tree clean</div>';
        return;
      }
      for (const f of files) {
        const filePath = typeof f === "string" ? f : f.path || f.file || "";
        const rawStatus = typeof f === "object" ? String(f.status || "").toLowerCase() : "modified";
        const idxWork = typeof f === "object" ? `${f.indexStatus || ""}${f.workTreeStatus || ""}`.trim() : "";
        let badgeChar = "M";
        if (rawStatus === "untracked" || idxWork.includes("?")) badgeChar = "U";
        else if (rawStatus === "added" || idxWork.includes("A")) badgeChar = "A";
        else if (rawStatus === "deleted" || idxWork.includes("D")) badgeChar = "D";
        else if (rawStatus === "renamed" || idxWork.includes("R")) badgeChar = "R";
        else if (rawStatus === "conflicted" || idxWork.includes("U")) badgeChar = "C";
        const badgeLabel = idxWork || badgeChar;
        const row = document.createElement("button");
        row.type = "button";
        row.className = "list-row";
        row.title = `${rawStatus}: ${filePath}`;
        row.innerHTML = `<span class="git-badge ${escapeHtml(badgeChar)}">${escapeHtml(badgeLabel)}</span>
          <span class="mono-truncate">${escapeHtml(filePath)}</span>`;
        row.addEventListener("click", () => loadGitDiff(filePath));
        list.appendChild(row);
      }
    } catch (err) {
      list.innerHTML = `<div class="empty-hint">${escapeHtml(err.message)}</div>`;
    }
  }

  async function loadGitDiff(filePath) {
    const viewer = $("git-diff-viewer");
    const pre = $("git-diff-content");
    $("git-diff-filename").textContent = filePath;
    viewer.classList.remove("hidden");
    pre.textContent = "Loading diff...";
    try {
      const qs = `?cwd=${encodeURIComponent(state.cwd)}&file=${encodeURIComponent(filePath)}`;
      const data = await apiFetch(`/api/git/diff${qs}`);
      const diffText = typeof data === "string" ? data : data.diff || "(No diff output)";
      pre.innerHTML = renderColoredDiffHtml(diffText);
    } catch (err) {
      pre.textContent = `Error: ${err.message}`;
    }
  }

  function setAuxBadge(count) {
    const badge = $("aux-badge");
    if (!badge) return;
    if (count > 0) {
      badge.textContent = count > 99 ? "99+" : String(count);
      badge.classList.remove("hidden");
    } else {
      badge.classList.add("hidden");
    }
  }

  // Aux: Files Explorer & Code Preview
  async function loadFilesExplorer(targetPath) {
    const list = $("files-explorer-list");
    const pathEl = $("files-current-path");
    list.innerHTML = '<div class="empty-hint">Loading files...</div>';
    try {
      const qs = targetPath ? `?path=${encodeURIComponent(targetPath)}` : "";
      const data = await apiFetch(`/api/fs/list${qs}`);
      state.filesCurrentPath = data.path || targetPath || state.cwd || "/";
      state.filesParentPath = data.parent || "";
      pathEl.textContent = state.filesCurrentPath;

      const entries = Array.isArray(data.entries) ? data.entries : data.items || [];
      const sorted = [...entries].sort((a, b) => {
        const ad = Boolean(a.isDirectory || a.isDir || a.type === "directory" || a.type === "dir");
        const bd = Boolean(b.isDirectory || b.isDir || b.type === "directory" || b.type === "dir");
        if (ad !== bd) return ad ? -1 : 1;
        return String(a.name || "").localeCompare(String(b.name || ""));
      });

      list.innerHTML = "";
      if (sorted.length === 0) {
        list.innerHTML = '<div class="empty-hint">Empty directory</div>';
        return;
      }
      for (const entry of sorted) {
        const isDir = Boolean(entry.isDirectory || entry.isDir || entry.type === "directory" || entry.type === "dir");
        const fullPath = entry.path || joinPath(state.filesCurrentPath, entry.name);
        const row = document.createElement("button");
        row.type = "button";
        row.className = "list-row";
        row.innerHTML = `<span class="mono-truncate">${isDir ? "&#128193;" : "&#128196;"} ${escapeHtml(entry.name)}</span>`;
        row.addEventListener("click", () => {
          if (isDir) loadFilesExplorer(fullPath);
          else openFilePreview(fullPath);
        });
        list.appendChild(row);
      }
    } catch (err) {
      list.innerHTML = `<div class="empty-hint">${escapeHtml(err.message)}</div>`;
    }
  }

  async function openFilePreview(filePath) {
    const panel = $("file-preview-panel");
    const pre = $("file-preview-content");
    $("file-preview-name").textContent = basename(filePath);
    state.previewFilePath = filePath;
    panel.classList.remove("hidden");
    pre.textContent = "Loading file...";
    try {
      const data = await apiFetch(`/api/fs/read?path=${encodeURIComponent(filePath)}`);
      const content =
        typeof data === "string"
          ? data
          : data.isBinary || data.binary
          ? "[Binary file]"
          : data.content ?? "";
      state.previewFileContent = content;
      pre.textContent = content;
    } catch (err) {
      state.previewFileContent = "";
      pre.textContent = `Error: ${err.message}`;
    }
  }

  function formatLogEntry(entry) {
    if (typeof entry === "string") return entry;
    if (!entry || typeof entry !== "object") return String(entry ?? "");
    const time = entry.ts ? String(entry.ts).slice(11, 19) : "";
    const tag = [entry.source, entry.level].filter(Boolean).join("/");
    const msg = entry.message || entry.text || "";
    return [time ? `[${time}]` : "", tag ? `[${tag}]` : "", msg].filter(Boolean).join(" ");
  }

  // Aux: Logs
  async function refreshLogs() {
    const el = $("engine-logs-output");
    if (!el) return;
    try {
      const data = await apiFetch("/api/logs");
      const rawLines = Array.isArray(data)
        ? data
        : Array.isArray(data.logs)
        ? data.logs
        : Array.isArray(data.lines)
        ? data.lines
        : [data.text || JSON.stringify(data)];
      const serverLines = rawLines.map(formatLogEntry);
      const combined = [...serverLines, ...state.acpLogs.slice(-120)];
      el.textContent = combined.join("\n");
      el.scrollTop = el.scrollHeight;
    } catch (err) {
      el.textContent = `Logs unavailable: ${err.message}\n\n${state.acpLogs.join("\n")}`;
    }
  }

  function appendAcpLog(line) {
    if (!line) return;
    state.acpLogs.push(String(line));
    if (state.acpLogs.length > 300) state.acpLogs.shift();

    // Detect OAuth URL printed by agy acp / bridge
    const urlMatch = String(line).match(/https:\/\/(?:accounts\.google\.com|oauth2\.googleapis\.com|auth\.cloud\.google\.com)[^\s"'<>]+/);
    if (urlMatch && urlMatch[0] !== state.lastAuthUrl) {
      state.lastAuthUrl = urlMatch[0];
      showOAuthProgress(urlMatch[0]);
      if (state.oauthPending) {
        openExternalUrl(urlMatch[0]);
      }
    }
  }

  function showOAuthProgress(url) {
    const box = $("oauth-progress-box");
    if (!box) return;
    box.classList.remove("hidden");
    box.innerHTML = `
      <div><strong>Google Sign-in Link Ready</strong></div>
      <div class="mono" style="max-height:64px;overflow:auto;">${escapeHtml(url)}</div>
      <div class="inline-form">
        <button type="button" class="btn btn-primary" id="btn-reopen-oauth">Open in Browser</button>
        <button type="button" class="btn btn-secondary" id="btn-copy-oauth">Copy Link</button>
      </div>
    `;
    box.querySelector("#btn-reopen-oauth").onclick = () => openExternalUrl(url);
    box.querySelector("#btn-copy-oauth").onclick = () => copyText(url);
  }

  // Aux: Interactive PTY Terminal (/ws/terminal)
  function computeTerminalGrid() {
    const pre = $("terminal-output");
    if (!pre) return { cols: 80, rows: 24 };
    const w = Math.max(240, pre.clientWidth - 20);
    const h = Math.max(160, pre.clientHeight - 20);
    const cols = Math.max(36, Math.min(200, Math.floor(w / 7.5)));
    const rows = Math.max(12, Math.min(80, Math.floor(h / 16)));
    return { cols, rows };
  }

  function ensureTerminalConnected(forceReconnect = false) {
    if (state.termWs && !forceReconnect) {
      if (state.termWs.readyState === WebSocket.OPEN || state.termWs.readyState === WebSocket.CONNECTING) {
        return;
      }
    }
    if (state.termWs) {
      try {
        state.termWs.close();
      } catch {}
      state.termWs = null;
    }
    const statusEl = $("terminal-status-bar");
    statusEl.textContent = "Connecting to shell...";
    const cwdParam = state.cwd ? `?cwd=${encodeURIComponent(state.cwd)}` : "";
    const ws = new WebSocket(`${WS_BASE}/ws/terminal${cwdParam}`);
    state.termWs = ws;

    ws.onopen = () => {
      state.termConnected = true;
      statusEl.textContent = `Connected (${state.cwd || "home"})`;
      const { cols, rows } = computeTerminalGrid();
      ws.send(JSON.stringify({ type: "resize", cols, rows }));
    };

    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(ev.data);
        if (msg.type === "output" && typeof msg.data === "string") {
          processTerminalOutput(msg.data);
        } else if (msg.type === "ready") {
          statusEl.textContent = `${msg.shell || "shell"} (${msg.cwd || state.cwd || "home"})`;
        } else if (msg.type === "exit") {
          processTerminalOutput(`\r\n[Process exited with code ${msg.code ?? 0}]\r\n`);
          statusEl.textContent = `Exited (code ${msg.code ?? 0})`;
          state.termConnected = false;
        }
      } catch {
        processTerminalOutput(String(ev.data));
      }
    };

    ws.onclose = () => {
      state.termConnected = false;
      if (state.termWs === ws) {
        statusEl.textContent = "Disconnected";
      }
    };
  }

  function sendTerminalInput(data) {
    if (!state.termWs || state.termWs.readyState !== WebSocket.OPEN) {
      ensureTerminalConnected();
      showToast("Connecting terminal...", "info");
      return;
    }
    state.termWs.send(JSON.stringify({ type: "input", data }));
  }

  function processTerminalOutput(chunk) {
    // Strip OSC sequences (\x1b]...\x07 or \x1b]...\x1b\\)
    let clean = chunk.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "");
    // Tokenize CSI sequences or control chars
    const tokenRe = /(\x1b\[[0-9;?]*[A-Za-z]|\r|\n|\x08|\x07)/g;
    let last = 0;
    let m;

    const appendText = (txt) => {
      if (!txt) return;
      const escaped = escapeHtml(txt);
      const { fg, bold, dim } = state.termAnsiState;
      const classes = [];
      if (fg) classes.push(`ansi-fg-${fg}`);
      if (bold) classes.push("ansi-bold");
      if (dim) classes.push("ansi-dim");
      const span = classes.length > 0 ? `<span class="${classes.join(" ")}">${escaped}</span>` : escaped;
      state.termLines[state.termLines.length - 1] += span;
    };

    while ((m = tokenRe.exec(clean)) !== null) {
      if (m.index > last) {
        appendText(clean.slice(last, m.index));
      }
      const tok = m[1];
      if (tok === "\n") {
        state.termLines.push("");
        if (state.termLines.length > 500) state.termLines.shift();
      } else if (tok === "\r") {
        // Carriage return resets current line buffer unless followed by \n
        if (clean[m.index + 1] !== "\n") {
          state.termLines[state.termLines.length - 1] = "";
        }
      } else if (tok === "\x08") {
        // Simple backspace on plain tail
        const cur = state.termLines[state.termLines.length - 1];
        if (cur && !cur.endsWith(">")) {
          state.termLines[state.termLines.length - 1] = cur.slice(0, -1);
        }
      } else if (tok.startsWith("\x1b[")) {
        const final = tok[tok.length - 1];
        const params = tok.slice(2, -1);
        if (final === "m") {
          const codes = params ? params.split(";").map(Number) : [0];
          for (const c of codes) {
            if (c === 0) state.termAnsiState = { fg: "", bold: false, dim: false };
            else if (c === 1) state.termAnsiState.bold = true;
            else if (c === 2) state.termAnsiState.dim = true;
            else if (c === 22) {
              state.termAnsiState.bold = false;
              state.termAnsiState.dim = false;
            } else if ((c >= 30 && c <= 37) || (c >= 90 && c <= 97)) {
              state.termAnsiState.fg = String(c);
            } else if (c === 39) {
              state.termAnsiState.fg = "";
            }
          }
        } else if (final === "J" && (params === "2" || params === "3")) {
          state.termLines = [""];
        } else if (final === "K") {
          state.termLines[state.termLines.length - 1] = "";
        }
      }
      last = m.index + tok.length;
    }
    if (last < clean.length) {
      appendText(clean.slice(last));
    }

    const outEl = $("terminal-output");
    if (outEl) {
      outEl.innerHTML = state.termLines.join("\n");
      outEl.scrollTop = outEl.scrollHeight;
    }
  }

  // ACP WebSocket Client (/ws/acp)
  function connectAcp() {
    if (state.acpWs) {
      try {
        state.acpWs.close();
      } catch {}
      state.acpWs = null;
    }
    updateEnginePill("offline", "ACP Connecting");
    const ws = new WebSocket(`${WS_BASE}/ws/acp`);
    state.acpWs = ws;

    ws.onopen = () => {
      state.acpConnected = true;
      state.acpReconnectDelay = 1500;
      hideStatusBanner();
      ws.send(
        JSON.stringify({
          type: "acp_init",
          appDataDir: state.appDataDir,
          cwd: state.cwd || undefined,
        })
      );
    };

    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      handleBridgeWsMessage(msg);
    };

    ws.onclose = () => {
      state.acpConnected = false;
      state.acpInitialized = false;
      if (state.acpWs === ws) {
        updateEnginePill("offline", "ACP Reconnecting");
        for (const [id, pending] of state.pendingRpcs.entries()) {
          pending.reject(new Error("ACP connection closed"));
          state.pendingRpcs.delete(id);
        }
        setTimeout(() => connectAcp(), state.acpReconnectDelay);
        state.acpReconnectDelay = Math.min(8000, Math.round(state.acpReconnectDelay * 1.5));
      }
    };
  }

  function acpRpc(method, params = {}, timeoutMs = 45000) {
    return new Promise((resolve, reject) => {
      if (!state.acpWs || state.acpWs.readyState !== WebSocket.OPEN) {
        return reject(new Error("ACP WebSocket is not connected"));
      }
      const id = state.rpcSeq++;
      let timer = null;
      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          if (state.pendingRpcs.has(id)) {
            state.pendingRpcs.delete(id);
            reject(new Error(`ACP RPC timeout: ${method}`));
          }
        }, timeoutMs);
      }
      state.pendingRpcs.set(id, {
        resolve: (res) => {
          if (timer) clearTimeout(timer);
          resolve(res);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      });
      state.acpWs.send(JSON.stringify({ type: "acp_rpc", id, method, params }));
    });
  }

  function sendAcpResponse(id, result, error) {
    if (!state.acpWs || state.acpWs.readyState !== WebSocket.OPEN) return;
    const payload = { type: "acp_response", id };
    if (error) payload.error = error;
    else payload.result = result;
    state.acpWs.send(JSON.stringify(payload));
  }

  async function handleBridgeWsMessage(msg) {
    if (msg.type === "acp_status") {
      if (msg.status === "oauth_url" && msg.url) {
        state.lastAuthUrl = msg.url;
        showOAuthProgress(msg.url);
        if (state.oauthPending) openExternalUrl(msg.url);
        return;
      }
      if (msg.status === "error" || msg.error) {
        const errMsg = msg.message || msg.error || "Unknown ACP error";
        showStatusBanner(`ACP error: ${errMsg}`, true);
        updateEnginePill("error", "ACP Error");
        state.acpConnected = false;
        state.acpInitialized = false;
        return;
      }
      if (msg.status === "exited") {
        state.acpConnected = false;
        state.acpInitialized = false;
        updateEnginePill("offline", "ACP Exited");
        renderHealthUI(state.health);
        return;
      }
      if (msg.status === "ready") {
        // Bridge is ready; acp_init was sent on ws.onopen and will emit started/running
        return;
      }
      const running =
        msg.status === "started" ||
        msg.status === "running" ||
        (msg.status === undefined && msg.connected !== false && msg.running !== false);
      state.acpConnected = running;
      if (running) {
        if (msg.initializeResult) {
          onInitializeCompleted(msg.initializeResult);
        } else if (!state.acpInitialized) {
          await initializeAcp();
        }
      }
      renderHealthUI(state.health);
      return;
    }

    if (msg.type === "acp_log") {
      appendAcpLog(msg.text || msg.message || "");
      return;
    }

    if (msg.type === "acp_response") {
      const pending = state.pendingRpcs.get(msg.id);
      if (pending) {
        state.pendingRpcs.delete(msg.id);
        if (msg.error) {
          const err = new Error(msg.error.message || JSON.stringify(msg.error));
          err.code = msg.error.code;
          pending.reject(err);
        } else {
          pending.resolve(msg.result);
        }
      }
      return;
    }

    if (msg.type === "acp_notification") {
      if (msg.method === "session/update") {
        handleSessionUpdate(msg.params || {});
      }
      return;
    }

    if (msg.type === "acp_request") {
      handleServerRequest(msg);
    }
  }

  async function initializeAcp() {
    try {
      const res = await acpRpc("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "antigravity-android-studio", version: "1.0.0" },
        clientCapabilities: {
          fs: { readTextFile: true, writeTextFile: true },
          terminal: true,
        },
      });
      onInitializeCompleted(res);
    } catch (err) {
      showStatusBanner(`ACP initialize failed: ${err.message}`, true);
    }
  }

  async function onInitializeCompleted(initRes) {
    state.acpInitialized = true;
    state.acpInitResult = initRes;
    updateEnginePill("online", `agy ${initRes?.agentInfo?.version || state.health?.agyVersion || ""}`.trim());
    await refreshSessions();
    if (!state.activeSessionId) {
      await startNewConversation(true);
    }
  }

  async function refreshSessions() {
    const listEl = $("conversations-list");
    if (!state.acpInitialized) return;
    try {
      const res = await acpRpc("session/list", {});
      const sessions = Array.isArray(res?.sessions) ? res.sessions : [];
      state.sessions = sessions;
      renderConversationsList();
    } catch (err) {
      listEl.innerHTML = `<div class="empty-hint">${escapeHtml(err.message)}</div>`;
    }
  }

  function renderConversationsList() {
    const listEl = $("conversations-list");
    const filter = ($("session-search").value || "").trim().toLowerCase();
    const filtered = state.sessions.filter((s) => {
      if (!filter) return true;
      const hay = `${s.title || ""} ${s.cwd || ""} ${s.sessionId || ""}`.toLowerCase();
      return hay.includes(filter);
    });

    listEl.innerHTML = "";
    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="empty-hint">No saved conversations</div>';
      return;
    }

    for (const s of filtered) {
      const sid = s.sessionId || s.id;
      const title = s.title || basename(s.cwd) || sid.slice(0, 10);
      const sub = s.cwd || "";
      const row = document.createElement("div");
      row.className = `list-row ${sid === state.activeSessionId ? "active" : ""}`;
      row.innerHTML = `
        <div class="list-row-main">
          <div class="list-row-title">${escapeHtml(title)}</div>
          <div class="list-row-sub mono">${escapeHtml(sub)}</div>
        </div>
        <button type="button" class="list-row-del" title="Close session" aria-label="Close session">&#215;</button>
      `;
      row.querySelector(".list-row-main").addEventListener("click", () => {
        loadOrResumeSession(s);
        if (isMobileViewport()) closeLeftSidebar();
      });
      row.querySelector(".list-row-del").addEventListener("click", (e) => {
        e.stopPropagation();
        closeSession(sid);
      });
      listEl.appendChild(row);
    }
  }

  function applySessionMetadata(res, titleFallback) {
    if (res?.sessionId) state.activeSessionId = res.sessionId;
    if (res?.modes) state.modes = res.modes;
    if (res?.models) state.models = res.models;
    if (Array.isArray(res?.configOptions)) state.configOptions = res.configOptions;
    if (titleFallback) {
      state.sessionTitle = titleFallback;
      $("chat-title").textContent = titleFallback;
    }
    renderSessionSelectors();
    renderConversationsList();
  }

  function renderSessionSelectors() {
    const modelSel = $("select-model");
    const modeSel = $("select-mode");
    const cfgBar = $("config-options-bar");

    modelSel.innerHTML = "";
    const models = state.models?.availableModels || [];
    if (models.length === 0) {
      modelSel.innerHTML = '<option value="">Default Model</option>';
    } else {
      for (const m of models) {
        const id = m.modelId || m.id || "";
        const opt = document.createElement("option");
        opt.value = id;
        opt.textContent = m.name || id;
        if (id === state.models.currentModelId) opt.selected = true;
        modelSel.appendChild(opt);
      }
    }

    modeSel.innerHTML = "";
    const modes = state.modes?.availableModes || [];
    if (modes.length === 0) {
      modeSel.innerHTML = '<option value="">Default Mode</option>';
    } else {
      for (const m of modes) {
        const id = m.id || m.modeId || "";
        const opt = document.createElement("option");
        opt.value = id;
        opt.textContent = m.name || id;
        if (id === state.modes.currentModeId) opt.selected = true;
        modeSel.appendChild(opt);
      }
    }

    cfgBar.innerHTML = "";
    for (const cfg of state.configOptions || []) {
      const opts = flattenConfigOptions(cfg.options);
      if (opts.length === 0) continue;
      const sel = document.createElement("select");
      sel.className = "select-control";
      sel.setAttribute("aria-label", cfg.name || cfg.id);
      sel.title = cfg.name || cfg.id;
      for (const o of opts) {
        const opt = document.createElement("option");
        opt.value = o.value;
        opt.textContent = `${cfg.name ? cfg.name + ": " : ""}${o.name || o.value}`;
        if (o.value === cfg.currentValue) opt.selected = true;
        sel.appendChild(opt);
      }
      sel.addEventListener("change", async () => {
        if (!state.activeSessionId) return;
        try {
          const r = await acpRpc("session/set_config_option", {
            sessionId: state.activeSessionId,
            configId: cfg.id,
            value: sel.value,
          });
          if (Array.isArray(r?.configOptions)) {
            state.configOptions = r.configOptions;
            renderSessionSelectors();
          }
        } catch (err) {
          showToast(`Failed to update ${cfg.name || cfg.id}: ${err.message}`, "error");
        }
      });
      cfgBar.appendChild(sel);
    }
  }

  function flattenConfigOptions(options) {
    if (!Array.isArray(options)) return [];
    const flat = [];
    for (const item of options) {
      if (Array.isArray(item.options)) {
        for (const sub of item.options) flat.push(sub);
      } else if (item && item.value !== undefined) {
        flat.push(item);
      }
    }
    return flat;
  }

  async function startNewConversation(quietOnUnauth = false) {
    clearTimelineUI();
    state.activeSessionId = null;
    state.sessionTitle = "New Conversation";
    $("chat-title").textContent = "New Conversation";
    $("usage-pill").classList.add("hidden");

    if (!state.acpInitialized) return;
    const cwd = state.cwd || state.health?.paths?.home || ".";
    try {
      const res = await acpRpc("session/new", { cwd, mcpServers: [] });
      applySessionMetadata(res, "New Conversation");
      updateAuthCardVisibility(isAuthKnownLoggedIn());
      await refreshSessions();
    } catch (err) {
      const msg = String(err.message || "");
      if (/auth|login|unauthenticated|credential/i.test(msg)) {
        state.authConfirmed = false;
        updateAuthCardVisibility(false);
        if (!quietOnUnauth) showToast("Sign in to start a session", "info");
      } else if (!quietOnUnauth) {
        showToast(`Could not create session: ${msg}`, "error");
      }
    }
  }

  async function loadOrResumeSession(session) {
    const sid = session.sessionId || session.id;
    const cwd = session.cwd || state.cwd || ".";
    clearTimelineUI();
    state.activeSessionId = sid;
    if (session.cwd && session.cwd !== state.cwd) {
      setWorkspaceCwd(session.cwd, false);
    }
    try {
      let res;
      try {
        res = await acpRpc("session/load", { sessionId: sid, cwd, mcpServers: [] });
      } catch {
        res = await acpRpc("session/resume", { sessionId: sid, cwd, mcpServers: [] });
      }
      applySessionMetadata({ sessionId: sid, ...res }, session.title || basename(cwd));
      updateAuthCardVisibility(isAuthKnownLoggedIn());
    } catch (err) {
      showToast(`Failed to load session: ${err.message}`, "error");
    }
  }

  async function closeSession(sid) {
    try {
      await acpRpc("session/close", { sessionId: sid });
      if (state.activeSessionId === sid) {
        await startNewConversation(true);
      } else {
        await refreshSessions();
      }
    } catch (err) {
      showToast(`Close failed: ${err.message}`, "error");
    }
  }

  function clearTimelineUI() {
    $("messages-container").innerHTML = "";
    state.activeTurn = null;
    state.toolCards.clear();
    const empty = $("empty-state");
    if (empty) empty.classList.remove("hidden");
  }

  // Timeline Turn & Streaming Renderers
  function extractContentText(content) {
    if (!content) return "";
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map(extractContentText).join("");
    if (typeof content.text === "string") return content.text;
    if (content.content) return extractContentText(content.content);
    return "";
  }

  function ensureAssistantTurn() {
    if (state.activeTurn) return state.activeTurn;
    $("empty-state").classList.add("hidden");
    $("auth-card").classList.add("hidden");

    const wrapper = document.createElement("div");
    wrapper.className = "turn-block turn-assistant";
    $("messages-container").appendChild(wrapper);

    const turn = {
      wrapper,
      thoughtCard: null,
      thoughtBody: null,
      thoughtText: "",
      msgEl: null,
      msgText: "",
      dirty: false,
    };
    state.activeTurn = turn;
    scrollTimelineToBottom();
    return turn;
  }

  function finalizeAssistantTurn() {
    const turn = state.activeTurn;
    if (!turn) return;
    if (turn.thoughtCard) {
      turn.thoughtCard.classList.remove("streaming");
      if (state.autoCollapseThoughts) {
        turn.thoughtCard.classList.add("collapsed");
      }
    }
    if (turn.msgEl) {
      turn.msgEl.innerHTML = renderMarkdown(turn.msgText);
    }
    state.activeTurn = null;
    setStreamingState(false);
  }

  function scheduleMarkdownRender() {
    if (state.renderScheduled) return;
    state.renderScheduled = true;
    requestAnimationFrame(() => {
      state.renderScheduled = false;
      const turn = state.activeTurn;
      if (!turn || !turn.dirty || !turn.msgEl) return;
      turn.dirty = false;
      turn.msgEl.innerHTML = renderMarkdown(turn.msgText) + (state.isStreaming ? '<span class="streaming-cursor"></span>' : "");
      scrollTimelineToBottom();
    });
  }

  function scrollTimelineToBottom() {
    const tl = $("chat-timeline");
    if (!tl) return;
    const nearBottom = tl.scrollHeight - tl.scrollTop - tl.clientHeight < 160;
    if (nearBottom) {
      tl.scrollTop = tl.scrollHeight;
    }
  }

  function handleSessionUpdate(params) {
    const u = params.update || params;
    const kind = u.sessionUpdate || u.type;
    if (!kind) return;

    if (kind === "agent_thought_chunk") {
      const chunk = extractContentText(u.content || u.delta || u.text);
      if (!chunk) return;
      const turn = ensureAssistantTurn();
      if (!turn.thoughtCard) {
        const card = document.createElement("div");
        card.className = "thought-card streaming";
        card.innerHTML = `
          <button type="button" class="thought-header">
            <span class="thought-label"><span class="thought-dot"></span><span>Thoughts / Reasoning</span></span>
            <span class="thought-chevron">&#9662;</span>
          </button>
          <div class="thought-body"></div>
        `;
        card.querySelector(".thought-header").addEventListener("click", () => {
          card.classList.toggle("collapsed");
        });
        turn.wrapper.appendChild(card);
        turn.thoughtCard = card;
        turn.thoughtBody = card.querySelector(".thought-body");
      }
      turn.thoughtText += chunk;
      turn.thoughtBody.textContent = turn.thoughtText;
      scrollTimelineToBottom();
      return;
    }

    if (kind === "agent_message_chunk") {
      const chunk = extractContentText(u.content || u.delta || u.text);
      if (!chunk) return;
      const turn = ensureAssistantTurn();
      if (turn.thoughtCard && turn.thoughtCard.classList.contains("streaming")) {
        turn.thoughtCard.classList.remove("streaming");
        if (state.autoCollapseThoughts) turn.thoughtCard.classList.add("collapsed");
      }
      if (!turn.msgEl) {
        const div = document.createElement("div");
        div.className = "markdown-body";
        turn.wrapper.appendChild(div);
        turn.msgEl = div;
      }
      turn.msgText += chunk;
      turn.dirty = true;
      scheduleMarkdownRender();
      return;
    }

    if (kind === "user_message_chunk") {
      const txt = extractContentText(u.content || u.text);
      if (txt) appendUserBubble(txt, []);
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      upsertToolCallCard(u);
      return;
    }

    if (kind === "available_commands_update") {
      state.serverCommands = Array.isArray(u.availableCommands) ? u.availableCommands : u.commands || [];
      return;
    }

    if (kind === "current_mode_update") {
      if (u.modeId) {
        state.modes.currentModeId = u.modeId;
        $("select-mode").value = u.modeId;
      }
      return;
    }

    if (kind === "config_option_update") {
      if (Array.isArray(u.configOptions)) {
        state.configOptions = u.configOptions;
        renderSessionSelectors();
      }
      return;
    }

    if (kind === "session_info_update") {
      if (u.title) {
        state.sessionTitle = u.title;
        $("chat-title").textContent = u.title;
        refreshSessions();
      }
      return;
    }

    if (kind === "usage_update") {
      const pill = $("usage-pill");
      if (pill && typeof u.used === "number" && typeof u.size === "number" && u.size > 0) {
        const fmt = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
        pill.textContent = `${fmt(u.used)} / ${fmt(u.size)}`;
        pill.classList.remove("hidden");
      }
    }
  }

  function upsertToolCallCard(u) {
    const turn = ensureAssistantTurn();
    const tcId = u.toolCallId || u.id || `tc-${Date.now()}`;
    let entry = state.toolCards.get(tcId);
    if (!entry) {
      const card = document.createElement("div");
      card.className = "tool-card collapsed";
      const data = {
        toolCallId: tcId,
        kind: u.kind || "tool",
        title: u.title || "Running tool",
        status: u.status || "pending",
        locations: u.locations || [],
        rawInput: u.rawInput,
        rawOutput: u.rawOutput,
        content: u.content || [],
      };
      card.innerHTML = `
        <button type="button" class="tool-header">
          <span class="tool-title-wrap">
            <span class="tool-kind-tag"></span>
            <span class="tool-title"></span>
          </span>
          <span class="tool-status"></span>
        </button>
        <div class="tool-body"></div>
      `;
      card.querySelector(".tool-header").addEventListener("click", () => {
        card.classList.toggle("collapsed");
      });
      turn.wrapper.appendChild(card);
      entry = { data, el: card };
      state.toolCards.set(tcId, entry);
    } else {
      const d = entry.data;
      if (u.kind) d.kind = u.kind;
      if (u.title) d.title = u.title;
      if (u.status) d.status = u.status;
      if (Array.isArray(u.locations) && u.locations.length > 0) d.locations = u.locations;
      if (u.rawInput !== undefined) d.rawInput = u.rawInput;
      if (u.rawOutput !== undefined) d.rawOutput = u.rawOutput;
      if (Array.isArray(u.content) && u.content.length > 0) d.content = u.content;
    }

    const { data, el } = entry;
    el.querySelector(".tool-kind-tag").textContent = data.kind || "tool";
    el.querySelector(".tool-title").textContent = data.title || data.toolCallId;
    const statusEl = el.querySelector(".tool-status");
    statusEl.className = `tool-status ${String(data.status || "pending").toLowerCase()}`;
    statusEl.textContent = data.status || "pending";

    const body = el.querySelector(".tool-body");
    body.innerHTML = "";

    // Locations chips
    if (Array.isArray(data.locations) && data.locations.length > 0) {
      const locsDiv = document.createElement("div");
      locsDiv.className = "tool-locations";
      for (const loc of data.locations) {
        const p = typeof loc === "string" ? loc : loc.path || loc.uri || "";
        if (!p) continue;
        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "location-chip";
        chip.textContent = loc.line ? `${basename(p)}:${loc.line}` : basename(p);
        chip.title = p;
        chip.addEventListener("click", () => {
          openAuxDrawer("files");
          openFilePreview(p);
        });
        locsDiv.appendChild(chip);
      }
      body.appendChild(locsDiv);
    }

    // Content blocks (ContentToolCallContent & DiffToolCallContent)
    let hasDiff = false;
    if (Array.isArray(data.content)) {
      for (const item of data.content) {
        if (!item) continue;
        if (item.type === "diff" || item.newText !== undefined || item.diff !== undefined) {
          hasDiff = true;
          const diffStr =
            typeof item.diff === "string"
              ? item.diff
              : buildSimpleLineDiff(item.oldText || "", item.newText || "");
          const diffBlock = document.createElement("div");
          diffBlock.className = "diff-block";
          diffBlock.innerHTML = `
            <div class="diff-block-header">${escapeHtml(item.path || "File Edit")}</div>
            <pre class="diff-pre">${renderColoredDiffHtml(diffStr)}</pre>
          `;
          body.appendChild(diffBlock);
        } else {
          const text = extractContentText(item.content || item);
          if (text) {
            const pre = document.createElement("pre");
            pre.className = "tool-pre";
            pre.textContent = text;
            body.appendChild(pre);
          }
        }
      }
    }

    if (data.rawInput !== undefined) {
      const pre = document.createElement("pre");
      pre.className = "tool-pre";
      pre.textContent =
        typeof data.rawInput === "string" ? data.rawInput : JSON.stringify(data.rawInput, null, 2);
      body.appendChild(pre);
    }

    if (data.rawOutput !== undefined) {
      const pre = document.createElement("pre");
      pre.className = "tool-pre";
      pre.textContent =
        typeof data.rawOutput === "string" ? data.rawOutput : JSON.stringify(data.rawOutput, null, 2);
      body.appendChild(pre);
    }

    if (hasDiff || data.status === "failed" || data.status === "error") {
      el.classList.remove("collapsed");
    }

    if (["completed", "done", "success"].includes(String(data.status || "").toLowerCase()) && hasDiff) {
      refreshGitStatus();
    }
    scrollTimelineToBottom();
  }

  // Server Interactive Requests: session/request_permission & elicitation/create
  function handleServerRequest(msg) {
    const { id, method, params } = msg;
    if (method === "session/request_permission") {
      renderPermissionCard(id, params || {});
      return;
    }
    if (method === "elicitation/create") {
      renderElicitationCard(id, params || {});
      return;
    }
    sendAcpResponse(id, null, { code: -32601, message: `Unsupported client RPC: ${method}` });
  }

  function renderPermissionCard(rpcId, params) {
    const turn = ensureAssistantTurn();
    const tc = params.toolCall || {};
    const options = Array.isArray(params.options) ? params.options : [];
    const card = document.createElement("div");
    card.className = "interactive-card";
    card.innerHTML = `
      <div class="interactive-card-header">
        <span>Permission Required: ${escapeHtml(tc.title || tc.kind || "Tool Action")}</span>
        <span class="interactive-badge">Approval</span>
      </div>
      <div class="tool-pre">${escapeHtml(
        tc.rawInput ? (typeof tc.rawInput === "string" ? tc.rawInput : JSON.stringify(tc.rawInput, null, 2)) : tc.title || "Approve this action?"
      )}</div>
      <div class="permission-actions"></div>
    `;
    const actionsEl = card.querySelector(".permission-actions");
    const resolveCard = (result, label) => {
      sendAcpResponse(rpcId, result);
      card.classList.add("resolved");
      actionsEl.innerHTML = `<span class="interactive-badge">${escapeHtml(label)}</span>`;
    };

    if (options.length === 0) {
      const btnAllow = document.createElement("button");
      btnAllow.type = "button";
      btnAllow.className = "btn btn-primary";
      btnAllow.textContent = "Allow";
      btnAllow.onclick = () => resolveCard({ outcome: { outcome: "selected", optionId: "allow" } }, "Allowed");

      const btnDeny = document.createElement("button");
      btnDeny.type = "button";
      btnDeny.className = "btn btn-danger-subtle";
      btnDeny.textContent = "Cancel";
      btnDeny.onclick = () => resolveCard({ outcome: { outcome: "cancelled" } }, "Cancelled");
      actionsEl.append(btnAllow, btnDeny);
    } else {
      for (const opt of options) {
        const btn = document.createElement("button");
        btn.type = "button";
        const kind = String(opt.kind || "").toLowerCase();
        btn.className =
          kind.includes("reject") || kind.includes("deny")
            ? "btn btn-danger-subtle"
            : kind.includes("allow_once") || kind.includes("allow")
            ? "btn btn-primary"
            : "btn btn-secondary";
        btn.textContent = opt.name || opt.optionId;
        btn.addEventListener("click", () => {
          resolveCard(
            { outcome: { outcome: "selected", optionId: opt.optionId } },
            `Selected: ${opt.name || opt.optionId}`
          );
        });
        actionsEl.appendChild(btn);
      }
    }

    turn.wrapper.appendChild(card);
    scrollTimelineToBottom();
  }

  function renderElicitationCard(rpcId, params) {
    const turn = ensureAssistantTurn();
    const card = document.createElement("div");
    card.className = "interactive-card";
    card.innerHTML = `
      <div class="interactive-card-header">
        <span>Question from Antigravity</span>
        <span class="interactive-badge">${escapeHtml(params.mode || "input")}</span>
      </div>
      <div>${escapeHtml(params.message || "Please provide input:")}</div>
    `;

    const form = document.createElement("form");
    form.className = "elicitation-form";
    const schema = params.requestedSchema || {};
    const props = schema.properties || {};
    const fieldReaders = [];

    if (params.mode === "url" && params.url) {
      const urlBtn = document.createElement("button");
      urlBtn.type = "button";
      urlBtn.className = "btn btn-primary";
      urlBtn.textContent = "Open Link in Browser";
      urlBtn.addEventListener("click", () => openExternalUrl(params.url));
      form.appendChild(urlBtn);
    }

    for (const [key, prop] of Object.entries(props)) {
      const fieldWrap = document.createElement("div");
      fieldWrap.className = "form-field";
      const label = document.createElement("label");
      label.textContent = prop.title || key;
      fieldWrap.appendChild(label);

      const choices = prop.enum || (Array.isArray(prop.oneOf) ? prop.oneOf.map((o) => o.const ?? o.title) : null);
      if (Array.isArray(choices) && choices.length > 0) {
        const sel = document.createElement("select");
        sel.className = "select-control";
        for (let i = 0; i < choices.length; i++) {
          const optMeta = Array.isArray(prop.oneOf) ? prop.oneOf[i] : null;
          const opt = document.createElement("option");
          opt.value = String(choices[i]);
          opt.textContent = optMeta?.title || String(choices[i]);
          sel.appendChild(opt);
        }
        fieldWrap.appendChild(sel);
        fieldReaders.push(() => [key, sel.value]);
      } else if (prop.type === "boolean") {
        const cb = document.createElement("input");
        cb.type = "checkbox";
        cb.checked = Boolean(prop.default);
        fieldWrap.appendChild(cb);
        fieldReaders.push(() => [key, cb.checked]);
      } else if (prop.type === "number" || prop.type === "integer") {
        const inp = document.createElement("input");
        inp.type = "number";
        inp.className = "text-input";
        if (prop.default !== undefined) inp.value = String(prop.default);
        fieldWrap.appendChild(inp);
        fieldReaders.push(() => [key, Number(inp.value)]);
      } else {
        const inp = document.createElement("input");
        inp.type = "text";
        inp.className = "text-input";
        inp.placeholder = prop.description || "";
        if (prop.default !== undefined) inp.value = String(prop.default);
        fieldWrap.appendChild(inp);
        fieldReaders.push(() => [key, inp.value]);
      }
      form.appendChild(fieldWrap);
    }

    const btns = document.createElement("div");
    btns.className = "permission-actions";
    const submitBtn = document.createElement("button");
    submitBtn.type = "submit";
    submitBtn.className = "btn btn-primary";
    submitBtn.textContent = "Submit";

    const declineBtn = document.createElement("button");
    declineBtn.type = "button";
    declineBtn.className = "btn btn-ghost";
    declineBtn.textContent = "Cancel";

    const finish = (action, content) => {
      sendAcpResponse(rpcId, content !== undefined ? { action, content } : { action });
      card.classList.add("resolved");
      btns.innerHTML = `<span class="interactive-badge">${escapeHtml(action)}</span>`;
    };

    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const content = {};
      for (const read of fieldReaders) {
        const [k, v] = read();
        content[k] = v;
      }
      finish("accept", content);
    });
    declineBtn.addEventListener("click", () => finish("cancel"));

    btns.append(submitBtn, declineBtn);
    form.appendChild(btns);
    card.appendChild(form);
    turn.wrapper.appendChild(card);
    scrollTimelineToBottom();
  }

  // Prompting & Attachments
  function appendUserBubble(text, attachments) {
    $("empty-state").classList.add("hidden");
    $("auth-card").classList.add("hidden");
    const el = document.createElement("div");
    el.className = "turn-block turn-user";
    const textNode = document.createElement("div");
    textNode.textContent = text;
    el.appendChild(textNode);

    if (attachments && attachments.length > 0) {
      const imgs = document.createElement("div");
      imgs.className = "turn-user-images";
      for (const att of attachments) {
        const img = document.createElement("img");
        img.src = `data:${att.mimeType};base64,${att.data}`;
        img.alt = att.name || "attachment";
        imgs.appendChild(img);
      }
      el.appendChild(imgs);
    }

    $("messages-container").appendChild(el);
    scrollTimelineToBottom();
  }

  function setStreamingState(streaming) {
    state.isStreaming = streaming;
    const btn = $("btn-send-stop");
    const sendIcon = $("icon-send");
    const stopIcon = $("icon-stop");
    btn.classList.toggle("streaming", streaming);
    sendIcon.classList.toggle("hidden", streaming);
    stopIcon.classList.toggle("hidden", !streaming);
    btn.title = streaming ? "Stop Generating" : "Send Message";
    btn.setAttribute("aria-label", streaming ? "Stop Generating" : "Send Message");
  }

  async function sendPrompt(overrideText) {
    if (state.isStreaming) {
      await cancelPrompt();
      return;
    }

    const input = $("prompt-input");
    const rawText = (overrideText !== undefined ? overrideText : input.value).trim();
    const attachments = overrideText !== undefined ? [] : [...state.attachments];
    if (!rawText && attachments.length === 0) return;

    // Handle local slash commands immediately
    if (rawText.startsWith("/") && attachments.length === 0) {
      const cmd = rawText.slice(1).split(/\s+/)[0].toLowerCase();
      const handled = await tryHandleLocalCommand(cmd);
      if (handled) {
        if (overrideText === undefined) {
          input.value = "";
          autoResizePrompt();
        }
        closeComposerPopups();
        return;
      }
    }

    if (!state.acpInitialized) {
      showToast("ACP engine not connected yet", "error");
      return;
    }

    if (!state.activeSessionId) {
      await startNewConversation(false);
      if (!state.activeSessionId) return;
    }

    if (overrideText === undefined) {
      input.value = "";
      autoResizePrompt();
      state.attachments = [];
      renderAttachments();
    }
    closeComposerPopups();

    appendUserBubble(rawText, attachments);
    setStreamingState(true);

    const blocks = [];
    if (rawText) blocks.push({ type: "text", text: rawText });
    for (const att of attachments) {
      blocks.push({ type: "image", data: att.data, mimeType: att.mimeType });
    }

    try {
      await acpRpc("session/prompt", { sessionId: state.activeSessionId, prompt: blocks }, 0);
      finalizeAssistantTurn();
      refreshSessions();
    } catch (err) {
      finalizeAssistantTurn();
      const turn = ensureAssistantTurn();
      const errDiv = document.createElement("div");
      errDiv.className = "status-banner error";
      errDiv.textContent = `Prompt failed: ${err.message}`;
      turn.wrapper.appendChild(errDiv);
      state.activeTurn = null;
      if (/auth|login|unauthenticated|credential/i.test(String(err.message))) {
        state.authDismissed = false;
        savePref(STORAGE_KEYS.authDismissed, "false");
        updateAuthCardVisibility(false);
      }
    }
  }

  async function cancelPrompt() {
    if (!state.activeSessionId || !state.acpInitialized) return;
    try {
      await acpRpc("session/cancel", { sessionId: state.activeSessionId });
    } catch {}
    finalizeAssistantTurn();
  }

  async function tryHandleLocalCommand(cmd) {
    if (cmd === "new") {
      await startNewConversation(false);
      return true;
    }
    if (cmd === "workspace") {
      openFolderPickerModal(state.cwd);
      return true;
    }
    if (cmd === "terminal") {
      openAuxDrawer("terminal");
      return true;
    }
    if (cmd === "files") {
      openAuxDrawer("files");
      return true;
    }
    if (cmd === "git") {
      openAuxDrawer("changes");
      return true;
    }
    if (cmd === "hub") {
      await switchToOfficialHub();
      return true;
    }
    if (cmd === "clear") {
      clearTimelineUI();
      return true;
    }
    return false;
  }

  function renderAttachments() {
    const wrap = $("attachments-preview");
    wrap.innerHTML = "";
    wrap.classList.toggle("hidden", state.attachments.length === 0);
    state.attachments.forEach((att, idx) => {
      const chip = document.createElement("div");
      chip.className = "attachment-chip";
      chip.innerHTML = `<img src="data:${escapeHtml(att.mimeType)};base64,${escapeHtml(att.data)}" alt="${escapeHtml(att.name)}">
        <button type="button" class="attachment-remove" aria-label="Remove attachment">&#215;</button>`;
      chip.querySelector(".attachment-remove").addEventListener("click", () => {
        state.attachments.splice(idx, 1);
        renderAttachments();
      });
      wrap.appendChild(chip);
    });
  }

  function handleImageFiles(files) {
    for (const file of files || []) {
      if (!file.type.startsWith("image/")) continue;
      const reader = new FileReader();
      reader.onload = () => {
        const res = String(reader.result || "");
        const comma = res.indexOf(",");
        if (comma === -1) return;
        const b64 = res.slice(comma + 1);
        state.attachments.push({ name: file.name, mimeType: file.type || "image/png", data: b64 });
        renderAttachments();
      };
      reader.readAsDataURL(file);
    }
  }

  // Composer Popups (/ slash commands & @ file mentions)
  function closeComposerPopups() {
    state.activePopup = null;
    state.popupItems = [];
    state.popupIndex = 0;
    $("slash-menu").classList.add("hidden");
    $("mention-menu").classList.add("hidden");
  }

  function renderPopup(type, items) {
    const el = type === "slash" ? $("slash-menu") : $("mention-menu");
    const other = type === "slash" ? $("mention-menu") : $("slash-menu");
    other.classList.add("hidden");

    if (!items || items.length === 0) {
      el.classList.add("hidden");
      state.activePopup = null;
      return;
    }

    state.activePopup = type;
    state.popupItems = items;
    state.popupIndex = 0;
    el.innerHTML = "";
    items.forEach((item, idx) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = `popup-item ${idx === 0 ? "selected" : ""}`;
      btn.innerHTML = `
        <span class="popup-item-name">${escapeHtml(item.label)}</span>
        <span class="popup-item-desc">${escapeHtml(item.description || "")}</span>
      `;
      btn.addEventListener("click", () => applyPopupSelection(item));
      el.appendChild(btn);
    });
    el.classList.remove("hidden");
  }

  function applyPopupSelection(item) {
    const input = $("prompt-input");
    if (state.activePopup === "slash") {
      if (item.local) {
        input.value = "";
        autoResizePrompt();
        closeComposerPopups();
        tryHandleLocalCommand(item.value);
        return;
      }
      input.value = `/${item.value} `;
      autoResizePrompt();
      closeComposerPopups();
      input.focus();
      return;
    }

    if (state.activePopup === "mention") {
      if (item.isDir) {
        // Drill into subdirectory
        const val = input.value;
        const pos = input.selectionStart || val.length;
        const before = val.slice(0, state.mentionTriggerPos);
        const after = val.slice(pos);
        const inserted = `@${item.relPath}/`;
        input.value = `${before}${inserted}${after}`;
        const newPos = before.length + inserted.length;
        input.setSelectionRange(newPos, newPos);
        input.focus();
        updateComposerAutocomplete();
        return;
      }
      const val = input.value;
      const pos = input.selectionStart || val.length;
      const before = val.slice(0, state.mentionTriggerPos);
      const after = val.slice(pos);
      const inserted = `@${item.relPath} `;
      input.value = `${before}${inserted}${after}`;
      const newPos = before.length + inserted.length;
      input.setSelectionRange(newPos, newPos);
      closeComposerPopups();
      autoResizePrompt();
      input.focus();
    }
  }

  async function updateComposerAutocomplete() {
    const input = $("prompt-input");
    const val = input.value;
    const pos = input.selectionStart ?? val.length;

    // 1. Slash command at start of input
    if (val.startsWith("/") && !val.slice(0, pos).includes(" ") && !val.slice(0, pos).includes("\n")) {
      const q = val.slice(1, pos).toLowerCase();
      const merged = [
        ...state.serverCommands.map((c) => ({
          label: `/${c.name}`,
          value: c.name,
          description: c.description || "Agent command",
          local: false,
        })),
        ...LOCAL_COMMANDS.map((c) => ({
          label: `/${c.name}`,
          value: c.name,
          description: `${c.description} (Studio)`,
          local: true,
        })),
      ];
      const seen = new Set();
      const filtered = merged.filter((c) => {
        if (seen.has(c.value)) return false;
        seen.add(c.value);
        return c.value.toLowerCase().includes(q);
      });
      renderPopup("slash", filtered.slice(0, 12));
      return;
    }

    // 2. @ File mention near cursor
    const upToCursor = val.slice(0, pos);
    const match = upToCursor.match(/(?:^|\s)@([^\s]*)$/);
    if (match && state.cwd) {
      const query = match[1] || "";
      state.mentionTriggerPos = upToCursor.lastIndexOf("@");
      const slashIdx = query.lastIndexOf("/");
      const subDir = slashIdx >= 0 ? query.slice(0, slashIdx) : "";
      const prefix = (slashIdx >= 0 ? query.slice(slashIdx + 1) : query).toLowerCase();
      const targetDir = subDir ? joinPath(state.cwd, subDir) : state.cwd;

      let entries = state.fsCache.get(targetDir);
      if (!entries) {
        try {
          const data = await apiFetch(`/api/fs/list?path=${encodeURIComponent(targetDir)}`);
          entries = Array.isArray(data.entries) ? data.entries : data.items || [];
          state.fsCache.set(targetDir, entries);
        } catch {
          entries = [];
        }
      }

      const items = entries
        .filter((e) => e && e.name && e.name.toLowerCase().includes(prefix))
        .slice(0, 14)
        .map((e) => {
          const isDir = Boolean(e.isDirectory || e.isDir || e.type === "directory" || e.type === "dir");
          const relPath = subDir ? `${subDir}/${e.name}` : e.name;
          return {
            label: isDir ? `@${relPath}/` : `@${relPath}`,
            relPath,
            isDir,
            description: isDir ? "Folder" : "File",
          };
        });
      renderPopup("mention", items);
      return;
    }

    closeComposerPopups();
  }

  function autoResizePrompt() {
    const input = $("prompt-input");
    input.style.height = "auto";
    input.style.height = `${Math.min(160, Math.max(24, input.scrollHeight))}px`;
  }

  // Authentication Actions
  async function authenticateWithGoogle(methodId = "oauth-personal") {
    if (!state.acpInitialized) {
      showToast("Wait for ACP engine connection first", "error");
      return;
    }
    state.oauthPending = true;
    showToast("Starting Google authentication...", "info");
    try {
      const res = await acpRpc("authenticate", { methodId }, 180000);
      state.oauthPending = false;
      state.authConfirmed = true;
      if (res && res.authUrl) {
        showOAuthProgress(res.authUrl);
        openExternalUrl(res.authUrl);
      }
      showToast("Authenticated successfully!", "success");
      await refreshHealth();
      await startNewConversation(true);
    } catch (err) {
      state.oauthPending = false;
      showToast(`Authentication failed: ${err.message}`, "error");
    }
  }

  function persistSettingsPatch(patch) {
    apiFetch("/api/settings", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(patch),
    }).catch(() => {});
  }

  async function saveApiKey(rawKey) {
    const apiKey = String(rawKey || "").trim();
    if (!apiKey) {
      showToast("Enter a Gemini API key", "error");
      return;
    }
    if (!state.acpInitialized) {
      showToast("Wait for ACP engine connection first", "error");
      return;
    }
    try {
      await acpRpc("authenticate", { methodId: "gemini-api-key", apiKey }).catch(async () => {
        await acpRpc("authenticate", { methodId: "gemini-api-key" });
      });
      state.authConfirmed = true;
      showToast("API key configured", "success");
      await refreshHealth();
      await startNewConversation(true);
    } catch (err) {
      showToast(`API key setup failed: ${err.message}`, "error");
    }
  }

  async function logoutAuth() {
    if (!state.acpInitialized) return;
    try {
      await acpRpc("logout", {});
      showToast("Signed out", "info");
      state.authConfirmed = false;
      state.authDismissed = false;
      savePref(STORAGE_KEYS.authDismissed, "false");
      await refreshHealth();
    } catch (err) {
      showToast(`Logout failed: ${err.message}`, "error");
    }
  }

  function showStatusBanner(text, isError = false) {
    const el = $("status-banner");
    el.textContent = text;
    el.className = `status-banner ${isError ? "error" : ""}`;
  }

  function hideStatusBanner() {
    $("status-banner").classList.add("hidden");
  }

  // Event Wiring
  function bindEvents() {
    // Sidebar controls
    $("btn-toggle-sidebar").addEventListener("click", toggleLeftSidebar);
    $("btn-close-sidebar-mobile").addEventListener("click", closeLeftSidebar);
    $("btn-toggle-aux").addEventListener("click", toggleAuxDrawer);
    $("btn-close-aux").addEventListener("click", closeAuxDrawer);
    $("mobile-backdrop").addEventListener("click", () => {
      closeLeftSidebar();
      closeAuxDrawer();
    });

    $("btn-new-chat").addEventListener("click", () => {
      startNewConversation(false);
      if (isMobileViewport()) closeLeftSidebar();
    });
    $("btn-open-hub").addEventListener("click", switchToOfficialHub);
    $("btn-settings-hub-open").addEventListener("click", switchToOfficialHub);
    $("btn-auth-hub").addEventListener("click", switchToOfficialHub);

    document.querySelectorAll(".nav-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchSidebarNav(btn.dataset.nav));
    });

    document.querySelectorAll(".aux-tab").forEach((btn) => {
      btn.addEventListener("click", () => switchAuxTab(btn.dataset.aux));
    });

    // Conversations
    $("session-search").addEventListener("input", renderConversationsList);
    $("btn-refresh-sessions").addEventListener("click", refreshSessions);

    // Workspaces
    $("btn-workspace-chip").addEventListener("click", () => openFolderPickerModal(state.cwd));
    $("btn-open-folder-picker").addEventListener("click", () => openFolderPickerModal(state.cwd));
    $("btn-refresh-roots").addEventListener("click", loadRoots);

    // Customizations
    $("btn-refresh-state").addEventListener("click", loadCustomizations);

    // Settings
    document.querySelectorAll("[data-theme-choice]").forEach((btn) => {
      btn.addEventListener("click", () => {
        applyTheme(btn.dataset.themeChoice);
        persistSettingsPatch({ theme: state.theme });
      });
    });
    document.querySelectorAll("[data-fontsize]").forEach((btn) => {
      btn.addEventListener("click", () => {
        applyFontSize(btn.dataset.fontsize);
        persistSettingsPatch({ fontSize: state.fontSize });
      });
    });
    $("toggle-enter-send").addEventListener("change", (e) => {
      state.enterToSend = e.target.checked;
      savePref(STORAGE_KEYS.enterToSend, state.enterToSend);
      syncEnterToSendUI();
      persistSettingsPatch({ enterToSendOnMobile: state.enterToSend });
    });
    $("btn-enter-mode-pill").addEventListener("click", () => {
      state.enterToSend = !state.enterToSend;
      savePref(STORAGE_KEYS.enterToSend, state.enterToSend);
      syncEnterToSendUI();
      persistSettingsPatch({ enterToSendOnMobile: state.enterToSend });
    });
    $("toggle-auto-collapse-thoughts").checked = state.autoCollapseThoughts;
    $("toggle-auto-collapse-thoughts").addEventListener("change", (e) => {
      state.autoCollapseThoughts = e.target.checked;
      savePref(STORAGE_KEYS.autoCollapseThoughts, state.autoCollapseThoughts);
    });
    const browserSel = $("select-oauth-browser");
    if (browserSel) {
      browserSel.value = loadPref(STORAGE_KEYS.preferredBrowser, "default");
      browserSel.addEventListener("change", (e) => {
        savePref(STORAGE_KEYS.preferredBrowser, e.target.value);
        persistSettingsPatch({ preferredBrowser: e.target.value });
      });
    }

    // Auth buttons
    $("btn-auth-google").addEventListener("click", () => authenticateWithGoogle("oauth-personal"));
    $("btn-settings-google-auth").addEventListener("click", () => authenticateWithGoogle("oauth-personal"));
    $("btn-auth-business").addEventListener("click", () => authenticateWithGoogle("oauth-business"));
    $("btn-toggle-apikey-form").addEventListener("click", () => {
      $("auth-apikey-form").classList.toggle("hidden");
    });
    $("btn-auth-api-key-submit").addEventListener("click", () => saveApiKey($("auth-api-key-input").value));
    $("btn-save-api-key").addEventListener("click", () => saveApiKey($("settings-api-key").value));
    $("btn-settings-logout").addEventListener("click", logoutAuth);
    $("btn-dismiss-auth").addEventListener("click", () => {
      state.authDismissed = true;
      savePref(STORAGE_KEYS.authDismissed, "true");
      updateAuthCardVisibility(false);
    });

    // Hub engine controls
    $("btn-hub-start").addEventListener("click", async () => {
      try {
        await apiFetch("/api/hub/start", { method: "POST" });
        showToast("Official Hub started", "success");
        refreshHealth();
      } catch (err) {
        showToast(err.message, "error");
      }
    });
    $("btn-hub-restart").addEventListener("click", async () => {
      try {
        await apiFetch("/api/hub/restart", { method: "POST" });
        showToast("Official Hub restarted", "success");
        refreshHealth();
      } catch (err) {
        showToast(err.message, "error");
      }
    });
    $("btn-hub-stop").addEventListener("click", async () => {
      try {
        await apiFetch("/api/hub/stop", { method: "POST" });
        showToast("Official Hub stopped", "info");
        refreshHealth();
      } catch (err) {
        showToast(err.message, "error");
      }
    });
    $("btn-acp-reconnect").addEventListener("click", () => connectAcp());
    $("btn-view-logs").addEventListener("click", () => {
      if (isMobileViewport()) closeLeftSidebar();
      openAuxDrawer("logs");
    });

    // Topbar Model / Mode selectors
    $("select-model").addEventListener("change", async (e) => {
      if (!state.activeSessionId || !e.target.value) return;
      try {
        await acpRpc("session/set_model", { sessionId: state.activeSessionId, modelId: e.target.value });
        state.models.currentModelId = e.target.value;
      } catch (err) {
        showToast(`Model switch failed: ${err.message}`, "error");
      }
    });
    $("select-mode").addEventListener("change", async (e) => {
      if (!state.activeSessionId || !e.target.value) return;
      try {
        await acpRpc("session/set_mode", { sessionId: state.activeSessionId, modeId: e.target.value });
        state.modes.currentModeId = e.target.value;
      } catch (err) {
        showToast(`Mode switch failed: ${err.message}`, "error");
      }
    });

    // Starter chips
    document.querySelectorAll(".starter-chip").forEach((chip) => {
      chip.addEventListener("click", () => {
        if (chip.dataset.prompt) sendPrompt(chip.dataset.prompt);
        else if (chip.dataset.action === "terminal") openAuxDrawer("terminal");
        else if (chip.dataset.action === "workspace") openFolderPickerModal(state.cwd);
      });
    });

    // Composer events
    const promptInput = $("prompt-input");
    promptInput.addEventListener("input", () => {
      autoResizePrompt();
      updateComposerAutocomplete();
    });
    promptInput.addEventListener("keydown", (e) => {
      if (state.activePopup && state.popupItems.length > 0) {
        const menuEl = state.activePopup === "slash" ? $("slash-menu") : $("mention-menu");
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const dir = e.key === "ArrowDown" ? 1 : -1;
          state.popupIndex = (state.popupIndex + dir + state.popupItems.length) % state.popupItems.length;
          menuEl.querySelectorAll(".popup-item").forEach((el, idx) => {
            el.classList.toggle("selected", idx === state.popupIndex);
          });
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          applyPopupSelection(state.popupItems[state.popupIndex]);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          closeComposerPopups();
          return;
        }
      }

      if (e.key === "Enter" && !e.shiftKey && state.enterToSend) {
        e.preventDefault();
        sendPrompt();
      }
    });
    promptInput.addEventListener("paste", (e) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      const imgs = [];
      for (const item of items) {
        if (item.type && item.type.startsWith("image/")) {
          const f = item.getAsFile();
          if (f) imgs.push(f);
        }
      }
      if (imgs.length > 0) handleImageFiles(imgs);
    });

    $("btn-send-stop").addEventListener("click", () => sendPrompt());
    $("btn-attach-image").addEventListener("click", () => $("image-file-input").click());
    $("image-file-input").addEventListener("change", (e) => {
      handleImageFiles(e.target.files);
      e.target.value = "";
    });
    $("btn-insert-slash").addEventListener("click", () => {
      const inp = $("prompt-input");
      inp.value = "/";
      inp.focus();
      updateComposerAutocomplete();
    });
    $("btn-insert-mention").addEventListener("click", () => {
      const inp = $("prompt-input");
      const pos = inp.selectionStart ?? inp.value.length;
      const prefix = pos > 0 && !/\s/.test(inp.value[pos - 1]) ? " @" : "@";
      inp.value = inp.value.slice(0, pos) + prefix + inp.value.slice(pos);
      inp.setSelectionRange(pos + prefix.length, pos + prefix.length);
      inp.focus();
      updateComposerAutocomplete();
    });

    // Delegated click handlers inside messages (code copy & external links)
    $("messages-container").addEventListener("click", (e) => {
      const copyBtn = e.target.closest(".btn-copy-code");
      if (copyBtn) {
        const codeId = copyBtn.dataset.codeId;
        const raw = state.codeStore.get(codeId);
        if (raw !== undefined) copyText(raw);
        return;
      }
      const anchor = e.target.closest("a[href]");
      if (anchor && isExternalNonLocalUrl(anchor.getAttribute("href")) && window.AntigravityAndroid) {
        e.preventDefault();
        openExternalUrl(anchor.href);
      }
    });

    // Aux: Changes, Files, Logs
    $("btn-refresh-git").addEventListener("click", refreshGitStatus);
    $("btn-close-diff").addEventListener("click", () => $("git-diff-viewer").classList.add("hidden"));
    $("btn-refresh-files").addEventListener("click", () => loadFilesExplorer(state.filesCurrentPath));
    $("btn-files-up").addEventListener("click", () => {
      if (state.filesParentPath) loadFilesExplorer(state.filesParentPath);
    });
    $("btn-files-mkdir").addEventListener("click", async () => {
      const name = window.prompt("New folder name:");
      if (!name || !name.trim()) return;
      const target = joinPath(state.filesCurrentPath || state.cwd, name.trim());
      try {
        await apiFetch("/api/fs/mkdir", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: target, parent: state.filesCurrentPath, name: name.trim() }),
        });
        loadFilesExplorer(state.filesCurrentPath);
      } catch (err) {
        showToast(err.message, "error");
      }
    });
    $("btn-close-preview").addEventListener("click", () => $("file-preview-panel").classList.add("hidden"));
    $("btn-preview-copy").addEventListener("click", () => copyText(state.previewFileContent));
    $("btn-preview-mention").addEventListener("click", () => {
      if (!state.previewFilePath) return;
      const rel = state.cwd && state.previewFilePath.startsWith(state.cwd)
        ? state.previewFilePath.slice(state.cwd.length).replace(/^\/+/, "")
        : state.previewFilePath;
      const inp = $("prompt-input");
      inp.value = `${inp.value}${inp.value && !inp.value.endsWith(" ") ? " " : ""}@${rel} `;
      inp.focus();
      if (isMobileViewport()) closeAuxDrawer();
    });
    $("btn-refresh-logs").addEventListener("click", refreshLogs);
    $("btn-copy-logs").addEventListener("click", () => copyText($("engine-logs-output").textContent));

    // Terminal events
    document.querySelectorAll(".term-key-btn[data-key]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const raw = btn.dataset.key
          .replace(/\\x([0-9a-fA-F]{2})/g, (_m, hex) => String.fromCharCode(parseInt(hex, 16)))
          .replace(/\\t/g, "\t");
        sendTerminalInput(raw);
      });
    });
    $("btn-term-clear").addEventListener("click", () => {
      state.termLines = [""];
      $("terminal-output").innerHTML = "";
      sendTerminalInput("\x0c");
    });
    $("btn-term-reconnect").addEventListener("click", () => ensureTerminalConnected(true));
    $("btn-term-send").addEventListener("click", () => {
      const inp = $("terminal-cmd-input");
      sendTerminalInput(inp.value + "\r");
      inp.value = "";
    });
    $("terminal-cmd-input").addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        const inp = $("terminal-cmd-input");
        sendTerminalInput(inp.value + "\r");
        inp.value = "";
      }
    });
    $("terminal-output").addEventListener("keydown", (e) => {
      if (e.ctrlKey && e.key.length === 1) {
        const code = e.key.toUpperCase().charCodeAt(0) - 64;
        if (code >= 1 && code <= 26) {
          e.preventDefault();
          sendTerminalInput(String.fromCharCode(code));
          return;
        }
      }
      if (e.key === "Enter") { e.preventDefault(); sendTerminalInput("\r"); }
      else if (e.key === "Backspace") { e.preventDefault(); sendTerminalInput("\x7f"); }
      else if (e.key === "Tab") { e.preventDefault(); sendTerminalInput("\t"); }
      else if (e.key === "Escape") { e.preventDefault(); sendTerminalInput("\x1b"); }
      else if (e.key === "ArrowUp") { e.preventDefault(); sendTerminalInput("\x1b[A"); }
      else if (e.key === "ArrowDown") { e.preventDefault(); sendTerminalInput("\x1b[B"); }
      else if (e.key === "ArrowRight") { e.preventDefault(); sendTerminalInput("\x1b[C"); }
      else if (e.key === "ArrowLeft") { e.preventDefault(); sendTerminalInput("\x1b[D"); }
      else if (e.key.length === 1 && !e.metaKey && !e.altKey) {
        e.preventDefault();
        sendTerminalInput(e.key);
      }
    });

    // Folder Modal events
    $("btn-close-folder-modal").addEventListener("click", () => $("folder-modal").classList.add("hidden"));
    $("btn-modal-cancel").addEventListener("click", () => $("folder-modal").classList.add("hidden"));
    $("btn-modal-up").addEventListener("click", () => {
      if (state.folderModalParent) loadFolderModalDir(state.folderModalParent);
    });
    $("btn-modal-go").addEventListener("click", () => {
      const p = $("folder-modal-path-input").value.trim();
      if (p) loadFolderModalDir(p);
    });
    $("btn-modal-mkdir").addEventListener("click", async () => {
      const name = $("folder-new-name").value.trim();
      if (!name || !state.folderModalPath) return;
      try {
        const target = joinPath(state.folderModalPath, name);
        await apiFetch("/api/fs/mkdir", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ path: target, parent: state.folderModalPath, name }),
        });
        $("folder-new-name").value = "";
        await loadFolderModalDir(state.folderModalPath);
        showToast(`Created folder ${name}`, "success");
      } catch (err) {
        showToast(err.message, "error");
      }
    });
    $("btn-modal-select").addEventListener("click", () => {
      const chosen = $("folder-modal-path-input").value.trim() || state.folderModalPath;
      $("folder-modal").classList.add("hidden");
      if (chosen) {
        setWorkspaceCwd(chosen, true);
        showToast(`Workspace: ${basename(chosen)}`, "success");
      }
    });

    // Detail Modal
    $("btn-close-detail-modal").addEventListener("click", () => $("detail-modal").classList.add("hidden"));
    $("detail-modal").addEventListener("click", (e) => {
      if (e.target === $("detail-modal")) $("detail-modal").classList.add("hidden");
    });
    $("folder-modal").addEventListener("click", (e) => {
      if (e.target === $("folder-modal")) $("folder-modal").classList.add("hidden");
    });

    window.addEventListener("resize", () => {
      syncBackdrop();
      if (state.termWs && state.termWs.readyState === WebSocket.OPEN) {
        const { cols, rows } = computeTerminalGrid();
        state.termWs.send(JSON.stringify({ type: "resize", cols, rows }));
      }
    });
  }

  // Initialization
  async function boot() {
    applyTheme(state.theme);
    applyFontSize(state.fontSize);
    syncEnterToSendUI();

    if (state.cwd) {
      $("workspace-chip-label").textContent = basename(state.cwd);
      $("sidebar-active-cwd").textContent = state.cwd;
      $("empty-cwd-hint").textContent = `Workspace: ${state.cwd}`;
    }
    renderRecentWorkspaces();
    bindEvents();

    await refreshHealth();
    connectAcp();
    setInterval(refreshHealth, 15000);
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
