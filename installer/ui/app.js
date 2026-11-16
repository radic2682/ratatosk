// Setup window logic. Text is set with textContent only.
// Outside Tauri (a browser preview) a stand-in backend is used: ?state=installing&lang=en&p=62
import { STRINGS, LANG_NAMES, fill } from "./strings.js";

const $ = (id) => document.getElementById(id);
const tauri = window.__TAURI__;
const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)");

const preview = new URLSearchParams(location.search);
const backend = tauri
  ? {
      invoke: (cmd, args) => tauri.core.invoke(cmd, args),
      listen: (name, fn) => tauri.event.listen(name, (e) => fn(e.payload)),
      drag: () => tauri.window.getCurrentWindow().startDragging(),
    }
  : previewBackend();

const ui = {
  mode: "install", // install | update | uninstall
  state: "loading", // welcome installing done failed uninstall uninstalling uninstalled
  lang: "ko",
  version: "",
  dir: "",
  dirChanged: false,
  target: 0, // percent from the backend
  shown: 0, // percent on screen (eases toward target)
  failure: null, // { code, exitCode }
};

const t = () => STRINGS[ui.lang];

// ---------- rendering ----------

function shortPath(path) {
  if (path.length <= 44) return path;
  const tail = path.slice(-34);
  const cut = tail.indexOf("\\");
  return `${path.slice(0, 3)}…${cut > 0 ? tail.slice(cut) : tail}`;
}

function show(el, visible) {
  el.hidden = !visible;
}

function render() {
  const s = t();
  const app = $("app");
  app.dataset.state = ui.state;
  document.documentElement.lang = ui.lang;
  document.title = ui.mode === "uninstall" ? s.titleUninstall : s.titleInstall;

  const busy = ui.state === "installing" || ui.state === "uninstalling";
  const close = $("close");
  close.disabled = busy;
  close.setAttribute("aria-label", s.close);
  close.title = s.close;

  $("langName").textContent = LANG_NAMES[ui.lang];
  $("langBtn").setAttribute("aria-label", `${s.language}: ${LANG_NAMES[ui.lang]}`);
  show($("lang"), ui.state === "welcome" || ui.state === "uninstall");

  const line1 = $("line1");
  const line2 = $("line2");
  const primary = $("primary");
  const secondary = $("secondary");
  const link = $("link");
  const path = $("path");
  line1.className = "line1";
  line2.textContent = "";
  primary.textContent = "";
  secondary.textContent = "";
  link.textContent = "";
  path.textContent = "";
  path.title = "";

  const pct = Math.round(ui.shown);
  switch (ui.state) {
    case "welcome":
      line1.textContent = fill(s.version, { v: ui.version });
      line1.className = "line1 muted";
      primary.textContent = s.install;
      if (ui.dirChanged) {
        path.textContent = shortPath(ui.dir);
        path.title = ui.dir;
        link.textContent = s.change;
      } else {
        link.textContent = s.changeLocation;
      }
      break;
    case "installing":
      line1.textContent = fill(ui.mode === "update" ? s.updating : s.installing, { p: pct });
      break;
    case "done":
      line1.textContent = s.installed;
      primary.textContent = s.open;
      break;
    case "failed":
      line1.textContent = ui.mode === "update" ? s.updateFailed : s.installFailed;
      line2.textContent = reasonText();
      primary.textContent = s.retry;
      if (ui.mode === "update") secondary.textContent = s.close;
      link.textContent = s.showLog;
      break;
    case "uninstall":
      line1.textContent = s.uninstallTitle;
      line2.textContent = s.uninstallKeep;
      primary.textContent = s.uninstall;
      break;
    case "uninstalling":
      line1.textContent = s.uninstalling;
      break;
    case "uninstalled":
      line1.textContent = s.uninstalled;
      primary.textContent = s.close;
      break;
    case "uninstallFailed":
      line1.textContent = s.uninstallFailed;
      line2.textContent = reasonText();
      primary.textContent = s.retry;
      link.textContent = s.showLog;
      break;
  }
  show(line2, line2.textContent !== "");
  show(primary, primary.textContent !== "");
  show(secondary, secondary.textContent !== "");
  show(link, link.textContent !== "");
  show(path, path.textContent !== "");
  show($("links"), link.textContent !== "");

  const progress = $("progress");
  show(progress, busy);
  progress.classList.toggle("indeterminate", ui.state === "uninstalling");
  if (ui.state === "installing") {
    progress.setAttribute("aria-valuenow", String(pct));
    progress.setAttribute("aria-label", line1.textContent);
  } else {
    progress.removeAttribute("aria-valuenow");
    progress.setAttribute("aria-label", line1.textContent);
  }
  $("bar").style.transform = ui.state === "installing" ? `scaleX(${ui.shown / 100})` : "";
}

