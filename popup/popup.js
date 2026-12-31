// TinyTranslate popup logic — quick access to language pair, trigger, position.
import { LANGS } from "../lib/languages.js";

const $ = (id) => document.getElementById(id);

const DEFAULTS = {
  trigger: "button",
  position: "near",
  srcLang: "auto",
  tgtLang: "zh",
};

function fillLangSelect(sel, includeAuto) {
  sel.innerHTML = "";
  if (includeAuto) {
    const opt = document.createElement("option");
    opt.value = "auto";
    opt.textContent = "Auto";
    sel.appendChild(opt);
  }
  for (const l of LANGS) {
    const opt = document.createElement("option");
    opt.value = l.code;
    opt.textContent = l.name;
    sel.appendChild(opt);
  }
}

function load() {
  chrome.storage.sync.get(DEFAULTS, (s) => {
    $("srcLang").value = s.srcLang;
    $("tgtLang").value = s.tgtLang;
    $("trigger").value = s.trigger;
    $("position").value = s.position;
  });
}

function save() {
  const patch = {
    srcLang: $("srcLang").value,
    tgtLang: $("tgtLang").value,
    trigger: $("trigger").value,
    position: $("position").value,
  };
  chrome.storage.sync.set(patch, () => {
    const el = $("status");
    el.textContent = "Saved ✓";
    setTimeout(() => (el.textContent = ""), 1500);
  });
}

fillLangSelect($("srcLang"), true);
fillLangSelect($("tgtLang"), false);
load();

for (const id of ["srcLang", "tgtLang", "trigger", "position"]) {
  $(id).addEventListener("change", save);
}

$("optionsBtn").addEventListener("click", () => {
  chrome.runtime.openOptionsPage();
});