// TinyTranslate background service worker (MV3).
// Creates the context-menu entry and routes its click to the active tab's
// content script. Also acts as the SHARED language-pack cache: content scripts
// fetch packs through here so the (large) core pack is downloaded from the
// network at most once for the whole browser, not once per website.

const DEFAULT_PACK_BASE = "https://dkaraush.github.io/tinytranslate/models/";
const DB_NAME = "tinytranslate-packs";
const STORE = "packs";

function openPackDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, 1);
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

async function cacheGet(key) {
  try {
    const db = await openPackDB();
    return await new Promise((resolve) => {
      const tx = db.transaction(STORE, "readonly");
      const req = tx.objectStore(STORE).get(key);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
    });
  } catch {
    return null;
  }
}

async function cachePut(key, value) {
  try {
    const db = await openPackDB();
    await new Promise((resolve) => {
      const tx = db.transaction(STORE, "readwrite");
      tx.objectStore(STORE).put(value, key);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    });
  } catch {
    /* best-effort */
  }
}

async function gunzip(buf) {
  const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
  if (head[0] !== 0x1f || head[1] !== 0x8b) return buf; // not gzipped
  return await new Response(
    new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))
  ).arrayBuffer();
}

async function getPackBaseUrl() {
  return new Promise((resolve) => {
    chrome.storage.sync.get({ packBaseUrl: DEFAULT_PACK_BASE }, (s) =>
      resolve((s.packBaseUrl || DEFAULT_PACK_BASE).replace(/\/?$/, "/"))
    );
  });
}

// Download (or fetch from cache) a decompressed pack. Shared across all sites.
async function fetchPackBytes(file) {
  const cached = await cacheGet(file);
  if (cached) return cached;
  const base = await getPackBaseUrl();
  let resp = await fetch(base + file + ".gz");
  if (!resp.ok) resp = await fetch(base + file);
  if (!resp.ok) throw new Error(`${file}: HTTP ${resp.status}`);
  const raw = await resp.arrayBuffer();
  const plain = await gunzip(raw);
  await cachePut(file, plain);
  return plain;
}

// chrome.runtime.sendMessage drops ArrayBuffers during serialization, so packs
// are transferred as base64 strings (JSON-safe) and reassembled on the other end.
function bufToB64(buf) {
  const bytes = new Uint8Array(buf);
  const CHUNK = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "tt-get-pack") {
    fetchPackBytes(msg.file)
      .then((buf) => sendResponse({ ok: true, b64: bufToB64(buf) }))
      .catch((e) => sendResponse({ ok: false, error: e.message }));
    return true; // async response
  }
  return false;
});

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({
      id: "tt-translate",
      title: "TinyTranslate: translate selection",
      contexts: ["selection"],
    });
  });
});

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "tt-translate" || !tab || tab.id == null) return;
  chrome.tabs.sendMessage(tab.id, {
    type: "tt-translate-selection",
    text: info.selectionText || "",
  });
});

// Relay messages between popup/options and the content script when needed.
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === "tt-ping-background") {
    sendResponse({ ok: true });
    return false;
  }
  return false;
});