function reasonText() {
  const f = ui.failure;
  if (!f) return "";
  const r = t().reason;
  if (f.code === "exit") return fill(ui.mode === "uninstall" ? r.exitUninstall : r.exit, { code: f.exitCode });
  return r[f.code] ?? "";
}

// ---------- progress easing ----------

let raf = 0;
function tick() {
  raf = 0;
  const gap = ui.target - ui.shown;
  if (reduceMotion.matches || Math.abs(gap) < 0.4) ui.shown = ui.target;
  else ui.shown += gap * 0.12;
  render();
  if (ui.shown !== ui.target) raf = requestAnimationFrame(tick);
}
function setProgress(p) {
  ui.target = Math.max(ui.target, p);
  if (!raf) raf = requestAnimationFrame(tick);
}

// ---------- actions ----------

function start() {
  ui.failure = null;
  ui.target = 0;
  ui.shown = 0;
  ui.state = ui.mode === "uninstall" ? "uninstalling" : "installing";
  render();
  backend.invoke("start");
}

function onPrimary() {
  switch (ui.state) {
    case "welcome":
    case "uninstall":
    case "failed":
    case "uninstallFailed":
      start();
      break;
    case "done":
      backend.invoke("open_app");
      break;
    case "uninstalled":
      backend.invoke("close");
      break;
  }
}

async function onLink() {
  if (ui.state === "welcome") {
    const dir = await backend.invoke("choose_dir");
    if (dir) {
      ui.dir = dir;
      ui.dirChanged = true;
      render();
      $("link").focus();
    }
  } else {
    backend.invoke("show_log");
  }
}

function setLang(lang) {
  ui.lang = lang;
  backend.invoke("set_lang", { lang });
  render();
}

// ---------- language menu ----------

function menuItems() {
  return [...$("langMenu").querySelectorAll("button")];
}
function openMenu() {
  const menu = $("langMenu");
  menu.hidden = false;
  $("langBtn").setAttribute("aria-expanded", "true");
  for (const item of menuItems()) item.setAttribute("aria-checked", String(item.dataset.lang === ui.lang));
  (menuItems().find((i) => i.dataset.lang === ui.lang) ?? menuItems()[0]).focus();
}
function closeMenu(focusButton = true) {
  const menu = $("langMenu");
  if (menu.hidden) return false;
  menu.hidden = true;
  $("langBtn").setAttribute("aria-expanded", "false");
  if (focusButton) $("langBtn").focus();
  return true;
}

// ---------- wiring ----------

function wire() {
  $("primary").addEventListener("click", onPrimary);
  $("secondary").addEventListener("click", () => backend.invoke("close"));
  $("link").addEventListener("click", onLink);
  $("close").addEventListener("click", () => backend.invoke("close"));
  $("langBtn").addEventListener("click", () => ($("langMenu").hidden ? openMenu() : closeMenu()));
  for (const item of menuItems()) {
    item.addEventListener("click", () => {
      setLang(item.dataset.lang);
      closeMenu();
    });
  }
  $("langMenu").addEventListener("keydown", (e) => {
    const items = menuItems();
    const i = items.indexOf(document.activeElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      items[(i + (e.key === "ArrowDown" ? 1 : items.length - 1)) % items.length].focus();
    } else if (e.key === "Tab") {
      closeMenu(false);
    }
  });
  document.addEventListener("mousedown", (e) => {
    if (!$("lang").contains(e.target)) closeMenu(false);
    if (e.button !== 0 || e.target.closest("button, a, [role=menu]")) return;
    backend.drag();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      if (closeMenu()) return;
      if (ui.state !== "installing" && ui.state !== "uninstalling") backend.invoke("close");
    } else if (e.key === "Enter" && !e.repeat) {
      const focused = document.activeElement;
      if (focused instanceof HTMLButtonElement && focused !== document.body) return; // the button handles it
      if (!$("primary").hidden) {
        e.preventDefault();
        onPrimary();
      }
    }
  });
  document.addEventListener("contextmenu", (e) => e.preventDefault());
}

