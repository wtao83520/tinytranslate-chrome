// TinyTranslate options page logic.
import { LANGS, langName } from "../lib/languages.js";
import { TT } from "../lib/tt-engine.js";

const $ = (id) => document.getElementById(id);

const DEFAULTS = {
  trigger: "auto",
  position: "near",
  srcLang: "auto",
  tgtLang: "zh",
  formality: 0,
  spkGender: 0,
  listenerGender: 0,
  packBaseUrl: "https://dkaraush.github.io/tinytranslate/models/",
  minChars: 2,
  autoDelayMs: 600,
};

// ---- language dropdowns ---------------------------------------------------
function fillLangSelect(sel, includeAuto) {
  sel.innerHTML = "";
  if (includeAuto) {
    const opt = document.createElement("option");
    opt.value = "auto";
    opt.textContent = "Auto-detect";
    sel.appendChild(opt);
  }
  for (const l of LANGS) {
    const opt = document.createElement("option");
    opt.value = l.code;
    opt.textContent = l.name;
    sel.appendChild(opt);
  }
}

// ---- settings load/save ---------------------------------------------------
function loadSettings() {
  chrome.storage.sync.get(DEFAULTS, (s) => {
    $("srcLang").value = s.srcLang;
    $("tgtLang").value = s.tgtLang;
    $("formality").value = String(s.formality);
    $("spkGender").value = String(s.spkGender);
    $("listenerGender").value = String(s.listenerGender);
    $("trigger").value = s.trigger;
    $("position").value = s.position;
    $("minChars").value = s.minChars;
    $("autoDelayMs").value = s.autoDelayMs;
    $("packBaseUrl").value = s.packBaseUrl;
  });
}

function saveSettings() {
  const s = {
    srcLang: $("srcLang").value,
    tgtLang: $("tgtLang").value,
    formality: parseInt($("formality").value, 10) || 0,
    spkGender: parseInt($("spkGender").value, 10) || 0,
    listenerGender: parseInt($("listenerGender").value, 10) || 0,
    trigger: $("trigger").value,
    position: $("position").value,
    minChars: parseInt($("minChars").value, 10) || 0,
    autoDelayMs: parseInt($("autoDelayMs").value, 10) || 0,
    packBaseUrl: $("packBaseUrl").value.trim() || DEFAULTS.packBaseUrl,
  };
  chrome.storage.sync.set(s, () => {
    const el = $("saveStatus");
    el.textContent = "Saved ✓";
    setTimeout(() => (el.textContent = ""), 2000);
  });
}

// ---- pack manager (IndexedDB) --------------------------------------------
function openPackDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open("tinytranslate-packs", 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains("packs")) req.result.createObjectStore("packs");
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

// Returns Map<file, byteLength> for everything cached.
async function cachedPackSizes() {
  try {
    const db = await openPackDB();
    return await new Promise((resolve) => {
      const m = new Map();
      const tx = db.transaction("packs", "readonly");
      const req = tx.objectStore("packs").openCursor();
      req.onsuccess = () => {
        const cur = req.result;
        if (cur) {
          m.set(cur.key, cur.value.byteLength);
          cur.continue();
        } else {
          resolve(m);
        }
      };
      req.onerror = () => resolve(new Map());
    });
  } catch {
    return new Map();
  }
}

