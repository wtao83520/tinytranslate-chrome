# TinyTranslate for Chrome

On-device translation in a Chrome extension, powered by [tinytranslate](https://github.com/dkaraush/tinytranslate) — a lightweight quantized translation model (WebAssembly) covering **82 languages**. Select text on any web page and get a translation. Language packs **download on demand** and are cached locally; nothing leaves your machine at runtime except the model-pack download.

> Early development. Built on the official tinytranslate web demo's WASM API.

## Features

- **82 languages**, direct language-pair translation (no English pivot)
- **On-device** — translation runs locally via WebAssembly; no translation server
- **On-demand language packs** — only download the languages you use (core ~28 MB once, ~3–8 MB per language part), cached in IndexedDB
- **Flexible triggers** — floating button on selection, fully automatic, or right-click context menu
- **Configurable result position** — near the selection, or fixed top / bottom / left / right / top-right
- **Configurable language direction** — auto-detect source → target, or fixed source → target
- **Style controls** — formality (informal/formal/plural-you) and speaker/listener gender
- **Streaming output** — translation appears as it is generated

## Install (load unpacked)

1. Clone this repo:
   ```bash
   git clone https://github.com/wtao83520/tinytranslate-chrome.git
   cd tinytranslate-chrome
   ```
2. Open `chrome://extensions` in Chrome.
3. Enable **Developer mode** (top-right).
4. Click **Load unpacked** and select the `tinytranslate-chrome` folder.
5. Pin the **TinyTranslate** icon to your toolbar.

## Usage

1. Open the popup (toolbar icon) and pick your **source → target** languages (source can be *Auto-detect*).
2. Choose a **trigger** (button / auto / context menu) and a **result position**.
3. Browse any page, **select text**:
   - *Auto* (default): translation appears after a short delay.
   - *Button*: click the floating **译** button.
   - *Context menu*: right-click → **TinyTranslate: translate selection**.
4. The first time you use a language pair, the required packs download automatically (progress shown in Settings → Language packs). You can also **Download packs for current pair** ahead of time there.

## Settings

Open via the popup (**Settings…**) or `chrome://extensions` → TinyTranslate → Details → Extension options.
Changes **save automatically** as soon as you change them.

| Setting | Options |
|---------|---------|
| Source / target language | Auto-detect or any of 82 languages |
| Trigger | **Auto (default)** / Button on selection / Context menu |
| Result position | Near selection / top / bottom / left / right / top-right |
| Formality | Auto / Informal / Formal / Plural you |
| Speaker / listener gender | Auto / Female / Male |
| Pack source | Default: `https://dkaraush.github.io/tinytranslate/models/` |

## How it works

```
content.js  ──selection──▶  dynamic import(lib/tt-engine.js)
   │                            │
   │                            ├─ instantiates lib/tinytranslate.wasm
   │                            ├─ downloads language packs on demand
   │                            ├─ caches packs in IndexedDB
   │                            └─ streams translation back
   ▼
shows result panel (configurable position)
```

- `lib/tt-engine.js` — WASM wrapper (core load, pack load + cache, pair load, streaming translate). Adapted from the official demo.
- `content.js` — selection detection, triggers, result panel. Imports the engine directly and runs it on the main thread (a content script cannot construct a `Worker` from a `chrome-extension://` URL, so the engine is loaded via dynamic `import()` instead).
- `background.js` — context menu + messaging.
- `options/`, `popup/` — settings UI.

### Language packs

tinytranslate splits each language into modular packs:

| Pack | Size | Role |
|------|------|------|
| `core.ttpack` | ~28 MB | shared core model (downloaded once) |
| `<lang>.ttpack` | ~3 MB | language embeddings (shared in/out) |
| `<lang>_in.ttpack` | ~8 MB | source encoder |
| `<lang>_out.ttpack` | ~8 MB | target decoder |

Packs are fetched from the configured **Pack source** (default: the tinytranslate GitHub Pages demo host) and cached in IndexedDB (`tinytranslate-packs`). Clear the cache from Settings → Language packs.

## Credits & license

- Translation engine & models: [dkaraush/tinytranslate](https://github.com/dkaraush/tinytranslate) — Apache-2.0. Trained on Tencent Hy-MT3 / Qwen3.8 outputs and open datasets.
- This extension is a wrapper around the official WASM build; see the upstream repo for model details and benchmarks.

## Limitations

- Early development; WASM translation runs on the page's worker thread.
- Auto-detect source language is a best-effort script-based heuristic (Latin-script text defaults to the configured source).
- No Windows/Intel-Mac/ARM-Linux native builds upstream — but this extension only needs the browser WASM build, which is portable.