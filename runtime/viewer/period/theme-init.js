/* Shared theme initializer across DAYLINE Calendar, Archive Search, Period Explorer, and Card Timeline. */
(() => {
  const root = document.documentElement;
  const key = root.dataset.themeKey || "cva-dayline-theme";
  const rawDefault = (root.dataset.defaultTheme || "").toLowerCase();
  let theme = rawDefault === "dark"
    ? "dark"
    : (rawDefault === "system" && typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  try {
    const stored = localStorage.getItem(key);
    if (stored === "light" || stored === "dark") theme = stored;
  } catch {}
  const apply = (next) => {
    theme = next === "dark" ? "dark" : "light";
    root.dataset.theme = theme;
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute("content", theme === "dark" ? (root.dataset.themeColorDark || "#15181e") : (root.dataset.themeColorLight || "#ffb44b"));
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
  // Let the first visible preview use the connection before the Korean font slices.
  // Empty results, failed images, and offline reports still get the typeface.
  function scheduleFonts() {
    if (!document.getElementById?.("report") || typeof setTimeout !== "function") {
      activateFonts();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      document.removeEventListener("load", onImage, true);
      document.removeEventListener("error", onImage, true);
      activateFonts();
    };
    const onImage = event => {
      if (event.target?.matches?.("#map-thumbnails img")) finish();
    };
    const timer = setTimeout(finish, 1800);
    document.addEventListener("load", onImage, true);
    document.addEventListener("error", onImage, true);
    if (document.querySelector("#map-thumbnails img")?.complete) finish();
  }
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", scheduleFonts, { once: true });
  else scheduleFonts();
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
