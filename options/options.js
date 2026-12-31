// TinyTranslate options page logic.
import { LANGS } from "../lib/languages.js";
import { TT } from "../lib/tt-engine.js";

const $ = (id) => document.getElementById(id);

const DEFAULTS = {
  trigger: "button",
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

async function listCachedPacks() {
  try {
    const db = await openPackDB();
    return await new Promise((resolve) => {
      const tx = db.transaction("packs", "readonly");
      const req = tx.objectStore("packs").getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => resolve([]);
    });
  } catch {
    return [];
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

async function renderPackList() {
  const keys = await listCachedPacks();
  const el = $("packList");
  if (!keys.length) {
    el.innerHTML = '<div class="pack-empty">No packs cached yet. They download on first use.</div>';
    return;
  }
  el.innerHTML = keys
    .sort()
    .map((k) => `<span class="pack-chip">${k.replace(".ttpack", "")}</span>`)
    .join("");
}

async function preloadCurrentPair() {
  const src = $("srcLang").value;
  const tgt = $("tgtLang").value;
  const status = $("packStatus");
  if (src === "auto" || !tgt) {
    status.textContent = "Pick explicit source & target languages to preload.";
    return;
  }
  status.textContent = `Preloading ${src} → ${tgt} (downloads core + packs on first run)…`;
  try {
    const packBaseUrl = $("packBaseUrl").value.trim() || DEFAULTS.packBaseUrl;
    // Preloading only needs to fetch + cache the packs; it does NOT compile the
    // WASM module (extension pages run under a CSP that blocks wasm-eval, and
    // the content script compiles the WASM in the page context when translating).
    const engine = new TT({ wasmUrl: "", packBaseUrl });
    for (const file of TT.packsFor(src, tgt)) {
      status.textContent = `Downloading ${file}…`;
      await engine.loadPack(file);
    }
    status.textContent = `✓ Preloaded ${src} → ${tgt}.`;
    renderPackList();
  } catch (err) {
    status.textContent = "Preload failed: " + err.message;
  }
}

// ---- init -----------------------------------------------------------------
fillLangSelect($("srcLang"), true);
fillLangSelect($("tgtLang"), false);
loadSettings();
renderPackList();

$("saveBtn").addEventListener("click", saveSettings);
$("preloadBtn").addEventListener("click", preloadCurrentPair);
$("clearCacheBtn").addEventListener("click", async () => {
  await clearPackCache();
  $("packStatus").textContent = "Cache cleared.";
  renderPackList();
});