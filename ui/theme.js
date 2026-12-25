// Light or dark theme for every VizorPlay screen. Loaded as a plain (blocking)
// script in <head> so the page never flashes the wrong theme. The choice is
// "system" (follow the computer), "light" or "dark", kept per computer; the
// footer carries the switch. Pages listen for "vizorplay-theme" to redraw charts.
(() => {
  const KEY = "vizorplay-theme";
  const CHOICES = ["system", "light", "dark"];
  const LABELS = { system: "Theme: system", light: "Theme: light", dark: "Theme: dark" };
  const media = window.matchMedia ? window.matchMedia("(prefers-color-scheme: dark)") : null;
  const read = () => {
    try {
      const value = localStorage.getItem(KEY);
      return CHOICES.includes(value) ? value : "system";
    } catch {
      return "system";
    }
  };
  let choice = read();
  const resolve = () => (choice === "system" ? (media && media.matches ? "dark" : "light") : choice);
  let current = null;

  const apply = () => {
    const theme = resolve();
    const root = document.documentElement;
    root.dataset.theme = theme;
    root.dataset.themeChoice = choice;
    root.style.colorScheme = theme;
    document.querySelectorAll("[data-theme-switch]").forEach((button) => {
      button.textContent = LABELS[choice];
      button.setAttribute("aria-label", `${LABELS[choice]}. Change theme`);
    });
    if (theme !== current) {
      const first = current === null;
      current = theme;
      if (!first) window.dispatchEvent(new CustomEvent("vizorplay-theme", { detail: { theme } }));
    }
  };

  const set = (next) => {
    choice = CHOICES.includes(next) ? next : "system";
    try {
      localStorage.setItem(KEY, choice);
    } catch {
      // Private window or blocked storage: the theme still changes for this page.
    }
    apply();
  };

  window.vizorTheme = { get: resolve, choice: () => choice, set, isDark: () => resolve() === "dark" };
  apply();
  media?.addEventListener?.("change", () => { if (choice === "system") apply(); });
  // Another VizorPlay window changed the theme.
  window.addEventListener("storage", (event) => { if (event.key === KEY) { choice = read(); apply(); } });

  // Visual effects: the frosted glass behind the menus and the live 3D football. "auto" keeps
  // them unless ui/perf.js has seen this computer stutter; "full" and "reduced" are fixed
  // choices from the performance report (Ctrl+Shift+P, or the footer's Effects button).
  // The record lives in the engine (performance.json), because the app's address, and with
  // it this page's storage, changes on every launch; a copy here sets the class before the
  // page is drawn. vizorEffects.ready resolves once the engine's copy has been read.
  const PERF_KEY = "vizorplay-perf";
  const readPerf = () => {
    try {
      const value = JSON.parse(localStorage.getItem(PERF_KEY) || "null");
      return value && typeof value === "object" ? value : null;
    } catch {
      return null;
    }
  };
  let perf = readPerf();
  const effectsMode = () => {
    const choice = perf?.choice;
    if (choice === "full" || choice === "reduced") return choice;
    return perf?.slow === true ? "reduced" : "full";
  };
  let shownEffects = null;
  const applyEffects = () => {
    const mode = effectsMode();
    document.documentElement.dataset.effects = mode;
    document.querySelectorAll("[data-effects-switch]").forEach((button) => {
      button.hidden = mode === "full" && (perf?.choice || "auto") === "auto";
      button.textContent = mode === "reduced" ? "Effects: reduced" : "Effects: full";
    });
    if (shownEffects !== null && mode !== shownEffects) {
      window.dispatchEvent(new CustomEvent("vizorplay-effects", { detail: { mode } }));
    }
    shownEffects = mode;
  };
  const storePerf = (value) => {
    perf = value;
    try {
      localStorage.setItem(PERF_KEY, JSON.stringify(value));
    } catch {
      // Blocked storage: the engine still keeps the record.
    }
    applyEffects();
  };
  const ready = (perf ? Promise.resolve() : fetch("/api/performance", { cache: "no-store" })
    .then((response) => (response.ok ? response.json() : null))
    .then((value) => { if (value && !readPerf()) storePerf(value); })
    .catch(() => {})).then(() => perf);
  window.vizorEffects = {
    mode: effectsMode,
    record: () => perf,
    store: storePerf,
    ready,
    // Weak graphics (an Apple GPU, or Intel or software drawing on Windows and Linux) earn the live football only after a smooth run.
    liveBall: () => effectsMode() === "full" && (perf?.choice === "full" || perf?.ball === true),
  };
  applyEffects();
  window.addEventListener("storage", (event) => { if (event.key === PERF_KEY) { perf = readPerf(); applyEffects(); } });
  const openReport = () => import("./perf.js?v=8").then((module) => module.openReport()).catch(() => {});
  document.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.shiftKey && event.key.toLowerCase() === "p") {
      event.preventDefault();
      openReport();
    }
  });
  // What the video player decodes, told to the engine before any page opens a video (ui/codecs.js).
  window.vizorCodecsReady = import("./codecs.js?v=10").then((module) => module.report()).catch(() => null);
  window.addEventListener("load", () => {
    setTimeout(() => import("./perf.js?v=8").then((module) => module.start()).catch(() => {}), 300);
  });

  // Full screen for the whole window, next to the theme switch on every page. In the
  // desktop app the window itself goes full screen (src-tauri window_fullscreen, also
  // on F11, which the app window has no shortcut for); in a browser, the page does.
  const invoke = () => window.__TAURI__?.core?.invoke;
  let fullscreen = false;
  const showFullscreen = () => document.querySelectorAll("[data-fullscreen-switch]").forEach((button) => {
    button.textContent = fullscreen ? "Exit full screen" : "Full screen";
    button.setAttribute("aria-pressed", String(fullscreen));
    button.title = fullscreen ? "Leave full screen (F11)" : "Fill the whole screen (F11)";
  });
  const setFullscreen = async (full) => {
    try {
      if (invoke()) fullscreen = await invoke()("window_fullscreen", full === undefined ? {} : { full });
      else if (full && !document.fullscreenElement) await document.documentElement.requestFullscreen?.();
      else if (!full && document.fullscreenElement) await document.exitFullscreen?.();
    } catch {
      // The window stays as it is.
    }
    if (!invoke()) fullscreen = Boolean(document.fullscreenElement);
    showFullscreen();
    return fullscreen;
  };
  // For a player watched full screen (ui/fullscreen-player.js): it fills the window, and this fills the screen.
  window.vizorFullscreen = { set: setFullscreen, get: () => fullscreen };
  document.addEventListener("fullscreenchange", () => { if (!invoke()) { fullscreen = Boolean(document.fullscreenElement); showFullscreen(); } });
  document.addEventListener("keydown", (event) => {
    if (event.key !== "F11" || event.repeat || !invoke()) return; // a browser has its own F11
    event.preventDefault();
    setFullscreen(!fullscreen);
  });

  const mount = () => {
    document.querySelectorAll(".app-footer").forEach((footer) => {
      if (!footer.querySelector("[data-fullscreen-switch]") && (invoke() || document.fullscreenEnabled)) {
        const full = document.createElement("button");
        full.type = "button";
        full.className = "theme-switch fullscreen-switch";
        full.dataset.fullscreenSwitch = "";
        full.addEventListener("click", () => setFullscreen(!fullscreen));
        footer.append(full);
      }
      if (!footer.querySelector("[data-effects-switch]")) {
        const effects = document.createElement("button");
        effects.type = "button";
        effects.className = "theme-switch effects-switch";
        effects.dataset.effectsSwitch = "";
        effects.title = "How smoothly this computer draws VizorPlay, and the effects it uses (Ctrl+Shift+P)";
        effects.addEventListener("click", openReport);
        footer.append(effects);
      }
      if (footer.querySelector("[data-theme-switch]")) return;
      const button = document.createElement("button");
      button.type = "button";
      button.className = "theme-switch";
      button.dataset.themeSwitch = "";
      button.title = "Switch between following the computer, light and dark";
      button.addEventListener("click", () => set(CHOICES[(CHOICES.indexOf(choice) + 1) % CHOICES.length]));
      const full = footer.querySelector("[data-fullscreen-switch]");
      if (full) full.before(button);
      else footer.append(button);
    });
    apply();
    applyEffects();
    showFullscreen();
    if (invoke()) setFullscreen(); // the window may already be full screen from another page
  };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", mount);
  else mount();
})();
