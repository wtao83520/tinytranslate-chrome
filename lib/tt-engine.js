// tinytranslate WASM engine wrapper.
// Adapted from the official web demo (dkaraush/tinytranslate web/index.html).
// Runs in a Web Worker (or any context with fetch + IndexedDB + WebAssembly).
//
// WASM C API used:
//   tinytranslate_alloc(n) / tinytranslate_dealloc(p, n)
//   tinytranslate_core_load(corePtr, coreLen, errBuf, errLen) -> corePtr
//   tinytranslate_load(core, srcEmb, srcEmbLen, srcIn, srcInLen, tgtEmb, tgtEmbLen, tgtOut, tgtOutLen, errBuf, errLen) -> trPtr
//   tinytranslate_free(trPtr)
//   tinytranslate_stream_new(tr, inPtr, inLen, 1, 4, ctrl) -> streamPtr
//   tinytranslate_stream_next(streamPtr) -> char* (partial) | 0 (done)
//   tinytranslate_stream_free(streamPtr)

const DB_NAME = "tinytranslate-packs";
const DB_VERSION = 1;
const STORE = "packs";

// ctrl bit layout (from demo):
//   bit0 spk-female | bit1 informal | bit2 formal | bit3 plural-you
//   bit4 listener-female | bit5 spk-male | bit6 listener-male | bits7-9 variant
export const CTRL = {
  FORMILITY: { auto: 0, informal: 2, formal: 4, pluralYou: 8 },
  SPK: { auto: 0, female: 1, male: 32 },
  ADD: { auto: 0, female: 16, male: 64 },
};

export class TT {
  /**
   * @param {object} opts
   * @param {string} opts.wasmUrl      URL of tinytranslate.wasm
   * @param {string} opts.packBaseUrl  base URL for language packs (must end with /)
   */
  constructor(opts) {
    this.wasmUrl = opts.wasmUrl;
    this.packBaseUrl = (opts.packBaseUrl || "").replace(/\/?$/, "/");
    this.onProgress = opts.onProgress || (() => {});
    // Optional override: (file) => Promise<ArrayBuffer> returning the DECOMPRESSED
    // pack. Used by the content script to source packs from the background
    // service worker's shared cache instead of hitting the network per-site.
    this.fetchPack = opts.fetchPack || null;

    this.x = null;          // WASM exports
    this.corePtr = 0;
    this.trPtr = 0;
    this.activePair = "";
    this.langBufs = {};     // lang -> Uint8Array (shared embeddings)
    this.inBufs = {};       // lang -> Uint8Array (encoder)
    this.outBufs = {};      // lang -> Uint8Array (decoder)
    this._db = null;
    this._inflight = {};    // dedupe concurrent downloads
  }

  // ---- memory helpers ----------------------------------------------------
  mem() {
    return new Uint8Array(this.x.memory.buffer);
  }

  str(ptr) {
    const m = this.mem();
    let end = ptr;
    while (m[end] !== 0) end++;
    return new TextDecoder().decode(m.subarray(ptr, end));
  }

  put(bytes) {
    const p = this.x.tinytranslate_alloc(bytes.length);
    if (!p) throw new Error("WASM allocation failed (" + bytes.length + " bytes)");
    this.mem().set(bytes, p); // fresh view after alloc (memory may have grown)
    return [p, bytes.length];
  }

  free([p, n]) {
    this.x.tinytranslate_dealloc(p, n);
  }

  // ---- IndexedDB pack cache ---------------------------------------------
  _openDB() {
    if (this._db) return this._db;
    this._db = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return this._db;
  }