async function clearPackCache() {
  try {
    const db = await openPackDB();
    await new Promise((resolve) => {
      const tx = db.transaction("packs", "readwrite");
      tx.objectStore("packs").clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    /* ignore */
  }
}

function fmtBytes(n) {
  if (n < 1024) return n + " B";
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + " KB";
  return (n / 1024 / 1024).toFixed(1) + " MB";
}

function packLabel(file) {
  const base = file.replace(".ttpack", "");
  if (base === "core") return "core (shared model)";
  if (base.endsWith("_in")) return langName(base.slice(0, -3)) + " encoder";
  if (base.endsWith("_out")) return langName(base.slice(0, -4)) + " decoder";
  return langName(base) + " embeddings";
}

async function renderPackList() {
  const sizes = await cachedPackSizes();
  const el = $("packList");
  if (!sizes.size) {
    el.innerHTML = '<div class="pack-empty">No packs cached yet. They download on first use.</div>';
    return;
  }
  el.innerHTML = [...sizes.keys()]
    .sort()
    .map((k) => `<span class="pack-chip">${k.replace(".ttpack", "")} · ${fmtBytes(sizes.get(k))}</span>`)
    .join("");
}

// Per-file status table for the currently selected language pair.
// state: "cached" | "downloading" | "pending" | "missing"
function renderPairList(files, stateByFile, sizeByFile) {
  const el = $("pairList");
  if (!files.length) {
    el.innerHTML = "";
    return;
  }
  const rows = files.map((f) => {
    const st = stateByFile[f] || "pending";
    const size = sizeByFile.get(f);
    let icon, cls, note;
    if (st === "cached") {
      icon = "✓"; cls = "st-cached"; note = size ? fmtBytes(size) : "ready";
    } else if (st === "downloading") {
      icon = "⬇"; cls = "st-dl"; note = "downloading…";
    } else if (st === "missing") {
      icon = "✗"; cls = "st-missing"; note = "failed";
    } else {
      icon = "·"; cls = "st-pending"; note = size ? fmtBytes(size) : "not downloaded";
    }
    return `<div class="pair-row ${cls}">
      <span class="pair-icon">${icon}</span>
      <span class="pair-name">${packLabel(f)}</span>
      <span class="pair-file">${f}</span>
      <span class="pair-note">${note}</span>
    </div>`;
  });
  el.innerHTML = rows.join("");
}

let downloading = false;

async function preloadCurrentPair() {
  const src = $("srcLang").value;
  const tgt = $("tgtLang").value;
  const status = $("packStatus");
  const btn = $("preloadBtn");
  if (downloading) return;
  if (src === "auto" || !tgt) {
    status.textContent = "Pick explicit source & target languages to download.";
    renderPairList([], {}, new Map());
    return;
  }
  const files = TT.packsFor(src, tgt);
  const sizes = await cachedPackSizes();
  const stateByFile = {};
  for (const f of files) stateByFile[f] = sizes.has(f) ? "cached" : "pending";
  renderPairList(files, stateByFile, sizes);

  const total = files.length;
  const doneMsg = () => {
    const missing = files.filter((f) => stateByFile[f] === "missing");
    if (missing.length) {
      status.textContent = `✗ ${missing.length}/${total} pack(s) failed for ${src} → ${tgt}: ${missing.join(", ")}`;
    } else {
      status.textContent = `✓ ${src} → ${tgt} ready — all ${total} pack(s) cached.`;
    }
  };

  downloading = true;
  btn.disabled = true;
  btn.textContent = "Downloading…";
  try {
    const packBaseUrl = $("packBaseUrl").value.trim() || DEFAULTS.packBaseUrl;
    // Downloading only needs to fetch + cache the packs; it does NOT compile the
    // WASM module (extension pages run under a CSP that blocks wasm-eval, and
    // the content script compiles the WASM in the page context when translating).
    const engine = new TT({ wasmUrl: "", packBaseUrl });
    let n = 0;
    for (const file of files) {
      if (stateByFile[file] === "cached") { n++; continue; }
      stateByFile[file] = "downloading";
      const done = files.filter((f) => stateByFile[f] === "cached" || stateByFile[f] === "missing").length;
      status.textContent = `Downloading ${file} (${packLabel(file)})… ${done}/${total}`;
      renderPairList(files, stateByFile, sizes);
      try {
        const buf = await engine.loadPack(file);
        sizes.set(file, buf.byteLength);
        stateByFile[file] = "cached";
      } catch {
        stateByFile[file] = "missing";
      }
      n++;
      renderPairList(files, stateByFile, sizes);
    }
    doneMsg();
  } catch (err) {
    status.textContent = "Download failed: " + err.message;
  } finally {
    downloading = false;
    btn.disabled = false;
    btn.textContent = "Download packs for current pair";
    renderPackList();
  }
}

// ---- init -----------------------------------------------------------------
fillLangSelect($("srcLang"), true);
fillLangSelect($("tgtLang"), false);
loadSettings();
renderPackList();

// Show the current pair's pack status (cached vs. not) whenever the selection
// changes, so the user can see what a download would fetch.
async function refreshPairStatus() {
  const src = $("srcLang").value;
  const tgt = $("tgtLang").value;
  if (downloading) return;
  if (src === "auto" || !tgt) {
    renderPairList([], {}, new Map());
    return;
  }
  const sizes = await cachedPackSizes();
  const files = TT.packsFor(src, tgt);
  const stateByFile = {};
  for (const f of files) stateByFile[f] = sizes.has(f) ? "cached" : "pending";
  renderPairList(files, stateByFile, sizes);
}
$("srcLang").addEventListener("change", refreshPairStatus);
$("tgtLang").addEventListener("change", refreshPairStatus);
refreshPairStatus();

$("saveBtn").addEventListener("click", saveSettings);

// Auto-save: any setting change takes effect immediately (no need to click
// "Save settings"; the button remains as an explicit save/feedback affordance).
const AUTO_SAVE_IDS = [
  "srcLang", "tgtLang", "formality", "spkGender", "listenerGender",
  "trigger", "position", "minChars", "autoDelayMs", "packBaseUrl",
];
for (const id of AUTO_SAVE_IDS) {
  $(id).addEventListener("change", saveSettings);
}
$("preloadBtn").addEventListener("click", preloadCurrentPair);
$("clearCacheBtn").addEventListener("click", async () => {
  await clearPackCache();
  $("packStatus").textContent = "Cache cleared.";
  renderPackList();
  refreshPairStatus();
});