async function main() {
  wire();
  const init = await backend.invoke("init");
  Object.assign(ui, {
    mode: init.mode,
    lang: init.lang,
    version: init.version,
    dir: init.dir,
    dirChanged: init.dirChanged,
  });
  ui.state = init.mode === "uninstall" ? "uninstall" : init.mode === "update" ? "installing" : "welcome";
  await backend.listen("progress", (p) => setProgress(p));
  await backend.listen("finished", (f) => {
    if (f.ok) {
      ui.target = ui.shown = 100;
      ui.state = ui.mode === "uninstall" ? "uninstalled" : ui.mode === "update" ? "installing" : "done";
    } else {
      ui.failure = { code: f.code, exitCode: f.exitCode };
      ui.state = ui.mode === "uninstall" ? "uninstallFailed" : "failed";
    }
    render();
  });
  render();
  await document.fonts.ready;
  requestAnimationFrame(() => {
    $("app").classList.add("ready");
    backend.invoke("ready");
    if (ui.mode === "update") start();
    // No initial focus ring: Enter already presses the main button (see keydown), Tab shows focus.
  });
}

// ---------- browser preview stand-in ----------

function previewBackend() {
  const asked = preview.get("state") ?? "welcome";
  const state = asked === "updatefailed" ? "failed" : asked;
  const mode = state.startsWith("uninstall") ? "uninstall" : preview.get("mode") ?? "install";
  const lang = preview.get("lang") ?? "ko";
  const listeners = {};
  const fire = (name, payload) => listeners[name]?.(payload);
  return {
    invoke: async (cmd) => {
      if (cmd === "init") {
        return { mode, lang, version: "0.2.1", dir: "C:\\Users\\dev\\AppData\\Local\\Ratatosk", dirChanged: preview.has("dir") };
      }
      if (cmd === "choose_dir") return "D:\\Tools\\Programs\\Developer\\Ratatosk";
      // The update mode starts by itself: keep the requested screen.
      if (cmd === "start" && preview.has("p")) {
        ui.target = ui.shown = Number(preview.get("p"));
        render();
      }
      if (cmd === "start" && state === "failed") fire("finished", { ok: false, code: "exit", exitCode: 2 });
      if (cmd === "start" && preview.get("autoplay") !== null) {
        let p = 0;
        const id = setInterval(() => {
          p = Math.min(95, p + 7);
          fire("progress", p);
          if (p >= 95) {
            clearInterval(id);
            setTimeout(() => fire("finished", { ok: true, code: "", exitCode: 0 }), 600);
          }
        }, 200);
      }
      return null;
    },
    listen: async (name, fn) => {
      listeners[name] = fn;
      // Jump straight to the requested state for screenshots.
      if (name === "finished") {
        // Runs before main() goes on; headless screenshots never reach main()'s requestAnimationFrame.
        queueMicrotask(() => {
          const p = Number(preview.get("p") ?? 62);
          if (state === "installing" || state === "uninstalling" || state === "update") {
            ui.state = state === "uninstalling" ? "uninstalling" : "installing";
            ui.target = ui.shown = p;
            render();
          } else if (state === "done" || state === "uninstalled") fn({ ok: true });
          else if (state === "failed" || state === "uninstallFailed") fn({ ok: false, code: "exit", exitCode: 2 });
        });
      }
    },
    drag: () => {},
  };
}

main();
