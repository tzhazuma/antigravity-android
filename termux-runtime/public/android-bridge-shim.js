/* Android Bridge Shim injected into Official Hub (:4411) and usable standalone */
(function () {
  "use strict";

  if (window.__AGY_ANDROID_SHIM_LOADED__) return;
  window.__AGY_ANDROID_SHIM_LOADED__ = true;

  const BRIDGE_HOST = window.location.hostname === "127.0.0.1" ? "127.0.0.1" : "localhost";
  const BRIDGE_API = "http://" + BRIDGE_HOST + ":4410";

  function isLocalhostUrl(rawUrl) {
    try {
      const u = new URL(rawUrl, window.location.href);
      return (
        u.hostname === "localhost" ||
        u.hostname === "127.0.0.1" ||
        u.hostname === "[::1]"
      );
    } catch {
      return false;
    }
  }

  function isAuthOrExternalUrl(rawUrl) {
    if (!rawUrl || typeof rawUrl !== "string") return false;
    if (!/^https?:\/\//i.test(rawUrl)) return false;
    return !isLocalhostUrl(rawUrl);
  }

  function getPreferredBrowser() {
    try {
      return localStorage.getItem("agy_preferred_browser") || "default";
    } catch {
      return "default";
    }
  }

  function openOutsideWebView(url) {
    const android = window.AntigravityAndroid;
    const pref = getPreferredBrowser();
    if (android && typeof android.openAuthUrl === "function") {
      const apkPref = pref === "default" || pref === "auto" ? "" : pref;
      android.openAuthUrl(url, apkPref);
      return true;
    }
    fetch(BRIDGE_API + "/api/open-url", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ url, browser: pref }),
    }).catch(() => {});
    return false;
  }

  // 1. Intercept window.open for Google OAuth / external URLs
  const nativeWindowOpen = window.open ? window.open.bind(window) : null;
  window.open = function (url, target, features) {
    if (typeof url === "string" && isAuthOrExternalUrl(url)) {
      if (window.AntigravityAndroid && typeof window.AntigravityAndroid.openAuthUrl === "function") {
        openOutsideWebView(url);
        return { closed: false, focus() {}, close() {} };
      }
      if (nativeWindowOpen) {
        const win = nativeWindowOpen(url, target || "_blank", features || "noopener,noreferrer");
        if (win) return win;
      }
      openOutsideWebView(url);
      return { closed: false, focus() {}, close() {} };
    }
    return nativeWindowOpen ? nativeWindowOpen(url, target, features) : null;
  };

  // 2. Intercept external / accounts.google.com <a> clicks inside APK WebView
  document.addEventListener(
    "click",
    (ev) => {
      const anchor = ev.target && ev.target.closest ? ev.target.closest("a[href]") : null;
      if (!anchor) return;
      const href = anchor.getAttribute("href");
      if (!href) return;
      if (isAuthOrExternalUrl(href) && window.AntigravityAndroid) {
        ev.preventDefault();
        ev.stopPropagation();
        openOutsideWebView(href);
      }
    },
    true
  );

  // 3. Clipboard fallback for Android WebView
  if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
    const nativeWriteText = navigator.clipboard.writeText.bind(navigator.clipboard);
    navigator.clipboard.writeText = function (text) {
      return nativeWriteText(text).catch((err) => {
        if (window.AntigravityAndroid && typeof window.AntigravityAndroid.copyToClipboard === "function") {
          window.AntigravityAndroid.copyToClipboard(String(text ?? ""));
          return;
        }
        throw err;
      });
    };
  }

  // 4. Native notification bridge fallback if missing
  if (!window.nativeNotifications && window.AntigravityAndroid && typeof window.AntigravityAndroid.showNotification === "function") {
    window.nativeNotifications = {
      send(options) {
        const title = (options && options.title) || "Antigravity";
        const body = (options && (options.body || options.message)) || "";
        window.AntigravityAndroid.showNotification(title, body);
        return Promise.resolve();
      },
      openSystemPreferences() {
        return Promise.resolve();
      },
      onClicked() {
        return () => {};
      },
    };
  }

  // 5. Viewport & mobile touch-scroll CSS polish
  function applyMobileViewportAndCss() {
    const head = document.head || document.documentElement;
    if (!head) return;

    let vp = document.querySelector('meta[name="viewport"]');
    if (!vp) {
      vp = document.createElement("meta");
      vp.name = "viewport";
      head.appendChild(vp);
    }
    const content = vp.getAttribute("content") || "width=device-width, initial-scale=1.0";
    const additions = [];
    if (!content.includes("viewport-fit=cover")) additions.push("viewport-fit=cover");
    if (!content.includes("interactive-widget=")) additions.push("interactive-widget=resizes-content");
    if (additions.length > 0) {
      vp.setAttribute("content", content + ", " + additions.join(", "));
    }

    if (!document.getElementById("agy-android-shim-style")) {
      const style = document.createElement("style");
      style.id = "agy-android-shim-style";
      style.textContent = `
        html, body {
          overscroll-behavior: contain;
          -webkit-tap-highlight-color: transparent;
        }
        * {
          -webkit-overflow-scrolling: touch;
        }
        @supports (height: 100dvh) {
          html, body, #root {
            max-height: 100dvh;
          }
        }
      `;
      head.appendChild(style);
    }
  }

  // 6. Shadow-DOM Folder Picker Helper (polyfills window.dialog)
  let pickerHost = null;
  let pickerShadow = null;
  let activeResolve = null;

  function ensurePickerDom() {
    if (pickerHost && pickerShadow) return;
    pickerHost = document.createElement("div");
    pickerHost.id = "agy-android-picker-host";
    pickerShadow = pickerHost.attachShadow({ mode: "open" });

    pickerShadow.innerHTML = `
      <style>
        :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; }
        .overlay {
          position: fixed; inset: 0; z-index: 2147483640;
          background: rgba(0, 0, 0, 0.65);
          display: none; align-items: center; justify-content: center; padding: 14px;
        }
        .overlay.open { display: flex; }
        .card {
          width: min(520px, 100%); max-height: 85dvh;
          background: #191919; color: #cccccc;
          border: 1px solid #2b2b2b; border-radius: 14px;
          box-shadow: 0 18px 40px rgba(0,0,0,0.6);
          display: flex; flex-direction: column; gap: 10px; padding: 16px;
        }
        .hdr { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
        .hdr h3 { margin: 0; font-size: 16px; font-weight: 600; color: #ffffff; }
        .btn {
          min-height: 40px; padding: 6px 12px; border-radius: 8px;
          border: 1px solid #303030; background: #242424; color: #cccccc;
          font-size: 13px; font-weight: 500; cursor: pointer;
        }
        .btn.primary { background: #007acc; border-color: #007acc; color: #ffffff; }
        .roots { display: flex; flex-wrap: wrap; gap: 6px; }
        .chip {
          min-height: 34px; padding: 4px 10px; border-radius: 999px;
          border: 1px solid #2e2e2e; background: #141414; color: #9ecbff;
          font-size: 12px; cursor: pointer;
        }
        .path-row, .mkdir-row { display: flex; gap: 6px; align-items: center; }
        .input {
          flex: 1 1 auto; min-width: 0; min-height: 38px; padding: 6px 10px;
          background: #121212; border: 1px solid #2b2b2b; border-radius: 8px;
          color: #e2e2e2; font-family: ui-monospace, monospace; font-size: 12px;
        }
        .list {
          flex: 1 1 auto; min-height: 180px; max-height: 300px; overflow-y: auto;
          background: #121212; border: 1px solid #272727; border-radius: 8px; padding: 4px;
        }
        .row {
          width: 100%; min-height: 42px; padding: 6px 10px; border: none; border-radius: 7px;
          background: transparent; color: #cccccc; display: flex; align-items: center; gap: 8px;
          cursor: pointer; text-align: left; font-size: 13px;
        }
        .row:hover { background: rgba(255,255,255,0.06); }
        .row-check { width: 18px; height: 18px; accent-color: #007acc; }
        .row-name { flex: 1 1 auto; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
        .footer { display: flex; justify-content: flex-end; gap: 8px; }
        .err { color: #de5555; font-size: 12px; min-height: 16px; }
      </style>
      <div class="overlay" id="overlay">
        <div class="card">
          <div class="hdr">
            <h3 id="title">Select Workspace Folder</h3>
            <button class="btn" id="btn-x" type="button">Close</button>
          </div>
          <div class="roots" id="roots"></div>
          <div class="path-row">
            <button class="btn" id="btn-up" type="button">Up</button>
            <input class="input" id="path-input" type="text">
            <button class="btn" id="btn-go" type="button">Go</button>
          </div>
          <div class="list" id="list"></div>
          <div class="mkdir-row">
            <input class="input" id="mkdir-input" type="text" placeholder="New folder name...">
            <button class="btn" id="btn-mkdir" type="button">New Folder</button>
          </div>
          <div class="err" id="err"></div>
          <div class="footer">
            <button class="btn" id="btn-cancel" type="button">Cancel</button>
            <button class="btn primary" id="btn-select" type="button">Select Workspace</button>
          </div>
        </div>
      </div>
    `;

    (document.body || document.documentElement).appendChild(pickerHost);
  }

  function openFolderPicker(multi) {
    return new Promise((resolve) => {
      if (activeResolve) {
        activeResolve(multi ? [] : undefined);
        activeResolve = null;
      }
      activeResolve = resolve;
      ensurePickerDom();

      const overlay = pickerShadow.getElementById("overlay");
      const titleEl = pickerShadow.getElementById("title");
      const rootsEl = pickerShadow.getElementById("roots");
      const pathInput = pickerShadow.getElementById("path-input");
      const listEl = pickerShadow.getElementById("list");
      const mkdirInput = pickerShadow.getElementById("mkdir-input");
      const errEl = pickerShadow.getElementById("err");

      titleEl.textContent = multi ? "Select Workspace Folders" : "Select Workspace Folder";
      let currentPath = "";
      let parentPath = "";
      const selectedMulti = new Set();

      function finish(val) {
        overlay.classList.remove("open");
        const r = activeResolve;
        activeResolve = null;
        if (r) r(val);
      }

      async function loadDir(targetPath) {
        errEl.textContent = "";
        listEl.innerHTML = '<div style="padding:12px;color:#888;">Loading...</div>';
        try {
          const url = BRIDGE_API + "/api/fs/list" + (targetPath ? "?path=" + encodeURIComponent(targetPath) : "");
          const res = await fetch(url);
          if (!res.ok) throw new Error("HTTP " + res.status);
          const data = await res.json();
          currentPath = data.path || targetPath || "";
          parentPath = data.parent || "";
          pathInput.value = currentPath;
          const entries = Array.isArray(data.entries) ? data.entries : (Array.isArray(data.items) ? data.items : []);
          const dirs = entries.filter((e) => e && (e.isDirectory || e.isDir || e.type === "directory" || e.type === "dir"));
          if (dirs.length === 0) {
            listEl.innerHTML = '<div style="padding:12px;color:#888;">No subdirectories</div>';
            return;
          }
          listEl.innerHTML = "";
          for (const d of dirs) {
            const fullPath = d.path || (currentPath.replace(/\/$/, "") + "/" + d.name);
            const row = document.createElement("div");
            row.className = "row";
            if (multi) {
              const cb = document.createElement("input");
              cb.type = "checkbox";
              cb.className = "row-check";
              cb.checked = selectedMulti.has(fullPath);
              cb.addEventListener("click", (e) => {
                e.stopPropagation();
                if (cb.checked) selectedMulti.add(fullPath);
                else selectedMulti.delete(fullPath);
              });
              row.appendChild(cb);
            }
            const icon = document.createElement("span");
            icon.textContent = "📁";
            const name = document.createElement("span");
            name.className = "row-name";
            name.textContent = d.name || fullPath;
            row.appendChild(icon);
            row.appendChild(name);
            row.addEventListener("click", () => loadDir(fullPath));
            listEl.appendChild(row);
          }
        } catch (err) {
          errEl.textContent = "Failed to list directory: " + err.message;
          listEl.innerHTML = "";
        }
      }

      fetch(BRIDGE_API + "/api/fs/roots")
        .then((r) => r.json())
        .then((data) => {
          const roots = Array.isArray(data) ? data : (data.roots || []);
          rootsEl.innerHTML = "";
          for (const root of roots) {
            const rPath = typeof root === "string" ? root : (root.path || "");
            const rName = typeof root === "string" ? root : (root.label || root.name || rPath);
            if (!rPath) continue;
            const chip = document.createElement("button");
            chip.type = "button";
            chip.className = "chip";
            chip.textContent = rName;
            chip.addEventListener("click", () => loadDir(rPath));
            rootsEl.appendChild(chip);
          }
          const initial = roots[0] ? (typeof roots[0] === "string" ? roots[0] : roots[0].path) : "";
          loadDir(initial);
        })
        .catch(() => loadDir(""));

      pickerShadow.getElementById("btn-x").onclick = () => finish(multi ? [] : undefined);
      pickerShadow.getElementById("btn-cancel").onclick = () => finish(multi ? [] : undefined);
      pickerShadow.getElementById("btn-up").onclick = () => {
        if (parentPath) loadDir(parentPath);
      };
      pickerShadow.getElementById("btn-go").onclick = () => loadDir(pathInput.value.trim());
      pickerShadow.getElementById("btn-mkdir").onclick = async () => {
        const name = mkdirInput.value.trim();
        if (!name || !currentPath) return;
        errEl.textContent = "";
        const target = currentPath.replace(/\/$/, "") + "/" + name;
        try {
          const res = await fetch(BRIDGE_API + "/api/fs/mkdir", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ path: target, parent: currentPath, name }),
          });
          if (!res.ok) throw new Error("HTTP " + res.status);
          mkdirInput.value = "";
          await loadDir(currentPath);
        } catch (err) {
          errEl.textContent = "Create folder failed: " + err.message;
        }
      };
      pickerShadow.getElementById("btn-select").onclick = () => {
        if (multi) {
          const arr = Array.from(selectedMulti);
          finish(arr.length > 0 ? arr : (currentPath ? [currentPath] : []));
        } else {
          finish(currentPath || undefined);
        }
      };

      overlay.classList.add("open");
    });
  }

  if (!window.dialog) {
    window.dialog = {
      showOpenDialog() {
        return openFolderPicker(false);
      },
      showOpenMultipleFolderDialog() {
        return openFolderPicker(true);
      },
    };
  }

  window.__AGY_ANDROID_OPEN_FOLDER_PICKER__ = openFolderPicker;

  // 7. Subtle floating helper pill when running on Hub proxy (:4411)
  function mountHubFloatingHelper() {
    if (window.location.port !== "4411") return;
    if (document.getElementById("agy-hub-floating-helper")) return;
    const host = document.createElement("div");
    host.id = "agy-hub-floating-helper";
    const shadow = host.attachShadow({ mode: "open" });
    shadow.innerHTML = `
      <style>
        .pill-wrap {
          position: fixed;
          right: 12px;
          bottom: calc(12px + env(safe-area-inset-bottom));
          z-index: 2147483000;
          display: flex;
          align-items: center;
          gap: 6px;
          background: rgba(25, 25, 25, 0.92);
          border: 1px solid #333;
          border-radius: 999px;
          padding: 4px 8px;
          box-shadow: 0 6px 18px rgba(0,0,0,0.4);
          font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        }
        button {
          min-height: 32px;
          padding: 3px 10px;
          border-radius: 999px;
          border: none;
          background: #272727;
          color: #ddd;
          font-size: 12px;
          cursor: pointer;
        }
        button.primary { background: #007acc; color: #fff; }
        .hidden { display: none; }
      </style>
      <div class="pill-wrap">
        <button id="btn-folders" type="button" title="Browse Termux / SD Card folders">Folders</button>
        <button id="btn-studio" class="primary" type="button">Studio UI</button>
        <button id="btn-hide" type="button" aria-label="Hide helper">&#215;</button>
      </div>
    `;
    (document.body || document.documentElement).appendChild(host);

    shadow.getElementById("btn-folders").addEventListener("click", async () => {
      const picked = await openFolderPicker(false);
      if (picked) {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(picked);
          }
        } catch {}
      }
    });
    shadow.getElementById("btn-studio").addEventListener("click", () => {
      if (window.AntigravityAndroid && typeof window.AntigravityAndroid.setUiMode === "function") {
        window.AntigravityAndroid.setUiMode("studio");
      } else {
        window.location.href = BRIDGE_API + "/";
      }
    });
    shadow.getElementById("btn-hide").addEventListener("click", () => {
      host.remove();
    });
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => {
      applyMobileViewportAndCss();
      mountHubFloatingHelper();
    });
  } else {
    applyMobileViewportAndCss();
    mountHubFloatingHelper();
  }
})();