  async _cacheGet(key) {
    try {
      const db = await this._openDB();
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

  async _cachePut(key, value) {
    try {
      const db = await this._openDB();
      await new Promise((resolve) => {
        const tx = db.transaction(STORE, "readwrite");
        tx.objectStore(STORE).put(value, key);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {
      /* caching is best-effort */
    }
  }

  // ---- pack download -----------------------------------------------------
  async _gunzip(buf) {
    const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
    if (head[0] !== 0x1f || head[1] !== 0x8b) return buf; // not gzipped
    return await new Response(
      new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"))
    ).arrayBuffer();
  }

  /**
   * Fetch a pack (decompressed ArrayBuffer), using the IndexedDB cache.
   * @param {string} file e.g. "core.ttpack", "zh.ttpack", "zh_in.ttpack"
   */
  async loadPack(file) {
    const cached = await this._cacheGet(file);
    if (cached) return cached;

    if (this._inflight[file]) return this._inflight[file];
    const p = (async () => {
      let plain = null;
      if (this.fetchPack) {
        // Prefer the external fetcher (background SW shared cache); fall back to
        // a direct download if it fails (e.g. messaging limits), so translation
        // still works even without the shared cache.
        try {
          this.onProgress({ stage: "download", file });
          plain = await this.fetchPack(file);
        } catch {
          plain = null;
        }
      }
      if (!plain) {
        this.onProgress({ stage: "download", file });
        // Try .gz first, fall back to plain.
        let resp = await fetch(this.packBaseUrl + file + ".gz");
        if (!resp.ok) resp = await fetch(this.packBaseUrl + file);
        if (!resp.ok) throw new Error(`${file}: HTTP ${resp.status}`);
        const raw = await resp.arrayBuffer();
        this.onProgress({ stage: "unpack", file });
        plain = await this._gunzip(raw);
      }
      this.onProgress({ stage: "cache", file });
      await this._cachePut(file, plain);
      return plain;
    })();
    this._inflight[file] = p;
    try {
      return await p;
    } finally {
      delete this._inflight[file];
    }
  }

  // ---- WASM init ---------------------------------------------------------
  async init() {
    if (this.x) return;
    const buf = await fetch(this.wasmUrl).then((r) => {
      if (!r.ok) throw new Error("wasm fetch failed: HTTP " + r.status);
      return r.arrayBuffer();
    });
    const module = await WebAssembly.compile(buf);
    this.x = new WebAssembly.Instance(module, {}).exports;
  }

  async ensureCore() {
    if (this.corePtr) return;
    const buf = await this.loadPack("core.ttpack");
    const a = this.put(new Uint8Array(buf));
    const err = this.x.tinytranslate_alloc(256);
    this.mem()[err] = 0;
    const c = this.x.tinytranslate_core_load(a[0], a[1], err, 256);
    this.free(a);
    const e = c ? "" : this.str(err);
    this.x.tinytranslate_dealloc(err, 256);
    if (!c) throw new Error(e || "could not load core");
    this.corePtr = c;
  }

  async _getPackBuffers(src, tgt) {
    const [sl, ib, tl, ob] = await Promise.all([
      this.langBufs[src] || this._loadLang(src),
      this.inBufs[src] || this._loadIn(src),
      this.langBufs[tgt] || this._loadLang(tgt),
      this.outBufs[tgt] || this._loadOut(tgt),
    ]);
    return [sl, ib, tl, ob];
  }

  _loadLang(lang) {
    return this.loadPack(`${lang}.ttpack`).then((b) => (this.langBufs[lang] = new Uint8Array(b)));
  }
  _loadIn(lang) {
    return this.loadPack(`${lang}_in.ttpack`).then((b) => (this.inBufs[lang] = new Uint8Array(b)));
  }
  _loadOut(lang) {
    return this.loadPack(`${lang}_out.ttpack`).then((b) => (this.outBufs[lang] = new Uint8Array(b)));
  }

  /** Load (or switch to) the translator for a language pair. */
  async ensurePair(src, tgt) {
    const key = src + "->" + tgt;
    if (this.activePair === key && this.trPtr) return;
    if (!this.corePtr) await this.ensureCore();
    const [sl, ib, tl, ob] = await this._getPackBuffers(src, tgt);

    if (this.trPtr) {
      this.x.tinytranslate_free(this.trPtr);
      this.trPtr = 0;
      this.activePair = "";
    }
    const a = this.put(sl), b = this.put(ib), c = this.put(tl), d = this.put(ob);
    const err = this.x.tinytranslate_alloc(256);
    this.mem()[err] = 0;
    const tr = this.x.tinytranslate_load(
      this.corePtr, a[0], a[1], b[0], b[1], c[0], c[1], d[0], d[1], err, 256
    );
    this.free(a); this.free(b); this.free(c); this.free(d);
    const e = tr ? "" : this.str(err);
    this.x.tinytranslate_dealloc(err, 256);
    if (!tr) throw new Error(e || "could not load " + key);
    this.trPtr = tr;
    this.activePair = key;
  }

  /**
   * Translate text. Yields partial results (streaming); the last yield is final.
   * @param {string} text
   * @param {string} src source language code
   * @param {string} tgt target language code
   * @param {number} ctrl control flags (see CTRL)
   */
  async *translate(text, src, tgt, ctrl = 0) {
    await this.ensurePair(src, tgt);
    const utf8 = new TextEncoder().encode(text);
    const inp = this.put(utf8);
    try {
      const s = this.x.tinytranslate_stream_new(this.trPtr, inp[0], inp[1], 1, 4, ctrl);
      if (!s) throw new Error("could not start translation stream");
      try {
        for (;;) {
          const p = this.x.tinytranslate_stream_next(s);
          if (!p) break;
          yield this.str(p);
        }
      } finally {
        this.x.tinytranslate_stream_free(s);
      }
    } finally {
      this.free(inp);
    }
  }

  /** Translate and return only the final text. */
  async translateFinal(text, src, tgt, ctrl = 0) {
    let last = "";
    for await (const partial of this.translate(text, src, tgt, ctrl)) last = partial;
    return last;
  }

  /** Which packs a pair needs (for the pack manager UI). */
  static packsFor(src, tgt) {
    const files = ["core.ttpack"];
    if (src) files.push(`${src}.ttpack`, `${src}_in.ttpack`);
    if (tgt) files.push(`${tgt}.ttpack`, `${tgt}_out.ttpack`);
    return [...new Set(files)];
  }
}