// TinyTranslate content script.
// Detects text selection, translates via the tinytranslate WASM worker,
// and shows the result in a configurable position.

(() => {
  if (window.__tinyTranslateLoaded) return;
  window.__tinyTranslateLoaded = true;

  // ---- defaults & settings ------------------------------------------------
  const DEFAULTS = {
    trigger: "button", // "auto" | "button" | "context"
    position: "near", // "near" | "top" | "bottom" | "left" | "right" | "top-right"
    srcLang: "auto", // "auto" or a language code
    tgtLang: "zh",
    formality: 0, // CTRL formality bits
    spkGender: 0,
    listenerGender: 0,
    packBaseUrl: "https://dkaraush.github.io/tinytranslate/models/",
    minChars: 2,
    autoDelayMs: 600,
  };
  let settings = { ...DEFAULTS };

  function loadSettings() {
    return new Promise((resolve) => {
      chrome.storage.sync.get(DEFAULTS, (stored) => {
        settings = { ...DEFAULTS, ...stored };
        resolve(settings);
      });
    });
  }
  loadSettings();
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "sync") return;
    for (const k of Object.keys(changes)) settings[k] = changes[k].newValue;
  });

  // ---- language auto-detection (best-effort, script-based) ----------------
  function detectLang(text) {
    const c = { han: 0, kana: 0, hangul: 0, cyr: 0, arab: 0, grek: 0, latin: 0 };
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      if (cp >= 0x3040 && cp <= 0x30ff) c.kana++;
      else if ((cp >= 0xac00 && cp <= 0xd7af) || (cp >= 0x1100 && cp <= 0x11ff)) c.hangul++;
      else if (cp >= 0x4e00 && cp <= 0x9fff) c.han++;
      else if (cp >= 0x0400 && cp <= 0x04ff) c.cyr++;
      else if ((cp >= 0x0600 && cp <= 0x06ff) || (cp >= 0x0750 && cp <= 0x077f)) c.arab++;
      else if (cp >= 0x0370 && cp <= 0x03ff) c.grek++;
      else if (cp >= 0x0041 && cp <= 0x024f) c.latin++;
    }
    if (c.kana > 0) return "ja";
    if (c.hangul > 0) return "ko";
    if (c.han > 0) return "zh";
    if (c.cyr > 0) return "ru";
    if (c.arab > 0) return "ar";
    if (c.grek > 0) return "el";
    return null; // Latin or ambiguous -> caller uses configured default
  }

  function resolveSrc(text) {
    if (settings.srcLang && settings.srcLang !== "auto") return settings.srcLang;
    return detectLang(text) || "en";
  }

  function buildCtrl() {
    return (settings.formality || 0) | (settings.spkGender || 0) | (settings.listenerGender || 0);
  }

  // ---- translation engine (runs in the content script via dynamic import) --
  // A content script CANNOT construct a Worker from a chrome-extension:// URL
  // (cross-origin restriction), so we import the engine module directly and run
  // it on the main thread. Pack download and WASM init are async; only the
  // per-token inference is synchronous, and streaming yields keep the UI live.
  let enginePromise = null;
  let enginePackBase = null;

  // Fetch a (decompressed) pack from the background service worker's shared
  // cache, so the core pack is downloaded from the network at most once per
  // browser instead of once per website.
  function getPackFromBackground(file) {
    return new Promise((resolve, reject) => {
      let settled = false;
      // Generous timeout: the first request may download the ~25MB core pack.
      // If the background doesn't respond in time, reject so the engine falls
      // back to a direct download (translation still works either way).
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error("background pack fetch timed out"));
      }, 120000);
      chrome.runtime.sendMessage({ type: "tt-get-pack", file }, (resp) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (chrome.runtime.lastError) return reject(new Error(chrome.runtime.lastError.message));
        if (!resp || !resp.ok) return reject(new Error(resp && resp.error ? resp.error : "no response"));
        if (!resp.b64) return reject(new Error("no pack data in response"));
        // Decode base64 -> ArrayBuffer (sendMessage drops ArrayBuffers, so the
        // background sends the pack as a base64 string).
        const binary = atob(resp.b64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        resolve(bytes.buffer);
      });
    });
  }

  function getEngine() {
    // Recreate the engine if the configured pack source changed.
    if (enginePromise && enginePackBase === settings.packBaseUrl) return enginePromise;
    enginePackBase = settings.packBaseUrl;
    enginePromise = import(chrome.runtime.getURL("lib/tt-engine.js"))
      .then((m) => {
        const engine = new m.TT({
          wasmUrl: chrome.runtime.getURL("lib/tinytranslate.wasm"),
          packBaseUrl: settings.packBaseUrl,
          fetchPack: getPackFromBackground,
        });
        return engine.init().then(() => engine);
      })
      .catch((err) => {
        enginePromise = null; // allow a later retry
        throw err;
      });
    return enginePromise;
  }

  async function translate(text, src, tgt, onPartial) {
    const engine = await getEngine();
    let last = "";
    for await (const partial of engine.translate(text, src, tgt, buildCtrl())) {
      last = partial;
      if (onPartial) onPartial(partial);
    }
    return last;
  }

  // ---- translation panel (display) ---------------------------------------
  let panel = null;
  let floatBtn = null;

  function ensurePanel() {
    if (panel) return panel;
    panel = document.createElement("div");
    panel.id = "__tt_panel";
    panel.className = "tt-panel";
    panel.innerHTML =
      '<div class="tt-head"><span class="tt-title">TinyTranslate</span>' +
      '<button class="tt-close" title="Close">×</button></div>' +
      '<div class="tt-body"></div>' +
      '<div class="tt-status"></div>';
    panel.querySelector(".tt-close").addEventListener("click", hidePanel);
    document.documentElement.appendChild(panel);
    return panel;
  }

  function positionPanel(rect) {
    const p = ensurePanel();
    p.classList.remove("tt-pos-near", "tt-pos-top", "tt-pos-bottom", "tt-pos-left", "tt-pos-right", "tt-pos-top-right");
    const pos = settings.position || "near";
    if (pos === "near" && rect) {
      p.classList.add("tt-pos-near");
      const top = rect.bottom + window.scrollY + 8;
      const left = Math.min(rect.left + window.scrollX, window.scrollX + document.documentElement.clientWidth - 340);
      p.style.top = top + "px";
      p.style.left = Math.max(window.scrollX + 8, left) + "px";
    } else {
      p.style.top = "";
      p.style.left = "";
      p.classList.add("tt-pos-" + pos);
    }
  }

  function showPanel(text, rect, loading) {
    const p = ensurePanel();
    p.querySelector(".tt-body").textContent = text || "";
    p.querySelector(".tt-status").textContent = loading ? "Translating…" : "";
    p.style.display = "block";
    positionPanel(rect);
  }

  function hidePanel() {
    if (panel) panel.style.display = "none";
    hideFloatBtn();
  }

  function ensureFloatBtn() {
    if (floatBtn) return floatBtn;
    floatBtn = document.createElement("button");
    floatBtn.id = "__tt_btn";
    floatBtn.className = "tt-float-btn";
    floatBtn.textContent = "译";
    floatBtn.title = "Translate selection";
    floatBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      doTranslate(lastSelectionText, lastSelectionRect);
    });
    document.documentElement.appendChild(floatBtn);
    return floatBtn;
  }

  function showFloatBtn(rect) {
    const b = ensureFloatBtn();
    b.style.display = "block";
    b.style.top = rect.top + window.scrollY - 34 + "px";
    b.style.left = rect.left + window.scrollX + rect.width / 2 - 16 + "px";
  }
  function hideFloatBtn() {
    if (floatBtn) floatBtn.style.display = "none";
  }

  // ---- translate action ---------------------------------------------------
  let lastSelectionText = "";
  let lastSelectionRect = null;
  let lastTranslated = "";

  async function doTranslate(text, rect) {
    if (!text || text.trim().length < (settings.minChars || 0)) return;
    if (text === lastTranslated && panel && panel.style.display === "block") return;
    lastTranslated = text;
    const src = resolveSrc(text);
    const tgt = settings.tgtLang || "zh";
    if (src === tgt) return; // nothing to do

    showPanel("", rect, true);
    try {
      const result = await translate(text, src, tgt, (partial) => {
        // live partial update
        if (panel) panel.querySelector(".tt-body").textContent = partial;
      });
      showPanel(result, rect, false);
    } catch (err) {
      showPanel("Translation failed: " + err.message, rect, false);
    }
  }

  // ---- selection handling -------------------------------------------------
  function getSelection() {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed) return null;
    const text = sel.toString().trim();
    if (!text) return null;
    const rect = sel.getRangeAt(0).getBoundingClientRect();
    return { text, rect };
  }

  let autoTimer = null;
  function onSelectionChanged() {
    const s = getSelection();
    if (!s) {
      hideFloatBtn();
      return;
    }
    lastSelectionText = s.text;
    lastSelectionRect = s.rect;

    if (settings.trigger === "button") {
      showFloatBtn(s.rect);
    } else if (settings.trigger === "auto") {
      clearTimeout(autoTimer);
      autoTimer = setTimeout(() => {
        if (s.text.length >= (settings.minChars || 0)) doTranslate(s.text, s.rect);
      }, settings.autoDelayMs || 600);
    }
    // "context" trigger: handled via context menu message from background
  }

  document.addEventListener("mouseup", onSelectionChanged, true);
  document.addEventListener("keyup", (e) => {
    if (e.shiftKey || e.key === "Shift") onSelectionChanged();
  }, true);
  document.addEventListener("mousedown", (e) => {
    // hide float button when clicking elsewhere (not on our UI)
    if (floatBtn && !floatBtn.contains(e.target)) hideFloatBtn();
  }, true);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") hidePanel();
  }, true);

  // ---- messages from background (context menu) ----------------------------
  chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (msg.type === "tt-translate-selection") {
      const s = getSelection();
      const text = msg.text || (s && s.text) || "";
      const rect = s ? s.rect : null;
      doTranslate(text, rect);
      sendResponse({ ok: true });
    } else if (msg.type === "tt-hide") {
      hidePanel();
      sendResponse({ ok: true });
    }
    return false;
  });
})();