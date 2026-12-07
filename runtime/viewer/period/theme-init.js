/* Shared theme initializer across DAYLINE Calendar, Archive Search, Period Explorer, and Card Timeline. */
(() => {
  const root = document.documentElement;
  const key = root.dataset.themeKey || "cva-dayline-theme";
  let theme = "dark";
  try {
    const stored = localStorage.getItem(key);
    if (stored === "light" || stored === "dark") theme = stored;
  } catch {}
  const apply = (next) => {
    theme = next === "light" ? "light" : "dark";
    root.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? "#141D2B" : "#FAF7EF");
  };
  apply(theme);
  const activateFonts = () => {
    const fl = typeof document.getElementById === "function" ? document.getElementById("dayline-fonts-css") : null;
    if (!fl) return false;
    if (fl.media === "print") {
      if (fl.sheet) fl.media = "all";
      else fl.addEventListener("load", () => { fl.media = "all"; }, { once: true });
      if (typeof setTimeout === "function") {
        setTimeout(() => { if (fl.media === "print") fl.media = "all"; }, 1200);
      }
    }
    return true;
  };
  if (!activateFonts()) document.addEventListener("DOMContentLoaded", activateFonts, { once: true });
  window.DAYLINE_THEME = {
    key,
    get: () => theme,
    set(next) {
      apply(next);
      try { localStorage.setItem(key, theme); } catch {}
      return theme;
    },
    toggle() {
      return this.set(theme === "light" ? "dark" : "light");
    }
  };
})();
